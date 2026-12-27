import Academics from './Academics';
import { Classes, GradeSelect, ClassTeachers } from "./Classes";
import { storage, clearSession } from '../session';
import { Onboarding, Admissions, Decision } from './Access';
import { useNavigate } from 'react-router-dom';
import React, { useEffect, useState, useRef } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import './Campus.css';

const key = 'll-campus';
const date = (value) => new Date(value).toLocaleString('en-IN');
const fields = (form) => Object.fromEntries(new FormData(form));
function Field({ label, ...props }) {
  return (
    <label>
      {label}
      <input required {...props} />
    </label>
  );
}

function Overview({ me, data, choose, selected }) {
  const owner = me.owner,
    principal = data?.role === 'principal';
  const counts = owner
    ? [
        [me.schools.length, 'Institutions'],
        [me.schools.filter((x) => x.activatedAt && !x.suspended).length, 'Active'],
        [me.pending.filter((x) => new Date(x.expires) > new Date()).length, 'Open invitations'],
        [me.schools.filter((x) => x.suspended).length, 'Suspended'],
      ]
    : principal
      ? [
          [data.members.filter((x) => x.role === 'teacher').length, 'Teachers'],
          [data.members.filter((x) => x.role === 'student').length, 'Students'],
          [data.pending.filter((x) => new Date(x.expires) > new Date()).length, 'Open invitations'],
        ]
      : data?.role === 'student'
        ? [
            [data.roster?.label || '—', 'Class or batch'],
            [data.roster?.studentId || '—', 'Student ID'],
            [data.classes?.periods.length ?? '—', 'Weekly lessons'],
          ]
        : data?.role === 'teacher'
          ? [
              [data.classes?.requests.length ?? '—', 'Student requests'],
              [me.schools.find((s) => s._id === selected)?.code, 'Institution code'],
              [new Date(data.joinedAt).toLocaleDateString('en-IN'), 'Member since'],
            ]
          : null;
  return (
    <>
      {counts && (
        <div className="llStats">
          {counts.map(([n, label]) => (
            <div key={label}>
              <b>{n}</b>
              {label}
            </div>
          ))}
        </div>
      )}
      {(owner || me.schools.length > 1) && me.schools.length > 0 && (
        <div className="llDirectory">
          {me.schools.map((s) => (
            <button key={s._id} aria-pressed={selected === s._id} onClick={() => choose(s._id)}>
              <span>{s.code}</span>
              <strong>{s.name}</strong>
              <span>
                {owner
                  ? s.suspended
                    ? 'Suspended'
                    : s.activatedAt
                      ? 'Active'
                      : 'Awaiting principal'
                  : s.role}
              </span>
            </button>
          ))}
        </div>
      )}
    </>
  );
}
function Invite({ owner, submit, principals = [] }) {
  const [role, setRole] = useState('teacher');
  return (
    <form onSubmit={submit}>
      <h2>{owner ? 'Invite principal' : 'Add to roster'}</h2>
      {!owner && (
        <label>
          Role
          <select name="role" value={role} onChange={(e) => setRole(e.target.value)}>
            <option value="teacher">Instructor</option>
            <option value="student">Student</option>
          </select>
        </label>
      )}
      {owner && principals.length > 0 && (
        <label>
          Principal assignment
          <select name="replaces">
            <option value="">Add principal</option>
            {principals.map((p) => (
              <option key={p._id} value={p._id}>
                Replace {p.user?.name} upon acceptance
              </option>
            ))}
          </select>
        </label>
      )}
      <Field label="Full name" name="name" minLength={2} maxLength={80} />
      {owner && <small>Send an invitation by email. Recipients can register before accepting.</small>}
      <Field
        label={
          owner
            ? 'Principal email'
            : role === 'teacher'
              ? 'Instructor email'
              : 'Email or guardian mobile with country code'
        }
        name="contact"
        type={owner || role === 'teacher' ? 'email' : 'text'}
        placeholder={owner || role === 'teacher' ? 'name@example.org' : '+91…'}
      />
      {role === 'student' && (
        <>
          <Field label="Student ID or USN" name="studentId" pattern="[A-Za-z0-9_\-]{2,32}" />
          <GradeSelect name="label" />
          <small>
            Students using a family mobile sign in with the institution code and ID, for example
            SPS/1042.
          </small>
        </>
      )}
      <button>Send invitation</button>
    </form>
  );
}
export default function Campus() {
  const nav = useNavigate();
  const token = storage().getItem(key);
  const [tab,setTab]=useState('Today');
  const [mine, setMine] = useState(null);
  const [me, setMe] = useState(null),
    [selected, select] = useState(() => sessionStorage.getItem('ll-focus') || ''),
    [data, setData] = useState(null);
  const [busy, setBusy] = useState(false),
    [message, note] = useState('');
  const [search, setSearch] = useState('');
  const serial = useRef(0);
  const [classState, setClassState] = useState({});
  async function loadClasses(id, valid) {
    try {
      const info = await request('/institutions/' + id + '/classes');
      if (!Array.isArray(info?.tutors) || !Array.isArray(info?.periods) || !Array.isArray(info?.teachers))
        throw Error('Unexpected class response');
      if (valid()) setClassState({id, info});
    } catch (err) {
      const status = err.response?.status;
      const failure = status === 404 && err.response?.data?.error ? 'This institution is unavailable. Refresh your institutions or check its status with the super admin.'
        : status === 404 ? 'The running API is missing the class route. Restart the updated server and check the frontend API address.'
        : status === 403 ? 'Principal access is required for this institution.'
        : status === 401 ? 'Session expired. Sign in again.'
        : 'Could not load class teachers. Check the API connection and retry.';
      if (valid()) setClassState({id, failure});
    }
  }
  function clear() {
    serial.current++;
    clearSession();
    window.location.replace('/login');
  }
  async function request(url, body, headers = {}) {
    const r = await api({
      url,
      method: body ? 'post' : 'get',
      data: body,
      skipPublicAuth: true,
      timeout: 35000,
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...headers },
    });
    return r.data;
  }
  async function task(fn) {
    const n = ++serial.current;
    setBusy(true);
    note('');
    try {
      await fn(() => serial.current === n);
    } catch (e) {
      if (n !== serial.current) return;
      if (token && e.response?.status === 401 && token === storage().getItem(key)) clear();
      note(e.response?.data?.error || 'Request failed. Check your connection or retry later.');
    } finally {
      if (serial.current === n) setBusy(false);
    }
  }
  async function refresh(valid, choice = selected) {
    sessionStorage.removeItem('ll-focus');
    setClassState({});
    setData(null);
    setMine(null);
    const person = await request('/institutions');
    const list = person.owner ? await request('/platform') : person;
    if (!valid()) return;
    const school = list.schools.find((x) => x._id === choice) || list.schools.find((x) => x.role === 'principal') || list.schools[0];
    setMe({ ...person, ...list });
    if (school?._id !== selected) setSearch('');
    select(school?._id || '');
    const isPrincipal = !person.owner && school?.role === 'principal';
    const inboxPromise = person.owner ? null : request('/access/mine');
    if (isPrincipal) {
      void loadClasses(school._id, valid);
      inboxPromise.then(result => { if (valid()) setMine(result); }, () => {
        if (valid()) note('Invitations could not load. Select Refresh to retry.');
      });
    }
    const inbox = isPrincipal ? null : await inboxPromise;
    if (!valid()) return;
    if (!isPrincipal) setMine(inbox);
    if (school && !person.owner) {
      const detail = await request('/institutions/' + school._id);
      if (valid()) {
        setData(detail);
        if (detail.role === 'principal') {
          request('/institutions/' + school._id + '/admissions').then(
            admissions => { if (valid()) setData(prev => ({...prev, admissions})); },
            () => { if (valid()) setData(prev => ({...prev, admissionsUnavailable:true})); }
          );
        } else {
          request('/institutions/' + school._id + '/classes').then(
            classes => { if (valid()) setData(prev => ({...prev, classes})); },
            () => { if (valid()) setData(prev => ({...prev, classesUnavailable:true})); }
          );
        }
        nav('/dashboard/' + (detail.role === 'teacher' ? 'instructor' : detail.role), { replace: true });
      }
    } else if (valid()) {
      nav(
        person.owner
          ? '/dashboard/platform'
          : inbox.requests.some((r) => ['pending', 'otp'].includes(r.state))
            ? '/access-pending'
            : '/onboarding',
        { replace: true },
      );
    }
  }
  useEffect(() => {
    if (token) task(refresh);
    return () => {
      serial.current++;
    };
  }, [token]);
  const school = me?.schools.find((x) => x._id === selected);
  const path = (me?.owner ? '/platform/' : '/institutions/') + selected;
  useEffect(()=>{
    if (!school || me?.owner || busy) return;
    let alive=true, running=false;
    async function poll(){
      if(!alive||running||document.hidden)return;
      running=true;
      try {
        const classes=await request(path+'/classes');
        if(!alive)return;
        if(school.role==='principal')setClassState({id:selected,info:classes});
        else setData(value=>value?{...value,classes,classesUnavailable:false}:value);
      } catch(e) {
        if(alive&&[401,403,404].includes(e.response?.status))task(refresh);
      } finally {running=false}
    }
    const timer=setInterval(poll,15000);
    window.addEventListener('focus',poll);
    return ()=>{alive=false;clearInterval(timer);window.removeEventListener('focus',poll)};
  },[selected,busy,school?.role]);
  const weekly = school?.role==='principal' ? (classState.id===selected?classState.info?.periods:[]) : data?.classes?.periods;
  const pending = me?.owner ? me.pending.filter((i) => i.institution === selected) : data?.pending;
  function save(url, body, label = 'Saved', headers) {
    task(async (valid) => {
      const result = await request(url, body, headers);
      if (valid()) {
        await refresh(valid, url === '/platform' ? result._id : result.institution || selected);
        if (valid())
          note(
            result.delivery==='file' ? 'Saved locally in the API temp folder. No email sent. Set CAMPUS_DELIVERY=smtp and restart the API.' :
            result.delivered === false
              ? 'Decision saved. Delivery failed. The applicant can check access requests and resend the code.'
              : label,
          );
      }
    });
  }
  function submit(url, label) {
    return (e) => {
      e.preventDefault();
      const body = fields(e.currentTarget);
      if (body.replaces === '') delete body.replaces;
      save(url, body, label);
    };
  }
  function reload(message) {
    task(async (valid) => {
      await refresh(valid);
      if (valid) note(message);
    });
  }
  return (
    <div className="campus">
      <header>
        <Link to="/">LearnLive ↗</Link>
        <span>Institutions</span>
        {token && (
          <button
            disabled={busy}
            onClick={async () => {
              setBusy(true);
              await Promise.allSettled([
                request('/institutions/logout', {}),
                ...(storage().getItem('ll-token')
                  ? [api.post('/auth/logout', {}, { timeout: 6000 })]
                  : []),
              ]);
              clear();
            }}
          >
            Sign out
          </button>
        )}
      </header>
      <main>
        <small>LEARNLIVE / {me?.owner ? 'PLATFORM' : 'WORKSPACE'}</small>
        <h1>
          {me?.owner
            ? 'Super admin dashboard'
            : {
                principal: 'Principal dashboard',
                student: 'Student dashboard',
                teacher: 'Instructor dashboard',
              }[data?.role || school?.role] || 'My institutions'}
        </h1>
        <p role="status">{busy ? 'Working…' : message}</p>
        <fieldset disabled={busy}>
          <>
            {me && (me.owner || tab==='Today') && (
              <Overview
                me={me}
                data={data}
                selected={selected}
                choose={(choice) => {
                  setTab('Today'); select(choice);
                  task((valid) => refresh(valid, choice));
                }}
              />
            )}
            <div className="bar">
              {me?.schools.length > 0 && (
                <label>
                  Institution
                  <select
                    value={selected}
                    onChange={(e) => {
                      const value = e.target.value;
                      setTab('Today'); select(value);
                      task((valid) => refresh(valid, value));
                    }}
                  >
                    {me.schools.map((s) => (
                      <option key={s._id} value={s._id}>
                        {s.name} · {s.code}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <button className="minor" onClick={() => task(refresh)}>
                Refresh
              </button>
            </div>
            {school && !me?.owner && <Academics key={'term-'+selected+'-'+school.role} {...{school,path,request,tab,setTab,weekly}} />}
            {tab==='Class teachers' && !me?.owner && school?.role === 'principal' && (
              <ClassTeachers key={'assign-'+selected} school={school} save={save}
                info={classState.id === selected ? classState.info : null}
                failure={classState.id === selected ? classState.failure : null}
                retry={() => task(refresh)} />
            )}
            {mine && (!school || tab==='Institution' || mine.pendingInvitation || mine.invites.length>0 || mine.requests.some(r=>r.state==='otp')) && (
              <Onboarding mine={mine} save={save} request={request} reload={reload} joined={!!school} />
            )}
            {tab==='Timetable' && data?.role === 'principal' && classState.id === selected && classState.info &&
              <Classes key={'schedule-'+selected} data={{...data, classes:classState.info}} path={path} save={save} Decision={Decision} />}
            {['Timetable','Student requests'].includes(tab) && data?.classes && <Classes tab={tab} key={'schedule-'+selected} data={data} path={path} save={save} Decision={Decision} />}
            {data?.classesUnavailable && <p role="status">Class information could not load. Select Refresh to retry.</p>}
            {data?.admissionsUnavailable && <p role="status">Admissions could not load. Select Refresh to retry.</p>}
            {tab==='Admissions' && data?.admissions && (
              <Admissions
                key={'admissions-' + selected}
                path={path}
                school={school}
                details={data.admissions}
                request={request}
                save={save}
                reload={reload}
              />
            )}
            {me?.owner && (
              <details open={!school}>
                <summary>＋ Register institution</summary>
                <form
                  onSubmit={submit(
                    '/platform',
                    'Registered. Select the institution to invite its principal.',
                  )}
                >
                  <Field label="Institution name" name="name" />
                  <label>
                    Location
                    <input name="location" maxLength={160} />
                  </label>
                  <label>
                    Academic year
                    <input name="year" placeholder="2026–2027" />
                  </label>
                  <label>
                    Contact number
                    <input name="phone" type="tel" />
                  </label>
                  <small>A unique institution code will be generated automatically.</small>
                  <label>
                    Type
                    <select name="kind">
                      {[
                        'School',
                        'PU College',
                        'Degree College',
                        'Engineering College',
                        'Coaching Institute',
                      ].map((k) => (
                        <option key={k}>{k}</option>
                      ))}
                    </select>
                  </label>
                  <button>Register</button>
                </form>
              </details>
            )}
            {me && !school && !me.owner && (
              <p>Join with an institution code, accept an invitation or continue independently.</p>
            )}
            {school && (me.owner || tab==='Institution') && (
              <div className="columns" key={selected}>
                <section>
                  <small>
                    {school.kind} / {school.code}
                  </small>
                  <h2>{school.name}</h2>
                  {me.owner && (
                    <p>{[school.location, school.year, school.phone].filter(Boolean).join(' · ')}</p>
                  )}
                  {me.owner ? (
                    <>
                      <p>
                        Database {me.database ? 'online' : 'unavailable'} ·{' '}
                        {school.suspended
                          ? 'Suspended'
                          : school.activatedAt
                            ? 'Activated ' + date(school.activatedAt)
                            : 'Awaiting principal'}
                      </p>
                      <h3>Principals</h3>
                      {me.principals
                        .filter((p) => p.institution === selected)
                        .map((p) => (
                          <article key={p._id}>{p.user?.name}</article>
                        ))}
                      {!me.principals.some((p) => p.institution === selected) && (
                        <p>No principal has accepted yet.</p>
                      )}
                      <button
                        className="minor"
                        onClick={() => save(path + '/status', { suspended: !school.suspended })}
                      >
                        {school.suspended ? 'Reactivate' : 'Suspend'}
                      </button>
                      {new Date(school.supportUntil) > new Date() && (
                        <button
                          onClick={() =>
                            task(async (valid) => {
                              const r = await request(path + '/support');
                              if (valid()) note(r.activeMembers + ' active members');
                            })
                          }
                        >
                          View approved support count
                        </button>
                      )}
                    </>
                  ) : (
                    <>
                      <p>
                        {me.name} · {data?.role}
                      </p>
                      {['teacher', 'student'].includes(data?.role) && (
                        <div className="llProfile">
                          <small>ACTIVE MEMBERSHIP</small>
                          <h3>{data.role === 'teacher' ? 'Teaching workspace' : 'My enrollment'}</h3>
                          <p>
                            {data.role === 'teacher'
                              ? 'Your teaching account is active. Use the institution selector to switch workplaces.'
                              : 'Your institution manages your roster. Contact the principal to correct your details.'}
                          </p>
                          <Link to="/#space">Public LMS learning space ↗</Link>
                        </div>
                      )}
                      {data?.role === 'principal' && (
                        <>
                          <button
                            className="minor"
                            onClick={() =>
                              save(path + '/support', {
                                allow: !(new Date(data.supportUntil) > new Date()),
                              })
                            }
                          >
                            {new Date(data.supportUntil) > new Date()
                              ? 'End support access'
                              : 'Share member count with owner for one hour'}
                          </button>
                          <h3>Members · {data.members.length}</h3>
                          <input
                            type="search"
                            aria-label="Find a member"
                            placeholder="Search name, role, class or ID"
                            value={search}
                            onChange={(e) => setSearch(e.target.value)}
                          />
                          {data.members
                            .filter((x) => {
                              const r = data.roster.find((r) => r.user === x.user?._id);
                              return [x.user?.name, x.role, r?.label, r?.studentId]
                                .join(' ')
                                .toLowerCase()
                                .includes(search.trim().toLowerCase());
                            })
                            .map((x) => {
                              const row = data.roster.find((r) => r.user === x.user?._id);
                              return (
                                <article key={x._id}>
                                  {x.user?.name} · {x.role} {row && row.label + ' / ' + row.studentId}
                                  <button
                                    className="minor"
                                    onClick={() => save(path + '/revoke', { member: x._id })}
                                  >
                                    Revoke
                                  </button>
                                </article>
                              );
                            })}
                          <details>
                            <summary>Recent activity</summary>
                            {data.events.map((e) => (
                              <p key={e._id}>
                                {e.action} · {date(e.createdAt)}
                              </p>
                            ))}
                          </details>
                        </>
                      )}
                    </>
                  )}
                </section>
                {(me.owner || data?.role === 'principal') && (
                  <div>
                    {!school.suspended && (
                      <Invite
                        principals={me.principals?.filter((p) => p.institution === selected)}
                        owner={me.owner}
                        submit={submit(path + '/invite', 'Invitation sent')}
                      />
                    )}
                    <h3>Pending invitations</h3>
                    {!pending?.length && <p>No pending invitations.</p>}
                    {pending?.map((i) => (
                      <article key={i._id}>
                        {i.name} ·{' '}
                        {new Date(i.expires) < new Date() ? 'Expired' : 'Expires ' + date(i.expires)}
                        <button
                          className="minor"
                          onClick={() => save(path + '/resend', { invite: i._id }, 'Invitation sent')}
                        >
                          Resend
                        </button>
                        <button
                          className="minor"
                          onClick={() => save(path + '/cancel', { invite: i._id })}
                        >
                          Revoke
                        </button>
                      </article>
                    ))}
                  </div>
                )}
                {data?.activity && (
                  <section>
                    <small>MY ACCOUNT</small>
                    <h2>Membership history</h2>
                    <p>Current role since {date(data.joinedAt)}</p>
                    {data.activity.map((e) => (
                      <article key={e._id}>
                        {e.action === 'joined' ? 'Invitation accepted' : 'Principal access granted'}
                        <small>{date(e.createdAt)}</small>
                      </article>
                    ))}
                    <button
                      className="minor"
                      onClick={() =>
                        navigator.clipboard
                          ? navigator.clipboard
                              .writeText(school.code)
                              .then(() => note('Institution code copied'))
                              .catch(() => note('Your institution code is ' + school.code))
                          : note('Your institution code is ' + school.code)
                      }
                    >
                      Copy institution code
                    </button>
                  </section>
                )}
              </div>
            )}
          </>
        </fieldset>
      </main>
    </div>
  );
}
