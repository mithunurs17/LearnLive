import mongoose from 'mongoose';
import { User } from './models.js';
const { Schema, model } = mongoose;
const id = Schema.Types.ObjectId;
const options = { timestamps: true, autoIndex: false, autoCreate: false };
function entity(name, fields, indexes = []) {
  const schema = new Schema(fields, options);
  for (const [keys, opts] of indexes) schema.index(keys, opts);
  return model(name, schema, 'campus_' + name.toLowerCase());
}
// Reuse User validation, password hashes and session versions in an isolated
// collection. Public admin enumeration and role changes cannot reach these users.
const schema = User.schema.clone();
schema.remove(['email', 'role','publicRole']);
schema.clearIndexes();
schema.add({
  role: {type:String,default:function(){return this.owner?'super_admin':'student'}},

  login: { type: String, required: true },
  contact: String,
  verifiedAt: Date,
  legacyUser: id,
  owner: Boolean,
  unified: Boolean,
  mobile: String,
});
schema.index({ login: 1 }, { unique: true });
schema.index({ legacyUser: 1 }, { unique: true, sparse: true });
schema.index({ owner: 1 }, { unique: true, partialFilterExpression: { owner: true } });
schema.set('autoIndex', false);
schema.set('autoCreate', false);
export const CampusUser = model('CampusUser', schema, 'campus_users');
export const Institution = entity(
  'Institution',
  {
    name: String,
    code: String,
    kind: String,
    location: String,
    year: String,
    phone: String,
    activatedAt: Date,
    suspended: Boolean,
    supportUntil: Date,
    classVersion: { type: Number, select: false },
    tutors: { type: [{ grade: Number, teacher: id }], select: false },
    periods: { type: [{ grade: Number, teacher: id, subject: String, day: Number, start: String, end: String }], select: false },
  },
  [[{ code: 1 }, { unique: true }]],
);
export const Membership = entity(
  'Membership',
  { institution: id, user: id, role: String, status: String, start: Date, end: Date },
  [
    [{ institution: 1, user: 1 }, { unique: true }],
    [{ user: 1, status: 1 }, {}],
  ],
);
export const Roster = entity(
  'RosterEntry',
  {
    institution: id,
    label: String,
    studentId: String,
    grade: Number,
    user: id,
    email: String,
    name: String,
    revoked: Boolean,
  },
  [[{ institution: 1, studentId: 1 }, { unique: true }]],
);
export const Invitation = entity(
  'Invitation',
  {
    institution: id,
    roster: id,
    recipient: id,
    replaces: id,
    login: String,
    contact: String,
    name: String,
    role: String,
    expires: Date,
    state: String,
  },
  [
    [
      { institution: 1, login: 1 },
      { unique: true, partialFilterExpression: { state: 'pending' } },
    ],
  ],
);
export const Audit = entity('AuditEvent', { institution: id, actor: id, action: String, target: id }, [
  [{ institution: 1, createdAt: -1 }, {}],
]);
export const Challenge = entity(
  'Challenge',
  {
    login: String,
    action: String,
    invite: id,
    digest: String,
    expires: Date,
    attempts: Number,
    version: Number,
  },
  [
    [{ expires: 1 }, { expireAfterSeconds: 0 }],
    [{ login: 1, action: 1 }, { unique: true }],
  ],
);
export const AccessRequest = entity(
  'AccessRequest',
  {
    institution: id,
    user: id,
    role: String,
    state: String,
    open: Boolean,
    studentId: String,
    grade: Number,
    employeeId: String,
    department: String,
    qualification: String,
    subjects: String,
    experience: String,
    workEmail: String,
    reason: String,
    decisionBy: id,
  },
  [
    [
      { institution: 1, user: 1 },
      { unique: true, partialFilterExpression: { open: true } },
    ],
    [{ user: 1, createdAt: -1 }, {}],
  ],
);
export const AcademicPlan = entity('AcademicPlan',{institution:id, groups:[Object], courses:[Object], enrollments:[Object], slots:[Object]},[[{institution:1},{unique:true}]]);
export const Session = entity('Session',{institution:id,slot:String,date:String,group:String,course:String,teacher:String,room:String,online:Boolean,starts:Date,ends:Date,cancelled:Boolean,moved:Boolean,registerAt:Date,registerBy:String},[[{institution:1,slot:1,date:1},{unique:true}],[{institution:1,starts:1},{}]]);
export const models = [
  AcademicPlan, Session,
  AccessRequest,
  CampusUser,
  Institution,
  Membership,
  Roster,
  Invitation,
  Audit,
  Challenge,
];
