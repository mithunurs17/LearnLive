import { syncRoles } from './roleSync.js';
import nodemailer from 'nodemailer';
import { academics } from './academics.js';
import { identity } from './identity.js';
import { access } from './access.js';
import { User } from './models.js';
import { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import m from 'mongoose';
import { createHmac, randomInt, randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { auth } from './middleware.js';
import {
  CampusUser,
  Membership,
  Institution,
  Invitation,
  Challenge,
  Audit,
  Roster,
  models,
} from './campusModels.js';

const router = Router();
export default router;
export const outbox = [];
const issuer = 'learnlive-institutions',
  audience = 'campus';
const id = z.string().regex(/^[a-f0-9]{24}$/);
const name = z.string().trim().min(2).max(80);
const contact = z
  .string()
  .trim()
  .toLowerCase()
  .max(254)
  .refine((v) => /^\+[1-9]\d{7,14}$/.test(v) || z.email().safeParse(v).success);
const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9_-]{2,32}$/);
const login = z.union([
  contact,
  z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9_-]{2,32}\/[A-Z0-9_-]{2,32}$/),
]);
const password = z
  .string()
  .min(12)
  .refine((v) => Buffer.byteLength(v) <= 72);
const limit = () =>
  rateLimit({ windowMs: 900000, limit: 35, standardHeaders: true, legacyHeaders: false });
const tx = (fn) => m.connection.transaction(fn);
const audit = (session, actor, action, institution, target) =>
  Audit.create([{ actor, action, institution, target }], { session });
const digest = (key, value) =>
  createHmac('sha256', process.env.JWT_SECRET)
    .update(key + ':' + value)
    .digest('hex');
