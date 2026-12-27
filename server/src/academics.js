import mongoose from 'mongoose';
import { randomUUID } from 'node:crypto';
import { DateTime as DT } from 'luxon';
import { z } from 'zod';
import { AccessToken } from 'livekit-server-sdk';
import {
  AcademicPlan,
  Session,
  Membership,
  CampusUser,
  Roster,
  Institution,
} from './campusModels.js';
import { currentTerm, lockSchool, rosterGrade } from './classes.js';

const text = z.string().trim().min(1).max(100);
const day = z.iso.date(),
  clock = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const groupSchema = z.object({
  year: text,
  kind: z.enum(['School', 'College']),
  grade: z.coerce.number().int().min(1).max(12).optional(),
  department: z.string().trim().max(80).optional(),
  programme: z.string().trim().max(80).optional(),
  section: text,
  from: day,
  to: day,
  zone: text,
  days: z.array(z.number().int().min(1).max(7)).min(1),
  holidays: z.array(day).max(100),
  breaks: z.array(z.tuple([clock, clock])).max(12),
});
const eventSchema = z.object({
  course: text,
  date: day,
  start: clock,
  end: clock,
  room: text,
  online: z.boolean(),
  weekly: z.boolean(),
  until: day.optional(),
});
const local = (d, z) => DT.fromJSDate(d, { zone: z });
const liveAt = (r, d) => r.from <= d && d <= r.to;
const dateFor = (g) => DT.now().setZone(g.zone).toISODate();
const nameFor = (g) =>
  g.year +
  ' · ' +
  (g.kind === 'School'
    ? 'Class ' + g.grade
    : g.department + ' / ' + g.programme + ' / Sem ' + g.grade) +
  ' · ' +
  g.section;
