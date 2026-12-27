import React, { useState } from 'react';

const days = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const grades = Array.from({ length: 12 }, (_, i) => i + 1);

export function GradeSelect({ name = 'grade', ...props }) {
  return (
    <label>
      Class
      <select required name={name} {...props}>
        <option value="">Select class</option>
        {grades.map((g) => (
          <option key={g} value={name === 'label' ? 'Class ' + g : g}>
            Class {g}
          </option>
        ))}
      </select>
    </label>
  );
}

export function ClassTeachers({ school, info, failure, retry, save }) {
  const { teachers = [], tutors = [], unassigned = [] } = info || {};
  const submit = e => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.currentTarget));
    if (!body.teacher) body.teacher = null;
    save('/institutions/' + school._id + '/classes/assign', body, 'Class ' + body.grade + ' assignment updated.');
  };
  const [grade, setGrade] = useState('');
  const current = tutors.find((t) => t.grade === Number(grade));
  return (
    <section aria-labelledby="class-teachers" style={{marginBlock:'16px',maxWidth:'none'}}>
      <small>{school.name} · {school.code}</small>
      <h2 id="class-teachers">Class teachers</h2>
      {!info ? failure ? <div role="alert"><p>{failure}</p><button type="button" onClick={retry}>Retry loading teachers</button></div> :
        <p role="status">Loading instructors and assignments…</p> : <>
      <p>
        One teacher reviews student requests for each class. Reassigning a class transfers pending
        requests.
      </p>
      {unassigned.length > 0 && <p role="status">Students are waiting for a class teacher in {unassigned.map(g=>'Class '+g).join(', ')}.</p>}
      {teachers.length ? (
        <form onSubmit={submit} style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(min(100%,220px),1fr))",alignItems:"end",gap:14}}>
          <GradeSelect value={grade} onChange={(e) => setGrade(e.target.value)} />
          <label>
            Instructor
            <select name="teacher" key={grade} defaultValue={current?.teacher || ''} required={!current}>
              <option value="">{current ? 'Remove assignment' : 'Select instructor'}</option>
              {teachers.map((t) => (
                <option key={t._id} value={t._id}>
                  {t.name}
                </option>
              ))}
            </select>
          </label>
          <button>Save assignment</button>
        </form>
      ) : (
        <p>Approve an instructor first. They’ll appear here after email verification.</p>
      )}
      <details>
        <summary>Class directory · {tutors.length} of 12 assigned</summary>
        {grades.map((g) => (
          <article key={g}>
            <strong>Class {g}</strong>
            {tutors.find((t) => t.grade === g)?.name || 'Unassigned'}
          </article>
        ))}
      </details>
      </>}
    </section>
  );
}

export function Classes({ tab, data, path, save, Decision }) {
  const {
    role,
    classes: { tutors, periods, requests, ownGrade },
  } = data;
  const [filter, setFilter] = useState('');
  const visible = periods.filter((p) => !filter || p.grade === Number(filter));
  const submit = (action) => (e) => {
    e.preventDefault();
    const body = Object.fromEntries(new FormData(e.currentTarget));

    save(
      path + '/classes/' + action,
      body,
      'Timetable updated',
    );
  };
  return (
    <div className="llAdmissions llTeaching">

      {role === 'teacher' && (
        <>
          {tab==='Student requests' && <section>
            <small>CLASS TEACHER</small>
            <h2>
              {tutors.length ? 'Class ' + tutors.map((t) => t.grade).join(', ') : 'Awaiting assignment'}
            </h2>
            <h3>Student requests · {requests.length}</h3>
            {!requests.length && <p>No students awaiting your review.</p>}
            {requests.map((row) => (
              <Decision key={row._id} row={row} save={save} path={path} />
            ))}
          </section>}
          {tab!=='Student requests' && <section>
            <h2>Add weekly lesson</h2>
            <p>Choose any class you teach. Times follow the school’s local clock.</p>
            <form onSubmit={submit('period')}>
              <GradeSelect />
              <label>
                Subject
                <input list="ll-subjects" required name="subject" maxLength={80} placeholder="Mathematics" />
                <datalist id="ll-subjects">{['Mathematics','Science','English','Kannada','Hindi','Social Science','Computer Science','Physics','Chemistry','Biology','History','Geography','Physical Education','Art'].map(subject=><option key={subject} value={subject}/>)}</datalist>
              </label>
              <label>
                Day
                <select name="day">
                  {days.map((day, i) => (
                    <option key={day} value={i + 1}>
                      {day}
                    </option>
                  ))}
                </select>
              </label>
              <div className="llAdmissions" style={{ gridTemplateColumns: '1fr 1fr', margin: 0 }}>
                <label>
                  Starts
                  <input required type="time" name="start" defaultValue="09:00" />
                </label>
                <label>
                  Ends
                  <input required type="time" name="end" defaultValue="10:00" />
                </label>
              </div>
              <button>Add to timetable</button>
            </form>
          </section>}
        </>
      )}
      {tab!=='Student requests' && <section style={{ maxWidth: 'none', gridColumn: '1 / -1' }}>
        <small>WEEKLY TIMETABLE</small>
        <h2>
          {role === 'student'
            ? ownGrade
              ? 'Class ' + ownGrade
              : 'My class'
            : role === 'teacher'
              ? 'My teaching hours'
              : 'School timetable'}
        </h2>
        {role === 'student' ? (
          <p>
            {ownGrade
              ? 'Class teacher · ' + (tutors[0]?.name || 'Unassigned')
              : 'Your roster has no class from 1 to 12. Contact your principal.'}
          </p>
        ) : (
          <label>
            Show lessons
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">All classes</option>
              {grades.map((g) => (
                <option key={g} value={g}>
                  Class {g}
                </option>
              ))}
            </select>
          </label>
        )}
        {!visible.length && <p>No weekly lessons scheduled.</p>}
        {days.map((day, i) => {
          const entries = visible.filter((p) => p.day === i + 1);
          return (
            entries.length > 0 && (
              <div className="llDay" key={day}>
                <h3 style={{ color: '#ff9879' }}>{day}</h3>
                {entries.map((p) => (
                  <article key={p._id}>
                    <strong>
                      {p.start} – {p.end}
                    </strong>
                    <span style={{ flex: '1 1 160px' }}>
                      {p.subject} ·{' '}
                      {role === 'student'
                        ? p.name
                        : 'Class ' + p.grade + (role === 'principal' ? ' · ' + p.name : '')}
                    </span>
                    {role === 'teacher' && (
                      <button
                        type="button"
                        className="minor"
                        onClick={() => {
                          if (window.confirm('Remove this weekly lesson?'))
                            save(path + '/classes/period', { remove: p._id }, 'Lesson removed');
                        }}
                      >
                        Remove
                      </button>
                    )}
                  </article>
                ))}
              </div>
            )
          );
        })}
      </section>}
    </div>
  );
}
