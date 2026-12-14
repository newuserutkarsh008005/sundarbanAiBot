// MAD1 Quiz 1 study planner: a small dependency-free SPA.
// CSP-safe: no inline script/style, DOM built with textContent only (never innerHTML).

const API = '/api/v1';
const ME = `${API}/learning/mad1/quiz-1/me`;
const PUB = `${API}/learning/mad1/quiz-1`;

const state = { student: null, csrf: null, pendingKeys: new Map() };
const app = document.getElementById('app');
const nav = document.getElementById('nav');

// ---------- DOM helper ----------
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}
const pct = (x) => (x === null || x === undefined || Number.isNaN(x) ? '—' : `${Math.round(x * 100)}%`);
const fmtDate = (s) => (s ? new Date(s).toLocaleString() : '—');
const num = (x, d = 2) => (x === null || x === undefined ? '—' : Number(x).toFixed(d));

function bar(fraction, label) {
  const fill = h('span', { class: 'bar-fill' });
  fill.style.width = `${Math.max(0, Math.min(1, fraction || 0)) * 100}%`;
  return h('span', { class: 'bar', role: 'img', 'aria-label': label || pct(fraction) }, fill);
}
function badge(text, kind = '') {
  return h('span', { class: `badge ${kind}` }, text);
}
function render(...nodes) {
  // Same child rules as h(): flatten arrays, skip null/undefined/false, wrap
  // non-Node values as text. replaceChildren() alone would stringify an array
  // to "[object HTMLElement],…" and a null to "null".
  const kids = nodes
    .flat(Infinity)
    .filter((n) => n !== null && n !== undefined && n !== false)
    .map((n) => (n instanceof Node ? n : document.createTextNode(String(n))));
  app.replaceChildren(...kids);
  app.focus({ preventScroll: true });
  window.scrollTo(0, 0);
}
function errorBox(err) {
  return h('div', { class: 'alert error', role: 'alert' }, err?.message || 'Something went wrong.');
}
function loading() {
  render(h('p', { class: 'muted' }, 'Loading…'));
}

