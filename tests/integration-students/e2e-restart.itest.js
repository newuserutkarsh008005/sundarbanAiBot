/**
 * End-to-end student workflow across a real server restart (Neon).
 *
 *   STUDENT_ITEST_BRANCH=<branch> STUDENT_ITEST_DATABASE=<db> npm run test:students
 *
 * Spawns `node src/server.js` as a child process (the same entry point as `npm start`),
 * walks the student workflow over HTTP, kills the server, starts a new one, logs in
 * again and verifies that progress, attempts and reassessments persisted.
 * The disposable account is deactivated afterwards (never deleted).
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { prepareStudentTarget, createDisposableStudent, deactivateStudents, Client } from './helpers/students.js';
import { freePort, startServer, stopServer } from './helpers/server.js';

await prepareStudentTarget();
const { getPrisma, disconnectDatabase } = await import('../../src/config/database.js');

const ME = '/api/v1/learning/mad1/quiz-1/me';
let prisma;
let student;
let port;
let origin;
let child = null;

function answersFor(questions, { correctness = true } = {}) {
  return questions.map((q) =>
    q.grading === 'auto-unofficial-key'
      ? { questionId: q.questionId, selected: [q.options[0].key] }
      : { questionId: q.questionId, reportedCorrect: correctness },
  );
}

before(async () => {
  prisma = getPrisma();
  assert.ok(prisma, 'DATABASE_URL must be configured');
  student = await createDisposableStudent(prisma, 'e2e');
  port = await freePort();
  origin = `http://127.0.0.1:${port}`;
});

after(async () => {
  try {
    await stopServer(child, 'SIGKILL');
    if (student) await deactivateStudents(prisma, [student.id]);
  } finally {
    await disconnectDatabase();
  }
});

test('full student workflow survives a server restart', async () => {
  child = await startServer(port);

  // Frontend is served
  const page = await fetch(`${origin}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type') ?? '', /text\/html/);

  // 1. Login
  const c = new Client(origin, origin);
  const login = await c.login(student.email, student.password);
  assert.equal(login.status, 200, JSON.stringify(login.body));

  // 2. Dashboard
  const dash = await c.req('GET', `${ME}/dashboard`);
  assert.equal(dash.status, 200, JSON.stringify(dash.body));

  // Diagnostic first, so the student has evidence
  const diag = await c.req('POST', `${ME}/practice`, {});
  assert.equal(diag.status, 201, JSON.stringify(diag.body));
  const diagSub = await c.req('POST', `${ME}/practice/${diag.body.id}/submit`, { responses: answersFor(diag.body.questions, { correctness: false }) });
  assert.equal(diagSub.status, 200, JSON.stringify(diagSub.body));

  // 3. Concept-wise progress and predictions
  const prog = await c.req('GET', `${ME}/progress`);
  assert.equal(prog.status, 200, JSON.stringify(prog.body));
  assert.ok(prog.body.concepts.length > 0);
  assert.ok(prog.body.concepts.every((x) => typeof x.conceptId === 'string' && typeof x.historicalPaperFrequency === 'number'));

  // 4. Start personalised practice (a concept that yields a reassessment)
  const candidates = [...prog.body.concepts.filter((x) => x.isWeak), ...prog.body.concepts.filter((x) => !x.isWeak)];
  let session = null;
  let conceptId = null;
  let reassessmentId = null;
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
    // practice without a reassessment: submit it so the next start is not blocked
    const s = await c.req('POST', `${ME}/practice/${r.body.id}/submit`, { responses: answersFor(r.body.questions) });
    assert.equal(s.status, 200, JSON.stringify(s.body));
  }
  assert.ok(session, 'some concept must yield practice with a reassessment');

  // 5. Answer and submit; 6. results and explanations
  const sub = await c.req('POST', `${ME}/practice/${session.id}/submit`, { responses: answersFor(session.questions) });
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  assert.equal(sub.body.status, 'COMPLETED');
  assert.equal(sub.body.result.total, session.questions.length);
  const review = await c.req('GET', `${ME}/practice/${session.id}`);
  assert.equal(review.status, 200);

  // 7. Weaknesses and recommended resources
  const weak = await c.req('GET', `${ME}/weaknesses`);
  assert.equal(weak.status, 200);
  assert.ok(weak.body.resourceNotice);

  // 8. Complete a reassessment
  const rv = await c.req('GET', `${ME}/reassessments/${reassessmentId}`);
  assert.equal(rv.status, 200);
  const rsub = await c.req('POST', `${ME}/reassessments/${reassessmentId}/submit`, { responses: answersFor(rv.body.questions) });
  assert.equal(rsub.status, 200, JSON.stringify(rsub.body));

  const before = {
    history: (await c.req('GET', `${ME}/history`)).body,
    progress: (await c.req('GET', `${ME}/progress`)).body,
    reassessment: (await c.req('GET', `${ME}/reassessments/${reassessmentId}`)).body,
  };
  assert.equal(before.reassessment.status, 'COMPLETED');
  assert.ok(before.history.submissions.length >= 3);
  assert.ok(before.history.submissions.every((s) => typeof s.id === "string"));

  // 9. Logout
  const out = await c.req('POST', '/api/v1/auth/logout');
  assert.equal(out.status, 204);
  assert.equal((await c.req('GET', '/api/v1/auth/me')).status, 401);

  // 10. Server restart (kill by PID, start a new process)
  const firstPid = child.pid;
  await stopServer(child);
  child = await startServer(port);
  assert.notEqual(child.pid, firstPid);

  // 11. Log back in
  const c2 = new Client(origin, origin);
  const relog = await c2.login(student.email, student.password);
  assert.equal(relog.status, 200, JSON.stringify(relog.body));

  // 12. Progress, attempts and reassessments are still there
  const hist = await c2.req('GET', `${ME}/history`);
  assert.equal(hist.status, 200);
  assert.deepEqual(hist.body.submissions.map((s) => s.id), before.history.submissions.map((s) => s.id));
  assert.equal(hist.body.reassessments.length, before.history.reassessments.length);

  const prog2 = await c2.req('GET', `${ME}/progress`);
  assert.equal(prog2.status, 200);
  assert.deepEqual(prog2.body.concepts, before.progress.concepts);
  const touched = prog2.body.concepts.find((x) => x.conceptId === conceptId);
  assert.ok(touched.attempts > 0);

  const r2 = await c2.req('GET', `${ME}/reassessments/${reassessmentId}`);
  assert.equal(r2.status, 200);
  assert.equal(r2.body.status, 'COMPLETED');
  assert.equal(r2.body.outcome, before.reassessment.outcome);

  const dash2 = await c2.req('GET', `${ME}/dashboard`);
  assert.equal(dash2.status, 200);
});
