import {DateTime} from 'luxon';
import {AcademicPlan,Session} from './campusModels.js';
import { z } from 'zod';
import { AccessRequest, CampusUser, Institution, Membership, Roster } from './campusModels.js';

export const grade = z
  .union([z.number(), z.string().regex(/^(?:[1-9]|1[0-2])$/)])
  .pipe(z.coerce.number().int().min(1).max(12));
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const period = z.strictObject({
  grade,
  day: z.coerce.number().int().min(1).max(7),
  subject: z.string().trim().min(1).max(80),
  start: time,
  end: time,
});

export function rosterGrade(row) {
  if (row?.grade) return row.grade;
  const match = row?.label
    ?.trim()
    .match(/^(?:(?:grade|class)\s*)?(1[0-2]|[1-9])(?:\s*[- ]?\s*[A-Z])?$/i);
  return match ? Number(match[1]) : null;
}

// Serialize assignment changes, reviews and timetable writes on the school document.
export async function lockSchool(institution, session, check) {
  const school = await Institution.findOneAndUpdate(
    { _id: institution, suspended: { $ne: true } },
    { $inc: { classVersion: 1 } },
    { session, new: true },
  ).select('+tutors +periods');
  check(school);
  // Schools registered before class management may have neither array yet.
  if (!school.tutors) school.tutors = [];
  if (!school.periods) school.periods = [];
  return school;
}

export const currentTerm = () => ({
  status: 'active',
  start: { $lte: new Date() },
  $or: [{ end: null }, { end: { $gt: new Date() } }],
});

export function classes(router, { run, check, tx, audit, principal, id }) {
  const base = '/institutions/:school/classes';
  if (process.env.NODE_ENV !== 'test') console.info('[LearnLive] Class teacher API registered');
  async function member(institution, user, session = null) {
    const record = await Membership.findOne({ institution, user, ...currentTerm() }).session(session);
    check(record, 403);
    return record.role;
  }
  router.get(
    base,
    run(async ({ actor, params }) => {
      const institution = id.parse(params.school);
      const role = await member(institution, actor.id);
      const school = await Institution.findOne({ _id: institution, suspended: { $ne: true } }).select(
        '+tutors +periods',
      );
      check(school, 404, 'This institution is unavailable or suspended.');
      const active = await Membership.find({ institution, ...currentTerm(), role: 'teacher' }).distinct(
        'user',
      );
      const teachers = await CampusUser.find({ _id: { $in: active }, status: 'active' }).select('name');
      const names = new Map(teachers.map((t) => [t.id, t.name]));
      const ownGrade =
        role === 'student'
          ? rosterGrade(await Roster.findOne({ institution, user: actor.id, revoked: { $ne: true } }))
          : null;
      const tutors = (school.tutors ?? []).filter(
        (t) =>
          names.has(String(t.teacher)) &&
          (role === 'principal' ||
            (role === 'teacher' ? t.teacher.equals(actor.id) : t.grade === ownGrade)),
      );
      const requests =
        role === 'teacher'
          ? await AccessRequest.find({
              institution,
              role: 'student',
              open: true,
              state: 'pending',
              grade: { $in: tutors.map((t) => t.grade) },
            })
              .populate({ path: 'user', model: CampusUser, select: 'name contact' })
              .sort('createdAt')
          : [];
      const periods = (school.periods ?? [])
        .filter(
          (p) =>
            names.has(String(p.teacher)) &&
            (role === 'principal' ||
              (role === 'teacher' ? p.teacher.equals(actor.id) : p.grade === ownGrade)),
        )
        .map((p) => ({ ...p.toObject(), name: names.get(String(p.teacher)) }))
        .sort((a, b) => a.day - b.day || a.start.localeCompare(b.start) || a.grade - b.grade);
      const unassigned = role === 'principal'
        ? await AccessRequest.distinct('grade', {
            institution, role: 'student', state: 'pending', open: true,
            grade: { $gte: 1, $lte: 12, $nin: tutors.map(t => t.grade) },
          })
        : undefined;
      return {
        unassigned,
        ownGrade,
        tutors: tutors.map((t) => ({ ...t.toObject(), name: names.get(String(t.teacher)) })),
        requests,
        periods,
        teachers: role === 'principal' ? teachers : undefined,
      };
    }),
  );

  router.post(
    base + '/assign',
    run(async ({ actor, params, body }) => {
      const institution = id.parse(params.school);
      const input = z.strictObject({ grade, teacher: id.nullable() }).parse(body);
      await tx(async (session) => {
        await principal(actor, institution, session);
        const school = await lockSchool(institution, session, check);
        if (input.teacher) {
          check((await member(institution, input.teacher, session)) === 'teacher', 403);
          check(await CampusUser.exists({ _id: input.teacher, status: 'active' }).session(session));
        }
        school.tutors = school.tutors.filter((t) => t.grade !== input.grade);
        if (input.teacher) school.tutors.push(input);
        await school.save({ session });
        await audit(session, actor.id, 'class.assigned.' + input.grade, institution, input.teacher);
      });
    }),
  );

  router.post(
    base + '/period',
    run(async ({ actor, params, body }) => {
      const institution = id.parse(params.school);
      const input = z.union([period, z.strictObject({ remove: id })]).parse(body);
      await tx(async (session) => {
        const school = await lockSchool(institution, session, check);
        check((await member(institution, actor.id, session)) === 'teacher', 403);
        if (input.remove) {
          const row = school.periods.id(input.remove);
          check(row?.teacher.equals(actor.id), 403);
          school.periods.pull(input.remove);
        } else {
          check(input.start < input.end, 400, 'Choose an end time after the start time.');
          check(
            !school.periods.some(
              (p) =>
                p.day === input.day &&
                p.start < input.end &&
                input.start < p.end &&
                (p.grade === input.grade || p.teacher.equals(actor.id)),
            ),
            409,
            'The class or instructor already has a lesson at this time.',
          );
          const plan = await AcademicPlan.findOne({institution}).session(session);
          if (plan) {
            const groups = new Map(plan.groups.map(g=>[g.id,g]));
            const scope = plan.groups.filter(g=>g.kind==='School' && g.grade===input.grade).map(g=>g.id);
            const bookings = await Session.find({institution,ends:{$gt:new Date()},cancelled:{$ne:true},
              $or:[{group:{$in:scope}},{teacher:actor.id}]}).session(session);
            for(const booking of bookings){
              const zone=groups.get(booking.group)?.zone || 'Asia/Kolkata';
              const start=DateTime.fromJSDate(booking.starts,{zone});
              const end=DateTime.fromJSDate(booking.ends,{zone});
              check(start.weekday!==input.day || input.end<=start.toFormat('HH:mm') || input.start>=end.toFormat('HH:mm'),
                409,'A dated lesson already uses this time.');
            }
          }
          school.periods.push({ ...input, teacher: actor.id });
        }
        await school.save({ session });
        await audit(session, actor.id, input.remove ? 'period.removed' : 'period.added', institution);
      });
    }),
  );
}