// ---------- API ----------
class ApiError extends Error {
  constructor(status, code, message, details) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

async function api(method, path, body, { idempotencyKey } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (method !== 'GET' && state.csrf) headers['X-CSRF-Token'] = state.csrf;
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
  let res;
  try {
    res = await fetch(path, {
      method,
      headers,
      credentials: 'same-origin',
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, 'NETWORK', 'Cannot reach the server. Check that it is running and try again.');
  }
  if (res.status === 204) return null;
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON */
  }
  if (!res.ok) {
    const e = data?.error || {};
    const err = new ApiError(res.status, e.code || 'HTTP_' + res.status, e.message || `Request failed (${res.status}).`, e.details);
    if (res.status === 401 && e.code === 'AUTH_REQUIRED') {
      state.student = null;
      state.csrf = null;
      showNav(false);
      if (!location.hash.startsWith('#/login')) location.hash = '#/login';
    } else if (res.status === 403 && e.code === 'PASSWORD_CHANGE_REQUIRED') {
      if (state.student) state.student.mustChangePassword = true;
      location.hash = '#/password';
    }
    throw err;
  }
  return data;
}

function adoptAuth(data) {
  state.student = data.student;
  state.csrf = data.csrfToken;
  showNav(!data.student.mustChangePassword);
}
function showNav(on) {
  nav.hidden = !on;
}
// One key per logical submit; reused if the same submit is retried, so a retry is never double-counted.
function keyFor(scope) {
  if (!state.pendingKeys.has(scope)) state.pendingKeys.set(scope, crypto.randomUUID());
  return state.pendingKeys.get(scope);
}

// ---------- shared renderers ----------
function segments(segs) {
  const out = [];
  for (const s of segs || []) {
    if (s.kind === 'figure') {
      out.push(
        h('div', { class: 'figure-note' },
          h('strong', {}, 'Figure not reproduced. '),
          s.text ? h('span', {}, `Extracted text: ${s.text}. `) : null,
          h('span', { class: 'muted' }, s.notice || 'See the original paper.')),
      );
    } else {
      out.push(h('span', { class: 'seg' }, s.text));
    }
  }
  return out;
}

function resourcePanel(res, { playlist } = {}) {
  if (!res) return h('p', { class: 'muted' }, 'No resources mapped for this concept.');
  const log = (resourceKey, action) =>
    api('POST', `${ME}/resources/activity`, { conceptId: res.conceptId, resourceKey, action }).catch(() => {});
  const items = [];
  if (res.notes?.file) {
    items.push(
      h('li', {},
        h('strong', {}, 'Notes: '), res.notes.file,
        res.notes.pages?.length ? ` — pages ${res.notes.pages.join(', ')}` : '',
        res.notes.pagesSource ? h('span', { class: 'muted' }, ` (${res.notes.pagesSource})`) : null,
        ' ',
        h('button', { class: 'link small', type: 'button', onclick: (e) => { log('notes', 'MARKED_DONE'); e.target.textContent = 'Marked as read'; e.target.disabled = true; } }, 'Mark read')),
    );
  }
  for (const v of res.videos || []) {
    items.push(
      h('li', {},
        h('strong', {}, 'Video: '), v.title || '(untitled)',
        v.playlistPosition ? ` — playlist position ${v.playlistPosition}` : '',
        v.duration ? ` · ${v.duration}` : '',
        ' ', badge(v.reviewStatus || 'PROPOSED', 'warn'),
        v.flag ? h('span', { class: 'muted' }, ` ${v.flag}`) : null,
        ' ',
        h('button', { class: 'link small', type: 'button', onclick: (e) => { log(`video:${v.playlistPosition || 0}`, 'MARKED_DONE'); e.target.textContent = 'Marked as watched'; e.target.disabled = true; } }, 'Mark watched')),
    );
  }
  const url = playlist?.url;
  return h('div', { class: 'resources' },
    h('ul', {}, items.length ? items : h('li', { class: 'muted' }, 'No notes or videos mapped.')),
    url && /^https:\/\//.test(url)
      ? h('p', {}, h('a', { href: url, target: '_blank', rel: 'noopener noreferrer', onclick: () => log('playlist', 'OPENED_EXTERNAL') }, 'Open the course playlist'),
          h('span', { class: 'muted' }, ' (find the video by its position)'))
      : null,
    h('p', { class: 'muted small' }, 'Mapping status: ', res.reviewStatus || 'PROPOSED', ' — unreviewed; verify against the official course material.'));
}

// ---------- screens ----------
function loginScreen() {
  showNav(false);
  const err = h('div');
  const email = h('input', { type: 'email', name: 'email', autocomplete: 'username', required: true, maxlength: 254 });
  const pw = h('input', { type: 'password', name: 'password', autocomplete: 'current-password', required: true, maxlength: 512 });
  const btn = h('button', { type: 'submit', class: 'primary' }, 'Sign in');
  const form = h('form', { class: 'card narrow', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    err.replaceChildren();
    btn.disabled = true;
    try {
      const data = await api('POST', `${API}/auth/login`, { email: email.value, password: pw.value });
      pw.value = '';
      adoptAuth(data);
      location.hash = data.student.mustChangePassword ? '#/password' : '#/dashboard';
    } catch (ex) {
      err.replaceChildren(errorBox(ex));
    } finally {
      btn.disabled = false;
    }
  } },
    h('h1', {}, 'Sign in'),
    h('p', { class: 'muted' }, 'Accounts are created by your instructor. There is no self-registration.'),
    err,
    h('label', {}, 'Email', email),
    h('label', {}, 'Password', pw),
    btn);
  render(form);
  email.focus();
}

function passwordScreen() {
  const forced = state.student?.mustChangePassword;
  showNav(!forced);
  const err = h('div');
  const cur = h('input', { type: 'password', autocomplete: 'current-password', required: true });
  const nw = h('input', { type: 'password', autocomplete: 'new-password', required: true, minlength: 12, maxlength: 128 });
  const again = h('input', { type: 'password', autocomplete: 'new-password', required: true });
  const btn = h('button', { type: 'submit', class: 'primary' }, 'Change password');
  render(h('form', { class: 'card narrow', novalidate: true, onsubmit: async (e) => {
    e.preventDefault();
    err.replaceChildren();
    if (nw.value !== again.value) return err.replaceChildren(errorBox({ message: 'The new passwords do not match.' }));
    btn.disabled = true;
    try {
      const data = await api('POST', `${API}/auth/password`, { currentPassword: cur.value, newPassword: nw.value });
      cur.value = nw.value = again.value = '';
      adoptAuth(data);
      location.hash = '#/dashboard';
    } catch (ex) {
      const details = Array.isArray(ex.details) ? ex.details.map((d) => d.message || String(d)).join(' ') : '';
      err.replaceChildren(errorBox({ message: `${ex.message} ${details}`.trim() }));
    } finally {
      btn.disabled = false;
    }
  } },
    h('h1', {}, forced ? 'Choose your own password' : 'Change password'),
    forced ? h('p', {}, 'You signed in with a temporary password. Choose a new one to continue.') : null,
    h('p', { class: 'muted' }, 'At least 12 characters. A passphrase of several words works well.'),
    err,
    h('label', {}, forced ? 'Temporary password' : 'Current password', cur),
    h('label', {}, 'New password', nw),
    h('label', {}, 'Repeat new password', again),
    btn));
  cur.focus();
}

