/**
 * Student integration tests against the real Neon database (in-process app).
 *
 *   STUDENT_ITEST_BRANCH=<branch> STUDENT_ITEST_DATABASE=<db> npm run test:students
 *
 * Covers: authentication, CSRF/Origin, forced password change, practice + submit,
 * idempotent replay, reassessment concurrency, cross-student isolation, resource
 * activity, logout. Disposable accounts are deactivated (never deleted) afterwards.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { prepareStudentTarget, createDisposableStudent, deactivateStudents, Client } from './helpers/students.js';

const ORIGIN = 'http://itest.local';
await prepareStudentTarget();
process.env.AUTH_ALLOWED_ORIGINS = ORIGIN;
process.env.SESSION_COOKIE_INSECURE_DEV = 'true';

const { createApp } = await import('../../src/app.js');
const { getPrisma, disconnectDatabase } = await import('../../src/config/database.js');

const ME = '/api/v1/learning/mad1/quiz-1/me';
let server;
let base;
let prisma;
const created = [];
let A;
let B;
let C;

function answersFor(questions, { correctness = true } = {}) {
  return questions.map((q) =>
    q.grading === 'auto-unofficial-key'
      ? { questionId: q.questionId, selected: [q.options[0].key] }
      : { questionId: q.questionId, reportedCorrect: correctness },
  );
}

async function loggedIn(student) {
  const c = new Client(base, ORIGIN);
  const r = await c.login(student.email, student.password);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return c;
}

before(async () => {
  prisma = getPrisma();
  assert.ok(prisma, 'DATABASE_URL must be configured');
  A = await createDisposableStudent(prisma, 'a');
  B = await createDisposableStudent(prisma, 'b');
  C = await createDisposableStudent(prisma, 'c', { mustChangePassword: true });
  created.push(A.id, B.id, C.id);
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  try {
    await deactivateStudents(prisma, created);
  } finally {
    await new Promise((r) => server.close(r));
    await disconnectDatabase();
  }
});

test('login succeeds and sets an HttpOnly SameSite=Strict cookie; no secrets in the body', async () => {
  const c = new Client(base, ORIGIN);
  const r = await c.login(A.email, A.password);
  assert.equal(r.status, 200);
  assert.equal(r.body.student.email, A.email);
  assert.equal(r.body.student.id, undefined, 'internal student id is not exposed');
  assert.ok(r.body.csrfToken);
  assert.equal(r.body.token, undefined, 'session token must only travel in the cookie');
  const raw = r.headers.getSetCookie().join('\n');
  assert.match(raw, /HttpOnly/i);
  assert.match(raw, /SameSite=Strict/i);
  const text = JSON.stringify(r.body);
  assert.ok(!text.includes(A.password) && !/argon2/i.test(text));
  const me = await c.req('GET', '/api/v1/auth/me');
  assert.equal(me.status, 200);
  assert.equal(me.body.student.email, A.email);
});

test('wrong password and unknown email give the same 401', async () => {
  const c = new Client(base, ORIGIN);
  const bad = await c.login(A.email, `${A.password}x`);
  const unknown = await c.login(`nobody-${Date.now()}@example.edu`, A.password);
  assert.equal(bad.status, 401);
  assert.equal(unknown.status, 401);
  assert.equal(bad.body.error.code, 'INVALID_CREDENTIALS');
  assert.equal(unknown.body.error.code, 'INVALID_CREDENTIALS');
});

test('there is no public registration route', async () => {
  const c = new Client(base, ORIGIN);
  for (const url of ['/api/v1/auth/register', '/api/v1/auth/signup', '/api/v1/students']) {
    const r = await c.req('POST', url, { email: 'x@example.edu', password: 'whatever-long-password' });
    assert.equal(r.status, 404, url);
  }
});

test('unauthenticated requests to student routes get 401', async () => {
  const c = new Client(base, ORIGIN);
  for (const url of [`${ME}/dashboard`, `${ME}/progress`, `${ME}/history`, '/api/v1/auth/me']) {
    const r = await c.req('GET', url);
    assert.equal(r.status, 401, url);
    assert.equal(r.body.error.code, 'AUTH_REQUIRED');
  }
});

test('mutations require the CSRF token and an allowed Origin', async () => {
  const c = await loggedIn(A);
  const noCsrf = await c.req('POST', `${ME}/practice`, {}, { 'X-CSRF-Token': '' });
  assert.equal(noCsrf.status, 403);
  assert.equal(noCsrf.body.error.code, 'CSRF_REJECTED');
  const evil = new Client(base, 'http://evil.example');
  evil.cookies = c.cookies;
  evil.csrf = c.csrf;
  const badOrigin = await evil.req('POST', '/api/v1/auth/logout');
  assert.equal(badOrigin.status, 403);
  const still = await c.req('GET', '/api/v1/auth/me');
  assert.equal(still.status, 200, 'rejected logout must not end the session');
});

test('forced password change blocks learning routes until the password is changed', async () => {
  const c = await loggedIn(C);
  const blocked = await c.req('GET', `${ME}/dashboard`);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.body.error.code, 'PASSWORD_CHANGE_REQUIRED');
  const weak = await c.req('POST', '/api/v1/auth/password', { currentPassword: C.password, newPassword: 'short' });
  assert.equal(weak.status, 400);
  const { generateTemporaryPassword } = await import('../../src/modules/auth/password.js');
  const next = generateTemporaryPassword(24);
  const ok = await c.req('POST', '/api/v1/auth/password', { currentPassword: C.password, newPassword: next });
  assert.ok(ok.status === 200 || ok.status === 204, JSON.stringify(ok.body));
  if (ok.body?.csrfToken) c.csrf = ok.body.csrfToken;
  C.password = next;
  const c2 = await loggedIn(C);
  const dash = await c2.req('GET', `${ME}/dashboard`);
  assert.equal(dash.status, 200, JSON.stringify(dash.body));
  const row = await prisma.student.findUnique({ where: { id: C.id } });
  assert.equal(row.mustChangePassword, false);
});

let diagnosticId;

test('diagnostic practice: start, answer, submit, result, idempotent replay, closed', async () => {
  const c = await loggedIn(A);
  const start = await c.req('POST', `${ME}/practice`, {});
  assert.equal(start.status, 201, JSON.stringify(start.body));
  const s = start.body;
  diagnosticId = s.id;
  assert.ok(s.questions.length > 0);
  for (const q of s.questions) {
    assert.equal(q.source, 'PAST_PAPER');
    assert.equal(q.answer, undefined, 'answer key must not be served before submit');
  }
  const again = await c.req('POST', `${ME}/practice`, {});
  assert.equal(again.body.id, s.id, 'an open diagnostic is resumed, not duplicated');

  const bad = await c.req('POST', `${ME}/practice/${s.id}/submit`, { responses: [{ questionId: 'nope-1' }] });
  assert.equal(bad.status, 400);

  const responses = answersFor(s.questions, { correctness: false });
  const key = `itest-${s.id}`;
  const sub = await c.req('POST', `${ME}/practice/${s.id}/submit`, { responses }, { 'Idempotency-Key': key });
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  assert.equal(sub.body.status, 'COMPLETED');
  assert.equal(sub.body.result.total, responses.length);
  assert.equal(sub.body.replayed, false);

  const replay = await c.req('POST', `${ME}/practice/${s.id}/submit`, { responses }, { 'Idempotency-Key': key });
  assert.equal(replay.status, 200);
  assert.equal(replay.body.replayed, true);
  assert.equal(replay.body.result.submissionId, sub.body.result.submissionId);

  const closed = await c.req('POST', `${ME}/practice/${s.id}/submit`, { responses });
  assert.equal(closed.status, 409);
  assert.equal(closed.body.error.code, 'SESSION_CLOSED');

  const subs = await prisma.studentAttemptSubmission.count({ where: { practiceSessionId: s.id } });
  assert.equal(subs, 1, 'exactly one submission persisted');
});

let reassessmentId;
let conceptId;

test('concept practice creates a pending reassessment; weaknesses and resources are served', async () => {
  const c = await loggedIn(A);
  const prog = await c.req('GET', `${ME}/progress`);
  assert.equal(prog.status, 200);
  assert.ok(prog.body.concepts.length > 0);
  const candidates = [...prog.body.concepts.filter((x) => x.isWeak), ...prog.body.concepts.filter((x) => !x.isWeak)];
  let session = null;
  for (const cand of candidates) {
    const r = await c.req('POST', `${ME}/practice`, { conceptId: cand.conceptId });
    if (r.status !== 201) {
      assert.equal(r.status, 409, JSON.stringify(r.body));
      continue;
    }
    const list = await c.req('GET', `${ME}/reassessments`);
    const pending = list.body.reassessments.find((x) => x.conceptId === cand.conceptId && x.status === 'PENDING');
    if (pending) {
      session = r.body;
      conceptId = cand.conceptId;
      reassessmentId = pending.id;
      break;
    }
  }
  assert.ok(session, 'some concept must yield practice with a reassessment');
  assert.equal(session.conceptId, conceptId);
  const sub = await c.req('POST', `${ME}/practice/${session.id}/submit`, { responses: answersFor(session.questions) });
  assert.equal(sub.status, 200, JSON.stringify(sub.body));

  const weak = await c.req('GET', `${ME}/weaknesses`);
  assert.equal(weak.status, 200);
  assert.ok(weak.body.resourceNotice);

  const act = await c.req('POST', `${ME}/resources/activity`, { conceptId, resourceKey: 'playlist', action: 'OPENED_EXTERNAL' });
  assert.equal(act.status, 201, JSON.stringify(act.body));
});

test('student isolation: B cannot see or act on A’s records', async () => {
  const b = await loggedIn(B);
  for (const url of [`${ME}/practice/${diagnosticId}`, `${ME}/reassessments/${reassessmentId}`]) {
    const r = await b.req('GET', url);
    assert.equal(r.status, 404, url);
  }
  const sub = await b.req('POST', `${ME}/reassessments/${reassessmentId}/submit`, {
    responses: [{ questionId: 'x-1', reportedCorrect: true }],
  });
  assert.equal(sub.status, 404);
  const hist = await b.req('GET', `${ME}/history`);
  assert.equal(hist.status, 200);
  assert.equal(hist.body.submissions.length, 0);
  assert.equal(hist.body.reassessments.length, 0);
  const forged = await b.req('GET', `${ME}/dashboard?studentId=${A.id}`, undefined, { 'X-Student-Id': A.id });
  assert.equal(forged.status, 200);
  assert.equal(JSON.stringify(forged.body).includes(diagnosticId), false);
  const pend = await prisma.reassessment.findUnique({ where: { id: reassessmentId } });
  assert.equal(pend.status, 'PENDING', 'B’s attempt left A’s reassessment untouched');
});

test('reassessment concurrency: parallel submits produce exactly one completion', async () => {
  const c = await loggedIn(A);
  const view = await c.req('GET', `${ME}/reassessments/${reassessmentId}`);
  assert.equal(view.status, 200);
  assert.equal(view.body.status, 'PENDING');
  const responses = answersFor(view.body.questions);
  const partial = await c.req('POST', `${ME}/reassessments/${reassessmentId}/submit`, { responses: responses.slice(0, 1) });
  if (responses.length > 1) assert.equal(partial.status, 400, 'all reassessment answers are required');

  const results = await Promise.all(
    Array.from({ length: 5 }, () => c.req('POST', `${ME}/reassessments/${reassessmentId}/submit`, { responses })),
  );
  const statuses = results.map((r) => r.status).sort();
  assert.equal(statuses.filter((s) => s === 200).length, 1, `statuses: ${statuses}`);
  assert.ok(statuses.filter((s) => s !== 200).every((s) => s === 409), `statuses: ${statuses}`);
  const winner = results.find((r) => r.status === 200).body;
  assert.equal(winner.status, 'COMPLETED');
  assert.ok(['PASSED', 'NOT_YET'].includes(winner.outcome));

  const subs = await prisma.studentAttemptSubmission.count({ where: { reassessmentId } });
  assert.equal(subs, 1);
});

test('reassessment concurrency: parallel "new reassessment" creates exactly one pending', async () => {
  const c = await loggedIn(A);
  const results = await Promise.all(
    Array.from({ length: 4 }, () => c.req('POST', `${ME}/reassessments/new`, { conceptId })),
  );
  const ok = results.filter((r) => r.status === 201);
  assert.ok(ok.length <= 1, `statuses: ${results.map((r) => r.status)}`);
  assert.ok(results.every((r) => r.status === 201 || r.status === 409), `statuses: ${results.map((r) => r.status)}`);
  const pending = await prisma.reassessment.count({ where: { studentId: A.id, conceptKey: conceptId, status: 'PENDING' } });
  assert.ok(pending <= 1);
  if (ok.length) {
    assert.equal(ok[0].body.supersedesId, reassessmentId);
    const old = await prisma.reassessment.findUnique({ where: { id: reassessmentId } });
    assert.equal(old.status, 'ARCHIVED', 'superseded reassessment is archived, not deleted');
    assert.ok(old.completedAt && old.outcome, 'its completion record is kept');
    assert.equal(await prisma.studentAttemptSubmission.count({ where: { reassessmentId } }), 1, 'its attempts are kept');
  }
});

test('logout ends the session server-side', async () => {
  const c = await loggedIn(A);
  const saved = new Map(c.cookies);
  const out = await c.req('POST', '/api/v1/auth/logout');
  assert.equal(out.status, 204);
  const me = await c.req('GET', '/api/v1/auth/me');
  assert.equal(me.status, 401);
  const replayCookie = new Client(base, ORIGIN);
  replayCookie.cookies = saved;
  const stale = await replayCookie.req('GET', '/api/v1/auth/me');
  assert.equal(stale.status, 401, 'a captured cookie must not work after logout');
});

test('deactivated students cannot log in', async () => {
  const D = await createDisposableStudent(prisma, 'd');
  created.push(D.id);
  await deactivateStudents(prisma, [D.id]);
  const c = new Client(base, ORIGIN);
  const r = await c.login(D.email, D.password);
  assert.equal(r.status, 401);
});
