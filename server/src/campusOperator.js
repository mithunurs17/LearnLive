import { syncRoles } from './roleSync.js';
import 'dotenv/config';
import m from 'mongoose';
import bcrypt from 'bcryptjs';
import { models, CampusUser, Audit } from './campusModels.js';
const mode = process.argv[2] || 'plan';
if (!['plan', 'apply', 'rollback','restore-public-roles', 'owner', 'reset-owner'].includes(mode) || !process.env.MONGODB_URI)
  throw Error('Set MONGODB_URI and use plan, apply, rollback, owner or reset-owner');
await m.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false });
try {
  const names = (await m.connection.db.listCollections().toArray()).map((c) => c.name);
  if (mode === 'plan' && names.includes(CampusUser.collection.name)) {
    const unlinked = await CampusUser.countDocuments({ owner: { $ne: true }, unified: { $ne: true } });
    const matches = await CampusUser.aggregate([
      { $match: { unified: { $ne: true }, owner: { $ne: true } } },
      { $lookup: { from: 'users', localField: 'login', foreignField: 'email', as: 'publicIdentity' } },
      { $match: { 'publicIdentity.0': { $exists: true } } },
      { $count: 'total' },
    ]);
    console.info(
      'Legacy profiles:',
      unlinked,
      'matching public emails requiring verified linking:',
      matches[0]?.total || 0,
    );
  }
  let collisions = 0;
  for (const Model of models) {
    const name = Model.collection.name;
    if (mode === 'plan') console.info(name, Model.schema.indexes());
    if (!names.includes(name)) continue;
    for (const [keys, opts] of Model.schema.indexes()) {
      if (!opts.unique) continue;
      const filter =
        opts.partialFilterExpression || (opts.sparse ? { legacyUser: { $exists: true } } : {});
      const groups = await Model.aggregate([
        { $match: filter },
        {
          $group: {
            _id: Object.fromEntries(Object.keys(keys).map((k) => [k, '$' + k])),
            n: { $sum: 1 },
          },
        },
        { $match: { n: { $gt: 1 } } },
        { $count: 'total' },
      ]);
      if (groups.length) {
        console.error(name, Object.keys(keys), groups[0].total, 'duplicate groups');
        collisions++;
      }
    }
  }
  if (collisions) throw Error('Resolve duplicate groups before continuing');
  if (mode === 'apply')
    for (const Model of models) {
      if (!names.includes(Model.collection.name)) await Model.createCollection();
      await Model.createIndexes();
    }
  if (mode === 'apply') {
    for await (const profile of CampusUser.find().select('_id').cursor())
      await m.connection.transaction(session=>syncRoles(profile.id,session));
  }
  if (mode === 'restore-public-roles') {
    // Run before deploying the old API, which used role for public authorization.
    await m.connection.db.collection('users').updateMany(
      {publicRole: {$in: ['student','instructor','admin']}},
      [{$set: {role: '$publicRole'}}, {$unset: 'publicRole'}]
    );
  }
  if (mode === 'rollback') {
    const existing = models.filter((M) => names.includes(M.collection.name));
    for (const M of existing)
      if (await M.exists({})) throw Error('Data present. Disable flags and retain collections.');
    for (const M of existing) await M.collection.drop();
  }
  if (mode === 'owner' || mode === 'reset-owner') {
    const login = process.env.CAMPUS_OWNER_EMAIL?.trim().toLowerCase();
    const password = process.env.CAMPUS_OWNER_PASSWORD || '';
    if (
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(login) ||
      password.length < 16 ||
      Buffer.byteLength(password) > 72
    )
      throw Error('Set owner email and 16–72 byte password');
    await CampusUser.createIndexes();
    const hash = await bcrypt.hash(password, 12);
    await m.connection.transaction(async (session) => {
      if (mode === 'reset-owner') {
        const owner = await CampusUser.findOneAndUpdate(
          { owner: true, login },
          { $set: { passwordHash: hash }, $inc: { tokenVersion: 1 } },
          { session },
        );
        if (!owner) throw Error('Owner email does not match.');
        await Audit.create([{ actor: owner._id, action: 'owner.password.reset' }], { session });
        return;
      }
      if (await CampusUser.exists({ owner: true }).session(session)) throw Error('Owner already exists');
      const [owner] = await CampusUser.create(
        [{ login, contact: login, name: 'Platform owner', passwordHash: hash, owner: true }],
        { session },
      );
      await Audit.create([{ actor: owner._id, action: 'owner.created' }], { session });
    });
  }
  console.info(mode, 'complete');
} finally {
  await m.disconnect();
}