async function startPractice(conceptId, ladderSize = 6) {
  const body = { ladderSize };
  if (conceptId) body.conceptId = conceptId;
  const s = await api('POST', `${ME}/practice`, body);
  location.hash = `#/practice/${s.id}`;
}

async function dashboardScreen() {
  loading();
  const d = await api('GET', `${ME}/dashboard`);
  const t = d.totals;
  const err = h('div');
  const act = (fn) => async () => {
    err.replaceChildren();
    try { await fn(); } catch (ex) { err.replaceChildren(errorBox(ex)); }
  };
  const ns = d.nextStep || {};
  let next;
  switch (ns.action) {
    case 'resume-practice':
      next = h('a', { class: 'button primary', href: `#/practice/${ns.sessionId}` }, 'Resume your open practice');
      break;
    case 'take-reassessment':
      next = h('a', { class: 'button primary', href: `#/reassessment/${ns.reassessmentId}` }, 'Take your pending reassessment');
      break;
    case 'practice-weak-concept':
      next = h('button', { class: 'primary', type: 'button', onclick: act(() => startPractice(ns.conceptId)) }, `Practise your weakest concept: ${ns.label || ns.conceptId}`);
      break;
    case 'start-diagnostic':
      next = h('button', { class: 'primary', type: 'button', onclick: act(() => startPractice(null, 8)) }, 'Start a diagnostic practice');
      break;
    default:
      next = h('div', {}, h('p', {}, ns.note || ''), h('button', { class: 'primary', type: 'button', onclick: act(() => startPractice(null, 8)) }, 'Start another diagnostic'));
  }
  render(
    h('h1', {}, 'Dashboard'),
    err,
    h('section', { class: 'card' }, h('h2', {}, 'Next step'), next),
    h('section', { class: 'stats' },
      stat('Questions answered', t.attempts),
      stat('Accuracy', pct(t.accuracy)),
      stat('Practice sessions', t.practiceSessionsCompleted),
      stat('Concepts seen', t.conceptsSeen),
      stat('Weak concepts', t.weakConcepts),
      stat('Pending reassessments', t.pendingReassessments)),
    h('p', { class: 'muted small' }, 'Last activity: ', fmtDate(t.lastActivityAt)),
    d.topWeak?.length
      ? h('section', { class: 'card' }, h('h2', {}, 'Top weaknesses'),
          h('ul', { class: 'plain' }, d.topWeak.map((w) =>
            h('li', { class: 'row' },
              h('span', { class: 'grow' }, w.label || w.conceptId, ' ', h('span', { class: 'muted' }, `· ${pct(w.accuracy)} over ${w.attempts ?? '?'} attempts`)),
              h('button', { type: 'button', class: 'small', onclick: act(() => startPractice(w.conceptId)) }, 'Practise')))))
      : null,
    d.pendingReassessments?.length
      ? h('section', { class: 'card' }, h('h2', {}, 'Pending reassessments'),
          h('ul', { class: 'plain' }, d.pendingReassessments.map((r) =>
            h('li', { class: 'row' }, h('span', { class: 'grow' }, r.label || r.conceptId), h('a', { class: 'button small', href: `#/reassessment/${r.id}` }, 'Take')))))
      : null,
    h('section', { class: 'card' }, h('h2', {}, 'Practise'),
      h('p', {}, 'Pick a concept on the ', h('a', { href: '#/progress' }, 'Progress'), ' page, or:'),
      h('button', { type: 'button', onclick: act(() => startPractice(null, 8)) }, 'Mixed diagnostic (8 questions)')),
  );
}
function stat(label, value) {
  return h('div', { class: 'stat' }, h('div', { class: 'stat-value' }, value ?? '—'), h('div', { class: 'stat-label' }, label));
}

