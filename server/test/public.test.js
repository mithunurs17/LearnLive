import { test, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import m from 'mongoose';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';
import { User, Course, LiveAttendance, LiveClass } from '../src/models.js';

assert.match(process.env.TEST_MONGO || '', /^mongodb:\/\/127\.0\.0\.1:\d+$/);
Object.assign(process.env, {
  NODE_ENV: 'test',
  MONGODB_URI: process.env.TEST_MONGO + '/test_' + randomUUID(),
  JWT_SECRET: randomUUID(),
  LIVEKIT_API_KEY: 'fake',
  LIVEKIT_API_SECRET: randomUUID(),
  LIVEKIT_URL: 'wss://example.invalid',
  EMBED_VIDEO_WORKER: 'false',
  INSTITUTIONS_ENABLED: process.env.TEST_CAMPUS || 'false',
  CAMPUS_DELIVERY: 'test',
});
import { execFileSync } from 'node:child_process';
if (process.env.TEST_CAMPUS === 'true') {
  for (const mode of ['apply', 'owner'])
    execFileSync(process.execPath, ['src/campusOperator.js', mode], {
      env: {
        ...process.env,
        CAMPUS_OWNER_EMAIL: 'owner@example.org',
        CAMPUS_OWNER_PASSWORD: 'TestingOnlyPass123',
      },
    });
}
const { default: app } = await import('../src/index.js');
describe('LearnLive', async () => {
const server = app.listen(0, '127.0.0.1');
await new Promise(resolve => server.once('listening',resolve));
after(async () => {
  server.close();
  await m.connection.dropDatabase();
  await m.disconnect();
});
async function call(path, token, status = 200, body) {
  const r = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
    method: body ? 'POST' : 'GET',
    headers: {
      'x-forwarded-for': path.startsWith('platform')
        ? '192.0.2.1'
        : path.startsWith('institutions/') && !token ? '192.0.2.5' : path.startsWith('institutions')
          ? '192.0.2.2'
          : path.startsWith('access') ? '192.0.2.4' : '192.0.2.3',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const data = await r.text();
  assert.equal(r.status, status, path + ' ' + r.status + ' ' + (r.ok ? '' : data.slice(0, 120)));
  return data && r.headers.get('content-type')?.includes('json') ? JSON.parse(data) : null;
}
const password = 'OnlyForTesting123';
async function account(name, role) {
  const email = name + '@example.org';
  const u = await User.create({ email, name, role, passwordHash: await bcrypt.hash(password, 4) });
  return { ...(await call('auth/login', '', 200, { email, password })), id: u.id };
}
const a = await account('alice', 'instructor'),
  b = await account('brad', 'instructor'),
  s = await account('sam', 'student');
test('sign in, concurrent checks, expiry, stale and disabled sessions', async () => {
  const u = await account('extra', 'student');
  await Promise.all([call('auth/me', u.token), call('auth/me', u.token)]);
  await call('auth/me', jwt.sign({ ...jwt.decode(u.token), exp: 1 }, process.env.JWT_SECRET), 401);
  await User.updateOne({ _id: u.id }, { tokenVersion: 1 });
  await call('auth/me', u.token, 401);
  await User.updateOne({ _id: u.id }, { tokenVersion: 0, status: 'disabled' });
  await call('auth/me', u.token, 401);
});
test('temporary database failure preserves session', async (t) => {
  const stub = t.mock.method(User, 'findById', () => {
    throw Error('offline');
  });
  await call('auth/me', s.token, 503);
  stub.mock.restore();
  await call('auth/me', s.token);
});
let id, enrollment;
test('studio ownership, processing gate, quiz and publication', async () => {
  const base = 'instructor/courses';
  id = (await call(base, a.token, 201, { title: 'Maths' })).course._id;
  const path = base + '/' + id;
  await call(path, b.token, 403);
  await call(path + '/quizzes', b.token, 403, {});
  await call(path + '/quizzes', a.token, 201, {
    title: 'Test',
    questions: [{ prompt: '1+1', options: ['2', '4', '3', '5'], correctIndex: 0 }],
  });
  await call(path + '/lessons', a.token, 201, { title: 'Numbers' });
  await call(path + '/publish', a.token, 400, {});
  await Course.updateOne(
    { _id: id },
    { 'lessons.0.videoStatus': 'ready', 'lessons.0.videoUrl': 'https://example.org/v' },
  );
  await call(path + '/publish', a.token, 200, {});
});
test('student-only enrollment, duplicates, progress, grades and certificate', async () => {
  const path = 'courses/' + id + '/enroll';
  await call(path, a.token, 403, {});
  enrollment = (await call(path, s.token, 201, {}))._id;
  await call(path, s.token, 409, {});
  const e = 'enrollments/' + enrollment;
  assert.ok(!JSON.stringify(await call('learning/enrollments', s.token)).includes('correctIndex'));
  await call('learning/' + e + '/lessons/0/complete', s.token, 200, {});
  await call('learning/' + e + '/quizzes/0/submit', s.token, 200, { answers: [0] });
  assert.ok((await call(e + '/certificate/status', s.token)).eligible);
});
test('scheduled join, live chat grant, attendance and host isolation', async () => {
  const c = await LiveClass.create({
    course: id,
    instructor: a.id,
    title: 'Numbers',
    roomName: 'math',
    startsAt: new Date(),
  });
  const p = 'live/classes/' + c.id;
  await call(p + '/token', s.token, 409, {});
  c.status = 'live';
  await c.save();
  assert.ok(jwt.decode((await call(p + '/token', s.token, 200, {})).token).video.canPublishData);
  assert.ok(await LiveAttendance.exists({ liveClass: c.id, user: s.id }));
  await call(p + '/attendance', b.token, 403);
});
test('payments, refunds and earnings permissions', async () => {
  await call('payments/order', a.token, 403, {});
  await call('payments/' + id + '/refund', b.token, 403, {});
  await call('instructor/earnings', s.token, 403);
  await call('instructor/earnings', a.token);
});
if (process.env.TEST_CAMPUS !== 'true') {
  test('disabled module has no endpoints', () => call('institutions', a.token, 404));
} else {
  const { outbox } = await import('../src/campus.js');
  const { Invitation, Challenge, CampusUser } = await import('../src/campusModels.js');
  const post = (path, token, body, status) => call(path, token, status, body);
  async function verify(
    login,
    invite,
    action = invite ? 'accept' : 'login',
    pw = password,
    studentToken = '',
  ) {
    const args = { login, invite: invite || undefined, action };
    await post('institutions/code', '', args);
    const otp = outbox.at(-1).message.match(/code (\d+)/)[1];
    const payload = { ...args, otp, password: pw };
    const { token } = await post('institutions/verify', studentToken, payload);
    return { token, payload };
  }
  const ownerCredentials = { login: 'owner@example.org', password: 'TestingOnlyPass123' };
  const owner = (await post('platform/login', '', ownerCredentials)).token;
  test('owner password only, no OTP, rejects students and wrong passwords', async () => {
    await call('platform', owner);
    await post('platform/login', '', { ...ownerCredentials, password: 'invalid' }, 401);
    await post('platform/login', '', { login: 'sam@example.org', password }, 401);
    assert.equal(outbox.filter((x) => x.to === ownerCredentials.login).length, 0);
  });
  async function create(code) {
    const created = await post('platform', owner, { kind: 'School', name: 'School ' + code });
    const school = created._id;
    const contact = code.toLowerCase() + '@example.org';
    const student = await account(code.toLowerCase(), 'student');
    await post('platform/' + school + '/invite', owner, { name: 'Principal', contact });
    const invite = outbox.at(-1).message.split('invitation ')[1].split(' ')[0];
    const inbox = await call('institutions/inbox', student.token);
    assert.equal(inbox[0].invite, invite);
    assert.deepEqual(await call('institutions/inbox', s.token), []);
    const { token } = await verify(contact, invite, 'accept', password, student.token);
    assert.equal((await call('auth/me', student.token)).user.role, 'student');
    assert.equal((await call('institutions/' + school, token)).role, 'principal');
    return { school, code: created.code, token, path: 'institutions/' + school };
  }
  const A = await create('AA'),
    B = await create('BB');
  async function invite(school, contact, extra = {}) {
    await post(school.path + '/invite', school.token, {
      role: 'teacher',
      name: 'Test Member',
      contact,
      ...extra,
    });
    return outbox.at(-1).message.split('invitation ')[1].split(' ')[0];
  }
  test('public and platform permissions stay separate', async () => {
    await call('platform', a.token, 401);
    await call('platform', A.token, 403);
    await call('auth/me', A.token, 401);
    await call(B.path, A.token, 404);
    await call(A.path, owner, 404);
    await post(
      A.path + '/invite',
      A.token,
      { role: 'principal', contact: 'x@example.org', name: 'Fake' },
      400,
    );
    await post(
      A.path + '/invite',
      A.token,
      { role: 'teacher', institution: B.school, contact: 'x@example.org', name: 'Fake' },
      400,
    );
  });
  test('shared teacher, OTP replay, revocation and support approval', async () => {
    const email = 'teacher@example.org';
    const { token, payload } = await verify(email, await invite(A, email));
    await post('institutions/verify', '', payload, 400);
    await verify(email, await invite(B, email));
    assert.equal((await call('institutions', token)).schools.length, 2);
    await post(A.path + '/invite', token, {}, 403);
    const member = (await call(A.path, A.token)).members[0]._id;
    await post(B.path + '/revoke', B.token, { member }, 404);
    await post(A.path + '/revoke', A.token, { member });
    await call(A.path, token, 404);
    await call(B.path, token);
    const support = 'platform/' + A.school + '/support';
    await call(support, owner, 403);
    await post(A.path + '/support', A.token, { allow: true });
    await call(support, owner);
    await post(A.path + '/support', A.token, { allow: false });
    await call(support, owner, 403);
  });
  test('siblings sharing a phone have separate rosters', async () => {
    for (const studentId of ['01', '02']) {
      const key = await invite(A, '+919999999999', { role: 'student', studentId, label: 'Grade 5 A' });
      const { token } = await verify(A.code + '/' + studentId, key);
      const data = await call(A.path, token);
      assert.equal(data.roster.studentId, studentId);
      assert.ok(!data.members);
    }
  });
  test('revoked and expired invites denied', async () => {
    const key = await invite(A, 'old@example.org');
    await post(A.path + '/cancel', A.token, { invite: key });
    await post('institutions/code', '', { action: 'accept', invite: key }, 400);
    const old = await invite(A, 'old@example.org');
    await Invitation.updateOne({ _id: old }, { expires: new Date(0) });
    await post('institutions/code', '', { action: 'accept', invite: old }, 400);
  });

  test('recovery invalidates sessions and school suspension blocks access', async () => {
    const contact = 'recovery@example.org';
    const old = await verify(contact, await invite(B, contact));
    const fresh = await verify(contact, undefined, 'recover', 'NewPasswordForTest1');
    await call(B.path, old.token, 401);
    await call(B.path, fresh.token);
    await post('platform/' + B.school + '/status', owner, { suspended: true });
    await call(B.path, fresh.token, 404);
    await post('platform/' + B.school + '/status', owner, { suspended: false });
    await call(B.path, fresh.token);
  });
  test('expired verification challenge fails closed', async () => {
    const login = 'expired@example.org',
      inviteId = await invite(B, login);
    const args = { action: 'accept', login, invite: inviteId };
    await post('institutions/code', '', args);
    const otp = outbox.at(-1).message.match(/code (\d+)/)[1];
    await Challenge.updateOne({ login }, { expires: new Date(0) });
    await post('institutions/verify', '', { ...args, password, otp }, 400);
  });

  test('principal offer bound to registered student and verified email', async () => {
    const path = 'platform/' + A.school + '/invite';
    await post(path, owner, { name: 'Unknown', contact: 'invalid' }, 400);
    const login = 'sam@example.org';
    await post(path, owner, { name: 'Sam', contact: login });
    const [{ invite }] = await call('institutions/inbox', s.token);
    const args = { login, invite, action: 'accept' };
    await post('institutions/code', '', args);
    const payload = { ...args, password, otp: outbox.at(-1).message.match(/code (\d+)/)[1] };
    await post('institutions/verify', '', payload, 403);
    await post('institutions/verify', b.token, payload, 403);
    const { token } = await post('institutions/verify', s.token, payload);
    assert.equal((await call(A.path, token)).role, 'principal');
    await call(B.path, token, 404);
    await call('platform', token, 403);
    await post('institutions/verify', s.token, payload, 400);
  });
  test('campus student promotion invalidates old session', async () => {
    const login = 'promote@example.org';
    const before = await verify(
      login,
      await invite(A, login, { role: 'student', studentId: '99', label: 'Grade 5' }),
    );
    await post('platform/' + A.school + '/invite', owner, { name: 'New principal', contact: login });
    assert.equal((await call(A.path, before.token)).role, 'student');
    const after = await verify(login, outbox.at(-1).message.split('invitation ')[1].split(' ')[0]);
    await call(A.path, before.token, 401);
    assert.equal((await call(A.path, after.token)).role, 'principal');
  });
  const pin = () => outbox.at(-1).message.match(/code (\d{6})/)[1];
  const signup = async (name) => {
    const email = name + '@example.org';
    const before=outbox.length;
    const input = { email, name, password };
    const data = await post('auth/register', '', input);
    assert.ok(data.campusToken && data.token);
    await post('auth/register', '', input, 409);
    assert.equal(outbox.length,before);
    return { ...data, email };
  };
  const verifyEmail=async f=>{
    await post('access/verify-email',f.campusToken,{});
    await post('access/verify-email',f.campusToken,{otp:pin()});
  };
  test('common login for owner, new principal and registered student, decline and replacement', async () => {
    const auth = await post('auth/login', '', {
      email: ownerCredentials.login,
      password: ownerCredentials.password,
    });
    assert.equal((await call('institutions', auth.campusToken)).owner, true);
    const school = await post('platform', auth.campusToken, {
      name: 'City College',
      kind: 'Degree College',
    });
    const path = 'platform/' + school._id;
    assert.match(school.code, /^CC-[A-F0-9]{8}$/);
    await post(path + '/invite', owner, { name: 'Director', contact: 'director@example.org' });
    assert.ok(outbox.at(-1).message.includes(school.code));
    const director = await signup('director');
    const beforeProof = await call('access/mine',director.campusToken);
    assert.equal(beforeProof.pendingInvitation,true);
    assert.deepEqual(beforeProof.invites,[]);
    await verifyEmail(director);
    assert.equal(outbox.at(-1).to,director.email);
    const activate = async (person, action) => {
      const { invites } = await call('access/mine', person.campusToken);
      const url = 'access/invitations/' + invites[0]._id;
      if (action === 'decline') return post(url, person.campusToken, { action });
      await post(url, person.campusToken, { action: 'code' });
      assert.equal(outbox.at(-1).to,person.email);
      await post(url, person.campusToken, { action: 'accept', otp: pin() });
    };
    await activate(director);
    const adminPath = 'institutions/' + school._id;
    assert.equal((await call(adminPath, director.campusToken)).role, 'principal');
    assert.equal((await User.findOne({email:director.email})).role,'principal');
    const signedInAgain = await post('auth/login', '', { email:director.email, password });
    assert.equal((await call(adminPath, signedInAgain.campusToken)).role, 'principal');
    const replaces = (await call('platform', owner)).principals.find(
      (p) => p.institution === school._id,
    )._id;
    const next = await signup('replacement');
    await post(path + '/invite', owner, { name: 'Replacement', contact: next.email, replaces });
    await verifyEmail(next);
    await activate(next, 'decline');
    await call(adminPath, director.campusToken);
    await post(path + '/invite', owner, { name: 'Replacement', contact: next.email, replaces });
    await activate(next);
    await call(adminPath, director.campusToken, 401);
    await call(adminPath, next.campusToken);
    assert.equal((await call('auth/me', next.token)).user.role, 'student');
  });
  let classTeacher;
  async function assignTeacher(grade) {
    if (!classTeacher) {
      const email = 'classroom@example.org';
      classTeacher = (await verify(email, await invite(A, email))).token;
    }
    const teacher = (await call(A.path + '/classes', A.token)).teachers.find(t => t.name === 'Test Member' && t._id === jwt.decode(classTeacher).sub);
    await post(A.path + '/classes/assign', A.token, {grade, teacher:teacher._id});
  }
  test('verified signup, CSV preview, roster review, cross-tenant denial and recovery', async () => {
    const f = await signup('rostered');
    await verifyEmail(f);
    const body = {
      file: 'studentId,name,label,email\nST100,Example,5 A,' + f.email,
      xlsx: false,
      commit: false,
    };
    assert.equal((await post(A.path + '/import', A.token, body)).count, 1);
    await post(A.path + '/import', B.token, body, 404);
    assert.ok((await post(A.path + '/import', A.token, { ...body, commit: true })).committed);
    assert.ok(!(await post(A.path + '/import', A.token, { ...body, commit: true })).committed);
    await assignTeacher(5);
    const join = { role: 'student', grade: 5, studentId: 'ST100', code: A.code };
    assert.equal((await post('access/join', f.campusToken, join)).state, 'pending');
    const request = (await call(A.path + '/classes', classTeacher)).requests.find(r=>r.studentId==='ST100')._id;
    await post(A.path+'/review', classTeacher, {request, decision:'approve'});
    await post('access/join', f.campusToken, join, 409);
    await call(B.path, f.campusToken, 404);
    await call(A.path + '/admissions', f.campusToken, 403);
    const logged = await post('auth/login', '', { email: f.email, password });
    assert.equal((await call(A.path, logged.campusToken)).roster.label, '5 A');
    await post('access/code', '', { email: f.email, purpose: 'reset' });
    await post('access/reset', '', { email: f.email, password: 'NewTestPassword123', otp: pin() });
    await call(A.path, f.campusToken, 401);
    await call('auth/me', logged.token, 401);
    await post('auth/login', '', { email: f.email, password }, 401);
  });
  test('teacher review requires principal and fresh one-time email proof', async () => {
    const f = await signup('professor');
    const input = {
      role: 'teacher',
      code: A.code,
      grade: '8',
      employeeId: 'EMP1',
      department: 'ISE',
      subjects: 'Java',
      qualification: 'ME',
      experience: '2 yrs',
      workEmail: f.email,
    };
    await post('access/join', f.campusToken, {...input,grade:undefined},400);
    await post('access/join', f.campusToken, {...input,grade:13},400);
    await post('access/join', f.campusToken, input);
    await post('access/join', f.campusToken, input, 409);
    const application = (await call(A.path + '/admissions', A.token)).requests.find(
      (x) => x.employeeId === 'EMP1',
    );
    assert.equal(application.grade, 8);
    const request = application._id;
    const body = { decision: 'approve', request };
    await post(B.path + '/review', B.token, body, 404);
    await post(A.path + '/review', A.token, body);
    const otp = pin();
    await call(A.path, f.campusToken, 404);
    const path = 'access/requests/' + request + '/verify';
    await post(path, f.campusToken, { otp: '000000' }, 400);
    await post(path, f.campusToken, { otp });
    await post(path, f.campusToken, { otp }, 404);
    assert.equal((await call(A.path, f.campusToken)).role, 'teacher');
    assert.equal((await User.findOne({email:f.email})).role,'instructor');
    assert.equal((await call('auth/me',f.token)).user.role,'student');
    await call('instructor/earnings',f.token,403);
    await call(A.path + '/admissions', f.campusToken, 403);
    const membership=(await call(A.path,A.token)).members.find(m=>m.user?.name==='professor');
    await post(A.path+'/revoke',A.token,{member:membership._id});
    assert.equal((await User.findOne({email:f.email})).role,'student');
    await call(A.path + '/admissions', f.campusToken, 404);
  });
  test('manual review, correction, resubmission, rejection and approval', async () => {
    await assignTeacher(7);
    const f = await signup('reviewer');
    for (const decision of ['correct', 'reject', 'approve']) {
      await post('access/join', f.campusToken, { code: A.code, role: 'student', grade:7, studentId: 'ST200' });
      const request = (await call(A.path + '/classes', classTeacher)).requests.find(
        (x) => x.studentId === 'ST200',
      )._id;
      await post(A.path + '/review', classTeacher, {
        decision,
        request,
        label: 'Grade 7',
        reason: 'Verify ID',
      });
    }
    assert.equal((await call(A.path, f.campusToken)).roster.studentId, 'ST200');
  });
  test('verified migration links both credentials without changing public role', async () => {
    const email = 'migrate@example.org';
    const publicAccount = await account('migrate', 'student');
    const old = await verify(email, await invite(A, email));
    await post('access/link', publicAccount.token, {});
    const otp = pin();
    await post('access/link', publicAccount.token, { otp: '000000' }, 400);
    const fresh = await post('access/link', publicAccount.token, { otp });
    await post('access/link', publicAccount.token, { otp }, 400);
    await call(A.path, old.token, 401);
    await call(A.path, fresh.campusToken);
  });
  test('recreated public login can verify an empty orphan and accept a principal invitation', async () => {
    const original = await signup('returning');
    await User.deleteOne({email:original.email});
    const again = await account('returning','student');
    const school = await post('platform', owner, {name:'Returning School', kind:'School'});
    await post('platform/'+school._id+'/invite',owner,{name:'Returning Principal',contact:original.email});
    await post('access/link',again.token,{});
    const code=pin();
    await post('access/link',again.token,{otp:'000000'},400);
    const linked=await post('access/link',again.token,{otp:code});
    await post('access/link',again.token,{otp:code},400);
    const inbox=await call('access/mine',linked.campusToken);
    assert.equal(inbox.verified,true);
    const path='access/invitations/'+inbox.invites[0]._id;
    await post(path,linked.campusToken,{action:'code'});
    await post(path,linked.campusToken,{action:'accept',otp:pin()});
    assert.equal((await call('institutions/'+school._id,linked.campusToken)).role,'principal');
    await call('access/mine',original.campusToken,401);
  });
  test('same account link succeeds, conflicting and disabled profiles are denied', async () => {
    const f=await signup('linkcheck');
    await post('access/link',f.token,{});
    const linked=await post('access/link',f.token,{otp:pin()});
    assert.equal((await call('access/mine',linked.campusToken)).verified,true);
    await CampusUser.updateOne({login:f.email},{legacyUser:b.id});
    await post('access/link',f.token,{},403);
    await CampusUser.updateOne({login:f.email},{legacyUser:f.user.id,status:'disabled'});
    await post('access/link',f.token,{},403);
  });
  test('six-digit code throttling and five-attempt limit', async () => {
    const f=await signup('throttle');
    const path='access/verify-email';
    await post(path,f.campusToken,{});
    const otp=pin();
    await post(path,f.campusToken,{},429);
    for(let i=0;i<5;i++)await post(path,f.campusToken,{otp:'000000'},400);
    await post(path,f.campusToken,{otp},400);
  });
  test('signup and login work without mail and unverified roster matches require review',async()=>{
    const before=outbox.length;
    const f=await signup('nootp');
    const {campusToken}=await post('auth/login','',{email:f.email,password});
    assert.equal(outbox.length,before);
    assert.equal((await call('access/mine',campusToken)).verified,false);
    await post(A.path+'/import',A.token,{file:'studentId,name,label,email\nST404,Example,5 A,'+f.email,xlsx:false,commit:true});
    const result=await post('access/join',campusToken,{role:'student',grade:5,studentId:'ST404',code:A.code});
    assert.equal(result.state,'pending');
    await call(A.path,campusToken,404);
  });
  test('resend revokes the earlier invitation and preserves institution scope', async () => {
    const old = await invite(A, 'resend@example.org');
    await post(B.path + '/resend', B.token, { invite: old }, 404);
    await post(A.path + '/resend', A.token, { invite: old });
    assert.ok(outbox.at(-1).message.includes(A.code));
    await post('institutions/code', '', { action: 'accept', invite: old }, 400);
  });
}

});
