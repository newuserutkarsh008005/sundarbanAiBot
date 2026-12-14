import React, { Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { Canvas, useFrame, useThree } from '@react-three/fiber';
import * as THREE from 'three';
import { gsap } from 'gsap';
import { ScrollTrigger } from 'gsap/ScrollTrigger';
import { motion, AnimatePresence } from 'framer-motion';
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Cell,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';

gsap.registerPlugin(ScrollTrigger);

const API = '/api/v1';
const ME = `${API}/learning/mad1/quiz-1/me`;
const PUB = `${API}/learning/mad1/quiz-1`;

async function api(method, path, body, idempotencyKey) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (window.__csrf) headers['X-CSRF-Token'] = window.__csrf;
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  const res = await fetch(path, { method, headers, credentials: 'same-origin', body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Request failed (${res.status})`);
    err.status = res.status;
    err.code = data?.error?.code;
    err.details = data?.error?.details;
    throw err;
  }
  return data;
}

function NeuralField() {
  const group = useRef();
  const { pointer } = useThree();
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  const points = useMemo(() => {
    const count = window.innerWidth < 700 ? 180 : 420;
    const positions = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const r = 2.2 + Math.pow(Math.random(), 0.55) * 3.2;
      const theta = Math.random() * Math.PI * 2;
      const phi = Math.acos(2 * Math.random() - 1);
      positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
      positions[i * 3 + 1] = r * Math.sin(phi) * Math.sin(theta) * 0.72;
      positions[i * 3 + 2] = r * Math.cos(phi);
    }
    return positions;
  }, []);

  useFrame((state, delta) => {
    if (!group.current || reduced) return;
    group.current.rotation.y += delta * 0.045;
    group.current.rotation.x = THREE.MathUtils.lerp(group.current.rotation.x, pointer.y * 0.12, 0.025);
    group.current.rotation.z = THREE.MathUtils.lerp(group.current.rotation.z, pointer.x * 0.08, 0.025);
  });

  return (
    <group ref={group} position={[0.2, 0, 0]}>
      <points>
        <bufferGeometry>
          <bufferAttribute attach="attributes-position" args={[points, 3]} />
        </bufferGeometry>
        <pointsMaterial size={0.018} sizeAttenuation transparent opacity={0.86} color="#65dfff" />
      </points>
      {[0, 1, 2, 3, 4].map((i) => (
        <mesh key={i} position={[Math.cos(i * 1.25) * 2.1, Math.sin(i * 1.25) * 1.45, Math.cos(i * 0.9)]}>
          <sphereGeometry args={[0.055 + i * 0.012, 16, 16]} />
          <meshBasicMaterial color={i % 2 ? '#9166ff' : '#36d9ff'} />
        </mesh>
      ))}
      <mesh rotation={[Math.PI / 2, 0, 0]}>
        <torusGeometry args={[2.7, 0.008, 8, 160]} />
        <meshBasicMaterial color="#547bff" transparent opacity={0.34} />
      </mesh>
    </group>
  );
}

function NeuralScene() {
  return (
    <Canvas camera={{ position: [0, 0, 7], fov: 42 }} dpr={[1, 1.6]} gl={{ antialias: true, alpha: true }}>
      <fog attach="fog" args={["#070b16", 6, 11]} />
      <ambientLight intensity={0.7} />
      <Suspense fallback={null}><NeuralField /></Suspense>
    </Canvas>
  );
}

function Brand() {
  return (
    <a className="brand" href="#/welcome" aria-label="Sundarban AI TUTOR">
      <span className="brand-orbit"><i /><i /><i /></span>
      <span><strong>Sundarban</strong><small>AI TUTOR</small></span>
    </a>
  );
}

function AppShell({ student, onLogout, children }) {
  const [open, setOpen] = useState(false);
  const hash = typeof window !== 'undefined' ? window.location.hash : '';
  const nav = student ? [
    ['Dashboard', '#/dashboard'], ['Prediction Studio', '#/studio'], ['Concept Map', '#/map'],
    ['Practice', '#/progress'], ['Weaknesses', '#/weaknesses'], ['Reassessments', '#/reassessments'], ['History', '#/history'],
  ] : [['Overview', '#/welcome'], ['Prediction Studio', '#/studio'], ['Concept Map', '#/map']];

  return (
    <>
      <header className="topbar">
        <Brand />
        <button className="menu-button" aria-label="Toggle navigation" aria-expanded={open} onClick={() => setOpen(!open)}>☰</button>
        <nav className={open ? 'nav open' : 'nav'}>
          {nav.map(([label, href]) => <a key={href} href={href} className={hash.startsWith(href) ? 'active' : ''}>{label}</a>)}
          {student ? <button className="nav-action" onClick={onLogout}>Sign out</button> : <a className="nav-cta" href="#/login">Sign in</a>}
        </nav>
      </header>
      <main className="app-main">{children}</main>
      <footer className="footer">
        <div><Brand /><p>Experimental academic intelligence for MAD1 Quiz 1.</p></div>
        <p>Predictions are approximate. Concept mappings are proposed and unreviewed. Answer keys are unofficial.</p>
      </footer>
    </>
  );
}

function Pct({ value, digits = 0 }) {
  if (value === null || value === undefined || Number.isNaN(Number(value))) return <span>—</span>;
  return <span>{(Number(value) * 100).toFixed(digits)}%</span>;
}

function Loading() {
  return <div className="loading"><span className="loader-orbit" /><p>Reading the intelligence layer…</p></div>;
}

function ErrorBox({ error }) {
  return error ? <div className="notice error"><span>ERROR</span>{error.message}</div> : null;
}

function Landing() {
  const pipelineRef = useRef();
  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced) return;
    gsap.from('.hero-kicker, .hero-title, .hero-copy, .hero-actions', { y: 24, opacity: 0, duration: 0.9, stagger: 0.09, ease: 'power3.out' });
    gsap.from('.neural-shell', { opacity: 0, scale: 0.92, duration: 1.5, ease: 'power3.out' });
    const ctx = gsap.context(() => {
      gsap.utils.toArray('.pipeline-stage').forEach((el) => {
        gsap.from(el, { scrollTrigger: { trigger: el, start: 'top 78%' }, y: 60, opacity: 0, duration: 0.85, ease: 'power3.out' });
      });
      gsap.to('.pipeline-line-fill', { scrollTrigger: { trigger: pipelineRef.current, start: 'top 75%', end: 'bottom 45%', scrub: 1 }, height: '100%', ease: 'none' });
    }, pipelineRef);
    return () => ctx.revert();
  }, []);

  const stages = [
    ['01', 'Historical Papers', 'The system studies past examination structures and question distributions.'],
    ['02', 'Pattern Intelligence', 'Recurring patterns emerge across years, terms and assessment variants.'],
    ['03', 'Concept Mapping', 'Questions connect to syllabus concepts using proposed, visible mappings.'],
    ['04', 'Student Diagnosis', 'Attempt history reveals where understanding is strong or incomplete.'],
    ['05', 'Adaptive Practice', 'A targeted ladder builds confidence from foundation to application.'],
    ['06', 'Mastery', 'Students develop the ability to solve unfamiliar academic problems.'],
  ];

  return (
    <div className="landing">
      <section className="hero">
        <div className="hero-grid" />
        <div className="hero-content">
          <p className="hero-kicker"><span>ACADEMIC INTELLIGENCE SYSTEM</span><b>/ 01</b></p>
          <h1 className="hero-title">Don't just prepare for the questions you <em>expect.</em></h1>
          <h2>Build the intelligence to solve the questions you haven't seen.</h2>
          <p className="hero-copy">Study examinations. Discover academic patterns. Map concepts. Diagnose weak areas. Learn with evidence rather than guesswork.</p>
          <div className="hero-actions">
            <a className="button magnetic primary" href="#/dashboard">Explore Intelligence <span>↗</span></a>
            <a className="button secondary" href="#/studio">Enter Prediction Studio</a>
          </div>
          <div className="hero-proof" aria-label="System capabilities">
            <div><strong>12</strong><span>learning weeks</span></div>
            <div><strong>3</strong><span>intelligence layers</span></div>
            <div><strong>1</strong><span>adaptive loop</span></div>
          </div>
        </div>
        <div className="neural-shell">
          <NeuralScene />
          <div className="hero-hud">
            <p><i /> LIVE MODEL</p>
            <strong>Concept × Evidence</strong>
            <span>MAD1 / QUIZ 1</span>
          </div>
          <div className="signal signal-a"><i />PATTERN</div>
          <div className="signal signal-b"><i />CONCEPT</div>
          <div className="signal signal-c"><i />MASTERY</div>
        </div>
      </section>

      <section className="pipeline" ref={pipelineRef}>
        <div className="section-heading"><p>THE INTELLIGENCE PIPELINE</p><h2>One continuous loop from evidence to mastery.</h2></div>
        <div className="pipeline-track">
          <div className="pipeline-line"><span className="pipeline-line-fill" /></div>
          {stages.map(([number, title, text], i) => (
            <article className={`pipeline-stage stage-${i + 1}`} key={number}>
              <span className="stage-number">{number}</span>
              <div><h3>{title}</h3><p>{text}</p></div>
            </article>
          ))}
        </div>
      </section>

      <section className="landing-cta">
        <p>THE NEXT QUESTION IS UNWRITTEN</p>
        <h2>Train for understanding, not recall.</h2>
        <a className="button primary" href="#/login">Enter the learning environment <span>→</span></a>
      </section>
    </div>
  );
}

function Login({ onLogin }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState(null);
  const [loading, setLoading] = useState(false);
  async function submit(e) {
    e.preventDefault(); setError(null); setLoading(true);
    try {
      const data = await api('POST', `${API}/auth/login`, { email, password });
      window.__csrf = data.csrfToken;
      setPassword(''); onLogin(data.student);
      window.location.hash = data.student.mustChangePassword ? '#/password' : '#/dashboard';
    } catch (err) { setError(err); } finally { setLoading(false); }
  }
  return (
    <section className="auth-screen">
      <div className="auth-atmosphere"><NeuralScene /></div>
      <motion.form className="auth-panel" onSubmit={submit} initial={{ opacity: 0, y: 24 }} animate={{ opacity: 1, y: 0 }}>
        <p className="eyebrow">SECURE ACCESS / STUDENT NODE</p>
        <h1>Sign in to your intelligence centre.</h1>
        <p className="muted">Accounts are created by your instructor. There is no public registration.</p>
        <ErrorBox error={error} />
        <label>Email address<input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="username" /></label>
        <label>Password<input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" /></label>
        <button className="button primary full" disabled={loading}>{loading ? 'Authenticating…' : 'Enter system'}</button>
      </motion.form>
    </section>
  );
}

function Password({ student, onUpdate }) {
  const [currentPassword, setCurrent] = useState('');
  const [newPassword, setNew] = useState('');
  const [repeat, setRepeat] = useState('');
  const [error, setError] = useState(null);
  async function submit(e) {
    e.preventEvent?.();
    e.preventDefault(); setError(null);
    if (newPassword !== repeat) { setError(new Error('The new passwords do not match.')); return; }
    try {
      const data = await api('POST', `${API}/auth/password`, { currentPassword, newPassword });
      window.__csrf = data.csrfToken; onUpdate(data.student);
      window.location.hash = '#/dashboard';
    } catch (err) { setError(err); }
  }
  return (
    <section className="auth-screen compact"><motion.form className="auth-panel" onSubmit={submit} initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}>
      <p className="eyebrow">PASSWORD PROTOCOL</p>
      <h1>{student?.mustChangePassword ? 'Choose your own password.' : 'Change password.'}</h1>
      <p className="muted">Use at least 12 characters. A passphrase works well.</p>
      <ErrorBox error={error} />
      <label>{student?.mustChangePassword ? 'Temporary password' : 'Current password'}<input type="password" value={currentPassword} onChange={(e) => setCurrent(e.target.value)} required /></label>
      <label>New password<input type="password" value={newPassword} onChange={(e) => setNew(e.target.value)} minLength="12" required /></label>
      <label>Repeat password<input type="password" value={repeat} onChange={(e) => setRepeat(e.target.value)} required /></label>
      <button className="button primary full">Update password</button>
    </motion.form></section>
  );
}

function Stat({ label, value, note }) {
  return <div className="stat"><span>{label}</span><strong>{value}</strong>{note && <small>{note}</small>}</div>;
}

function Dashboard() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => { api('GET', `${ME}/dashboard`).then(setData).catch(setError); }, []);
  if (error) return <ErrorBox error={error} />;
  if (!data) return <Loading />;
  const totals = data.totals || {};
  const weak = data.topWeak || [];
  async function start(conceptId) {
    try { const s = await api('POST', `${ME}/practice`, conceptId ? { conceptId, ladderSize: 6 } : { ladderSize: 8 }); window.location.hash = `#/practice/${s.id}`; }
    catch (err) { setError(err); }
  }
  return (
    <div className="screen dashboard-screen">
      <div className="screen-heading"><div><p className="eyebrow">PERSONAL INTELLIGENCE / LIVE</p><h1>Your Academic Intelligence</h1></div><span className="live-chip"><i />SYSTEM ACTIVE</span></div>
      <section className="dashboard-hero">
        <div className="recommendation">
          <p>NEXT HIGHEST-VALUE ACTION</p>
          <h2>{data.nextStep?.label || data.nextStep?.note || 'Begin a diagnostic practice'}</h2>
          <button className="button primary" onClick={() => start(data.nextStep?.conceptId)}>Continue <span>→</span></button>
        </div>
        <div className="orbit-metrics">
          <div className="orbit-ring"><div><strong>{totals.conceptsSeen || 0}</strong><span>concepts seen</span></div></div>
          <div className="orbit-stat orbit-a"><b>{totals.weakConcepts || 0}</b><span>weak</span></div>
          <div className="orbit-stat orbit-b"><b>{totals.attempts || 0}</b><span>attempts</span></div>
        </div>
      </section>

      <section className="metric-grid">
        <Stat label="Accuracy" value={<Pct value={totals.accuracy} />} />
        <Stat label="Practice sessions" value={totals.practiceSessionsCompleted || 0} />
        <Stat label="Pending reassessments" value={totals.pendingReassessments || 0} />
        <Stat label="Concepts seen" value={totals.conceptsSeen || 0} />
      </section>

      <section className="dashboard-grid">
        <article className="panel diagnosis-panel">
          <div className="panel-heading"><div><p>LEARNING DIAGNOSIS</p><h2>Current gaps</h2></div><a href="#/weaknesses">Analyse →</a></div>
          {weak.length ? weak.map((w, i) => <button className="weak-row" key={w.conceptId} onClick={() => start(w.conceptId)}>
            <span>{String(i + 1).padStart(2, '0')}</span><div><b>{w.label || w.conceptId}</b><small>{w.attempts || 0} attempts · <Pct value={w.accuracy} /></small></div><i /></button>) : <p className="muted">No weak concepts detected yet.</p>}
        </article>
        <article className="panel activity-panel">
          <div className="panel-heading"><div><p>RECENT ACTIVITY</p><h2>Learning log</h2></div></div>
          <div className="timeline-mini">
            <div><i /><span>Last activity</span><b>{totals.lastActivityAt ? new Date(totals.lastActivityAt).toLocaleDateString() : 'No activity yet'}</b></div>
            <div><i /><span>Pending reassessments</span><b>{totals.pendingReassessments || 0}</b></div>
          </div>
        </article>
      </section>
    </div>
  );
}

function PredictionStudio() {
  const [data, setData] = useState(null);
  const [conceptData, setConceptData] = useState(null);
  const [error, setError] = useState(null);
  useEffect(() => {
    Promise.all([
      api('GET', `${API}/predictions/mad1/quiz-1`),
      api('GET', `${PUB}/concept-predictions?seed=7`).catch((err) => ({ unavailable: true, error: err.message })),
    ]).then(([forecast, concepts]) => {
      setData(forecast);
      setConceptData(concepts.unavailable ? null : concepts);
    }).catch(setError);
  }, []);
  if (error) return <div className="screen"><ErrorBox error={error} /></div>;
  if (!data) return <Loading />;
  const predictions = data.predictions || [];
  const chartData = predictions.slice(0, 12).map((c) => ({
    name: (c.name || c.topic || 'Topic').replace(/^Week \d+ — /, '').slice(0, 22),
    probability: (c.pAppear ?? c.probability ?? 0) * 100,
    marks: Number(c.expectedMarks ?? 0),
    lowMarks: Number(c.range?.p10 ?? 0),
    highMarks: Number(c.range?.p90 ?? 0),
  }));

  const hierarchy = [];
  if (conceptData?.concepts?.length) {
    const byWeek = new Map();
    conceptData.concepts.forEach((concept) => {
      const week = concept.homeWeek ?? 0;
      if (!byWeek.has(week)) byWeek.set(week, []);
      byWeek.get(week).push(concept);
    });
    predictions.forEach((topic) => {
      const match = String(topic.topic || '').match(/^w(\d{2})-/);
      const week = match ? Number(match[1]) : 0;
      hierarchy.push({ topic, week, subtopics: (byWeek.get(week) || []).sort((a, b) => (b.expectedMarks || 0) - (a.expectedMarks || 0)).slice(0, 6) });
    });
  }

  return (
    <div className="screen studio-screen">
      <div className="screen-heading"><div><p className="eyebrow">FORECAST WORKSTATION / V1</p><h1>Prediction Intelligence</h1></div><span className="live-chip"><i />OBSERVATIONAL MODEL</span></div>
      <div className="studio-layout">
        <aside className="evidence-rail">
          <p>MODEL SIGNAL</p><strong>{data.method?.name || data.method?.type || 'Frozen baseline v1'}</strong>
          <div className="evidence-divider" />
          <p>AVAILABLE PAPERS</p><strong>{data.baseline?.papers || '—'}</strong>
          <p className="small muted">Target: {data.target?.term || 'all terms'} · {data.target?.totalMarks ? `${data.target.totalMarks} marks` : 'total unspecified'}</p>
        </aside>
        <section className="panel forecast-main">
          <div className="panel-heading"><div><p>TOPIC APPEARANCE</p><h2>Probability of appearance</h2></div><span className="uncertainty">APPROXIMATE</span></div>
          <div className="chart tall" style={{ width: '100%', height: 430, minWidth: 0 }}>
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={chartData} layout="vertical" margin={{ left: 18, right: 20 }}>
                <CartesianGrid stroke="rgba(140,169,211,.12)" horizontal={false} />
                <XAxis type="number" domain={[0, 100]} tickFormatter={(v) => `${v}%`} stroke="#7c8aa3" />
                <YAxis type="category" dataKey="name" width={120} stroke="#aab6ca" tick={{ fontSize: 11 }} />
                <Tooltip cursor={{ fill: 'rgba(84,123,255,.06)' }} formatter={(v) => [`${Number(v).toFixed(1)}%`, 'Probability']} contentStyle={{ background: '#111a2b', border: '1px solid #263650', color: '#eaf1ff' }} />
                <Bar dataKey="probability" radius={[0, 8, 8, 0]}>
                  {chartData.map((_, i) => <Cell key={i} fill={i < 3 ? '#36d9ff' : i < 7 ? '#547bff' : '#9166ff'} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer>
          </div>
        </section>
        <section className="panel marks-panel">
          <div className="panel-heading"><div><p>EXPECTED WEIGHT</p><h2>Marks comparison</h2></div></div>
          <div className="chart" style={{ width: '100%', height: 390, minWidth: 0 }}>
            <ResponsiveContainer width="100%" height="100%">
              <AreaChart data={chartData}><defs><linearGradient id="markFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stopColor="#9166ff" stopOpacity=".55"/><stop offset="100%" stopColor="#9166ff" stopOpacity="0"/></linearGradient></defs><CartesianGrid stroke="rgba(140,169,211,.10)"/><XAxis dataKey="name" hide/><YAxis stroke="#7c8aa3"/><Tooltip contentStyle={{ background:'#111a2b',border:'1px solid #263650'}}/><Area type="monotone" dataKey="marks" stroke="#9166ff" fill="url(#markFill)" /></AreaChart>
            </ResponsiveContainer>
          </div>
        </section>
      </div>
      {data.caveats?.length && <div className="notice caution"><span>CAVEAT</span>{data.caveats[0]}</div>}
      {hierarchy.length > 0 && <section className="panel hierarchy-panel">
        <div className="panel-heading"><div><p>TOPIC / SUBTOPIC WEIGHTAGE</p><h2>Forecast hierarchy</h2></div><span className="uncertainty">CONCEPTS EXPERIMENTAL</span></div>
        <div className="forecast-hierarchy">{hierarchy.slice(0, 8).map(({ topic, week, subtopics }) => <article className="hierarchy-row" key={topic.topic || topic.name}>
          <div className="hierarchy-topic"><span>WEEK {String(week).padStart(2, '0')}</span><h3>{topic.name || topic.topic}</h3>
            <div className="hierarchy-values"><div><small>Appearance</small><strong>{Math.round((topic.pAppear || 0) * 100)}%</strong></div><div><small>Expected marks</small><strong>{Number(topic.expectedMarks || 0).toFixed(1)}</strong></div><div><small>Approx. range</small><strong>{topic.range?.p10 ?? 0}–{topic.range?.p90 ?? 0}</strong></div></div>
          </div>
          <div className="hierarchy-subtopics">{subtopics.length ? subtopics.map((subtopic) => <div className="subtopic-row" key={subtopic.conceptId}><div className="subtopic-name"><b>{subtopic.label}</b><small>{subtopic.trainingPapersWithConcept ?? 0} training papers · proposed mapping</small></div><div className="subtopic-weight"><strong>{Number(subtopic.expectedMarks || 0).toFixed(1)} marks</strong><span>{Math.round((subtopic.pAppear || 0) * 100)}% chance</span></div></div>) : <p className="muted">No mapped concept estimate is available for this week.</p>}</div>
        </article>)}</div>
      </section>}
    </div>
  );
}

function ConceptMap() {
  const [catalog, setCatalog] = useState(null);
  const [predictions, setPredictions] = useState(null);
  const [progress, setProgress] = useState(null);
  const [error, setError] = useState(null);
  const [selected, setSelected] = useState(null);
  const [query, setQuery] = useState('');
  const [weekFilter, setWeekFilter] = useState('all');

  useEffect(() => {
    Promise.all([
      api('GET', `${PUB}/concepts`),
      api('GET', `${PUB}/concept-predictions?seed=7`).catch(() => null),
      api('GET', `${ME}/progress`).catch(() => null),
    ]).then(([catalogData, forecastData, progressData]) => {
      setCatalog(catalogData);
      setPredictions(forecastData);
      setProgress(progressData);
    }).catch(setError);
  }, []);

  useEffect(() => {
    if (!selected) return undefined;
    const closeOnEscape = (event) => {
      if (event.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [selected]);

  if (error) return <div className="screen"><ErrorBox error={error} /></div>;
  if (!catalog) return <Loading />;

  const forecastById = new Map((predictions?.concepts || []).map((c) => [c.conceptId, c]));
  const progressById = new Map((progress?.concepts || []).map((c) => [c.conceptId, c]));
  const concepts = (catalog.concepts || [])
    .filter((c) => weekFilter === 'all' || c.homeWeek === Number(weekFilter))
    .filter((c) => !query || (c.label || c.conceptId).toLowerCase().includes(query.toLowerCase()))
    .map((c) => ({
      ...c,
      ...(forecastById.get(c.conceptId) || {}),
      ...(progressById.get(c.conceptId) || {}),
    }))
    .sort((a, b) => (b.expectedMarks || 0) - (a.expectedMarks || 0) || a.conceptId.localeCompare(b.conceptId));

  const weeks = [...new Set(concepts.map((c) => c.homeWeek).filter(Boolean))].sort((a, b) => a - b);

  function nodeState(c) {
    if (c.isWeak || c.status?.includes('gap') || c.status?.includes('weak')) return 'weak';
    if (c.accuracy != null && c.accuracy >= 0.75) return 'mastered';
    if (c.attempts != null && c.attempts > 0) return 'developing';
    return 'unassessed';
  }

  const selectedForecast = selected ? forecastById.get(selected.conceptId) : null;
  const selectedProgress = selected ? progressById.get(selected.conceptId) : null;

  return (
    <div className="screen map-screen">
      <div className="screen-heading">
        <div><p className="eyebrow">WEEK → CONCEPT HIERARCHY / REAL DATA</p><h1>Concept Intelligence</h1></div>
        <div className="map-controls">
          <input className="search" placeholder="Search concepts" value={query} onChange={(e) => setQuery(e.target.value)} />
          <select value={weekFilter} onChange={(e) => setWeekFilter(e.target.value)}>
            <option value="all">All weeks</option>
            {[1,2,3,4,5,6,7,8,9,10,11,12].map((week) => <option key={week} value={week}>Week {week}</option>)}
          </select>
        </div>
      </div>

      <div className="map-legend">
        <span><i className="legend-dot mastered" />Mastered ≥75%</span>
        <span><i className="legend-dot developing" />Practised / developing</span>
        <span><i className="legend-dot weak" />Weak</span>
        <span><i className="legend-dot unassessed" />Unassessed</span>
        <b>Node size = estimated marks · Connector = performance state</b>
      </div>

      <div className="concept-layout hierarchy-layout">
        <div className="concept-canvas hierarchy-map">
          <div className="network-grid" />
          {weeks.map((week) => {
            const weekConcepts = concepts.filter((c) => c.homeWeek === week);
            const weekMarks = weekConcepts.reduce((sum, c) => sum + (Number(c.expectedMarks) || 0), 0);
            const weakCount = weekConcepts.filter((c) => nodeState(c) === 'weak').length;
            return (
              <article className="week-cluster" key={week}>
                <button className={`week-node ${weakCount ? 'has-weak' : ''}`} onClick={() => setWeekFilter(String(week))}>
                  <span>WEEK {String(week).padStart(2, '0')}</span>
                  <strong>{weekMarks ? weekMarks.toFixed(1) : '—'} marks</strong>
                  <small>{weekConcepts.length} concepts · {weakCount} weak</small>
                </button>

                <div className="hierarchy-spine" />
                <div className="concept-children">
                  {weekConcepts.slice(0, 8).map((c) => {
                    const state = nodeState(c);
                    const marks = Number(c.expectedMarks) || 0;
                    const size = Math.max(72, Math.min(104, 72 + marks * 3));
                    return (
                      <motion.button
                        key={c.conceptId}
                        className={`concept-node hierarchy-node ${state}`}
                        style={{ '--node-size': `${size}px` }}
                        onClick={() => setSelected(c)}
                        initial={{ opacity: 0, y: 8 }}
                        animate={{ opacity: 1, y: 0 }}
                      >
                        <span className="node-rank">{marks ? marks.toFixed(1) : '—'} m</span>
                        <b>{c.label || c.conceptId}</b>
                        <small>{c.attempts != null && c.attempts > 0 ? `${c.accuracy != null ? Math.round(c.accuracy * 100) + '% accuracy' : c.attempts + ' attempts'}` : c.pAppear != null ? `${Math.round(c.pAppear * 100)}% chance` : 'Not assessed'}</small>
                      </motion.button>
                    );
                  })}
                  {weekConcepts.length > 8 && <p className="muted hierarchy-overflow">+{weekConcepts.length - 8} more concepts</p>}
                </div>
              </article>
            );
          })}
          {!weeks.length && <div className="empty-map"><h2>No concepts match this view.</h2><p>Clear the search or choose another week.</p></div>}
        </div>
      </div>

      <AnimatePresence>
        {selected && (
          <motion.div className="concept-modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setSelected(null); }} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}>
            <motion.aside className="concept-modal" role="dialog" aria-modal="true" aria-label={selected.label || 'Concept details'} initial={{ opacity: 0, y: 18, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 10, scale: 0.98 }} transition={{ duration: 0.18 }}>
              <button className="modal-close" type="button" aria-label="Close concept details" onClick={() => setSelected(null)}>×</button>
              <p className="eyebrow">SELECTED CONCEPT</p>
              <h2>{selected.label || selected.conceptId}</h2>
              <p className="modal-meta">Week {selected.homeWeek || '—'} · {selected.reviewStatus || 'PROPOSED'} mapping</p>
              <dl className="modal-metrics">
                <div><dt>User state</dt><dd>{selectedProgress?.status || (selected.attempts ? 'developing' : 'not assessed')}</dd></div>
                <div><dt>My accuracy</dt><dd>{selectedProgress?.accuracy != null ? `${Math.round(selectedProgress.accuracy * 100)}%` : '—'}</dd></div>
                <div><dt>Attempts</dt><dd>{selectedProgress?.attempts ?? 0}</dd></div>
                <div><dt>Predicted marks</dt><dd>{selectedForecast?.expectedMarks != null ? selectedForecast.expectedMarks.toFixed(1) : '—'}</dd></div>
                <div><dt>Appearance chance</dt><dd>{selectedForecast?.pAppear != null ? `${Math.round(selectedForecast.pAppear * 100)}%` : '—'}</dd></div>
                <div><dt>Evidence papers</dt><dd>{selectedForecast?.trainingPapersWithConcept ?? '—'}</dd></div>
              </dl>
              {selectedForecast?.weakEvidence && <p className="notice caution"><span>CAUTION</span>Keyword-only evidence.</p>}
              <button className="button primary full" onClick={async () => { const s = await api('POST', `${ME}/practice`, { conceptId: selected.conceptId, ladderSize: 6 }); window.location.hash = `#/practice/${s.id}`; }}>Practise this concept</button>
            </motion.aside>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Progress() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [viewMode, setViewMode] = useState('week');

  useEffect(() => {
    api('GET', `${ME}/progress`).then(setData).catch(setError);
  }, []);

  if (error) return <div className="screen"><ErrorBox error={error} /></div>;
  if (!data) return <Loading />;

  const concepts = data.concepts || [];
  const topicConcepts = [...concepts].sort((a, b) => (a.label || a.conceptId).localeCompare(b.label || b.conceptId));
  const groupedWeeks = [...new Set(concepts.map((concept) => concept.homeWeek ?? 0))]
    .sort((a, b) => a - b)
    .map((week) => ({
      week,
      concepts: concepts
        .filter((concept) => (concept.homeWeek ?? 0) === week)
        .sort((a, b) => Number(b.isWeak) - Number(a.isWeak) || (b.accuracy ?? -1) - (a.accuracy ?? -1)),
    }));

  async function startPractice(conceptId) {
    try {
      const session = await api('POST', `${ME}/practice`, { conceptId, ladderSize: 6 });
      window.location.hash = `#/practice/${session.id}`;
    } catch (err) {
      setError(err);
    }
  }

  function PracticeCard({ concept }) {
    const accuracy = concept.accuracy != null ? `${Math.round(concept.accuracy * 100)}%` : 'Not started';
    const state = concept.isWeak ? 'Needs focus' : concept.accuracy != null ? 'In progress' : 'Ready';
    return (
      <motion.article className={`practice-card ${concept.isWeak ? 'weak' : ''}`} key={concept.conceptId} initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }}>
        <div className="practice-card-status"><span className={concept.isWeak ? 'dot weak' : 'dot'} /><small>{state}</small></div>
        <div className="practice-card-title"><b>{concept.label || concept.conceptId}</b><span>Week {concept.homeWeek ?? '—'}</span></div>
        <div className="practice-card-metrics">
          <div><small>Accuracy</small><strong>{accuracy}</strong></div>
          <div><small>Attempts</small><strong>{concept.attempts || 0}</strong></div>
        </div>
        <button className="practice-card-action" onClick={() => startPractice(concept.conceptId)} aria-label={`Practise ${concept.label || concept.conceptId}`}>Practise <span>→</span></button>
      </motion.article>
    );
  }

  return (
    <div className="screen practice-library-screen">
      <div className="screen-heading practice-library-heading">
        <div><p className="eyebrow">CONCEPT PROGRESS</p><h1>Practice and mastery</h1></div>
        <div className="practice-view-toggle" aria-label="Practice grouping">
          <button className={viewMode === 'week' ? 'active' : ''} onClick={() => setViewMode('week')}>Week view</button>
          <button className={viewMode === 'topic' ? 'active' : ''} onClick={() => setViewMode('topic')}>Topic view</button>
        </div>
      </div>

      {viewMode === 'week' ? (
        <div className="practice-weeks">
          {groupedWeeks.map(({ week, concepts: weekConcepts }) => (
            <section className="practice-week" key={week}>
              <header className="practice-week-header">
                <div><span>{week ? `WEEK ${String(week).padStart(2, '0')}` : 'UNASSIGNED'}</span><strong>{weekConcepts.length} topics</strong></div>
                <div className="week-progress-line"><i style={{ width: `${Math.round(weekConcepts.filter((concept) => concept.accuracy != null).length / Math.max(1, weekConcepts.length) * 100)}%` }} /></div>
              </header>
              <div className="practice-card-grid">
                {weekConcepts.map((concept) => <PracticeCard key={concept.conceptId} concept={concept} />)}
              </div>
            </section>
          ))}
        </div>
      ) : (
        <div className="practice-topic-grid">
          {topicConcepts.map((concept) => <PracticeCard key={concept.conceptId} concept={concept} />)}
        </div>
      )}
    </div>
  );
}

function Practice({ id }) {
  const [data, setData] = useState(null);
  const [answers, setAnswers] = useState({});
  const [error, setError] = useState(null);
  const [submitting, setSubmitting] = useState(false);
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    setData(null);
    setError(null);
    setAnswers({});

    if (!id) {
      setError(new Error('This practice link does not contain a session ID.'));
      return () => { active = false; };
    }

    api('GET', `${ME}/practice/${id}`)
      .then((result) => { if (active) setData(result); })
      .catch((err) => { if (active) setError(err); });

    return () => { active = false; };
  }, [id, reload]);

  function questionText(value) {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) return '';
    return value.map((segment) => {
      if (typeof segment === 'string') return segment;
      return segment?.text || segment?.notice || '';
    }).join('');
  }

  function updateOptionAnswer(question, key) {
    setAnswers((previous) => {
      const existing = previous[question.questionId]?.selected || [];
      const selected = question.type === 'MSQ'
        ? existing.includes(key)
          ? existing.filter((item) => item !== key)
          : [...existing, key]
        : [key];

      return {
        ...previous,
        [question.questionId]: { selected },
      };
    });
  }

  function updateSelfReport(questionId, reportedCorrect) {
    setAnswers((previous) => ({
      ...previous,
      [questionId]: { reportedCorrect },
    }));
  }

  async function submit() {
    setError(null);

    const responses = (data?.questions || []).flatMap((question) => {
      const answer = answers[question.questionId];
      if (!answer) return [];

      if (question.grading === 'auto-unofficial-key') {
        return answer.selected?.length
          ? [{ questionId: question.questionId, selected: answer.selected }]
          : [];
      }

      return typeof answer.reportedCorrect === 'boolean'
        ? [{ questionId: question.questionId, reportedCorrect: answer.reportedCorrect }]
        : [];
    });

    if (!responses.length) {
      setError(new Error('Answer at least one question before submitting.'));
      return;
    }

    setSubmitting(true);
    try {
      const result = await api(
        'POST',
        `${ME}/practice/${id}/submit`,
        { responses },
        crypto.randomUUID()
      );
      setData(result.session || result.practice || result.reassessment || result);
    } catch (err) {
      setError(err);
    } finally {
      setSubmitting(false);
    }
  }

  if (error && !data) {
    return (
      <div className="screen">
        <ErrorBox error={error} />
        <button className="button secondary" onClick={() => setReload((value) => value + 1)}>
          Try again
        </button>
      </div>
    );
  }

  if (!data) return <Loading />;

  const questions = data.questions || [];
  const isOpen = data.status === 'OPEN';

  if (data.status === 'COMPLETED') {
    return (
      <div className="screen practice-screen">
        <div className="results-hero">
          <p className="eyebrow">PRACTICE COMPLETE</p>
          <h1>{data.label || 'Practice session'}</h1>
          <h2>
            {data.result
              ? `${data.result.correct} / ${data.result.total} correct`
              : 'Your answers have been recorded.'}
          </h2>
          {data.result && (
            <p>Score: {data.result.score} / {data.result.maxScore}</p>
          )}
        </div>
        <a className="button primary" href="#/progress">
          Back to Practice <span>→</span>
        </a>
      </div>
    );
  }

  return (
    <div className="screen practice-screen">
      <div className="practice-header">
        <div>
          <p className="eyebrow">ADAPTIVE PRACTICE</p>
          <h1>{data.label || 'Practice session'}</h1>
          <p>{questions.length} questions · {data.status || 'Session'}</p>
        </div>
      </div>

      {data.notices?.answerKey && (
        <div className="notice caution">
          <span>NOTICE</span>
          {data.notices.answerKey}
        </div>
      )}

      {error && <ErrorBox error={error} />}

      {questions.length ? (
        <div className="question-stream">
          {questions.map((question, index) => {
            const answer = answers[question.questionId] || {};
            const selected = answer.selected || [];
            const options = question.options || [];

            return (
              <article className="question-panel" key={question.questionId}>
                <div className="question-meta">
                  <span>QUESTION {index + 1}</span>
                  <b>{question.type || 'Question'} · {question.marks ?? '—'} marks</b>
                </div>

                {(question.paperId || question.examDate || question.number) && (
                  <p className="muted">
                    {[question.paperId, question.examDate, question.number ? `Q${question.number}` : null]
                      .filter(Boolean)
                      .join(' · ')}
                  </p>
                )}

                {question.groupStem && (
                  <p>{questionText(question.groupStem)}</p>
                )}

                <h2>{questionText(question.stem) || question.textComplete || 'Question text unavailable.'}</h2>

                {question.needsFigure && (
                  <p className="notice caution">This question refers to a figure from the source paper.</p>
                )}

                {question.missing ? (
                  <p className="muted">Question content is unavailable.</p>
                ) : question.grading === 'auto-unofficial-key' ? (
                  options.length ? (
                    <div className="options">
                      {options.map((option) => (
                        <button
                          type="button"
                          key={option.key}
                          className={selected.includes(option.key) ? 'selected' : ''}
                          onClick={() => updateOptionAnswer(question, option.key)}
                          disabled={!isOpen || submitting}
                        >
                          <b>{option.key}</b>
                          <span>{questionText(option.segments) || option.text || ''}</span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <p className="muted">Answer choices are unavailable for this question.</p>
                  )
                ) : (
                  <div className="options">
                    <button
                      type="button"
                      className={answer.reportedCorrect === true ? 'selected' : ''}
                      onClick={() => updateSelfReport(question.questionId, true)}
                      disabled={!isOpen || submitting}
                    >
                      I answered correctly
                    </button>
                    <button
                      type="button"
                      className={answer.reportedCorrect === false ? 'selected' : ''}
                      onClick={() => updateSelfReport(question.questionId, false)}
                      disabled={!isOpen || submitting}
                    >
                      I need to review this
                    </button>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      ) : (
        <div className="empty-state">
          <h2>No questions are available in this session.</h2>
          <p>Return to Practice and start a new session.</p>
        </div>
      )}

      {isOpen && questions.length > 0 && (
        <div className="submit-bar">
          <button
            className="button primary"
            onClick={submit}
            disabled={submitting}
          >
            {submitting ? 'Submitting…' : 'Submit practice'}
          </button>
        </div>
      )}

      {!isOpen && (
        <div className="notice caution">
          This practice session is no longer open.
        </div>
      )}
    </div>
  );
}

function Reassessment({ id }) {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);
  const [answers, setAnswers] = useState({});
  useEffect(() => { api('GET', `${ME}/reassessments/${id}`).then(setData).catch(setError); }, [id]);
  async function submit() {
    const responses = Object.entries(answers).map(([questionId, selected]) => ({ questionId, selected: Array.isArray(selected) ? selected : [selected] })).filter((r) => r.selected?.length);
    try { const out = await api('POST', `${ME}/reassessments/${id}/submit`, { responses }, crypto.randomUUID()); setData(out.reassessment || { ...data, ...out, status: 'COMPLETED' }); } catch (err) { setError(err); }
  }
  if (error) return <div className="screen"><ErrorBox error={error} /></div>;
  if (!data) return <Loading />;
  if (data.status !== 'PENDING') return <div className="screen"><div className="results-hero"><p className="eyebrow">REASSESSMENT COMPLETE</p><h1>{data.label || data.conceptId}</h1><h2>{data.outcome || 'Result recorded'}</h2><p>Before <b>{data.priorAccuracy ? `${Math.round(data.priorAccuracy * 100)}%` : '—'}</b> → After <b>{data.reassessmentAccuracy ? `${Math.round(data.reassessmentAccuracy * 100)}%` : '—'}</b></p></div><a className="button primary" href="#/reassessments">View reassessments</a></div>;
  const questions = data.questions || [];
  return <div className="screen practice-screen"><div className="practice-header"><div><p className="eyebrow">REASSESSMENT</p><h1>{data.label || data.conceptId}</h1></div></div><div className="question-stream">{questions.map((q, i) => <article className="question-panel" key={q.questionId}><div className="question-meta"><span>QUESTION {i + 1}</span><b>{q.type}</b></div><h2>{q.stem?.map ? q.stem.map((s) => s.text).join(' ') : q.stem}</h2><div className="options">{q.options?.map((o) => <button key={o.key} className={answers[q.questionId] === o.key ? 'selected' : ''} onClick={() => setAnswers((old) => ({ ...old, [q.questionId]: o.key }))}><b>{o.key}</b><span>{o.segments?.map((s) => s.text).join(' ') || o.text}</span></button>)}</div></article>)}</div><div className="submit-bar"><button className="button primary" onClick={submit}>Submit reassessment</button></div></div>;
}

function Reassessments() {
  const [data, setData] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    api('GET', `${ME}/reassessments`).then(setData).catch(setError);
  }, []);

  if (error) return <div className="screen"><ErrorBox error={error} /></div>;
  if (!data) return <Loading />;

  const rows = Array.isArray(data) ? data : data.reassessments || [];
  return (
    <div className="screen">
      <div className="screen-heading">
        <div><p className="eyebrow">LEARNING CHECKPOINTS</p><h1>Reassessments</h1></div>
      </div>
      {rows.length ? (
        <div className="reassessment-list">
          {rows.map((item) => {
            const pending = item.status === 'PENDING';
            return (
              <article key={item.id}>
                <div>
                  <p className="eyebrow">{pending ? 'READY TO TAKE' : item.status}</p>
                  <h2>{item.label || item.conceptId}</h2>
                  <p>{item.questionCount || item.questionKeys?.length || 0} questions · Assigned {item.assignedAt ? new Date(item.assignedAt).toLocaleDateString() : 'date unavailable'}</p>
                  {!pending && item.outcome ? <p>{item.outcome}</p> : null}
                  {!pending && item.priorAccuracy != null && item.reassessmentAccuracy != null ? (
                    <p className="reassessment-comparison">Before <b>{Math.round(item.priorAccuracy * 100)}%</b> → After <b>{Math.round(item.reassessmentAccuracy * 100)}%</b></p>
                  ) : null}
                </div>
                <a className="button primary" href={`#/reassessment/${item.id}`}>
                  {pending ? 'Take reassessment' : 'View result'} <span>→</span>
                </a>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="empty-state">
          <h2>No reassessments yet.</h2>
          <p>Complete practice on a concept to create a learning checkpoint.</p>
          <a className="button primary" href="#/progress">Go to practice <span>→</span></a>
        </div>
      )}
    </div>
  );
}

function History() {
  const [data, setData] = useState(null);
  const [profile, setProfile] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    Promise.all([
      api('GET', `${ME}/history`),
      api('GET', `${ME}/progress`).catch(() => null),
    ]).then(([historyData, progressData]) => {
      setData(historyData);
      setProfile(progressData);
    }).catch(setError);
  }, []);

  if (error) return <div className="screen"><ErrorBox error={error} /></div>;
  if (!data) return <Loading />;

  const submissions = [...(data.submissions || [])].sort((a, b) => new Date(a.submittedAt) - new Date(b.submittedAt));
  const trend = submissions.map((submission, index) => ({
    name: `S${index + 1}`,
    date: submission.submittedAt ? new Date(submission.submittedAt).toLocaleDateString() : `Submission ${index + 1}`,
    accuracy: submission.items ? Math.round((submission.correct / submission.items) * 100) : 0,
  }));
  const questionCount = submissions.reduce((total, submission) => total + (submission.items || 0), 0);
  const correctCount = submissions.reduce((total, submission) => total + (submission.correct || 0), 0);
  const completedSessions = (data.practiceSessions || []).filter((session) => session.status === 'COMPLETED').length;
  const practicedConcepts = (profile?.concepts || []).filter((concept) => (concept.attempts || 0) > 0);

  const conceptsByWeek = [...new Set(practicedConcepts.map((concept) => concept.homeWeek ?? 0))]
    .sort((a, b) => a - b)
    .map((week) => ({
      week,
      concepts: practicedConcepts
        .filter((concept) => (concept.homeWeek ?? 0) === week)
        .sort((a, b) => Number(a.isWeak) - Number(b.isWeak) || (b.accuracy ?? -1) - (a.accuracy ?? -1)),
    }));

  return (
    <div className="screen history-screen">
      <div className="screen-heading">
        <div><p className="eyebrow">STUDENT PROFILE / LEARNING RECORD</p><h1>Learning history</h1></div>
        <a className="button secondary" href="#/map">Open concept map <span>↗</span></a>
      </div>

      <section className="metric-grid history-metrics" aria-label="Learning profile statistics">
        <Stat label="Overall accuracy" value={questionCount ? `${Math.round((correctCount / questionCount) * 100)}%` : '—'} note={questionCount ? `${correctCount} of ${questionCount} fully correct` : 'No scored submissions'} />
        <Stat label="Submissions" value={submissions.length} note="Recorded assessments" />
        <Stat label="Practice sessions" value={completedSessions} note="Completed sessions" />
        <Stat label="Practised concepts" value={practicedConcepts.length} note="Concepts with attempts" />
      </section>

      {trend.length > 0 ? (
        <section className="panel history-chart-panel">
          <div className="panel-heading"><div><p>PERFORMANCE TREND</p><h2>Accuracy across submissions</h2></div><span className="uncertainty">REAL ATTEMPTS</span></div>
          <div className="history-chart" style={{ height: 320 }}>
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={trend} margin={{ top: 18, right: 28, left: 0, bottom: 8 }}>
                <CartesianGrid stroke="rgba(140,169,211,.10)" vertical={false} />
                <XAxis dataKey="name" stroke="#7c8aa3" tick={{ fontSize: 10 }} />
                <YAxis domain={[0, 100]} tickFormatter={(value) => `${value}%`} stroke="#7c8aa3" />
                <Tooltip
                  formatter={(value) => [`${value}%`, 'Accuracy']}
                  labelFormatter={(_, payload) => payload?.[0]?.payload?.date || 'Submission'}
                  contentStyle={{ background: '#111a2b', border: '1px solid #263650', color: '#eaf1ff', borderRadius: 8 }}
                />
                <Line type="monotone" dataKey="accuracy" stroke="#36d9ff" strokeWidth={3} dot={{ r: 4, fill: '#36d9ff', strokeWidth: 0 }} activeDot={{ r: 7, fill: '#eaf1ff', stroke: '#36d9ff', strokeWidth: 2 }} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </section>
      ) : (
        <div className="empty-state"><h2>No performance trend yet.</h2><p>Submit an assessment to begin tracking accuracy.</p></div>
      )}

      <section className="history-profile-section">
        <div className="panel-heading"><div><p>CONCEPT PERFORMANCE MAP</p><h2>Where your learning is concentrated</h2></div><span className="uncertainty">PROPOSED MAPPINGS</span></div>
        {conceptsByWeek.length ? (
          <div className="history-profile-map">
            {conceptsByWeek.map(({ week, concepts }) => (
              <section className="history-week" key={week}>
                <h3>{week ? `Week ${String(week).padStart(2, '0')}` : 'Week not mapped'}</h3>
                <div className="history-concepts">
                  {concepts.map((concept) => {
                    const accuracy = concept.accuracy == null ? null : Math.round(concept.accuracy * 100);
                    const state = concept.isWeak ? 'Needs focus' : accuracy != null && accuracy >= 75 ? 'Strong' : 'Developing';
                    return (
                      <article className="history-concept" key={concept.conceptId}>
                        <div className="history-concept-heading"><b>{concept.label || concept.conceptId}</b><span>{state}</span></div>
                        <div className="history-concept-track" role="img" aria-label={`${concept.label || concept.conceptId}: ${accuracy == null ? 'accuracy unavailable' : `${accuracy}% accuracy`}`}>
                          <span style={{ width: `${accuracy ?? 0}%` }} />
                        </div>
                        <small>{accuracy == null ? 'Accuracy unavailable' : `${accuracy}% accuracy`} · {concept.attempts || 0} attempts</small>
                      </article>
                    );
                  })}
                </div>
              </section>
            ))}
          </div>
        ) : (
          <div className="history-profile-empty"><p>Concept performance will appear after you complete topic practice.</p></div>
        )}
      </section>

      <section className="history-activity-section">
        <div className="panel-heading"><div><p>RECENT RECORD</p><h2>Assessment submissions</h2></div></div>
        {submissions.length ? (
          <div className="history-list">
            {[...submissions].reverse().map((submission) => (
              <article key={submission.id || submission.submittedAt}>
                <div><i /><span>{submission.phase}</span><b>{submission.correct}/{submission.items} fully correct</b></div>
                <time>{submission.submittedAt ? new Date(submission.submittedAt).toLocaleString() : 'Date unavailable'}</time>
              </article>
            ))}
          </div>
        ) : (
          <div className="history-profile-empty"><p>No assessment submissions recorded yet.</p></div>
        )}
      </section>
    </div>
  );
}

function Weaknesses() {
  const [data, setData] = useState(null);
  const [forecast, setForecast] = useState(null);
  const [error, setError] = useState(null);

  useEffect(() => {
    Promise.all([
      api('GET', `${ME}/weaknesses`),
      api('GET', `${PUB}/concept-predictions?seed=7`).catch(() => null),
    ]).then(([weaknessData, forecastData]) => {
      setData(weaknessData);
      setForecast(forecastData);
    }).catch(setError);
  }, []);

  if (error) return <div className="screen"><ErrorBox error={error} /></div>;
  if (!data) return <Loading />;

  const chanceById = new Map((forecast?.concepts || []).map((item) => [item.conceptId, item]));

  return (
    <div className="screen weakness-screen">
      <div className="screen-heading">
        <div><p className="eyebrow">LEARNING DIAGNOSIS / REMEDIATION</p><h1>Weakness analysis</h1></div>
      </div>

      {data.weak?.length ? (
        <div className="weakness-list enhanced">
          {data.weak.map((item) => {
            const prediction = chanceById.get(item.conceptId);
            const resources = item.resources;
            const notes = resources?.notes;
            const videos = resources?.videos || [];

            return (
              <article className="weakness-row enhanced-row" key={item.conceptId}>
                <div className="weakness-main">
                  <div className="weakness-kicker"><span>WEEK {String(item.homeWeek ?? '—').padStart(2, '0')}</span><b>{item.status}</b></div>
                  <h2>{item.label || item.conceptId}</h2>
                  <p className="weakness-reason">{item.rationale || 'Weighted accuracy is below the weak-concept threshold.'}</p>
                  <div className="weakness-metrics">
                    <div><small>Your accuracy</small><strong>{item.accuracy != null ? `${Math.round(item.accuracy * 100)}%` : '—'}</strong></div>
                    <div><small>Attempts</small><strong>{item.attempts || 0}</strong></div>
                    <div><small>Exam chance</small><strong>{prediction?.pAppear != null ? `${Math.round(prediction.pAppear * 100)}%` : 'Unavailable'}</strong></div>
                    <div><small>Historical frequency</small><strong>{item.historicalPaperFrequency != null ? `${Math.round(item.historicalPaperFrequency * 100)}%` : '—'}</strong></div>
                  </div>
                </div>

                <aside className="weakness-resources">
                  <p className="eyebrow">REVIEW SOURCE</p>
                  {notes?.file ? (
                    <div>
                      <small>Notes</small>
                      <b>{notes.file}</b>
                      {notes.pages?.length ? <span>Pages {notes.pages.join(', ')}</span> : null}
                      {notes.pagesSource ? <em>{notes.pagesSource}</em> : null}
                    </div>
                  ) : <p className="muted">No verified notes page mapped.</p>}
                  {videos.length ? (
                    <div>
                      <small>Videos</small>
                      {videos.slice(0, 3).map((video, index) => (
                        <span key={`${video.title || 'video'}-${index}`}>
                          {video.title || 'Course video'}{video.playlistPosition ? ` · Position ${video.playlistPosition}` : ''}
                        </span>
                      ))}
                    </div>
                  ) : null}
                  {data.playlist?.url ? <a href={data.playlist.url} target="_blank" rel="noopener noreferrer">Open course playlist ↗</a> : null}
                </aside>

                <button
                  className="button primary weakness-action"
                  onClick={async () => {
                    try {
                      const session = await api('POST', `${ME}/practice`, { conceptId: item.conceptId, ladderSize: 6 });
                      window.location.hash = `#/practice/${session.id}`;
                    } catch (err) {
                      setError(err);
                    }
                  }}
                >Practise this topic <span>→</span></button>
              </article>
            );
          })}
        </div>
      ) : (
        <div className="empty-state">
          <h2>No weak concepts detected yet.</h2>
          <p>Complete more practice to establish a reliable diagnosis.</p>
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [hash, setHash] = useState(window.location.hash || '#/welcome');
  const [student, setStudent] = useState(null);
  const [authChecked, setAuthChecked] = useState(false);
  useEffect(() => {
    if (!window.location.hash) window.history.replaceState(null, '', '#/welcome');
    const onHash = () => setHash(window.location.hash || '#/welcome');
    window.addEventListener('hashchange', onHash);
    fetch(`${API}/auth/me`, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
      .then((r) => r.ok ? r.json() : null)
      .then((data) => {
        if (data) {
          window.__csrf = data.csrfToken;
          setStudent(data.student);
        }
      })
      .catch(() => {})
      .finally(() => setAuthChecked(true));
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  async function logout() {
    try { await api('POST', `${API}/auth/logout`); } catch {}
    window.__csrf = null; setStudent(null); window.location.hash = '#/login';
  }

  const route = hash.match(/^#\/([^/]+)(?:\/([^/?]+))?/);
  const page = route?.[1] || 'welcome';
  const id = route?.[2];
  const protectedPage = !['welcome', 'login', 'password', 'studio', 'map'].includes(page);
  const needsLogin = protectedPage && authChecked && !student;
  if (needsLogin && window.location.hash !== '#/login') {
    window.location.hash = '#/login';
  }
  if (page !== 'password' && student?.mustChangePassword) window.location.hash = '#/password';

  let content;
  if (protectedPage && !authChecked) content = <Loading />;
  else if (needsLogin) content = <Loading />;
  else if (page === 'welcome') content = <Landing />;
  else if (page === 'login') content = <Login onLogin={setStudent} />;
  else if (page === 'password') content = <Password student={student} onUpdate={setStudent} />;
  else if (page === 'dashboard') content = <Dashboard />;
  else if (page === 'studio') content = <PredictionStudio />;
  else if (page === 'map') content = <ConceptMap />;
  else if (page === 'progress') content = <Progress />;
  else if (page === 'practice') content = <Practice id={id} />;
  else if (page === 'weaknesses') content = <Weaknesses />;
  else if (page === 'reassessments') content = <Reassessments />;
  else if (page === 'reassessment') content = <Reassessment id={id} />;
  else if (page === 'history') content = <History />;
  else content = <Landing />;

  return <AppShell student={student} onLogout={logout}><AnimatePresence mode="wait"><motion.div key={page + (id || '')} initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }}>{content}</motion.div></AnimatePresence></AppShell>;
}