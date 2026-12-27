import React, { useEffect, useRef, useState } from 'react';
import { LiveKitRoom, VideoConference } from '@livekit/components-react';
import './Academics.css';

const values = (form) => Object.fromEntries(new FormData(form));
const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const csv = (s) =>
  s
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
function Field({ label, name, type = 'text', optional = false, ...props }) {
  return (
    <label>
      {label}
      <input name={name} type={type} required={!optional} {...props} />
    </label>
  );
}
function Options({ label, name, rows, empty = 'Select…', ...props }) {
  return (
    <label>
      {label}
      <select name={name} required {...props}>
        <option value="">{empty}</option>
        {rows.map(([value, title]) => (
          <option key={value} value={value}>
            {title}
          </option>
        ))}
      </select>
    </label>
  );
}
function Setup({ data, send }) {
  const [kind, setKind] = useState('School'),
    [group, setGroup] = useState('');
  const groups = data.groups.map((g) => [g.id, g.label]);
  const selected = data.groups.find((g) => g.id === group);
  return (
    <div className="acGrid">
      <section>
        <small>01 / ACADEMIC SETUP</small>
        <p>
          Start with a group, then create a course and publish its timetable. Create separate groups
          for each new academic year.
        </p>
        <h2>New teaching group</h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const form = e.currentTarget,
              f = values(form);
            send(
              {
                ...f,
                action: 'group',
                days: new FormData(form).getAll('working').map(Number),
                holidays: csv(f.holidays),
                breaks: csv(f.breaks).map((v) => v.split('-').map((x) => x.trim())),
              },
              'Teaching group created',
              form,
            );
          }}
        >
          <div className="acPair">
            <Options
              label="Institution type"
              name="kind"
              value={kind}
              onChange={(e) => setKind(e.target.value)}
              rows={['School', 'College'].map((x) => [x, x])}
            />
            <Field label="Academic year" name="year" placeholder="2026–27" />
          </div>
          {kind === 'College' && (
            <div className="acPair">
              <Field label="Department" name="department" />
              <Field label="Programme" name="programme" />
            </div>
          )}
          <div className="acPair">
            <Field
              label={kind === 'School' ? 'Grade' : 'Semester'}
              name="grade"
              type="number"
              min="1"
              max="12"
            />
            <Field label="Section or batch" name="section" placeholder="A" />
          </div>
          <div className="acPair">
            <Field label="Term starts" name="from" type="date" />
            <Field label="Term ends" name="to" type="date" />
          </div>
          <Field label="Time zone" name="zone" defaultValue="Asia/Kolkata" />
          <div className="acDays">
            {days.map((d, i) => (
              <label key={d}>
                <input type="checkbox" name="working" value={i + 1} defaultChecked={i < 5} />
                {d}
              </label>
            ))}
          </div>
          <Field
            optional
            label="Holidays · comma-separated dates"
            name="holidays"
            placeholder="2027-01-26, 2027-03-22"
          />
          <Field
            optional
            label="Breaks · 24-hour time"
            name="breaks"
            placeholder="10:30-10:45, 12:30-13:15"
          />
          <button>Create group</button>
        </form>
      </section>
      <section>
        <small>02 / ROSTER</small>
        <h2>Enrollment & transfers</h2>
        <p>
          School students follow their grade when it has one section. Assign individual sections,
          college batches and electives here. A transfer closes the earlier group enrollment the day
          before the new start date.
        </p>
        {groups.length > 0 && data.students?.length > 0 && (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              send({ ...values(e.currentTarget), action: 'enroll' }, 'Enrollment saved');
            }}
          >
            <Options
              name="user"
              label="Student"
              rows={data.students.map((s) => [s.id, s.name + ' · ' + (s.number || s.id.slice(-6))])}
            />
            <Options
              name="group"
              label="Teaching group"
              rows={groups}
              value={group}
              onChange={(e) => setGroup(e.target.value)}
            />
            <label>
              Enrollment
              <select key={group} name="course">
                <option value="">Core group</option>
                {data.courses
                  .filter((c) => c.group === group && c.elective)
                  .map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.title}
                    </option>
                  ))}
              </select>
            </label>
            <div className="acPair" key={'dates' + group}>
              <Field type="date" name="from" label="Effective from" min={selected?.from} />
              <Field type="date" name="to" label="Until" defaultValue={selected?.to} />
            </div>
            <button>Save enrollment</button>
          </form>
        )}
        <h3>Teaching groups · {groups.length}</h3>
        {data.groups.map((g) => (
          <article key={g.id}>
            <strong>{g.label}</strong>
            <span>
              {g.from} – {g.to}
            </span>
            <small>
              {g.zone} · {g.days.map((n) => days[n - 1]).join(' / ')}
            </small>
          </article>
        ))}
        <details>
          <summary>Enrollment history</summary>
          {data.enrollments?.map((e, i) => (
            <article key={i}>
              {data.students.find((s) => s.id === e.user)?.name || 'Former student'} ·{' '}
              {data.groups.find((g) => g.id === e.group)?.label} ·{' '}
              {data.courses.find((c) => c.id === e.course)?.title || 'Core'} · {e.from} – {e.to}
            </article>
          ))}
        </details>
      </section>
    </div>
  );
}
function Courses({ data, send, principal, staff, show }) {
  return (
    <div className="acGrid">
      {staff && (
        <section>
          <small>INSTITUTION ONLY</small>
          <h2>Create course</h2>
          {!data.groups.length ? (
            <p>
              {principal
                ? 'Create a teaching group in Academic setup first.'
                : 'Ask your principal to create a teaching group first.'}
            </p>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const f = values(e.currentTarget);
                send(
                  { ...f, action: 'course', elective: !!f.elective },
                  'Course created',
                  e.currentTarget,
                );
              }}
            >
              <Options
                name="group"
                label="Teaching group"
                rows={data.groups.map((g) => [g.id, g.label])}
              />
              {principal && (
                <Options
                  label="Assigned instructor"
                  name="teacher"
                  rows={Object.entries(data.teachers || {})}
                />
              )}
              <Field label="Subject" name="subject" placeholder="Mathematics" />
              <Field label="Course title" name="title" placeholder="Algebra foundations" />
              <label>
                Course introduction
                <textarea rows="3" maxLength="1200" name="description" />
              </label>
              <label className="acCheck">
                <input name="elective" type="checkbox" />
                Elective · enroll students individually
              </label>
              <button>Create course</button>
            </form>
          )}
        </section>
      )}
      <section>
        <small>COURSE DIRECTORY</small>
        <h2>
          {principal ? 'Institution courses' : 'My courses'} · {data.courses.length}
        </h2>
        {!data.courses.length && <p>No courses yet for this workspace.</p>}
        {data.courses.map((c) => (
          <div key={c.id} className="acCourse">
            <small>
              {c.subject} · {c.elective ? 'ELECTIVE' : 'CORE'}
            </small>
            <h3>{c.title}</h3>
            <p>{c.description}</p>
            <strong>{c.instructor}</strong>
            <p>{data.groups.find((g) => g.id === c.group)?.label}</p>
            {staff && (
              <button className="minor" onClick={() => show(c.id)}>
                Schedule a class
              </button>
            )}
          </div>
        ))}
      </section>
    </div>
  );
}
function Schedule({ data, send, selected }) {
  const [weekly, set] = useState(false),
    [preview, show] = useState(null);
  return (
    <section>
      <h2>Schedule a class</h2>
      {!data.courses.length ? (
        <p>Create a course before scheduling lessons.</p>
      ) : (
        <form
          onChange={() => show(null)}
          onSubmit={async (e) => {
            e.preventDefault();
            const form = e.currentTarget,
              f = values(form);
            if (!f.until) delete f.until;
            const body = { ...f, weekly, online: !!f.online };
            const result = await send(
              { ...body, action: preview ? 'schedule' : 'preview', dates: preview?.dates },
              preview ? 'Timetable published' : 'Review the dates below',
            );
            if (result) {
              show(result.dates ? result : null);
              if (!result.dates) {
                form.reset();
                set(false);
              }
            }
          }}
        >
          <Options
            key={selected}
            defaultValue={selected}
            label="Course · local time of teaching group"
            name="course"
            rows={data.courses.map((c) => [
              c.id,
              c.title + ' · ' + data.groups.find((g) => g.id === c.group)?.label,
            ])}
          />
          <div className="acPair">
            <Field type="date" name="date" label="First date" />
            <Field name="room" label="Room or virtual room name" />
          </div>
          <div className="acPair">
            <Field type="time" name="start" label="Starts" defaultValue="09:00" />
            <Field type="time" name="end" label="Ends" defaultValue="10:00" />
          </div>
          <label className="acCheck">
            <input type="checkbox" name="online" defaultChecked />
            Live class with LiveKit
          </label>
          <label className="acCheck">
            <input type="checkbox" checked={weekly} onChange={(e) => set(e.target.checked)} />
            Repeat weekly
          </label>
          {weekly && (
            <Field optional label="Repeat until · defaults to term end" name="until" type="date" />
          )}
          {preview && (
            <p className="acDates">
              {preview.dates.length} lessons · {preview.dates.join(' / ')}
            </p>
          )}
          <button>{preview ? 'Publish timetable' : 'Preview dates'}</button>
        </form>
      )}
    </section>
  );
}
function Lesson({ row: r, staff, principal, data, send, join }) {
  const [edit, set] = useState(false),
    now = Date.now(),
    future = Date.parse(r.starts) > now;
  return (
    <div className={'acLesson' + (r.cancelled ? ' cancelled' : '')}>
      <div>
        <small>
          {r.start} – {r.end}
        </small>
        <h3>{r.subject}</h3>
        {r.title}
        <p>
          {r.instructor} · {r.room}
        </p>
        <span>{r.label}</span>
      </div>
      <small>
        {r.cancelled ? 'Cancelled' : r.online ? 'Live class' : 'In person'} · {r.zone}
      </small>
      {!r.cancelled &&
        !principal &&
        r.online &&
        now >= Date.parse(r.starts) - 600000 &&
        now < Date.parse(r.ends) && <button onClick={() => join(r)}>Join classroom</button>}
      {staff &&
        !r.cancelled &&
        !future &&
        (r.registered ? (
          <small>Register confirmed</small>
        ) : principal ? (
          <small>Register outstanding</small>
        ) : (
          <button
            className="minor"
            onClick={() => {
              if (confirm('Confirm you completed the register for this lesson?'))
                send({ action: 'register', session: r.id }, 'Register confirmed');
            }}
          >
            Confirm register
          </button>
        ))}
      {staff && !r.cancelled && future && (
        <button className="minor" onClick={() => set(!edit)}>
          {edit ? 'Close' : 'Edit lesson'}
        </button>
      )}
      {edit && (
        <form
          onSubmit={async (e) => {
            e.preventDefault();
            if (
              await send(
                { ...values(e.currentTarget), session: r.id, action: 'move' },
                'Lesson updated',
              )
            )
              set(false);
          }}
        >
          <Field type="date" name="date" label="Date" defaultValue={r.date} />
          <Field label="Room" name="room" defaultValue={r.room} />
          <Field type="time" name="start" label="Start" defaultValue={r.start} />
          <Field type="time" name="end" label="End" defaultValue={r.end} />
          {principal && (
            <Options
              label="Substitute instructor"
              name="teacher"
              rows={Object.entries(data.teachers || {})}
              defaultValue={r.teacher}
            />
          )}
          <button>Save changes</button>
          <button
            type="button"
            className="minor"
            onClick={async () => {
              if (
                confirm('Cancel this occurrence?') &&
                (await send({ session: r.id, action: 'cancel' }, 'Lesson cancelled'))
              )
                set(false);
            }}
          >
            Cancel lesson
          </button>
        </form>
      )}
    </div>
  );
}
export default function Academics({ school, path, request, tab, setTab, weekly=[] }) {
  const principal = school.role === 'principal',
    staff = principal || school.role === 'teacher';
  const [data, put] = useState(null),
    [msg, note] = useState(''),
    [failure, fail] = useState(''),
    [week, offset] = useState(0),
    [busy, lock] = useState(false),
    [selected, choose] = useState(''),
    [room, enter] = useState(null);
  const serial = useRef(0);
  const base = path + '/academics',
    w = tab === 'Timetable' ? week : 0;
  async function load() {
    const n = ++serial.current;
    try {
      const r = await request(base + '?week=' + w);
      if (n === serial.current) {
        put(r);
        fail('');
      }
    } catch (e) {
      if (n === serial.current) {
        fail(e.response?.data?.error || 'Unable to refresh lessons.');
        if ([401, 403, 404].includes(e.response?.status)) {
          put(null);
          enter(null);
        }
      }
    }
  }
  useEffect(() => {
    put(null);
    load();
    const tick = () => {
      if (!document.hidden) load();
    };
    const timer = setInterval(tick, 15000);
    window.addEventListener('focus', tick);
    return () => {
      serial.current++;
      clearInterval(timer);
      window.removeEventListener('focus', tick);
    };
  }, [w, base]);
  useEffect(() => {
    note('');
  }, [tab]);
  async function send(body, success, form) {
    lock(true);
    note('');
    try {
      const result = await request(base, body);
      note(success);
      if (form) form.reset();
      await load();
      return result;
    } catch (e) {
      note(e.response?.data?.error || 'Check your connection and retry.');
    } finally {
      lock(false);
    }
  }
  async function join(row) {
    try {
      enter({ ...(await request(base + '/join', { session: row.id })), ends: row.ends });
    } catch (e) {
      note(e.response?.data?.error || 'Live classroom unavailable.');
    }
  }
  useEffect(() => {
    if (!room) return;
    const timer = setTimeout(() => enter(null), Math.max(0, Date.parse(room.ends) - Date.now()));
    return () => clearTimeout(timer);
  }, [room]);
  const tabs = [
    'Today',
    'Timetable',
    'Courses',
    ...(staff ? ['Schedule'] : []),
    ...(principal
      ? ['Academic setup', 'Class teachers', 'Admissions', 'Reports']
      : school.role === 'teacher'
        ? ['Student requests']
        : []),
    'Institution',
  ];
  const weekday=days.indexOf(new Date().toLocaleDateString('en-US',{timeZone:'Asia/Kolkata',weekday:'short'}))+1;
  const regular=(weekly||[]).filter(period=>period.day===weekday);
  const rows = data?.lessons.filter((r) => tab !== 'Today' || r.today) || [];
  const current = new Date();
  current.setDate(current.getDate() - ((current.getDay() + 6) % 7) + 7 * w);
  const first = current.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
  current.setDate(current.getDate() + 6);
  return (
    <div className="academics">
      <nav aria-label="Workspace" className="acNav">
        {tabs.map((t) => (
          <button type="button" key={t} aria-pressed={t === tab} onClick={() => setTab(t)}>
            {t}
          </button>
        ))}
      </nav>
      {failure && (
        <p role="alert">
          {failure}{' '}
          <button className="minor" onClick={load}>
            Retry
          </button>
        </p>
      )}
      {msg && <p role="status">{msg}</p>}
      {room && (
        <div data-lk-theme="default" style={{ height: '70vh' }}>
          <button onClick={() => enter(null)}>Leave room</button>
          <LiveKitRoom
            serverUrl={room.url}
            token={room.token}
            connect
            audio={false}
            video={false}
            onDisconnected={() => enter(null)}
            onError={(e) => note(e.message)}
          >
            <VideoConference />
          </LiveKitRoom>
        </div>
      )}
      {!data && !failure && <p>Loading workspace…</p>}
      {data && (
        <fieldset disabled={busy}>
          {tab === 'Academic setup' && principal && <Setup data={data} send={send} />}
          {tab === 'Courses' && (
            <Courses
              data={data}
              send={send}
              staff={staff}
              principal={principal}
              show={(id) => {
                choose(id);
                setTab('Schedule');
              }}
            />
          )}
          {tab === 'Schedule' && staff && <Schedule selected={selected} data={data} send={send} />}
          {tab === 'Reports' && principal && (
            <section>
              <small>THIS WEEK</small>
              <h2>Class summary</h2>
              <p>
                Today's missed registers ·{' '}
                {
                  rows.filter(
                    (r) =>
                      r.today && !r.cancelled && !r.registered && Date.parse(r.ends) < Date.now(),
                  ).length
                }
              </p>
              {rows
                .filter(
                  (r) => r.today && !r.cancelled && !r.registered && Date.parse(r.ends) < Date.now(),
                )
                .map((r) => (
                  <article key={r.id}>
                    {r.label} · {r.title} · {r.instructor}
                  </article>
                ))}
              {data.groups.map((g) => {
                const list = rows.filter((r) => r.group === g.id);
                return (
                  <article key={g.id}>
                    <strong>{g.label}</strong>
                    <span>
                      {list.filter((r) => !r.cancelled).length} lessons ·{' '}
                      {list.filter((r) => r.cancelled).length} cancelled
                    </span>
                  </article>
                );
              })}
            </section>
          )}
          {['Today', 'Timetable'].includes(tab) && (
            <>
              <div className="acHeading">
                <div>
                  <small>
                    {tab === 'Today'
                      ? new Date().toLocaleDateString('en-IN', {
                          weekday: 'long',
                          day: 'numeric',
                          month: 'long',
                        })
                      : 'WEEKLY CALENDAR'}
                  </small>
                  <h2>
                    {tab === 'Today'
                      ? 'Today’s classes'
                      : first +
                        ' – ' +
                        current.toLocaleDateString('en-IN', {
                          day: 'numeric',
                          month: 'short',
                          year: 'numeric',
                        })}
                  </h2>
                </div>
                {tab === 'Timetable' ? (
                  <div className="acStep">
                    <button disabled={w <= -60} onClick={() => offset(w - 1)}>
                      Previous
                    </button>
                    <button onClick={() => offset(0)}>This week</button>
                    <button disabled={w >= 90} onClick={() => offset(w + 1)}>
                      Next
                    </button>
                  </div>
                ) : (
                  staff && (
                    <button
                      onClick={() => {
                        choose('');
                        setTab('Schedule');
                      }}
                    >
                      Schedule class
                    </button>
                  )
                )}
              </div>
              {principal && tab === 'Today' && (
                <div className="acSetup">
                  {[
                    ['Academic setup', data.groups.length, 'groups'],
                    ['Courses', data.courses.length, 'courses'],
                    ['Admissions', data.students.length, 'students'],
                    ['Class teachers', Object.keys(data.teachers).length, 'instructors'],
                  ].map(([t, n, l]) => (
                    <button key={t} onClick={() => setTab(t)}>
                      {n} {n === 1 ? l.slice(0, -1) : l} ↗
                    </button>
                  ))}
                </div>
              )}
              {tab==='Today' && regular.length>0 && <section>
                <small>RECURRING WEEKLY LESSONS · ASIA/KOLKATA</small>
                {regular.map(r=><article key={r._id}><strong>{r.start} – {r.end}</strong><span>{r.subject} · {r.name} · Class {r.grade}</span></article>)}
              </section>}
              {!rows.length && (tab!=='Today'||!regular.length) && (
                <p>
                  No dated classes {tab === 'Today' ? 'today' : 'this week'}. Recurring weekly lessons
                  are listed under Timetable.
                </p>
              )}
              <div className="acGrid">
                {[...new Set(rows.map((r) => r.date))].map((d) => (
                  <section key={d}>
                    <h3>{rows.find((r) => r.date === d).day}</h3>
                    {rows
                      .filter((r) => r.date === d)
                      .map((row) => (
                        <Lesson key={row.id} {...{ row, staff, principal, data, send, join }} />
                      ))}
                  </section>
                ))}
              </div>
            </>
          )}
        </fieldset>
      )}
    </div>
  );
}
