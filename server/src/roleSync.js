import { User } from './models.js';
import { CampusUser, Institution, Membership } from './campusModels.js';

// Display role only. Every institution request still checks its own membership.
export async function syncRoles(id, session) {
  const profile = await CampusUser.findById(id).session(session);
  if (!profile) return;
  const now = new Date();
  const rows = await Membership.find({
    user: id,
    status: 'active',
    start: { $lte: now },
    $or: [{ end: null }, { end: { $gt: now } }],
  }).session(session);
  const schools = await Institution.find({
    _id: { $in: rows.map((r) => r.institution) },
    suspended: { $ne: true },
  })
    .select('_id')
    .session(session);
  const roles = rows
    .filter((r) => schools.some((s) => s._id.equals(r.institution)))
    .map((r) => r.role);
  const role = profile.owner
    ? 'super_admin'
    : roles.includes('principal')
      ? 'principal'
      : roles.includes('teacher')
        ? 'instructor'
        : 'student';
  await CampusUser.updateOne({ _id: id }, { $set: { role } }, { session });
  if (profile.owner || !profile.legacyUser) return;
  const user = await User.findById(profile.legacyUser).session(session);
  if (!user || user.email !== profile.login) return;
  const publicRole = user.publicRole || user.role;
  await User.updateOne(
    { _id: user.id },
    { $set: { publicRole, role: publicRole === 'admin' || role === 'student' ? publicRole : role } },
    { session },
  );
}
