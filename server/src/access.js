import { syncRoles } from './roleSync.js';
import { classes, currentTerm, grade, lockSchool, rosterGrade } from './classes.js';
import { z } from 'zod';
import { parse } from 'csv-parse/sync';
import { readSheet } from 'read-excel-file/node';
import QRCode from 'qrcode';
import { User } from './models.js';
import {
  CampusUser,
  AccessRequest,
  Institution,
  Membership,
  Invitation,
  Roster,
} from './campusModels.js';
const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const text = z.string().trim().min(1).max(160);
const studentId = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_-]{2,32}$/);
const importRow = z.strictObject({ studentId, name: text, label: text, email });
const headers = ['studentId', 'name', 'label', 'email'];
const form = z.discriminatedUnion('role', [
  z.strictObject({ code: studentId, role: z.literal('student'), studentId, grade }),
  z.strictObject({
    code: studentId,
    role: z.literal('teacher'),
    grade,
    employeeId: text,
    department: text,
    qualification: text,
    subjects: text,
    experience: text,
    workEmail: email,
  }),
]);

export function access(
  router,
  { run, limit, check, tx, audit, deliver, send, proof, principal, id, sessionToken },
) {
  async function notify(to, message) {
    try {
      await deliver(to, message);
      return true;
    } catch {
      return false;
    }
  }
  const teacherAction = (r) => 'teacher-' + r.id;
  async function grant(session, actor, institution, role) {
    const prior = await Membership.findOne({ institution, user: actor.id }).session(session);
    check(
      !prior || prior.status !== 'active' || (prior.role === 'student' && role !== 'student'),
      409,
      'Already a member',
    );
    const update = { role, status: 'active', start: new Date(), end: null };
    await Membership.updateOne(
      { institution, user: actor.id },
      { $set: update },
      { upsert: true, session },
    );
    await AccessRequest.updateMany(
      { institution, user: actor.id, open: true },
      { $set: { open: false, state: 'granted' } },
      { session },
    );
    await syncRoles(actor.id,session);
    await audit(session, actor.id, 'joined', institution);
    if (prior?.status === 'active') {
      await CampusUser.updateOne({ _id: actor.id }, { $inc: { tokenVersion: 1 } }, { session });
      return true;
    }
    return false;
  }
  async function activeSchool(institution, session) {
    const school = await Institution.findOne({ _id: institution, suspended: { $ne: true } }).session(
      session,
    );
    check(school);
    return school;
  }
  async function updatedToken(actor) {
    const fresh = await CampusUser.findById(actor.id).select('+tokenVersion');
    const user = fresh.unified ? await User.findById(fresh.legacyUser).select('+tokenVersion') : null;
    return sessionToken(fresh, user);
  }
  router.get(
    '/access/mine',
    run(async ({ actor }) => {
      check(!actor.owner, 403);
      const requests = await AccessRequest.find({ user: actor.id })
        .sort('-updatedAt')
        .limit(100)
        .select('institution role grade state reason updatedAt');
      const inviteFilter = {
        login: actor.login,
        state: 'pending',
        expires: { $gt: new Date() },
        $or: [{ recipient: null }, ...(actor.legacyUser ? [{ recipient: actor.legacyUser }] : [])],
      };
      const pendingInvitation = !actor.verifiedAt && !!(await Invitation.exists(inviteFilter));
      const invites = actor.verifiedAt ? await Invitation.find(inviteFilter).select('institution role expires') : [];
      const schools = await Institution.find({
        _id: { $in: [...requests, ...invites].map((r) => r.institution) },
        suspended: { $ne: true },
      }).select('name code');
      const hydrate = (rows) =>
        rows.flatMap((r) => {
          const school = schools.find((s) => s._id.equals(r.institution));
          return school ? [{ ...r.toObject(), school: school.name, code: school.code }] : [];
        });
      return { login: actor.login, verified: !!actor.verifiedAt, pendingInvitation, requests: hydrate(requests), invites: hydrate(invites) };
    }),
  );
  router.post('/access/verify-email', limit(), run(async ({actor,body}) => {
    check(actor.unified && !actor.owner && !actor.verifiedAt, 403);
    const action = 'email-' + actor.id;
    if (!body.otp) {
      const delivery=await send(actor.login, action, 'Verify institution email');
      return {sent:true,delivery};
    }
    const consume = await proof(actor.login, action, body.otp);
    await tx(async session => {
      await consume(session);
      await CampusUser.updateOne({_id:actor.id}, {verifiedAt:new Date()}, {session});
      await audit(session,actor.id,'identity.verified');
    });
    return {verified:true};
  }));
  router.post(
    '/access/join',
    limit(),
    run(async ({ actor, body }) => {
      check(!actor.owner && (actor.unified || actor.verifiedAt), 403);
      const input = form.parse(body);
      if (input.role === 'teacher')
        check(email.safeParse(actor.login).success, 400, 'Use a verified email account.');
      return tx(async (session) => {
        const school = await Institution.findOne({
          code: input.code,
          suspended: { $ne: true },
          activatedAt: { $ne: null },
        }).session(session);
        check(school, 404, 'Check the institution code or contact the principal.');
        const institution = school.id,
          user = actor.id;
        const current = await Membership.findOne({ institution, user }).session(session);
        check(
          !current ||
            current.status !== 'active' ||
            (current.role === 'student' && input.role === 'teacher'),
          409,
          'Already a member',
        );
        // Older pending applications have no class. Allow a single replacement.
        if (input.role === 'student') {
          await AccessRequest.updateOne({ institution, user, open: true, role: 'student', grade: null },
            { $set: { open: false, state: 'superseded' } }, { session });
        }
        check(!(await AccessRequest.exists({ institution, user, open: true }).session(session)),
          409, 'You already have an open request.');
        const [row] = await AccessRequest.create(
          [{ ...input, institution, user, open: true, state: 'pending' }],
          { session },
        );
        await audit(session, user, 'requested', institution, row.id);
        return { state: 'pending', institution };
      });
    }),
  );
  router.post(
    '/access/requests/:request/verify',
    limit(),
    run(async ({ actor, params, body }) => {
      const filter = {
        _id: id.parse(params.request),
        user: actor.id,
        state: 'otp',
        open: true,
        role: 'teacher',
      };
      const row = await AccessRequest.findOne(filter);
      check(row);
      await activeSchool(row.institution, null);
      if (!body.otp) {
        const delivery=await send(actor.login, teacherAction(row), 'Instructor approval');
        return { sent: true, delivery };
      }
      const consume = await proof(actor.login, teacherAction(row), body.otp);
      const changed = await tx(async (session) => {
        await consume(session);
        check(
          await AccessRequest.findOneAndUpdate(filter, { state: 'granted', open: false }, { session }),
        );
        await activeSchool(row.institution, session);
        await CampusUser.updateOne({_id:actor.id}, {verifiedAt:new Date()}, {session});
        return grant(session, actor, row.institution, 'teacher');
      });
      return { institution: row.institution, token: changed ? await updatedToken(actor) : undefined };
    }),
  );
  router.post(
    '/access/invitations/:invitation',
    limit(),
    run(async ({ actor, params, body }) => {
      check(!actor.owner, 403);
      check(actor.verifiedAt, 403, 'Verify your email to manage invitations.');
      const { action, otp } = z
        .strictObject({ action: z.enum(['code', 'accept', 'decline']), otp: z.string().optional() })
        .parse(body);
      const filter = {
        _id: id.parse(params.invitation),
        login: actor.login,
        state: 'pending',
        expires: { $gt: new Date() },
      };
      const invite = await Invitation.findOne(filter);
      check(invite && (!invite.recipient || invite.recipient.equals(actor.legacyUser)));
      const institution = invite.institution,
        school = await activeSchool(institution, null);
      const purpose = 'invite-' + invite.id;
      const target = invite.role === 'principal' ? actor.login : actor.contact;
      if (invite.role === 'principal') {
        check(target === invite.contact && email.safeParse(target).success, 403, 'Sign in with the invited email address.');
      }
      if (action === 'code') {
        const delivery=await send(target, purpose, invite.role === 'principal' ? 'Principal invitation • ' + school.name : school.name + ' • ' + invite.role);
        return { sent: true, delivery };
      }
      const consume = action === 'accept' ? await proof(target, purpose, otp) : null;
      const changed = await tx(async (session) => {
        check(
          await Invitation.findOneAndUpdate(
            filter,
            { state: consume ? 'accepted' : 'declined' },
            { session },
          ),
        );
        if (!consume) {
          await audit(session, actor.id, 'declined', institution, invite.id);
          return false;
        }
        await consume(session);
        await activeSchool(institution, session);
        if (invite.roster)
          check(
            await Roster.findOneAndUpdate(
              { _id: invite.roster, institution, user: null },
              { user: actor.id, email: actor.login, revoked: false },
              { session },
            ),
          );
        if (invite.role === 'principal') {
          if (invite.replaces) {
            const old = await Membership.findOneAndUpdate(
              { _id: invite.replaces, institution, role: 'principal', status: 'active' },
              { status: 'revoked', end: new Date() },
              { session },
            );
            check(old, 409, 'The previous principal has changed.');
            await CampusUser.updateOne({ _id: old.user }, { $inc: { tokenVersion: 1 } }, { session });
            await syncRoles(old.user,session);
            await audit(session, actor.id, 'principal.replaced', institution, old.id);
          }
          await Institution.updateOne(
            { _id: institution },
            { $set: { activatedAt: school.activatedAt || new Date(), supportUntil: null } },
            { session },
          );
        }
        return grant(session, actor, institution, invite.role);
      });
      return { institution, token: changed ? await updatedToken(actor) : undefined };
    }),
  );
  classes(router, { run, check, tx, audit, principal, id });
  const base = '/institutions/:school';
  router.get(
    base + '/admissions',
    run(async ({ actor, params }) => {
      const institution = id.parse(params.school);
      await principal(actor, institution, null);
      const requests = await AccessRequest.find({ institution, open: true, role: 'teacher' })
        .populate({ path: 'user', model: CampusUser, select: 'name contact' })
        .sort('createdAt');
      const school = await Institution.findById(institution);
      const qr = await QRCode.toDataURL(school.code, { width: 180, margin: 2 });
      const available = await Roster.countDocuments({
        institution,
        user: null,
        revoked: { $ne: true },
        email: { $exists: true },
      });
      return { requests, qr, available };
    }),
  );
  router.post(
    base + '/review',
    run(async ({ actor, params, body }) => {
      const institution = id.parse(params.school);
      const { request, decision, reason, label } = z
        .strictObject({
          request: id,
          decision: z.enum(['approve', 'reject', 'correct', 'cancel']),
          reason: text.optional(),
          label: text.optional(),
        })
        .parse(body);
      const { applicant, row, school } = await tx(async (session) => {
        const school = await lockSchool(institution, session, check);
        const row = await AccessRequest.findOne({
          _id: request,
          institution,
          open: true,
          state: decision === 'cancel' ? 'otp' : 'pending',
        }).session(session);
        check(row);
        if (row.role === 'teacher') await principal(actor, institution, session);
        else {
          check(school.tutors.some(t => t.grade === row.grade && t.teacher.equals(actor.id)) &&
            await Membership.exists({ institution, user: actor.id, role: 'teacher', ...currentTerm() }).session(session),
            403, 'Only the assigned class teacher can review this request.');
        }
        const applicant = await CampusUser.findOne({ _id: row.user, status: 'active' }).session(session);
        check(applicant);
        row.decisionBy = actor.id;
        row.open = false;
        if (decision !== 'approve') {
          row.reason = text.parse(reason);
          row.state = decision === 'correct' ? 'changes requested' : 'rejected';
        } else if (row.role === 'teacher') {
          row.state = 'otp';
          row.open = true;
        } else {
          const existing = await Roster.findOne({ institution, studentId: row.studentId }).session(
            session,
          );
          check(
            (!rosterGrade(existing) || rosterGrade(existing) === row.grade) && !existing?.user && (!existing?.email || existing.email === applicant.login),
            409,
            'Student ID already assigned or reserved for another email or class.',
          );
          check(
            !(await Invitation.exists({
              institution,
              roster: existing?._id || null,
              role: 'student',
              state: 'pending',
              expires: { $gt: new Date() },
            }).session(session)),
            409,
            'Resolve the pending invitation first.',
          );
          await Roster.updateOne(
            { institution, studentId: row.studentId },
            {
              $set: {
                user: applicant.id,
                label: existing?.label || 'Class ' + row.grade,
                grade: row.grade,
                email: applicant.login,
                revoked: false,
                name: applicant.name,
              },
            },
            { upsert: true, session },
          );
          row.state = 'granted';
        }
        await row.save({ session });
        if (row.state === 'granted') await grant(session, applicant, institution, 'student');
        await audit(session, actor.id, 'request.' + row.state, institution, row.id);
        return { applicant, row, school };
      });
      if (row.state === 'otp') {
        try {
          const delivery=await send(applicant.login, teacherAction(row), 'Instructor approval at ' + school.name);
          return { delivered: true, delivery };
        } catch {
          return { delivered: false };
        }
      }
      return {
        delivered: await notify(
          applicant.contact,
          school.name + ' • ' + row.state + ' ' + (row.reason || ''),
        ),
      };
    }),
  );
  router.post(
    base + '/import',
    limit(),
    run(async ({ params, actor, body }) => {
      const institution = id.parse(params.school);
      await principal(actor, institution, null);
      const { file, xlsx, commit } = z
        .strictObject({ file: z.string().min(1).max(800000), xlsx: z.boolean(), commit: z.boolean() })
        .parse(body);
      let rows;
      try {
        rows = xlsx
          ? await readSheet(Buffer.from(file, 'base64'), 1)
          : parse(file, { bom: true, skip_empty_lines: true, trim: true });
      } catch {
        check(false, 400, 'Invalid spreadsheet or CSV. Check the column count.');
      }
      check(
        rows.length > 1 && rows.length <= 1001 && rows.shift().join(',') === headers.join(','),
        400,
        'Use studentId,name,label,email and 1–1000 rows.',
      );
      const errors = [],
        seen = new Set(),
        valid = [];
      rows.forEach((row, i) => {
        const parsed = importRow.safeParse(
          Object.fromEntries(headers.map((h, j) => [h, String(row[j] ?? '')])),
        );
        if (!parsed.success || row.length !== 4 || seen.has(parsed.data?.studentId))
          errors.push('Row ' + (i + 2) + ' • invalid or repeated ID, name, label or email');
        else {
          seen.add(parsed.data.studentId);
          valid.push({ ...parsed.data, institution, line: i + 2 });
        }
      });
      const existing = await Roster.find({ institution, studentId: { $in: [...seen] } }).select(
        'studentId',
      );
      const used = new Set(existing.map((r) => r.studentId));
      for (const r of valid)
        if (used.has(r.studentId)) errors.push('Row ' + r.line + ' • ID already on roster');
      if (commit && !errors.length)
        await tx(async (session) => {
          await principal(actor, institution, session);
          await Roster.insertMany(valid, { session });
          await audit(session, actor.id, 'roster.imported', institution);
        });
      return {
        errors,
        count: valid.length,
        preview: valid.slice(0, 10),
        committed: commit && !errors.length,
      };
    }),
  );
}