async function progressScreen() {
  loading();
  const [p, cp] = await Promise.all([
    api('GET', `${ME}/progress`),
    api('GET', `${PUB}/concept-predictions`).catch(() => null),
  ]);
  const pred = new Map((cp?.concepts || []).map((c) => [c.conceptId, c]));
  const err = h('div');
  const filter = h('select', { 'aria-label': 'Filter concepts' },
    h('option', { value: 'all' }, 'All concepts'),
    h('option', { value: 'weak' }, 'Weak only'),
    h('option', { value: 'unseen' }, 'Not started'));
  const sort = h('select', { 'aria-label': 'Sort concepts' },
    h('option', { value: 'pred' }, 'Sort: predicted appearance'),
    h('option', { value: 'week' }, 'Sort: week'),
    h('option', { value: 'acc' }, 'Sort: my accuracy (lowest first)'));
  const list = h('div', { class: 'concepts' });
  const draw = () => {
    let rows = p.concepts.slice();
    if (filter.value === 'weak') rows = rows.filter((c) => c.isWeak);
    if (filter.value === 'unseen') rows = rows.filter((c) => c.status === 'not-started');
    const pa = (c) => pred.get(c.conceptId)?.pAppear ?? -1;
    if (sort.value === 'pred') rows.sort((a, b) => pa(b) - pa(a));
    if (sort.value === 'week') rows.sort((a, b) => (a.homeWeek ?? 99) - (b.homeWeek ?? 99));
    if (sort.value === 'acc') rows.sort((a, b) => (a.accuracy ?? 2) - (b.accuracy ?? 2));
    list.replaceChildren(...rows.map((c) => {
      const pr = pred.get(c.conceptId);
      return h('article', { class: `concept ${c.isWeak ? 'weak' : ''}` },
        h('header', { class: 'row' },
          h('h3', { class: 'grow' }, c.label || c.conceptId),
          c.homeWeek ? badge(`Week ${c.homeWeek}`) : null,
          c.isWeak ? badge('Weak', 'bad') : null,
          c.status === 'not-started' ? badge('Not started') : null),
        h('div', { class: 'grid2' },
          h('div', {},
            h('div', { class: 'small muted' }, 'My accuracy'),
            c.attempts ? [bar(c.accuracy, `accuracy ${pct(c.accuracy)}`), h('span', { class: 'small' }, ` ${pct(c.accuracy)} over ${c.attempts} attempts`)] : h('span', { class: 'small' }, 'No attempts yet'),
            c.attempts ? h('div', { class: 'small muted' }, `Foundation ${pct(c.foundationAccuracy)} · Higher ${pct(c.higherAccuracy)}`) : null),
          h('div', {},
            h('div', { class: 'small muted' }, 'Predicted chance of appearing (experimental)'),
            pr ? [bar(pr.pAppear, `chance ${pct(pr.pAppear)}`), h('span', { class: 'small' }, ` ${pct(pr.pAppear)} · ≈${num(pr.expectedMarks, 1)} marks`),
              h('div', { class: 'small muted' }, `Share of paper ${pct(pr.expectedShareOfPaper)}`, pr.shareRange ? ` (range ${pct(pr.shareRange.p10)}–${pct(pr.shareRange.p90)})` : '', pr.weakEvidence ? ' · weak evidence' : '')]
              : h('span', { class: 'small muted' }, 'No prediction'))),
        c.reassessment ? h('p', { class: 'small' }, 'Reassessment: ', c.reassessment.status, c.reassessment.outcome ? ` — ${c.reassessment.outcome}` : '', ' ',
          h('a', { href: `#/reassessment/${c.reassessment.id}` }, 'open')) : null,
        h('div', { class: 'row actions' },
          h('button', { type: 'button', class: 'small', onclick: async () => { err.replaceChildren(); try { await startPractice(c.conceptId); } catch (ex) { err.replaceChildren(errorBox(ex)); } } }, 'Practise this concept'),
          c.attempts ? h('button', { type: 'button', class: 'small', onclick: async () => { err.replaceChildren(); try { const r = await api('POST', `${ME}/reassessments/new`, { conceptId: c.conceptId }); location.hash = `#/reassessment/${r.id}`; } catch (ex) { err.replaceChildren(errorBox(ex)); } } }, 'Reassess') : null));
    }));
  };
  filter.addEventListener('change', draw);
  sort.addEventListener('change', draw);
  render(
    h('h1', {}, 'Concept progress & predictions'),
    h('div', { class: 'alert warn' },
      h('strong', {}, 'Experimental. '),
      cp?.note || 'Predictions come from past papers only and may be wrong.',
      ' Concept mappings are ', p.mappingReviewStatus || 'PROPOSED', ' and unreviewed.'),
    cp?.caveats?.length ? h('details', {}, h('summary', {}, 'Prediction caveats'), h('ul', {}, cp.caveats.map((c) => h('li', {}, typeof c === 'string' ? c : JSON.stringify(c))))) : null,
    cp?.weeks?.length ? h('details', {}, h('summary', {}, 'Week-level prediction'),
      h('table', { class: 'table' }, h('thead', {}, h('tr', {}, h('th', {}, 'Week'), h('th', {}, 'Topic'), h('th', {}, 'Chance'), h('th', {}, 'Share'))),
        h('tbody', {}, cp.weeks.map((w) => h('tr', {}, h('td', {}, w.week), h('td', {}, w.baselineTopic || ''), h('td', {}, pct(w.pAppear)), h('td', {}, pct(w.expectedShareOfPaper))))))) : null,
    err,
    h('div', { class: 'row filters' }, filter, sort),
    list);
  draw();
}

