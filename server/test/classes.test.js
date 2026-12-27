import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import m from 'mongoose';
import jwt from 'jsonwebtoken';
import bcrypt from 'bcryptjs';
import { randomUUID } from 'node:crypto';

assert.match(process.env.TEST_MONGO || '', /^mongodb:\/\/127\.0\.0\.1:\d+$/);
Object.assign(process.env, {
  NODE_ENV: 'test',
  MONGODB_URI: process.env.TEST_MONGO + '/test_' + randomUUID(),
  JWT_SECRET: randomUUID(),
  LIVEKIT_API_KEY: 'fake',
  LIVEKIT_API_SECRET: randomUUID(),
  LIVEKIT_URL: 'wss://example.invalid',
  EMBED_VIDEO_WORKER: 'false',
  INSTITUTIONS_ENABLED: 'true',
  CAMPUS_DELIVERY: 'test',
});
import { execFileSync } from 'node:child_process';
{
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
const server = app.listen(0, '127.0.0.1');
await new Promise((resolve) => server.once('listening', resolve));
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
        : path.startsWith('institutions')
          ? '192.0.2.2'
          : '192.0.2.3',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const data = await r.text();
  assert.equal(r.status, status, path + ' ' + r.status + ' ' + (r.ok ? '' : data.slice(0, 120)));
  return data && r.headers.get('content-type')?.includes('json') ? JSON.parse(data) : null;
}
const { CampusUser, Institution, Membership, Roster } = await import('../src/campusModels.js');
test('student onboarding, class assignments, timetable and tenant boundaries', async () => {
  const school = await Institution.create({ name: 'School', code: 'LL01', activatedAt: new Date() });
  await Institution.collection.updateOne({_id:school._id},{$unset:{tutors:1,periods:1,classVersion:1}});
  const path = 'institutions/' + school.id;
  const base = path + '/classes';
  async function person(name, role, institution = school.id) {
    const user = await CampusUser.create({
      name,
      login: name + '@example.org',
      passwordHash: await bcrypt.hash('FakePassword23', 4),
      verifiedAt: new Date(),
    });
    if (role)
      await Membership.create({ institution, user: user.id, role, start: new Date(), status: 'active' });
    const token = jwt.sign({ sub: user.id, ver: user.tokenVersion }, process.env.JWT_SECRET, {
      issuer: 'learnlive-institutions',
      audience: 'campus',
    });
    return { id: user.id, token, login: user.login };
  }
  const p = await person('Principal', 'principal'),
    a = await person('Alice', 'teacher'),
    b = await person('Brian', 'teacher'),
    s = await person('Student'),
    other = await person('Other', 'teacher', new m.Types.ObjectId());
  const post = (url, user, body, status = 200) => call(url, user.token, status, body);
  const view = (user) => call(base, user.token);
  const initial = await view(p);
  assert.equal(initial.teachers.length, 2);
  assert.deepEqual(initial.tutors, []);
  await post(base+'/assign',a,{grade:7,teacher:a.id},403);
  await post(base+'/assign',p,{grade:'7',teacher:a.id});
  assert.equal((await view(p)).tutors.find(t=>t.grade===7).name,'Alice');
  await post(base+'/assign',p,{grade:7,teacher:null});
  const join = { code: school.code, studentId: 'ST01', role: 'student' };
  await Roster.create({
    institution: school.id,
    studentId: join.studentId,
    email: s.login,
    label: 'Grade 5 A',
  });
  await post('access/join', s, join, 400);
  await post('access/join', s, { ...join, grade: 13 }, 400);
  assert.equal((await post('access/join', s, { ...join, grade: '5' })).state, 'pending');
  assert.equal((await view(a)).requests.length, 0);
  assert.deepEqual((await view(p)).unassigned, [5]);
  assert.equal((await view(a)).unassigned, undefined);
  const assign = (user, teacher, status) =>
    post(base + '/assign', user, { grade: 5, teacher: teacher.id }, status);
  await assign(a, b, 403);
  await assign(p, other, 403);
  await assign(p, a);
  assert.deepEqual((await view(p)).unassigned, []);
  const request = (await view(a)).requests[0]._id;
  assert.equal((await call(path + '/admissions', p.token)).requests.length, 0);
  const approve = (user, status) =>
    post(path + '/review', user, { request, decision: 'approve' }, status);
  await approve(p, 403);
  await approve(b, 403);
  await assign(p, b);
  await approve(a, 403);
  await approve(b);
  assert.equal((await view(s)).ownGrade, 5);
  const slot = { grade: 5, day: 1, start: '09:00', end: '10:00', subject: 'Math' };
  const add = (user, changes = {}, status) =>
    post(base + '/period', user, { ...slot, ...changes }, status);
  await add(s, {}, 403);
  await add(other, {}, 403);
  await add(a);
  await add(b, { start: '09:30' }, 409);
  await add(a, { grade: 6 }, 409);
  await add(b, { grade: 6 });
  const periods = (await view(s)).periods;
  assert.equal(periods.length, 1);
  assert.equal(periods[0].subject, 'Math');
  await post(base + '/period', b, { remove: periods[0]._id }, 403);
  await post(base + '/period', a, { remove: periods[0]._id });
  assert.equal((await view(s)).periods.length, 0);
  await post(path + '/revoke', p, { member: (await Membership.findOne({ user: b.id })).id });
  assert.equal((await view(p)).tutors.length, 0);
  assert.equal((await view(p)).periods.length, 0);
});
test('Phase 2: academic roles, publication, reconciliation, transfers and scoped live entry',async()=>{
 const {DateTime}=await import('luxon');
 const {Session}=await import('../src/campusModels.js');
 const {reconcile}=await import('../src/academics.js');
 const school=await Institution.create({name:'Phase Two',code:'LL02',activatedAt:new Date()});
 const url='institutions/'+school.id+'/academics';
 async function person(role,grade){
  const u=await CampusUser.create({name:role,login:randomUUID()+'@example.org',passwordHash:'!',verifiedAt:new Date()});
  await Membership.create({institution:school.id,user:u.id,role,start:new Date(),status:'active'});
  if(grade)await Roster.create({institution:school.id,user:u.id,studentId:u.id,grade});
  return {id:u.id,token:jwt.sign({sub:u.id,ver:u.tokenVersion},process.env.JWT_SECRET,{issuer:'learnlive-institutions',audience:'campus'})};
 }
 const p=await person('principal'),a=await person('teacher'),b=await person('teacher'),s=await person('student',7),other=await person('student',8);
 const post=(u,d,status=200)=>call(url,u.token,status,d);
 const get=u=>call(url,u.token);
 const now=DateTime.utc(),date=now.plus({days:1}).toISODate(),to=now.plus({days:25}).toISODate();
 const groupBody={action:'group',year:'2026',kind:'School',grade:7,section:'A',from:now.toISODate(),to,zone:'UTC',days:[1,2,3,4,5,6,7],holidays:[now.plus({days:8}).toISODate()],breaks:[['12:00','13:00']]};
 await post(a,groupBody,403);await post(p,groupBody);
 const group=(await get(a)).groups[0].id;
 const courseBody={action:'course',group,title:'Fractions',subject:'Maths',elective:false};
 await post(s,courseBody,403);await post(a,courseBody);
 const course=(await get(a)).courses[0].id;
 assert.equal((await get(other)).courses.length,0);
 const slot={course,date,weekly:true,until:to,online:true,room:'Hall',start:'09:00',end:'10:00'};
 await post(b,{...slot,action:'preview'},403);
 await post(a,{...slot,start:'11:30',end:'12:30',action:'preview'},409);
 const {dates}=await post(a,{...slot,action:'preview'});
 assert.equal(dates.length,3);
 const publish = {...slot,action:'schedule',dates};
 const sameSlot=await Promise.all([1,2].map(()=>fetch('http://127.0.0.1:'+server.address().port+'/api/'+url,{
 method:'POST',headers:{Authorization:'Bearer '+a.token,'Content-Type':'application/json'},body:JSON.stringify(publish)
 })));
 assert.deepEqual(sameSlot.map(r=>r.status).sort(),[200,409]);
 await post(a,{...slot,action:'preview'},409);
 await post(a,{...slot,start:'10:00',end:'11:00',action:'preview'});
 await reconcile(school.id);
 assert.equal(await Session.countDocuments({institution:school.id}),3);
 const week=now.weekday===7?1:0;
 const weekOf=u=>call(url+'?week='+week,u.token);
 const first=(await weekOf(s)).lessons[0];
 assert.equal(first.subject,'Maths');assert.equal((await weekOf(other)).lessons.length,0);
 await post(p,{action:'move',session:first.id,date,start:'10:00',end:'11:00',teacher:b.id,room:'B'});
 assert.equal((await weekOf(b)).lessons[0].room,'B');
 await post(a,{action:'cancel',session:first.id},403);
 await post(b,{action:'cancel',session:first.id});
 await reconcile(school.id);assert.equal((await weekOf(s)).lessons[0].cancelled,true);
 await post(p,{...groupBody,kind:'College',programme:'BE',department:'ISE',section:'E1',grade:2});
 const college=(await get(p)).groups[1].id;
 await post(p,{action:'enroll',group:college,user:s.id,from:now.toISODate(),to});
 assert.equal((await get(s)).courses.length,0);
 const live=await Session.create({institution:school.id,course,group,slot:randomUUID(),date:now.toISODate(),teacher:a.id,starts:new Date(Date.now()-60000),ends:new Date(Date.now()+180000),online:true});
 await call(url+'/join',other.token,403,{session:live.id});
 const host=await call(url+'/join',a.token,200,{session:live.id});
 assert.equal(jwt.decode(host.token).video.canPublish,true);
 await post(b,{action:'register',session:live.id},409);
 await post(a,{action:'register',session:live.id});
 await post(a,{action:'cancel',session:live.id},409);
});