function check(ok, status = 404, message = 'Unavailable') {
  if (!ok) throw Object.assign(Error(message), { http: status });
}
const run = (fn) => async (req, res, next) => {
  try {
    const result = await fn(req);
    if (!res.headersSent) res.json(result ?? { ok: true });
  } catch (e) {
    next(e);
  }
};
const mode=(process.env.CAMPUS_DELIVERY||'').trim().toLowerCase();
const host=process.env.SMTP_HOST?.trim();
const port=Number(process.env.SMTP_PORT||587);
const sender=process.env.SMTP_FROM?.trim()||process.env.SMTP_USER?.trim();
const safeCode=value=>String(value||'').replace(/[^A-Za-z0-9_-]/g,'').slice(0,20);
if(process.env.NODE_ENV==='development'){
  console.info('[LearnLive mail]',{mode:mode||'auto',host,port,hasUser:!!process.env.SMTP_USER,hasPassword:!!process.env.SMTP_PASS});
}
async function deliver(to, message) {
  if (process.env.NODE_ENV === 'test' && mode === 'test') {
    outbox.push({ to, message });
    return;
  }
  if (process.env.NODE_ENV === 'development' && mode === 'file') {
    await writeFile(
      join(tmpdir(), 'learnlive-' + randomUUID() + '.json'),
      JSON.stringify({ to, message }),
      { mode: 0o600, flag: 'wx' },
    );
    console.info('[LearnLive mail] Local file mode. No email sent.');
    return 'file';
  }
  if (!to.startsWith('+') && (host || mode==='smtp')) {
    check(host && sender && process.env.SMTP_USER && process.env.SMTP_PASS &&
      Number.isInteger(port) && port>0 && port<=65535,503,'SMTP settings are incomplete. Check server/.env and restart the API.');
    const user=process.env.SMTP_USER.trim();
    const transport=nodemailer.createTransport({
      host,port,secure:port===465,requireTLS:true,
      auth:{user,pass:host.toLowerCase()==='smtp.gmail.com' ? process.env.SMTP_PASS.replace(/\s/g,'') : process.env.SMTP_PASS},
      connectionTimeout:8000,greetingTimeout:8000,socketTimeout:12000,
    });
    try {
      const result=await transport.sendMail({
        from:sender,to,
        subject: message.startsWith('LearnLive • Principal invitation • ') ? 'LearnLive principal invitation code' :
          /• code [0-9]{6}/.test(message) ? 'LearnLive verification code' : 'LearnLive account update',
        text:message,
      });
      if(!result.accepted?.length || result.rejected?.length)throw Object.assign(Error(),{code:'ERECIPIENT'});
      console.info('[LearnLive mail] SMTP accepted', {messageId:result.messageId});
      return 'smtp';
    } catch(e) {
      // Raw SMTP responses can include private addresses or message bodies.
      const code=safeCode(e.code)||'SMTP';
      const status=Number(e.responseCode)||undefined;
      console.warn('[LearnLive mail] Send failed',{code,status,command:safeCode(e.command)});
      const explanation=code==='EAUTH'?'SMTP authentication failed. Check the running API credentials.':
        ['EENVELOPE','ERECIPIENT'].includes(code)?'The mail server rejected the sender or recipient.':
        code==='ETIMEDOUT'?'SMTP connection timed out.':'SMTP delivery failed. Check the API terminal.';
      check(false,503,explanation+' ('+code+(status?' '+status:'')+')');
    }
  }
  const url = process.env.CAMPUS_DELIVERY_URL;
  check(url?.startsWith('https://') && process.env.CAMPUS_DELIVERY_KEY, 503, 'Delivery unavailable');
  try {
    const response = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: 'Bearer ' + process.env.CAMPUS_DELIVERY_KEY,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ channel: to.startsWith('+') ? 'sms' : 'email', to, message }),
    });
    check(response.ok, 503);
    return 'relay';
  } catch {
    check(false, 503, 'Could not deliver. Retry later.');
  }
}
export async function verifyIndexes() {
  for (const Model of models) {
    const diff = await Model.diffIndexes();
    if (diff.toCreate.length) throw Error('Run campusOperator.js apply before enabling institutions');
  }
}
router.use(['/auth', '/access', '/platform', '/institutions'], (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

function sessionToken(user, linked) {
  return jwt.sign(
    { sub: user.id, ver: user.tokenVersion, publicVersion: linked?.tokenVersion },
    process.env.JWT_SECRET,
    {
      issuer,
      audience,
      expiresIn: '4h',
      jwtid: randomUUID(),
    },
  );
}
router.post(
  '/platform/login',
  rateLimit({ windowMs: 900000, limit: 10 }),
  run(async ({ body }) => {
    const input = z.strictObject({ login: contact, password: z.string().min(1).max(72) }).parse(body);
    const owner = await CampusUser.findOne({ login: input.login, owner: true, status: 'active' }).select(
      '+passwordHash +tokenVersion',
    );
    const matches = await bcrypt.compare(input.password, owner?.passwordHash || dummyHash);
    check(
      owner && matches && Buffer.byteLength(input.password) <= 72,
      401,
      'Invalid super admin email or password',
    );
    await audit(null, owner.id, 'owner.login');
    return { token: sessionToken(owner) };
  }),
);
const dummyHash = await bcrypt.hash(randomUUID(), 12);
router.get(
  '/institutions/inbox',
  auth,
  run(async ({ user }) => {
    check(user.role === 'student', 403);
    const profile = await CampusUser.findOne({legacyUser:user.id, unified:true});
    if (profile && !profile.verifiedAt) return [];
    const rows = await Invitation.find({
      recipient: user.id,
      login: user.email,
      state: 'pending',
      role: 'principal',
      expires: { $gt: new Date() },
    }).select('institution expires login');
    const schools = await Institution.find({
      _id: { $in: rows.map((r) => r.institution) },
      suspended: { $ne: true },
    }).select('name code');
    return rows.flatMap((r) => {
      const school = schools.find((s) => s._id.equals(r.institution));
      return school
        ? [
            {
              invite: r.id,
              institution: school.id,
              login: r.login,
              school: school.name,
              code: school.code,
              expires: r.expires,
            },
          ]
        : [];
    });
  }),
);
router.post(
  '/institutions/code',
  limit(),
  run(async (req) => {
    const input = z
      .strictObject({
        action: z.enum(['accept', 'recover']),
        login: login.optional(),
        invite: id.optional(),
      })
      .parse(req.body);
    const { action } = input;
    const invite =
      action === 'accept'
        ? await Invitation.findOne({
            _id: id.parse(input.invite),
            state: 'pending',
            expires: { $gt: new Date() },
          })
        : null;
    if (action === 'accept') check(invite, 400, 'Invalid or expired invitation');
    check(!invite?.replaces, 400, 'Use the invitation in your workspace.');
    const key = invite?.login || login.parse(input.login);
    const user = await CampusUser.findOne({ login: key }).select('+tokenVersion');
    check(!user?.unified, 400, 'Use your common login to manage invitations.');
    const ack = { sent: true };
    if ((!invite && !user) || (user && (user.status !== 'active' || user.owner))) return ack;
    const target = invite?.contact || user.contact;
    check(!user || user.contact === target, 409, 'Contact mismatch. Ask your administrator.');
    const otp = String(randomInt(100000, 1000000));
    const now = Date.now();
    try {
      await Challenge.findOneAndUpdate(
        { login: key, action, updatedAt: { $lt: new Date(now - 60000) } },
        {
          $set: {
            digest: digest(key, otp),
            expires: new Date(now + 300000),
            attempts: 0,
            version: user?.tokenVersion ?? -1,
            invite: invite?._id || null,
          },
        },
        { upsert: true },
      );
    } catch (e) {
      if (e.code === 11000) check(false, 429, 'Wait one minute before requesting another code.');
      throw e;
    }
    await deliver(
      target,
      'LearnLive ' +
        action +
        ' for ' +
        key +
        ' • code ' +
        otp +
        ' • expires in 5 minutes. Do not share.',
    );
    return ack;
  }),
);
router.post(
  '/institutions/verify',
  limit(),
  (req, res, next) =>
    req.body?.action === 'accept' && req.get('Authorization') ? auth(req, res, next) : next(),
  run(async (req) => {
    const {
      action,
      login: key,
      invite,
      otp,
      password: pw,
    } = z
      .strictObject({
        action: z.enum(['accept', 'recover']),
        login,
        invite: id.optional(),
        otp: z.string().regex(/^\d{6}$/),
        password,
      })
      .parse(req.body);
    const invalid = 'Check your login, password and code.';
    const ch = await Challenge.findOneAndUpdate(
      {
        login: key,
        action,
        invite: action === 'accept' ? id.parse(invite) : null,
        expires: { $gt: new Date() },
        attempts: { $lt: 5 },
      },
      { $inc: { attempts: 1 } },
    );
    check(ch && ch.digest === digest(key, otp), 400, invalid);
    const current = await CampusUser.findOne({ login: key }).select('+passwordHash +tokenVersion');
    check(
      !current?.owner &&
        !current?.unified &&
        (current?.tokenVersion ?? -1) === ch.version &&
        (!current || current.status === 'active'),
      400,
      invalid,
    );
    if (current && action !== 'recover')
      check(await bcrypt.compare(pw, current.passwordHash), 400, invalid);
    const hash = !current || action === 'recover' ? await bcrypt.hash(pw, 12) : null;
    const user = await tx(async (session) => {
      check(
        await Challenge.findOneAndDelete(
          { _id: ch.id, digest: ch.digest, expires: { $gt: new Date() } },
          { session },
        ),
        400,
        invalid,
      );
      let u = await CampusUser.findOne({ login: key, status: 'active', tokenVersion: ch.version })
        .select('+tokenVersion')
        .session(session);
      check(!current || u, 400, invalid);
      if (action === 'accept') {
        const invitation = await Invitation.findOneAndUpdate(
          { _id: invite, login: key, state: 'pending', expires: { $gt: new Date() } },
          { state: 'accepted' },
          { session },
        );
        check(
          invitation && !invitation.replaces && !u?.owner && (!u || u.contact === invitation.contact),
          400,
          'Invitation unavailable',
        );
        const { institution, role, roster } = invitation;
        if (invitation.recipient) {
          check(
            req.user?.role === 'student' &&
              invitation.recipient.equals(req.user.id) &&
              req.user.email === key,
            403,
            'Sign in to the invited student account first',
          );
          check(
            !u?.legacyUser || u.legacyUser.equals(req.user.id),
            409,
            'This workspace is linked to another account',
          );
        }
        const school = await Institution.findOne({ _id: institution, suspended: { $ne: true } }).session(
          session,
        );
        check(school);
        if (!u)
          [u] = await CampusUser.create(
            [{ login: key, name: invitation.name, contact: invitation.contact, passwordHash: hash }],
            { session },
          );
        if (invitation.recipient) u.legacyUser = invitation.recipient;
        const prior = await Membership.findOne({ institution, user: u.id, status: 'active' }).session(
          session,
        );
        check(!prior || (prior.role === 'student' && role === 'principal'), 409, 'Already joined');
        if (prior) {
          u.tokenVersion++;
          await audit(session, u.id, 'student.promoted', institution, prior.id);
        }
        await Membership.updateOne(
          { institution, user: u.id },
          { $set: { role, status: 'active', start: new Date(), end: null } },
          { upsert: true, session },
        );
        if (roster)
          check(
            await Roster.findOneAndUpdate(
              { _id: roster, institution, user: null },
              { user: u.id },
              { session },
            ),
          );
        if (role === 'principal' && !school.activatedAt) {
          school.activatedAt = new Date();
          await school.save({ session });
        }
        await audit(session, u.id, 'joined', institution, invitation.id);
      }
      check(u, 400, invalid);
      if (action === 'recover') {
        check(!u.owner, 403);
        u.passwordHash = hash;
        u.tokenVersion++;
        await audit(session, u.id, 'recovered');
      }
      u.verifiedAt = new Date();
      await u.save({ session });
      await syncRoles(u.id,session);
      return u;
    });
    return { token: sessionToken(user) };
  }),
);
async function identify(req, res, next) {
  try {
    const claims = jwt.verify(
      (req.get('Authorization') || '').replace(/^Bearer /, ''),
      process.env.JWT_SECRET,
      { issuer, audience },
    );
    req.actor = await CampusUser.findOne({
      _id: claims.sub,
      status: 'active',
      tokenVersion: claims.ver,
      $or: [{ verifiedAt: { $ne: null } }, { owner: true }, { unified: true }],
    });
    check(req.actor, 401);
    if (req.actor.unified)
      check(
        Number.isInteger(claims.publicVersion) &&
          (await User.exists({
            _id: req.actor.legacyUser,
            status: 'active',
            tokenVersion: claims.publicVersion,
          })),
        401,
      );

    next();
  } catch (e) {
    if (e instanceof jwt.JsonWebTokenError) return res.status(401).json({ error: 'Sign in again' });
    next(e);
  }
}
const services = { run, limit, check, tx, audit, deliver, digest, sessionToken, login, principal, id };
const verification = identity(router, services);
router.use(['/platform', '/institutions', '/access'], identify);
access(router, { ...services, ...verification });
academics(router,services);
const active = (user) => ({
  user,
  status: 'active',
  start: { $lte: new Date() },
  $or: [{ end: null }, { end: { $gt: new Date() } }],
});
router.get(
  '/institutions',
  run(async ({ actor }) => {
    const memberships = await Membership.find(active(actor.id));
    const schools = await Institution.find({
      _id: { $in: memberships.map((x) => x.institution) },
      suspended: { $ne: true },
    }).select('name code kind');
    return {
      name: actor.name,
      owner: !!actor.owner,
      linked: !!actor.legacyUser,
      schools: schools.map((s) => ({
        ...s.toObject(),
        role: memberships.find((x) => x.institution.equals(s._id)).role,
      })),
    };
  }),
);
router.post(
  '/institutions/logout',
  run(async ({ actor }) => {
    await CampusUser.updateOne({ _id: actor.id }, { $inc: { tokenVersion: 1 } });
  }),
);
router.post(
  '/institutions/link',
  (req, res, next) => {
    req.headers.authorization = 'Bearer ' + (req.get('X-Public-Session') || '');
    auth(req, res, next);
  },
  run(async ({ actor, user }) => {
    check(
      !actor.owner && actor.contact === user.email && actor.login === user.email,
      403,
      'Use matching verified email accounts',
    );
    await tx(async (session) => {
      check(
        await CampusUser.findOneAndUpdate(
          { _id: actor.id, legacyUser: null },
          { legacyUser: user.id },
          { session },
        ),
        409,
      );
      await syncRoles(actor.id,session);
      await audit(session, actor.id, 'linked', null, user.id);
    });
  }),
);
router.use('/platform', (req, res, next) =>
  req.actor.owner ? next() : res.status(403).json({ error: 'Owner only' }),
);
router.get(
  '/platform',
  run(async () => {
    const schools = await Institution.find().sort('-createdAt');
    const pending = await Invitation.find({ state: 'pending', role: 'principal' }).select(
      'institution name expires',
    );
    const principals = await Membership.find({ role: 'principal', status: 'active' })
      .select('institution user')
      .populate({ path: 'user', model: CampusUser, select: 'name' });
    return { database: m.connection.readyState === 1, schools, pending, principals };
  }),
);
router.post(
  '/platform',
  run(async ({ body, actor }) => {
    const fields = z
      .strictObject({
        name,
        location: z.string().trim().max(160).optional(),
        year: z.string().trim().max(40).optional(),
        phone: z.string().trim().max(30).optional(),
        kind: z.enum([
          'School',
          'PU College',
          'Degree College',
          'Engineering College',
          'Coaching Institute',
        ]),
      })
      .parse(body);
    fields.code =
      fields.name
        .split(/\s+/)
        .map((w) => w[0])
        .join('')
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 5) || 'LL';
    fields.code += '-' + randomUUID().slice(0, 8).toUpperCase();
    return tx(async (session) => {
      const [school] = await Institution.create([fields], { session });
      await audit(session, actor.id, 'created', school.id);
      return school;
    });
  }),
);
router.post(
  '/platform/:school/status',
  run(async ({ params, actor, body }) => {
    const { suspended } = z.strictObject({ suspended: z.boolean() }).parse(body);
    await tx(async (session) => {
      const school = await Institution.findByIdAndUpdate(
        id.parse(params.school),
        { suspended, supportUntil: null },
        { session },
      );
      check(school);
      for (const uid of await Membership.distinct('user',{institution:school.id,status:'active'}).session(session)) await syncRoles(uid,session);
      await audit(session, actor.id, suspended ? 'suspended' : 'restored', school.id);
    });
  }),
);
router.get(
  '/platform/:school/support',
  run(async ({ params, actor }) =>
    tx(async (session) => {
      const institution = id.parse(params.school);
      check(
        await Institution.exists({
          _id: institution,
          suspended: { $ne: true },
          supportUntil: { $gt: new Date() },
        }).session(session),
        403,
        'Principal approval required',
      );
      await audit(session, actor.id, 'support.viewed', institution);
      return {
        activeMembers: await Membership.countDocuments({ institution, status: 'active' }).session(
          session,
        ),
      };
    }),
  ),
);
async function principal(actor, institution, session) {
  check(await Institution.exists({ _id: institution, suspended: { $ne: true } }).session(session));
  const member = await Membership.findOne({ institution, ...active(actor.id) }).session(session);
  check(member);
  check(member.role === 'principal', 403, 'Principal only');
}
function inviteRoutes(prefix, platform) {
  router.post(
    prefix + '/invite',
    limit(),
    run(async ({ params, actor, body }) => {
      const institution = id.parse(params.school);
      if (!platform) await principal(actor, institution, null);
      const data = z
        .strictObject(
          platform
            ? { name, contact: z.string().trim().toLowerCase().pipe(z.email()), replaces: id.optional() }
            : {
                name,
                contact,
                role: z.enum(['teacher', 'student']),
                studentId: code.optional(),
                label: name.optional(),
              },
        )
        .parse(body);
      const role = platform ? 'principal' : data.role;
      if (role === 'teacher')
        check(
          z.email().safeParse(data.contact).success,
          400,
          'Use an email for instructor verification.',
        );
      const invite = await tx(async (session) => {
        const school = await Institution.findOne({ _id: institution, suspended: { $ne: true } }).session(
          session,
        );
        check(school);
        if (!platform) await principal(actor, institution, session);
        let recipient;
        if (platform) {
          if (data.replaces)
            check(
              await Membership.exists({
                _id: data.replaces,
                institution,
                role: 'principal',
                status: 'active',
              }).session(session),
            );
          const student = await User.findOne({ email: data.contact, status: 'active' }).session(session);
          const campus = await CampusUser.findOne({ login: data.contact }).session(session);
          if (campus)
            check(
              !(await Membership.exists({
                institution,
                user: campus.id,
                status: 'active',
                role: { $ne: 'student' },
              }).session(session)),
              409,
              'Already on staff here',
            );
          if (student && !campus) recipient = student._id;
        }
        let key = data.contact,
          roster;
        if (role === 'student') {
          const studentId = code.parse(data.studentId);
          const reserved = await Roster.findOne({ institution, studentId }).session(session);
          check(
            !reserved?.email || reserved.email === key,
            409,
            'This student ID belongs to another contact.',
          );
          if (reserved)
            check(
              !(await Invitation.exists({
                institution,
                roster: reserved.id,
                state: 'pending',
                expires: { $gt: new Date() },
              }).session(session)),
              409,
              'Invitation already pending.',
            );
          const entry = await Roster.findOneAndUpdate(
            { institution, studentId, user: null },
            { $set: { label: name.parse(data.label) }, $unset: { grade: 1 } },
            { upsert: true, new: true, session },
          );
          roster = entry.id;
          if (key.startsWith('+')) key = school.code + '/' + studentId;
        }
        check(
          !(await CampusUser.exists({ login: key, owner: true }).session(session)),
          409,
          'Unavailable',
        );
        await Invitation.updateMany(
          { institution, login: key, state: 'pending', expires: { $lte: new Date() } },
          { state: 'expired' },
          { session },
        );
        const [row] = await Invitation.create(
          [
            {
              institution,
              role,
              roster,
              recipient,
              replaces: data.replaces,
              name: data.name,
              login: key,
              contact: data.contact,
              expires: new Date(Date.now() + 48 * 3600000),
              state: 'pending',
            },
          ],
          { session },
        );
        await audit(session, actor.id, 'invited', institution, row.id);
        return row;
      });
      try {
        const school = await Institution.findById(institution);
        const delivery=await deliver(
          invite.contact,
          'LearnLive • ' +
            role +
            ' invitation ' +
            invite.id +
            ' • login ' +
            invite.login +
            ' • ' +
            school.name +
            ' • institution code ' +
            school.code +
            ' • sign in or register at ' +
            (process.env.PUBLIC_CLIENT_URL || 'http://localhost:5173').split(',')[0].trim().replace(/\/+$/, '') +
            '/login and open Invitations within 48 hours.',
        );
        return {sent:true,delivery};
      } catch (e) {
        await Invitation.updateOne({ _id: invite.id, state: 'pending' }, { state: 'failed' });
        throw e;
      }
    }),
  );
  router.post(
    prefix + '/resend',
    limit(),
    run(async ({ actor, body, params }) => {
      const institution = id.parse(params.school),
        invite = id.parse(body.invite);
      const row = await tx(async (session) => {
        if (!platform) await principal(actor, institution, session);
        const school = await Institution.findOne({ _id: institution, suspended: { $ne: true } }).session(
          session,
        );
        check(school);
        const previous = await Invitation.findOneAndUpdate(
          {
            _id: invite,
            institution,
            state: 'pending',
            role: platform ? 'principal' : { $ne: 'principal' },
          },
          { state: 'reissued' },
          { session },
        );
        check(previous);
        const { login, contact, role, roster, replaces, recipient, name } = previous;
        const [item] = await Invitation.create(
          [
            {
              institution,
              login,
              contact,
              role,
              roster,
              replaces,
              recipient,
              name,
              state: 'pending',
              expires: new Date(Date.now() + 172800000),
            },
          ],
          { session },
        );
        await audit(session, actor.id, 'reissued', institution, item.id);
        return { item, school };
      });
      const delivery=await deliver(
        row.item.contact,
        row.school.name +
          ' • institution code ' +
          row.school.code +
          ' • ' +
          row.item.role +
          ' invitation ' +
          row.item.id +
          ' • login ' +
          row.item.login +
          ' • accept within 48 hours',
      );
      return {sent:true,delivery};
    }),
  );
  router.post(
    prefix + '/cancel',
    run(async ({ params, actor, body }) => {
      const institution = id.parse(params.school);
      const { invite } = z.strictObject({ invite: id }).parse(body);
      await tx(async (session) => {
        if (!platform) await principal(actor, institution, session);
        check(
          await Invitation.findOneAndUpdate(
            {
              _id: invite,
              institution,
              state: 'pending',
              role: platform ? 'principal' : { $in: ['teacher', 'student'] },
            },
            { state: 'revoked' },
            { session },
          ),
        );
        await audit(session, actor.id, 'cancelled', institution, invite);
      });
    }),
  );
}
inviteRoutes('/platform/:school', true);
inviteRoutes('/institutions/:school', false);
router.get(
  '/institutions/:school',
  run(async ({ actor, params }) => {
    const institution = id.parse(params.school);
    const school = await Institution.findOne({ _id: institution, suspended: { $ne: true } }).select(
      'name code kind supportUntil',
    );
    check(school);
    const member = await Membership.findOne({ institution, ...active(actor.id) });
    check(member);
    if (member.role !== 'principal')
      return {
        role: member.role,
        joinedAt: member.start,
        activity: await Audit.find({
          institution,
          actor: actor.id,
          action: { $in: ['joined', 'student.promoted'] },
        })
          .sort('-createdAt')
          .limit(5)
          .select('action createdAt'),
        offer:
          member.role === 'student'
            ? await Invitation.findOne({
                institution,
                login: actor.login,
                role: 'principal',
                state: 'pending',
                recipient: null,
                expires: { $gt: new Date() },
              }).select('login expires')
            : null,
        roster: await Roster.findOne({ institution, user: actor.id }).select('studentId label'),
      };
    const pending = await Invitation.find({
      institution,
      state: 'pending',
      role: { $ne: 'principal' },
    }).select('name role expires');
    const members = await Membership.find({
      institution,
      status: 'active',
      role: { $ne: 'principal' },
    }).populate({ path: 'user', model: CampusUser, select: 'name' });
    const roster = await Roster.find({ institution, user: { $ne: null } }).select(
      'user label studentId',
    );
    const events = await Audit.find({ institution })
      .sort('-createdAt')
      .limit(20)
      .select('action createdAt');
    return { role: member.role, pending, members, roster, events, supportUntil: school.supportUntil };
  }),
);
router.post(
  '/institutions/:school/revoke',
  run(async ({ actor, params, body }) => {
    const institution = id.parse(params.school);
    const { member } = z.strictObject({ member: id }).parse(body);
    await tx(async (session) => {
      await principal(actor, institution, session);
      const row = await Membership.findOneAndUpdate(
        { _id: member, institution, status: 'active', role: { $ne: 'principal' } },
        { status: 'revoked', end: new Date() },
        { session },
      );
      check(row);
      if (row.role === 'teacher') {
        await Institution.updateOne({ _id: institution }, {
          $pull: { tutors: { teacher: row.user }, periods: { teacher: row.user } },
          $inc: { classVersion: 1 },
        }, { session });
      }
      await Roster.updateMany(
        { institution, user: row.user },
        { user: null, revoked: true },
        { session },
      );
      await syncRoles(row.user,session);
      await audit(session, actor.id, 'revoked', institution, row.id);
    });
  }),
);
router.post(
  '/institutions/:school/support',
  run(async ({ actor, params, body }) => {
    const institution = id.parse(params.school);
    const { allow } = z.strictObject({ allow: z.boolean() }).parse(body);
    await tx(async (session) => {
      await principal(actor, institution, session);
      await Institution.updateOne(
        { _id: institution },
        { supportUntil: allow ? new Date(Date.now() + 3600000) : null },
        { session },
      );
      await audit(session, actor.id, allow ? 'support.allowed' : 'support.closed', institution);
    });
  }),
);
router.use((e, req, res, next) => {
  if (e instanceof z.ZodError)
    return res
      .status(400)
      .json({ error: 'Check ' + (e.issues[0].path.join('.') || 'submitted fields') });
  if (e.code === 11000)
    return res
      .status(409)
      .json({ error: 'Already registered or invited. Revoke pending invitations first.' });
  res.status(e.http || 503).json({ error: e.http ? e.message : 'Service unavailable. Please retry.' });
});