function questionInput(q, idx) {
  const name = `q${idx}`;
  if (q.type === 'NAT' || q.grading === 'self-reported' || !q.options?.length) {
    return h('fieldset', { class: 'answer' },
      h('legend', { class: 'small muted' }, 'Numeric answer: work it out, then check the original paper and report honestly.'),
      h('label', { class: 'opt' }, h('input', { type: 'radio', name, value: 'yes', 'data-self': '1' }), ' I got it right'),
      h('label', { class: 'opt' }, h('input', { type: 'radio', name, value: 'no', 'data-self': '1' }), ' I got it wrong / skipped'));
  }
  const type = q.type === 'MSQ' ? 'checkbox' : 'radio';
  return h('fieldset', { class: 'answer' },
    h('legend', { class: 'small muted' }, q.type === 'MSQ' ? 'Select all that apply' : 'Select one'),
    q.options.map((o) => h('label', { class: 'opt' }, h('input', { type, name, value: o.key }), h('span', { class: 'key' }, `${o.key}.`), ' ', segments(o.segments))));
}

function collect(form, questions) {
  const responses = [];
  questions.forEach((q, i) => {
    const inputs = [...form.querySelectorAll(`input[name="q${i}"]`)];
    const checked = inputs.filter((x) => x.checked);
    if (!checked.length) return;
    if (checked[0].dataset.self) responses.push({ questionId: q.questionId, reportedCorrect: checked[0].value === 'yes' });
    else responses.push({ questionId: q.questionId, selected: checked.map((x) => x.value) });
  });
  return responses;
}