const byId = (a, id) => a.find((x) => x.id === id);
function guard(ok, status = 409, message = 'Schedule conflict') {
  if (!ok) throw Object.assign(Error(message), { http: status });
}
function times(g, date, start, end) {
  const a = DT.fromISO(date + 'T' + start, { zone: g.zone }),
    b = DT.fromISO(date + 'T' + end, { zone: g.zone });
  guard(
    a.isValid && b.isValid && a.toFormat('HH:mm') === start && b.toFormat('HH:mm') === end && a < b,
    400,
    'Check start and end times.',
  );
  guard(
    liveAt(g, date) && g.days.includes(a.weekday) && !g.holidays.includes(date),
    400,
    'Choose a working day in this term.',
  );
  guard(!g.breaks.some(([s, e]) => start < e && end > s), 409, 'This period overlaps a break.');
  return { starts: a.toJSDate(), ends: b.toJSDate() };
}
function occurrences(g, slot) {
  const rows = [];
  for (
    let d = DT.fromISO(slot.date, { zone: g.zone });
    d.toISODate() <= slot.until;
    d = d.plus({ weeks: 1 })
  ) {
    const date = d.toISODate();
    if (g.holidays.includes(date)) continue;
    rows.push({
      institution: slot.institution,
      slot: slot.id,
      date,
      group: g.id,
      course: slot.course,
      teacher: slot.teacher,
      room: slot.room,
      online: slot.online,
      ...times(g, date, slot.start, slot.end),
    });
  }
  return rows;
}
async function verifySpace(rows, session, school, g, except) {
  if (!rows.length) return;
  const others = await Session.find({
    institution: school._id,
    cancelled: { $ne: true },
    starts: { $lt: rows.at(-1).ends },
    ends: { $gt: rows[0].starts },
    ...(except ? { _id: { $ne: except } } : {}),
  }).session(session);
  for (const r of rows) {
    const label = local(r.starts, g.zone).toISODate();
    const overlap = others.find(
      (o) =>
        o.starts < r.ends &&
        r.starts < o.ends &&
        (o.group === r.group ||
          o.teacher === r.teacher ||
          o.room.toLowerCase() === r.room.toLowerCase()),
    );
    guard(!overlap, 409, 'Teacher, room or group already booked on ' + label + '.');
    const a = local(r.starts, g.zone),
      b = local(r.ends, g.zone);
    guard(
      !(school.periods || []).some(
        (p) =>
          p.day === a.weekday &&
          (String(p.teacher) === r.teacher || (g.kind === 'School' && p.grade === g.grade)) &&
          p.start < b.toFormat('HH:mm') &&
          p.end > a.toFormat('HH:mm'),
      ),
      409,
      'Overlaps an existing weekly lesson on ' + label + '.',
    );
  }
}
async function writeSessions(rows, session) {
  if (rows.length)
    await Session.bulkWrite(
      rows.map((r) => ({
        updateOne: {
          filter: { institution: r.institution, slot: r.slot, date: r.date },
          update: { $setOnInsert: r },
          upsert: true,
        },
      })),
      { session },
    );
}
export async function reconcile(institution) {
  await mongoose.connection.transaction(async (session) => {
    const school = await lockSchool(institution, session, guard);
    const plan = await AcademicPlan.findOne({ institution }).session(session);
    if (!plan) return;
    const staffed = await Membership.find({ institution, role: 'teacher', ...currentTerm() })
      .distinct('user')
      .session(session);
    for (const slot of plan.slots) {
      if (!staffed.some((x) => String(x) === slot.teacher)) continue;
      const g = byId(plan.groups, slot.group);
      if (slot.until < dateFor(g)) continue;
      const existing = await Session.find({ institution, slot: slot.id })
        .distinct('date')
        .session(session);
      const rows = occurrences(g, slot).filter(
        (r) => r.starts > new Date() && !existing.includes(r.date),
      );
      await verifySpace(rows, session, school, g);
      await writeSessions(rows, session);
    }
  });
}
export function academics(router, { run, tx, id, audit }) {
  const path = '/institutions/:school/academics';
  async function context(req, session = null) {
    const institution = id.parse(req.params.school),
      uid = req.actor.id;
    const school = session
      ? await lockSchool(institution, session, guard)
      : await Institution.findOne({ _id: institution, suspended: { $ne: true } }).session(session);
    guard(school, 404, 'Institution unavailable.');
    const m = await Membership.findOne({ institution, user: uid, ...currentTerm() }).session(session);
    guard(m, 403, 'Membership required.');
    const plan =
      (await AcademicPlan.findOne({ institution }).session(session)) ||
      new AcademicPlan({ institution });
    const staff = await Membership.find({ institution, role: 'teacher', ...currentTerm() })
      .distinct('user')
      .session(session);
    const people = await CampusUser.find({ _id: { $in: staff }, status: 'active' })
      .select('name')
      .session(session);
    const names = Object.assign(
      Object.create(null),
      Object.fromEntries(people.map((p) => [p.id, p.name])),
    );
    const roster =
      m.role === 'student'
        ? await Roster.findOne({ institution, user: uid, revoked: { $ne: true } }).session(session)
        : null;
    const principal = m.role === 'principal',
      teacher = m.role === 'teacher';
    function enrolled(c, date) {
      const g = byId(plan.groups, c.group);
      if (!g || !liveAt(g, date)) return false;
      const entries = plan.enrollments.filter((e) => e.user === uid && liveAt(e, date));
      if (c.elective) return entries.some((e) => e.course === c.id);
      if (entries.some((e) => !e.course)) return entries.some((e) => !e.course && e.group === g.id);
      return (
        g.kind === 'School' &&
        rosterGrade(roster) === g.grade &&
        plan.groups.filter((x) => x.kind === 'School' && x.grade === g.grade && liveAt(x, date))
          .length === 1
      );
    }
    return { institution, uid, school, plan, names, principal, teacher, enrolled };
  }
  router.get(
    path,
    run(async (req) => {
      const { institution, uid, plan, names, principal, teacher, enrolled } = await context(req);
      const offset = z.coerce
        .number()
        .int()
        .min(-60)
        .max(90)
        .parse(req.query.week || 0);
      const now = DT.utc(),
        from = now.plus({ weeks: offset }).startOf('week').minus({ days: 2 });
      const sessions = await Session.find({
        institution,
        starts: { $gte: from.toJSDate(), $lt: from.plus({ days: 11 }).toJSDate() },
      }).sort('starts');
      const lessons = [];
      for (const row of sessions) {
        const c = byId(plan.courses, row.course),
          g = byId(plan.groups, row.group);
        if (!c || !g) continue;
        const start = local(row.starts, g.zone),
          date = start.toISODate(),
          week = now.setZone(g.zone).plus({ weeks: offset }).startOf('week');
        if (start < week || start >= week.plus({ days: 7 })) continue;
        if (!principal && (teacher ? row.teacher !== uid : !enrolled(c, date))) continue;
        lessons.push({
          id: row.id,
          course: c.id,
          title: c.title,
          subject: c.subject,
          group: g.id,
          label: nameFor(g),
          teacher: row.teacher,
          instructor: names[row.teacher] || 'Unassigned',
          room: row.room,
          date,
          today: date === dateFor(g),
          day: start.toFormat('ccc dd LLL'),
          zone: g.zone,
          start: start.toFormat('HH:mm'),
          end: local(row.ends, g.zone).toFormat('HH:mm'),
          starts: row.starts,
          ends: row.ends,
          online: row.online,
          cancelled: !!row.cancelled,
          registered: !!row.registerAt,
        });
      }
      const courses = plan.courses.filter(
        (c) =>
          principal ||
          (teacher ? c.teacher === uid : enrolled(c, dateFor(byId(plan.groups, c.group)))),
      );
      const groups = plan.groups
        .filter(
          (g) =>
            principal ||
            teacher ||
            courses.some((c) => c.group === g.id) ||
            lessons.some((r) => r.group === g.id),
        )
        .map((g) => ({ ...g, label: nameFor(g) }));
      const students = principal
        ? await Membership.find({ institution, role: 'student', ...currentTerm() }).populate({
            path: 'user',
            model: CampusUser,
            select: 'name',
          })
        : [];
      const roster = principal
        ? await Roster.find({ institution, user: { $ne: null }, revoked: { $ne: true } }).select(
            'user studentId label grade',
          )
        : [];
      return {
        groups,
        courses: courses.map((c) => ({ ...c, instructor: names[c.teacher] || 'Unassigned' })),
        lessons,
        teachers: principal ? names : undefined,
        students: principal
          ? students
              .filter((s) => s.user)
              .map((s) => ({
                id: s.user.id,
                name: s.user.name,
                number: roster.find((r) => String(r.user) === s.user.id)?.studentId,
              }))
          : undefined,
        enrollments: principal ? plan.enrollments : undefined,
      };
    }),
  );
  router.post(
    path + '/join',
    run(async (req) => {
      const { institution, uid, plan, names, principal, teacher, enrolled } = await context(req);
      const row = await Session.findOne({
        _id: id.parse(req.body.session),
        institution,
        cancelled: { $ne: true },
      });
      guard(row && row.online && names[row.teacher] && !principal, 403, 'Live lesson unavailable.');
      const course = byId(plan.courses, row.course),
        g = byId(plan.groups, row.group);
      guard(
        teacher ? row.teacher === uid : enrolled(course, local(row.starts, g.zone).toISODate()),
        403,
        'Not assigned to this lesson.',
      );
      guard(
        Date.now() >= +row.starts - 600000 && Date.now() < +row.ends,
        409,
        'Join from ten minutes before class until it ends.',
      );
      const { LIVEKIT_URL: url, LIVEKIT_API_KEY: key, LIVEKIT_API_SECRET: secret } = process.env;
      guard(url && key && secret, 503, 'LiveKit is not configured.');
      const token = new AccessToken(key, secret, {
        identity: uid,
        name: req.actor.name,
        ttl: Math.min(600, Math.ceil((+row.ends - Date.now()) / 1000)),
      });
      token.addGrant({
        room: 'school-' + institution + '-' + row.id,
        roomJoin: true,
        canSubscribe: true,
        canPublish: teacher,
        canPublishData: true,
      });
      return { url, token: await token.toJwt(), host: teacher };
    }),
  );
  router.post(
    path,
    run((req) =>
      tx(async (session) => {
        const { institution, uid, school, plan, names, principal, teacher } = await context(
          req,
          session,
        );
        const b = req.body,
          action = b.action;
        guard(principal || teacher, 403, 'Staff only.');
        const admin = () => guard(principal, 403, 'Principal only.');
        const group = (k) => {
          const g = byId(plan.groups, k);
          guard(g, 404, 'Select a teaching group.');
          return g;
        };
        const course = (k) => {
          const c = byId(plan.courses, k);
          guard(c, 404, 'Select a course.');
          return c;
        };
        if (action === 'group') {
          admin();
          const g = groupSchema.parse(b);
          guard(
            g.grade && (g.kind === 'School' || (g.programme && g.department)),
            400,
            'Provide grade or programme and semester.',
          );
          guard(
            DT.now().setZone(g.zone).isValid &&
              g.from <= g.to &&
              DT.fromISO(g.to).diff(DT.fromISO(g.from), 'days').days <= 370,
            400,
            'Check time zone and term dates.',
          );
          guard(
            g.breaks.every(([a, b]) => a < b),
            400,
            'Break ends must follow starts.',
          );
          guard(
            !plan.groups.some(
              (x) =>
                nameFor(x).toLowerCase() === nameFor(g).toLowerCase() &&
                x.from <= g.to &&
                g.from <= x.to,
            ),
            409,
            'This group already exists in the term.',
          );
          plan.groups.push({ ...g, id: randomUUID() });
        } else if (action === 'course') {
          const g = group(b.group),
            instructor = principal ? text.parse(b.teacher) : uid;
          id.parse(instructor);
          guard(names[instructor], 403, 'Choose an active instructor.');
          const input = z
            .object({
              title: text,
              subject: text,
              description: z.string().trim().max(1200).optional(),
              elective: z.boolean(),
            })
            .parse(b);
          guard(
            !plan.courses.some(
              (c) => c.group === g.id && c.title.toLowerCase() === input.title.toLowerCase(),
            ),
            409,
            'Course title already in use for this group.',
          );
          plan.courses.push({
            ...input,
            id: randomUUID(),
            group: g.id,
            teacher: instructor,
            from: g.from,
            to: g.to,
          });
        } else if (action === 'enroll') {
          admin();
          const g = group(b.group),
            user = id.parse(b.user),
            from = day.parse(b.from),
            to = day.parse(b.to);
          guard(
            liveAt(g, from) && liveAt(g, to) && from <= to && from >= dateFor(g),
            400,
            'Use upcoming dates within this term.',
          );
          guard(
            await Membership.exists({ user, institution, role: 'student', ...currentTerm() }).session(
              session,
            ),
            403,
            'Select a current student.',
          );
          if (b.course)
            guard(
              course(b.course).group === g.id && course(b.course).elective,
              400,
              'Choose an elective for this group.',
            );
          for (const e of plan.enrollments) {
            if (
              e.user !== user ||
              (e.course || '') !== (b.course || '') ||
              e.to < from ||
              e.from > to
            )
              continue;
            guard(e.from < from, 409, 'This student already has an overlapping enrollment.');
            e.to = DT.fromISO(from).minus({ days: 1 }).toISODate();
          }
          plan.enrollments.push({ user, group: g.id, course: b.course || '', from, to });
          plan.markModified('enrollments');
        } else if (action === 'schedule' || action === 'preview') {
          const input = eventSchema.parse(b),
            c = course(input.course),
            g = group(c.group);
          guard(principal || c.teacher === uid, 403, 'Only your own course can be scheduled.');
          guard(names[c.teacher], 409, 'Assign an active teacher.');
          const until = input.weekly ? input.until || g.to : input.date;
          guard(
            liveAt(g, input.date) && until >= input.date && until <= g.to,
            400,
            'Choose dates within the term.',
          );
          const slot = {
            ...input,
            until,
            id: randomUUID(),
            institution,
            teacher: c.teacher,
            group: g.id,
          };
          const rows = occurrences(g, slot);
          guard(rows.length && rows[0].starts > new Date(), 400, 'Select upcoming working dates.');
          await verifySpace(rows, session, school, g);
          if (action === 'preview') return { dates: rows.map((r) => r.date) };
          guard(
            JSON.stringify(b.dates) === JSON.stringify(rows.map((r) => r.date)),
            409,
            'Preview the dates before publishing.',
          );
          plan.slots.push(slot);
          await writeSessions(rows, session);
        } else if (action === 'register') {
          guard(teacher, 403, 'Only the assigned instructor may confirm a register.');
          const row = await Session.findOneAndUpdate(
            {
              _id: id.parse(b.session),
              institution,
              teacher: uid,
              starts: { $lte: new Date() },
              cancelled: { $ne: true },
              registerAt: null,
            },
            { $set: { registerAt: new Date(), registerBy: uid } },
            { session },
          );
          guard(row, 409, 'This register cannot be confirmed.');
        } else if (action === 'move' || action === 'cancel') {
          const row = await Session.findOne({
            _id: id.parse(b.session),
            institution,
            cancelled: { $ne: true },
          }).session(session);
          guard(row && row.starts > new Date(), 409, 'Only upcoming periods can be changed.');
          guard(principal || row.teacher === uid, 403, 'Only your assigned periods can be changed.');
          if (action === 'cancel') row.cancelled = true;
          else {
            const g = group(row.group);
            if (b.teacher && b.teacher !== row.teacher) {
              admin();
              id.parse(b.teacher);
              guard(names[b.teacher], 400, 'Select an active teacher.');
              row.teacher = b.teacher;
            }
            Object.assign(
              row,
              times(g, day.parse(b.date), clock.parse(b.start), clock.parse(b.end)),
              { room: text.parse(b.room), moved: true },
            );
            guard(row.starts > new Date(), 400, 'Choose a future time.');
            await verifySpace([row], session, school, g, row._id);
          }
          await row.save({ session });
        } else guard(false, 400, 'Unknown action.');
        if (plan.isNew || plan.isModified()) await plan.save({ session });
        await audit(session, uid, 'academic.' + action, institution);
        return { ok: true };
      }),
    ),
  );
}
