import { GradeSelect } from "./Classes";
import React, { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { api } from '../api';
import { storage, startSession } from '../session';

const values = (e) => Object.fromEntries(new FormData(e.currentTarget));
const error = (e) =>
  e.response?.data?.error ||
  (e.response?.status === 429
    ? 'Too many attempts. Please wait before retrying.'
    : 'Connection unavailable. Try again.');
const go = (path) => window.location.replace(path);
const codeField = (
  <label>
    Verification code
    <input
      name="otp"
      inputMode="numeric"
      autoComplete="one-time-code"
      required
      pattern="[0-9]{6}"
      placeholder="6-digit code"
    />
  </label>
);
const publicPost = async (url, body) =>
  (await api.post(url, body, { skipPublicAuth: true, timeout: 20000 })).data;
export function Login({ mode }) {
  const [sent, setSent] = useState(false),
    [busy, lock] = useState(false),
    [msg, note] = useState(''),
    [visible, toggle] = useState(false);
  const login = mode === 'login',
    signup = mode === 'signup',
    activate = mode === 'activate',
    reset = mode === 'reset';
  async function submit(e) {
    e.preventDefault();
    if (busy) return;
    const fields = values(e),
      resend = e.nativeEvent.submitter?.value === 'resend';
    const { email, password, otp, confirm, mobile, name, invite } = fields;
    lock(true);
    note('');
    try {
      if (!login && !resend && (!reset || sent) && password !== confirm)
        throw new Error('Passwords do not match.');
      if (
        !login &&
        !resend &&
        password &&
        (!/[A-Z]/.test(password) ||
          !/[a-z]/.test(password) ||
          !/[0-9]/.test(password) ||
          new TextEncoder().encode(password).length > 72)
      )
        throw Error('Use uppercase, lowercase and a digit, within 72 bytes.');
      if (signup || login) {
        const result = signup
          ? await publicPost('/auth/register', {name,email,password,mobile:mobile || undefined})
          : await publicPost('/auth/login', {email,password});
        sessionStorage.removeItem("ll-join-draft");
        startSession(result, !!fields.remember);
        if (signup) sessionStorage.setItem('ll-created', '1');
        go(signup ? '/onboarding' : result.campusToken ? '/institutions' :
           result.user?.role === 'student' ? '/onboarding' : '/#space');
        return;
      }
      if ((activate || reset) && (!sent || resend)) {
        if (reset && !email.includes('@'))
          await publicPost('/institutions/code', { action: 'recover', login: email });
        else if (activate)
          await publicPost('/institutions/code', { action: 'accept', login: email, invite });
        else await publicPost('/access/code', { email, purpose: mode });
        setSent(true);
        note('Check your inbox for a six-digit code. It expires in five minutes.');
        return;
      }
      if (reset) {
        if (email.includes('@')) await publicPost('/access/reset', { email, password, otp });
        else
          await publicPost('/institutions/verify', { action: 'recover', login: email, password, otp });
        go('/login?reset=1');
        return;
      }
      if (activate) {
        const {token}=await publicPost('/institutions/verify', {
          action:'accept',login:email,password,invite,otp
        });
        startSession({campusToken:token},false);
        go('/institutions');
      }
    } catch (e) {
      note(e.isAxiosError ? error(e) : e.message);
    } finally {
      lock(false);
    }
  }
  return (
    <div className="campus llAuth">
      <header>
        <Link to="/">LearnLive ↗</Link>
        <span>Account access</span>
      </header>
      <main className="llAccess">
        <div>
          <small>LEARNLIVE / ACCOUNT</small>
          <h1>
            {login
              ? 'Welcome back'
              : signup
                ? 'Create your account'
                : reset
                  ? 'Reset password'
                  : 'Activate mobile account'}
          </h1>
          <p>
            {login
              ? 'One sign-in for your courses and institutions.'
              : activate
                ? 'Use the login and invitation ID from your message.'
                : signup ? 'Create your account and choose an institution or continue independently.' : 'Verify your email to continue.'}
          </p>
          {login && <Link to="/signup">New here? Create an account ↗</Link>}
        </div>
        <form onSubmit={submit}>
          <fieldset disabled={busy} className="llForm">
            {signup && (
              <label>
                Full name
                <input required name="name" minLength={2} maxLength={80} autoComplete="name" />
              </label>
            )}
            {activate && (
              <label>
                Invitation ID
                <input name="invite" required readOnly={sent} />
              </label>
            )}
            <label>
              {login || reset
                ? 'Email, mobile or institution code/student ID'
                : activate
                  ? 'Login from your invitation'
                  : 'Email'}
              <input
                type={login || activate || reset ? 'text' : 'email'}
                name="email"
                autoComplete="username"
                placeholder="Email"
                required
                readOnly={sent}
              />
            </label>
            {signup && (
              <label>
                Mobile (optional)
                <input name="mobile" type="tel" placeholder="+91…" pattern="[+][1-9][0-9]{7,14}" />
              </label>
            )}
            {(!reset || sent) && (
              <>
                <label>
                  Password
                  <div className="llPassword">
                    <input
                      name="password"
                      type={visible ? 'text' : 'password'}
                      required
                      placeholder="Password"
                      minLength={login ? 1 : 12}
                      maxLength={login ? 128 : 72}
                      autoComplete={login ? 'current-password' : 'new-password'}
                    />
                    <button type="button" onClick={() => toggle(!visible)}>
                      {visible ? 'Hide' : 'Show'}
                    </button>
                  </div>
                </label>
                {!login && (
                  <>
                    <small>Use at least 12 characters with uppercase, lowercase and a number.</small>
                    <label>
                      Confirm password
                      <input
                        name="confirm"
                        type={visible ? 'text' : 'password'}
                        required
                        autoComplete="new-password"
                      />
                    </label>
                  </>
                )}
              </>
            )}
            {login && (
              <div className="llRow">
                <label>
                  <input type="checkbox" name="remember" /> Remember me
                </label>
                <Link to="/reset">Forgot password?</Link>
              </div>
            )}
            {(reset || activate) && sent && codeField}
            <span role="status">
              {busy
                ? 'Working…'
                : msg ||
                  (login && location.search === '?reset=1' ? 'Password updated. Sign in again.' : '')}
            </span>
            <button>
              {login
                ? 'Sign in'
                : signup
                  ? 'Create account'
                  : !sent
                    ? 'Send code'
                    : reset ? 'Update password' : 'Activate account'}
            </button>
            {sent && (
              <button className="minor" value="resend" formNoValidate>
                Resend code after 60 seconds
              </button>
            )}
            {login ? (
              <Link to="/activate">Have a mobile invitation?</Link>
            ) : (
              <Link to="/login">Back to sign in</Link>
            )}
          </fieldset>
        </form>
      </main>
    </div>
  );
}
function Created() {
  const [created] = useState(() => sessionStorage.getItem('ll-created') === '1');
  useEffect(() => {sessionStorage.removeItem('ll-created')}, []);
  return created ? <p role="status">Account created. You’re signed in.</p> : null;
}

export function Connect() {
  const [busy, lock] = useState(false);
  const draft = React.useRef(null);
  const [info, set] = useState(null),
    [sent, mark] = useState(false),
    [msg, note] = useState('');
  useEffect(() => {
    api
      .get('/access/session')
      .then(({ data }) => {
        if (data.campusToken) {
          storage().setItem('ll-campus', data.campusToken);
          go('/institutions');
        } else set(data);
      })
      .catch((e) => note(error(e)));
  }, []);
  async function link(body) {
    if (busy) return;
    lock(true);
    try {
      const { data } = await api.post('/access/link', body);
      if (data.campusToken) {
        storage().setItem('ll-campus', data.campusToken);
        if (draft.current) {
          const fields = Object.fromEntries(new FormData(draft.current));
          sessionStorage.setItem('ll-join-draft', JSON.stringify({ email: data.email || info.email, fields }));
        }
        go('/institutions');
      } else {
        mark(true);
        note(deliveryNote(data));
      }
    } catch (e) {
      note(error(e));
    } finally { lock(false); }
  }
  return (
    <div className="campus">
      <header><Link to="/">LearnLive ↗</Link></header>
      <main>
        <h1>Join an institution</h1>
        <Created />
        {info?.owner ? <Link to="/login">Sign in as platform owner</Link> :
          <div className="llJoin llAdmissions">
            <Join draft={draft} />
            <div>
              <form onSubmit={e=>{e.preventDefault();link(values(e))}}>
                <h2>Email verification</h2>
                <strong>{info?.email}</strong>
                {sent && codeField}
                <button disabled={busy || !info}>{sent ? 'Verify email' : 'Send verification code'}</button>
                {sent && <button type="button" disabled={busy} onClick={()=>link({})}>Resend after 60 seconds</button>}
                <span role="status">{msg}</span>
              </form>
              <h2>Invitations received</h2>
              <p>Verify your email to view private invitations.</p>
            </div>
          </div>}
      </main>
    </div>
  );
}

export function Decision({ row, save, path }) {
  const [choice, set] = useState(row.state === 'otp' ? 'cancel' : 'approve');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        save(path + '/review', { request: row._id, decision: choice, ...values(e) }, 'Decision saved');
      }}
    >
      <strong>
        {row.user?.name} · {row.role === 'teacher' ? 'Instructor' : 'Student'}
      </strong>
      <span>{row.user?.contact}</span>
      {row.role === 'teacher' ? (
        <dl>
          {Object.entries({
            'Requested class': row.grade ? 'Class ' + row.grade : 'Not specified',
            Employee: row.employeeId,
            Department: row.department,
            Qualification: row.qualification,
            Subjects: row.subjects,
            Experience: row.experience,
            'Work email': row.workEmail,
          }).map(([key, v]) => (
            <div key={key}>
              <dt>{key}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      ) : (
        <span>Class {row.grade} · Student ID {row.studentId}</span>
      )}
      {row.state === 'otp' ? (
        <p>Approved · email verification pending</p>
      ) : (
        <label>
          Decision
          <select value={choice} onChange={(e) => set(e.target.value)}>
            <option value="approve">Approve</option>
            <option value="correct">Request changes</option>
            <option value="reject">Reject</option>
          </select>
        </label>
      )}
      {choice !== 'approve' ? (
        <label>
          Reason
          <input required name="reason" />
        </label>
      ) : row.role === 'student' ? (
        <small>Approval enrolls this student in Class {row.grade}.</small>
      ) : (
        <small>
          Check employment details before approving. A verification code goes to the account email.
        </small>
      )}
      <button>{choice === 'cancel' ? 'Withdraw approval' : 'Submit decision'}</button>
    </form>
  );
}
function ImportRoster({ request, path, reload }) {
  const [file, set] = useState(null),
    [preview, show] = useState(null),
    [message, note] = useState(''),
    [busy, lock] = useState(false);
  async function upload(commit) {
    if (!file) return;
    lock(true);
    note('');
    try {
      const xlsx = /\.xlsx$/i.test(file.name);
      if (file.size > 580000) throw Error('Choose a file under 580 KB.');
      let content = xlsx ? null : await file.text();
      if (xlsx) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        let s = '';
        for (const n of bytes) s += String.fromCharCode(n);
        content = btoa(s);
      }
      const result = await request(path + '/import', { file: content, xlsx, commit });
      if (result.committed) {
        show(null);
        set(null);
        reload('Imported ' + result.count + ' students.');
      } else show(result);
    } catch (e) {
      note(e.isAxiosError ? error(e) : e.message);
    } finally {
      lock(false);
    }
  }
  return (
    <details>
      <summary>Import roster · CSV or Excel</summary>
      <p>
        Use the first sheet with columns studentId, name, label, email. Format IDs as text. Maximum 1,000
        rows.
      </p>
      <a
        download="roster.csv"
        href={
          'data:text/csv;charset=utf-8,' +
          encodeURIComponent(
            'studentId,name,label,email\nST001,Sample Student,Grade 5 A,student@example.org\n',
          )
        }
      >
        Download CSV template
      </a>
      <input
        type="file"
        accept=".csv,.xlsx"
        disabled={busy}
        onChange={(e) => {
          set(e.target.files[0]);
          show(null);
        }}
      />
      <button disabled={!file || busy} onClick={() => upload(false)}>
        Preview roster
      </button>
      {preview && (
        <>
          <p>
            {preview.count} valid rows before database checks · {preview.errors.length} errors
          </p>
          {preview.errors.map((e) => (
            <p key={e}>{e}</p>
          ))}
          {preview.preview.map((r) => (
            <article key={r.studentId}>
              {r.studentId} · {r.name} · {r.label} · {r.email}
            </article>
          ))}
          {!preview.errors.length && (
            <button disabled={busy} onClick={() => upload(true)}>
              Confirm import
            </button>
          )}
        </>
      )}
      <p role="status">{message}</p>
    </details>
  );
}
export function Admissions({ school, details, request, save, path, reload }) {
  return (
    <div className="llAdmissions">
      <section>
        <small>INSTITUTION CODE</small>
        <h2>{school.code}</h2>
        <img width="132" height="132" alt="Institution code QR" src={details.qr} />
        <button className="minor" onClick={() => navigator.clipboard?.writeText(school.code)}>
          Copy code
        </button>
        <a href={details.qr} download={school.code + '.png'}>
          Download QR
        </a>
        <p>{details.available} unclaimed roster entries</p>
        <ImportRoster path={path} reload={reload} request={request} />
      </section>
      <div>
        <h2>Access requests · {details.requests.length}</h2>
        {!details.requests.length && <p>No requests waiting for review.</p>}
        {details.requests.map((r) => (
          <Decision key={r._id + r.state} row={r} save={save} path={path} />
        ))}
      </div>
    </div>
  );
}
function Join({ save, draft, login }) {
  const [fields] = useState(() => {
    try {
      const entry = JSON.parse(sessionStorage.getItem('ll-join-draft') || 'null');
      if (login && entry?.email === login && entry.fields) return entry.fields;
    } catch {}
    return {};
  });
  const [role, select] = useState(fields.role === 'teacher' ? 'teacher' : 'student');
  useEffect(() => { sessionStorage.removeItem('ll-join-draft'); }, []);
  return (
    <form ref={draft}
      onSubmit={(e) => {
        e.preventDefault();
        if (!save) return;
        save('/access/join', values(e), 'Request processed. Check your status below.');
      }}
    >
      <h2>Enter institution code</h2>
      <label>
        Institution code
        <input name="code" defaultValue={fields.code} required placeholder="SPS-7K92M" />
      </label>
      <label>
        Access requested
        <select name="role" value={role} onChange={(e) => select(e.target.value)}>
          <option value="student">Student</option>
          <option value="teacher">Instructor</option>
        </select>
      </label>
      <GradeSelect defaultValue={fields.grade || ''} />
      <small>{role === 'student' ? 'Your class teacher will review your request.' : 'Choose your preferred class. Add individual subjects and lesson times after approval.'}</small>
      {role === 'student' ? (
        <label>
          Student ID or USN
          <input required name="studentId" defaultValue={fields.studentId} />
        </label>
      ) : (
        Object.entries({
          employeeId: 'Employee ID',
          department: 'Department',
          qualification: 'Qualification',
          subjects: 'Subjects',
          experience: 'Experience',
          workEmail: 'Institutional email',
        }).map(([name, label]) => (
          <label key={name}>
            {label}
            <input name={name} defaultValue={fields[name]} type={name === 'workEmail' ? 'email' : 'text'} required />
          </label>
        ))
      )}
      {save ? <button>{role === 'teacher' ? 'Request instructor access' : 'Join as student'}</button>
        : <p>Verify your email to continue. Principal invitees can skip this form.</p>}
      <Link to="/#space">Continue independently ↗</Link>
    </form>
  );
}
function deliveryNote(result){
  if(result.delivery==='file')return 'Code saved in the API temp folder. No email sent. Set CAMPUS_DELIVERY=smtp and restart the API.';
  if(result.delivery==='smtp')return 'SMTP accepted the message. Check Inbox and Spam for “LearnLive verification code”. The code expires in 5 minutes.';
  return 'Check your registered contact. The code expires in five minutes.';
}
function Verify({ item, login, offer, request, reload }) {
  const [sent, mark] = useState(!offer),
    [busy, lock] = useState(false),
    [msg, note] = useState('');
  async function act(action, body = {}) {
    lock(true);
    note('');
    try {
      const path = offer
        ? '/access/invitations/' + item._id
        : '/access/requests/' + item._id + '/verify';
      const result = await request(path, offer ? { action, ...body } : body);
      if (action === 'code') {
        mark(true);
        note(offer && item.role === 'principal' && result.delivery === 'smtp' ? 'Check Inbox and Spam for “LearnLive principal invitation code”. It expires in 5 minutes.' : deliveryNote(result));
      } else if (action === 'decline') reload('Invitation declined.');
      else {
        if (result.token) storage().setItem('ll-campus', result.token);
        sessionStorage.setItem('ll-focus', result.institution);
        go('/institutions');
      }
    } catch (e) {
      note(error(e));
    } finally {
      lock(false);
    }
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        act('accept', values(e));
      }}
    >
      <strong>
        {item.school} · {item.role === 'teacher' ? 'Instructor' : item.role}
      </strong>
      <span>Institution code · {item.code}</span>
      {offer && item.role === 'principal' && <p>{sent
        ? 'Enter the new six-digit code sent by email to ' + login + '. The earlier email verification code cannot be reused.'
        : 'Your email is verified. Request a new code for this principal invitation at ' + login + '.'}</p>}
      {offer && <small>Expires {new Date(item.expires).toLocaleString('en-IN')}</small>}
      {sent && (
        <>
          {codeField}
          <button disabled={busy}>{offer ? 'Accept invitation' : 'Verify instructor access'}</button>
        </>
      )}
      <button disabled={busy} type="button" className="minor" onClick={() => act('code')}>
        {sent ? 'Resend code' : offer && item.role === 'principal' ? 'Send principal verification code' : 'Send verification code'}
      </button>
      {offer && (
        <button type="button" disabled={busy} className="minor" onClick={() => act('decline')}>
          Decline
        </button>
      )}
      <span role="status">{msg}</span>
    </form>
  );
}
function InstitutionEmail({request,reload,login}) {
  const [sent,mark]=useState(false),[busy,lock]=useState(false),[msg,note]=useState('');
  async function verify(body) {
    lock(true);
    try {
      const result=await request('/access/verify-email',body);
      if(result.verified) reload('Email verified. You can now view invitations.');
      else {mark(true);note(deliveryNote(result))}
    } catch(e){note(error(e))} finally {lock(false)}
  }
  return <form onSubmit={e=>{e.preventDefault();verify(values(e))}}>
    <h2>Email verification</h2>
    <strong>{login}</strong>
    <p>Verify your email to view private invitations. Student requests go to the assigned class teacher.</p>
    {sent && codeField}
    <button disabled={busy}>{busy?'Please wait…':sent?'Confirm email':'Verify institution email'}</button>
    {sent&&<button type="button" className="minor" disabled={busy} onClick={()=>verify({})}>Resend after 60 seconds</button>}
    <span role="status">{msg}</span>
  </form>;
}
export function Onboarding({ mine, save, request, reload, joined }) {
  const [showJoin, setShowJoin] = useState(false);
  const waiting = mine.requests.some(r => r.state === 'otp' || (r.state === 'pending' && (r.role === 'teacher' || r.grade)));
  const active = joined || (waiting && !mine.requests.some(r => r.state === 'changes requested'));
  const attention = mine.pendingInvitation || mine.invites.length || mine.requests.some(r => r.state === 'otp' || r.state === 'changes requested');
  const [open, setOpen] = useState(Boolean(attention));
  return (
    <>
    <Created />
    {joined && <div className="llTools">
      <button type="button" className="minor" onClick={()=>setOpen(v=>!v)} aria-expanded={open}>Invitations &amp; requests {mine.invites.length || ''}</button>
      <button type="button" className="minor" onClick={()=>setShowJoin(v=>!v)}>{showJoin ? 'Close application' : 'Request other access'}</button>
    </div>}
    {(!joined || open || showJoin) && <section className="llJoin">
      <div className="llAdmissions">
        {(!active || showJoin) && <Join save={save} login={mine.login} />}
        <div>
          {mine.verified ? <><h2>Email verification</h2><p>Verified · {mine.login}</p></> :
            <InstitutionEmail login={mine.login} request={request} reload={reload}/>}
          <h2>Invitations received</h2>
          {!mine.verified && <p>{mine.pendingInvitation ? 'An invitation is waiting. Verify your email to open it.' : 'Verify your email to view private invitations.'}</p>}
          {mine.verified && !mine.invites.length && <p>No pending invitations for {mine.login}.</p>}
          {mine.verified && mine.invites.map((item) => (
            <Verify login={mine.login} key={item._id} item={item} offer request={request} reload={reload} />
          ))}
          <h2>Access requests</h2>
          {!mine.requests.length && <p>Your requests will appear here.</p>}
          {mine.requests.map((r) =>
            r.state === 'otp' ? (
              <Verify item={r} key={r._id} request={request} reload={reload} />
            ) : (
              <article key={r._id}>
                {r.school} · {r.role === 'teacher' ? 'Instructor' : r.role} {r.grade && '· Class ' + r.grade} · {r.state}
                {r.state === 'pending' && r.role === 'student' && <small>{r.grade ? 'Awaiting class teacher review' : 'Submit again with your class.'}</small>}
                {r.reason && <p>{r.reason} · Correct your details and submit again.</p>}
              </article>
            ),
          )}
        </div>
      </div>
    </section>}
    </>
  );
}