function questionCard(q, i) {
  return h('article', { class: 'question card' },
    h('header', { class: 'row small muted' },
      h('span', { class: 'grow' }, `Q${i + 1} · ${q.type} · ${q.marks ?? '?'} mark(s)`),
      h('span', {}, `${q.paperId || ''}${q.examDate ? ` (${q.examDate})` : ''}${q.number ? ` #${q.number}` : ''}`),
      q.level ? badge(q.level) : null),
    q.groupStem?.length ? h('div', { class: 'group-stem' }, segments(q.groupStem)) : null,
    h('div', { class: 'stem' }, segments(q.stem)),
    q.textComplete === false ? h('p', { class: 'small warn-text' }, 'Some text could not be extracted; check the original paper.') : null,
    questionInput(q, i));
}

/** answerKeySource is {name, status, authoritative} from the API (older rows may hold a string). */
function keySourceText(src) {
  if (!src) return 'unofficial';
  if (typeof src === 'string') return src;
  const parts = [src.name || 'third-party answer key', src.status || 'unofficial-unverified'];
  if (src.authoritative === false) parts.push('not authoritative');
  return parts.join(' · ');
}

function itemResult(it, i) {
  const q = it.question || {};
  const ok = it.correct;
  return h('article', { class: `result card ${ok ? 'ok' : 'bad'}` },
    h('header', { class: 'row' },
      h('strong', { class: 'grow' }, `Q${i + 1}`),
      badge(ok ? 'Correct' : it.fraction > 0 ? 'Partly correct' : 'Incorrect', ok ? 'good' : 'bad'),
      h('span', { class: 'small' }, ` ${num(it.awardedMarks, 1)}/${num(it.maxMarks, 1)}`)),
    q.stem ? h('div', { class: 'stem small' }, segments(q.stem)) : null,
    h('p', { class: 'small' }, 'Your answer: ',
      it.selected?.length ? it.selected.join(', ') : it.reportedCorrect !== null && it.reportedCorrect !== undefined ? (it.reportedCorrect ? 'self-reported correct' : 'self-reported incorrect') : '—'),
    it.unofficialAnswerKeys?.length ? h('p', { class: 'small' }, 'Unofficial key: ', it.unofficialAnswerKeys.map((k) => (Array.isArray(k) ? k.join('+') : k)).join(' or '),
      h('span', { class: 'muted' }, ` (${keySourceText(it.answerKeySource)})`)) : null,
    h('p', { class: 'small muted' }, it.explanation && it.explanation !== 'NO_EXPLANATION' ? it.explanation : 'No verified explanation is available for this question. Review the mapped notes and videos below.'),
    it.concepts?.length ? h('p', { class: 'small' }, 'Concepts (proposed): ', it.concepts.map((c) => c.label || c.conceptId || c).join(', ')) : null);
}

function resultBlock(view, res) {
  const raw = res || view.result;
  if (!raw) return null;
  const items = raw.items || [];
  const r = {
    ...raw,
    total: raw.total ?? items.length,
    correct: raw.correct ?? items.filter((i) => i.correct).length,
    score: raw.score ?? items.reduce((a, i) => a + (Number(i.awardedMarks) || 0), 0),
    maxScore: raw.maxScore ?? items.reduce((a, i) => a + (Number(i.maxMarks) || 0), 0),
  };
  return h('section', {},
    h('div', { class: 'card score' },
      h('h2', {}, `Score: ${num(r.score, 1)} / ${num(r.maxScore, 1)}`),
      h('p', {}, `${r.correct} of ${r.total} fully correct · submitted ${fmtDate(r.submittedAt)}`),
      bar(r.maxScore ? r.score / r.maxScore : 0)),
    h('p', { class: 'small muted' }, view.notices?.answerKey || 'Answer keys are unofficial and may contain mistakes.'),
    (r.items || []).map(itemResult));
}

async function practiceScreen(id) {
  loading();
  const v = await api('GET', `${ME}/practice/${id}`);
  const err = h('div');
  const title = h('h1', {}, v.kind === 'diagnostic' ? 'Diagnostic practice' : `Practice: ${v.label || v.conceptId}`);
  const notices = h('div', { class: 'alert warn small' }, v.notices?.answerKey || 'Answers are graded with an unofficial key.', ' ', v.notices?.mappings || '');
  if (v.status !== 'OPEN') {
    render(title, h('p', { class: 'muted' }, `Status: ${v.status} · started ${fmtDate(v.startedAt)}`), notices, resultBlock(v),
      v.status === 'ABANDONED' ? h('p', {}, 'This session was replaced by a newer one.') : null,
      v.resources ? h('section', { class: 'card' }, h('h2', {}, 'Study resources'), resourcePanel(v.resources, { playlist: v.playlist })) : null,
      h('p', {}, h('a', { href: '#/weaknesses' }, 'See my weaknesses →')));
    return;
  }
  const btn = h('button', { type: 'submit', class: 'primary' }, 'Submit answers');
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    err.replaceChildren();
    const responses = collect(form, v.questions);
    if (!responses.length) return err.replaceChildren(errorBox({ message: 'Answer at least one question before submitting.' }));
    if (responses.length < v.questions.length && !confirm(`You answered ${responses.length} of ${v.questions.length}. Unanswered questions are not recorded. Submit anyway?`)) return;
    btn.disabled = true;
    try {
      const out = await api('POST', `${ME}/practice/${id}/submit`, { responses }, { idempotencyKey: keyFor(`practice:${id}`) });
      state.pendingKeys.delete(`practice:${id}`);
      render(title, notices, resultBlock(out),
        out.weaknesses?.length ? h('section', { class: 'card' }, h('h2', {}, 'Your weakest concepts now'),
          h('ul', {}, out.weaknesses.map((w) => h('li', {}, w.label || w.conceptId, ` — ${pct(w.accuracy)}`)))) : null,
        out.resources ? h('section', { class: 'card' }, h('h2', {}, 'Study resources'), resourcePanel(out.resources, { playlist: out.playlist })) : null,
        h('div', { class: 'row actions' }, h('a', { class: 'button primary', href: '#/weaknesses' }, 'Weaknesses & resources'), h('a', { class: 'button', href: '#/dashboard' }, 'Dashboard')));
    } catch (ex) {
      err.replaceChildren(errorBox(ex));
      btn.disabled = false;
    }
  } }, v.questions.map(questionCard), err, btn);
  render(title, h('p', { class: 'muted small' }, `${v.questions.length} questions · started ${fmtDate(v.startedAt)}`), notices, form);
}

