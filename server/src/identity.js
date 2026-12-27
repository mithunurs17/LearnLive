import { syncRoles } from './roleSync.js';
import { randomInt, randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { User } from './models.js';
import { CampusUser, Challenge, Membership, Roster, AccessRequest } from './campusModels.js';
import { auth } from './middleware.js';
import { tokenFor, publicUser } from './authRoutes.js';

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const strong = z
  .string()
  .min(12)
  .regex(/[A-Z]/)
  .regex(/[a-z]/)
  .regex(/[0-9]/)
  .refine((s) => Buffer.byteLength(s) <= 72);
const otp = z.string().regex(/^\d{6}$/);
const dummy = await bcrypt.hash(randomUUID(), 12);

export function identity(
  router,
  { run, limit, check, tx, audit, deliver, digest, sessionToken, login },
) {
  async function send(to, action, description) {
    const pin = String(randomInt(100000, 1000000));
    const hash = digest(to + '|' + action, pin);
    try {
      await Challenge.findOneAndUpdate(
        { login: to, action, updatedAt: { $lt: new Date(Date.now() - 60000) } },
        { $set: { digest: hash, expires: new Date(Date.now() + 300000), attempts: 0 } },
        { upsert: true },
      );
    } catch (e) {
      if (e.code === 11000) check(false, 429, 'Wait one minute before resending.');
      throw e;
    }
    try {
      return await deliver(
        to,
        'LearnLive • ' + description + ' • code ' + pin + ' • expires in 5 minutes. Do not share.',
      );
    } catch (e) {
      await Challenge.deleteOne({ login: to, action, digest: hash });
      throw e;
    }
  }
  async function proof(to, action, pin) {
    const row = await Challenge.findOneAndUpdate(
      { login: to, action, attempts: { $lt: 5 }, expires: { $gt: new Date() } },
      { $inc: { attempts: 1 } },
    );
    check(
      row && row.digest === digest(to + '|' + action, otp.parse(pin)),
      400,
      'Invalid or expired verification code.',
    );
    return async (session) =>
      check(
        await Challenge.findOneAndDelete(
          { _id: row.id, digest: row.digest, expires: { $gt: new Date() } },
          { session },
        ),
        400,
        'Code already used or expired.',
      );
  }
  async function profile(user, session, mobile, verified = false) {
    // No second usable password. Linked profiles authenticate through User.
    const [actor] = await CampusUser.create(
      [
        {
          login: user.email,
          contact: user.email,
          name: user.name,
          legacyUser: user.id,
          passwordHash: '!',
          unified: true,
          verifiedAt: verified ? new Date() : undefined,
          mobile,
        },
      ],
      { session },
    );
    await audit(session, actor.id, verified ? 'identity.verified' : 'identity.created', null, user.id);
    return actor;
  }
  function result(user, actor) {
    return {
      ...(user ? { token: tokenFor(user), user: publicUser(user) } : {}),
      campusToken: actor ? sessionToken(actor, user) : null,
    };
  }
  router.post(
    '/auth/login',
    limit(),
    run(async ({ body }) => {
      const key = login.parse(body.email),
        pw = z.string().min(1).max(128).parse(body.password);
      const [user, actor] = await Promise.all([
        User.findOne({ email: key }).select('+passwordHash +tokenVersion'),
        CampusUser.findOne({ login: key }).select('+passwordHash +tokenVersion'),
      ]);
      const deny = 'Invalid login or password';
      if (
        actor &&
        !actor.unified &&
        actor.status === 'active' &&
        Buffer.byteLength(pw) <= 72 &&
        (await bcrypt.compare(pw, actor.passwordHash))
      ) {
        if (actor.owner) {
          await audit(null, actor.id, 'owner.login');
          return result(null, actor);
        }
        if (!user || !(await bcrypt.compare(pw, user.passwordHash))) return result(null, actor);
      }
      const valid = await bcrypt.compare(pw, user?.passwordHash || dummy);
      check(valid && user?.status === 'active', 401, deny);
      return result(
        user,
        actor?.unified && actor.status === 'active' && actor.legacyUser?.equals(user.id) ? actor : null,
      );
    }),
  );
  router.post(
    '/access/code',
    limit(),
    run(async ({ body }) => {
      const { purpose, email: key } = z
        .strictObject({ purpose: z.literal('reset'), email })
        .parse(body);
      const user = await User.findOne({ email: key });
      const actor = await CampusUser.findOne({ login: key });
      if (purpose === 'reset' && ((!user && !actor) || actor?.owner)) return { sent: true };
      await send(key, purpose, 'Reset your password');
      return { sent: true };
    }),
  );
  router.post(
    '/auth/register',
    limit(),
    run(async ({ body }) => {
      const input = z
        .strictObject({
          name: z.string().trim().min(2).max(80),
          email,
          password: strong,
          mobile: z
            .string()
            .regex(/^\+[1-9]\d{7,14}$/)
            .optional(),
        })
        .parse(body);
      const passwordHash = await bcrypt.hash(input.password, 12);
      return tx(async (session) => {
        const existing = await CampusUser.findOne({ login: input.email }).session(session);
        check(!existing?.owner, 409);
        const [user] = await User.create(
          [{ name: input.name, email: input.email, passwordHash, role: 'student' }],
          { session },
        );
        const actor = existing ? null : await profile(user, session, input.mobile);
        return result(user, actor);
      });
    }),
  );
  router.post(
    '/access/reset',
    limit(),
    run(async ({ body }) => {
      const input = z.strictObject({ email, password: strong, otp }).parse(body);
      const consume = await proof(input.email, 'reset', input.otp);
      const hash = await bcrypt.hash(input.password, 12);
      await tx(async (session) => {
        await consume(session);
        const user = await User.findOne({ email: input.email, status: 'active' }).session(session);
        const actor = await CampusUser.findOne({
          login: input.email,
          status: 'active',
          owner: { $ne: true },
        }).session(session);
        check(user || actor, 400);
        if (user)
          await User.updateOne(
            { _id: user.id },
            { $set: { passwordHash: hash }, $inc: { tokenVersion: 1 } },
            { session },
          );
        if (actor && (!user || actor.unified))
          await CampusUser.updateOne(
            { _id: actor.id },
            { $inc: { tokenVersion: 1 }, ...(!user ? { $set: { passwordHash: hash } } : {}) },
            { session },
          );
        await audit(session, actor?.id || user.id, 'password.reset');
      });
    }),
  );
  async function checkLink(actor, user, session = null) {
    if (!actor) return;
    check(!actor.owner, 403, 'Use the platform owner login for this account.');
    check(actor.status === 'active', 403, 'Institution account disabled. Contact the administrator.');
    check(!actor.contact || actor.contact === user.email, 403, 'Institution contact differs from the login email. Contact the administrator.');
    if (actor.legacyUser?.equals(user.id)) return;
    if (actor.legacyUser) {
      check(!(await User.exists({ _id: actor.legacyUser }).session(session)), 403,
        'This institution profile belongs to another existing account. Contact the administrator.');
    }
    // Never transfer membership or private records from a detached unified profile.
    if (actor.legacyUser || actor.unified) {
      for (const Model of [Membership, Roster, AccessRequest]) {
        check(!(await Model.exists({user: actor._id}).session(session)), 403,
          'An earlier account has institution records. Ask the administrator to restore its original account link.');
      }
    }
  }
  router.get(
    '/access/session',
    auth,
    run(async ({ user }) => {
      const actor = await CampusUser.findOne({ login: user.email, status: 'active' }).select(
        '+tokenVersion',
      );
      if (actor?.unified && actor.legacyUser?.equals(user.id)) {
        const current = await User.findById(user.id).select('+tokenVersion');
        return { campusToken: sessionToken(actor, current) };
      }
      return { email: user.email, existing: !!actor, owner: !!actor?.owner };
    }),
  );
  router.post(
    '/access/link',
    auth,
    limit(),
    run(async ({ user, body }) => {
      const action = 'link-' + user.id;
      if (!body.otp) {
        await checkLink(await CampusUser.findOne({login:user.email}), user);
        const delivery = await send(user.email, action, 'Connect institution access');
        return { sent: true, delivery };
      }
      const consume = await proof(user.email, action, body.otp);
      return tx(async (session) => {
        await consume(session);
        const current = await User.findById(user.id).select('+tokenVersion').session(session);
        check(current && current.status === 'active' && current.email === user.email, 403);
        let actor = await CampusUser.findOne({ login: current.email })
          .select('+tokenVersion')
          .session(session);
        if (actor) {
          await checkLink(actor, current, session);
          if (actor.unified && actor.legacyUser?.equals(current.id)) {
            if (!actor.verifiedAt) {
              actor.verifiedAt = new Date();
              await actor.save({ session });
              await audit(session, actor.id, 'identity.verified', null, current.id);
            }
            return { campusToken: sessionToken(actor, current) };
          }
          actor.legacyUser = user.id;
          actor.unified = true;
          actor.passwordHash = '!';
          actor.tokenVersion++;
          actor.verifiedAt = new Date();
          await actor.save({ session });
          await syncRoles(actor.id,session);
          await audit(session, actor.id, 'identity.migrated', null, user.id);
        } else actor = await profile(current, session, undefined, true);
        return { campusToken: sessionToken(actor, current) };
      });
    }),
  );
  return { send, proof };
}