async function weaknessesScreen() {
  loading();
  const w = await api('GET', `${ME}/weaknesses`);
  const err = h('div');
  render(
    h('h1', {}, 'Weaknesses & recommended resources'),
    h('div', { class: 'alert warn small' }, w.resourceNotice || 'Resource mappings are proposed and unreviewed.'),
    err,
    w.weak?.length
      ? w.weak.map((c) => h('section', { class: 'card' },
          h('header', { class: 'row' }, h('h2', { class: 'grow' }, c.label || c.conceptId), badge(pct(c.accuracy), 'bad')),
          h('p', { class: 'small muted' }, `${c.attempts ?? '?'} attempts · ${c.status}`, c.rationale ? ` — ${c.rationale}` : '', c.weakEvidence ? ' · keyword-only mapping evidence' : ''),
          resourcePanel(c.resources, { playlist: w.playlist }),
          h('div', { class: 'row actions' },
            h('button', { type: 'button', class: 'small primary', onclick: async () => { try { await startPractice(c.conceptId); } catch (ex) { err.replaceChildren(errorBox(ex)); } } }, 'Practise'),
            h('button', { type: 'button', class: 'small', onclick: async () => { try { const r = await api('POST', `${ME}/reassessments/new`, { conceptId: c.conceptId }); location.hash = `#/reassessment/${r.id}`; } catch (ex) { err.replaceChildren(errorBox(ex)); } } }, 'Take a reassessment'))))
      : h('div', { class: 'card' }, h('p', {}, 'No weak concepts detected yet.'), h('p', { class: 'muted small' }, 'Weakness needs enough attempts on a concept. Practise more to get a reliable picture.')),
    w.unmappedAttempts ? h('p', { class: 'small muted' }, `${w.unmappedAttempts} attempts were on questions with no mapped concept.`) : null,
    w.thresholds ? h('p', { class: 'small muted' },
      `How this is decided: a concept needs at least ${w.thresholds.minAttempts} attempts before it is judged. `
      + `Below ${pct(w.thresholds.weak)} weighted accuracy it is listed here as weak; ${pct(w.thresholds.strong)} or more counts as strong. `
      + `Only questions mapped to a concept with weight ${w.thresholds.minConceptWeight} or more are used for its practice.`) : null);
}

async function reassessmentsScreen() {
  loading();
  const data = await api('GET', `${ME}/reassessments`);
  const list = Array.isArray(data) ? data : data.reassessments || [];
  render(
    h('h1', {}, 'Reassessments'),
    h('p', { class: 'muted' }, 'A reassessment re-tests one concept with questions you have not seen there yet, and compares the result with your earlier accuracy.'),
    list.length
      ? h('table', { class: 'table' },
          h('thead', {}, h('tr', {}, h('th', {}, 'Concept'), h('th', {}, 'Status'), h('th', {}, 'Before'), h('th', {}, 'After'), h('th', {}, 'Outcome'), h('th', {}, ''))),
          h('tbody', {}, list.map((r) => h('tr', {},
            h('td', {}, r.label || r.conceptId), h('td', {}, r.status), h('td', {}, pct(r.priorAccuracy)), h('td', {}, pct(r.reassessmentAccuracy)),
            h('td', {}, r.outcome || '—'), h('td', {}, h('a', { href: `#/reassessment/${r.id}` }, r.status === 'PENDING' ? 'Take' : 'View'))))))
      : h('p', {}, 'No reassessments yet. Start one from the Progress or Weaknesses page.'));
}

async function reassessmentScreen(id) {
  loading();
  const r = await api('GET', `${ME}/reassessments/${id}`);
  const title = h('h1', {}, `Reassessment: ${r.label || r.conceptId}`);
  const meta = h('p', { class: 'muted small' }, `Status ${r.status} · assigned ${fmtDate(r.assignedAt)}`, r.selectionRule ? ` · ${r.selectionRule}` : '');
  const summary = (x) => h('div', { class: 'card score' },
    h('h2', {}, x.outcome ? `Outcome: ${x.outcome}` : 'Result'),
    h('p', {}, `Before: ${pct(x.priorAccuracy)} → reassessment: ${pct(x.reassessmentAccuracy)}`));
  if (r.status !== 'PENDING') {
    render(title, meta, summary(r), r.result ? resultBlock({ notices: {} }, r.result) : null,
      r.resources ? h('section', { class: 'card' }, h('h2', {}, 'Study resources'), resourcePanel(r.resources, { playlist: r.playlist })) : null);
    return;
  }
  const err = h('div');
  const btn = h('button', { type: 'submit', class: 'primary' }, 'Submit reassessment');
  const questions = r.questions || [];
  const form = h('form', { onsubmit: async (e) => {
    e.preventDefault();
    err.replaceChildren();
    const responses = collect(form, questions);
    if (responses.length < questions.length) return err.replaceChildren(errorBox({ message: 'Answer every question in a reassessment.' }));
    btn.disabled = true;
    try {
      const out = await api('POST', `${ME}/reassessments/${id}/submit`, { responses }, { idempotencyKey: keyFor(`reassess:${id}`) });
      state.pendingKeys.delete(`reassess:${id}`);
      const view = out.reassessment || out;
      render(title, summary(view), resultBlock({ notices: {} }, out.result || view.result),
        out.nextStep ? h('p', { class: 'card' }, 'Next: ', out.nextStep.action || '', out.nextStep.note ? ` — ${out.nextStep.note}` : '') : null,
        h('div', { class: 'row actions' }, h('a', { class: 'button primary', href: '#/dashboard' }, 'Dashboard'), h('a', { class: 'button', href: '#/reassessments' }, 'All reassessments')));
    } catch (ex) {
      err.replaceChildren(errorBox(ex));
      btn.disabled = false;
    }
  } }, questions.map(questionCard), err, btn);
  render(title, meta, h('div', { class: 'alert warn small' }, r.answerKeyNotice || 'Graded with an unofficial key.'), form);
}

async function historyScreen() {
  loading();
  const d = await api('GET', `${ME}/history`);
  render(
    h('h1', {}, 'History'),
    h('section', { class: 'card' }, h('h2', {}, 'Submissions'),
      d.submissions?.length
        ? h('table', { class: 'table' },
            h('thead', {}, h('tr', {}, h('th', {}, 'When'), h('th', {}, 'Type'), h('th', {}, 'Score'), h('th', {}, 'Correct'), h('th', {}, ''))),
            h('tbody', {}, d.submissions.map((s) => h('tr', {},
              h('td', {}, fmtDate(s.submittedAt)), h('td', {}, s.phase), h('td', {}, `${num(s.score, 1)}/${num(s.maxScore, 1)}`), h('td', {}, `${s.correct}/${s.items}`),
              h('td', {}, s.practiceSessionId ? h('a', { href: `#/practice/${s.practiceSessionId}` }, 'View') : s.reassessmentId ? h('a', { href: `#/reassessment/${s.reassessmentId}` }, 'View') : '')))))
        : h('p', { class: 'muted' }, 'Nothing submitted yet.')),
    h('section', { class: 'card' }, h('h2', {}, 'Practice sessions'),
      d.practiceSessions?.length
        ? h('ul', { class: 'plain' }, d.practiceSessions.map((s) => h('li', { class: 'row' },
            h('span', { class: 'grow' }, s.label || s.conceptId || 'Diagnostic', h('span', { class: 'muted small' }, ` · ${s.status} · ${fmtDate(s.startedAt)}`)),
            h('a', { href: `#/practice/${s.id}` }, s.status === 'OPEN' ? 'Resume' : 'View'))))
        : h('p', { class: 'muted' }, 'No sessions yet.')),
    h('p', {}, h('a', { href: '#/password' }, 'Change my password')));
}

// ---------- router ----------
const routes = [
  [/^#\/login$/, loginScreen, false],
  [/^#\/password$/, passwordScreen, true],
  [/^#\/dashboard$/, dashboardScreen, true],
  [/^#\/progress$/, progressScreen, true],
  [/^#\/weaknesses$/, weaknessesScreen, true],
  [/^#\/reassessments$/, reassessmentsScreen, true],
  [/^#\/reassessment\/([0-9a-f-]{36})$/i, reassessmentScreen, true],
  [/^#\/practice\/([0-9a-f-]{36})$/i, practiceScreen, true],
  [/^#\/history$/, historyScreen, true],
];

async function route() {
  const hash = location.hash || '#/dashboard';
  const match = routes.find(([re]) => re.test(hash));
  if (!match) { location.hash = '#/dashboard'; return; }
  const [re, screen, needsAuth] = match;
  if (needsAuth && !state.student) { location.hash = '#/login'; return; }
  if (needsAuth && state.student.mustChangePassword && screen !== passwordScreen) { location.hash = '#/password'; return; }
  if (screen === loginScreen && state.student) { location.hash = '#/dashboard'; return; }
  for (const a of nav.querySelectorAll('a')) a.classList.toggle('active', hash.startsWith(a.getAttribute('href')));
  try {
    await screen(...(hash.match(re).slice(1)));
  } catch (ex) {
    if (ex.code === 'AUTH_REQUIRED' || ex.code === 'PASSWORD_CHANGE_REQUIRED') return;
    render(h('h1', {}, 'Problem'), errorBox(ex), h('p', {}, h('a', { href: '#/dashboard' }, 'Back to dashboard')));
  }
}

document.getElementById('logout').addEventListener('click', async () => {
  try { await api('POST', `${API}/auth/logout`); } catch { /* the session may already be gone */ }
  state.student = null;
  state.csrf = null;
  state.pendingKeys.clear();
  showNav(false);
  location.hash = '#/login';
});

async function boot() {
  try {
    const me = await fetch(`${API}/auth/me`, { credentials: 'same-origin', headers: { Accept: 'application/json' } });
    if (me.ok) adoptAuth(await me.json());
  } catch { /* offline: login screen will show the error on submit */ }
  window.addEventListener('hashchange', route);
  route();
}
boot();
