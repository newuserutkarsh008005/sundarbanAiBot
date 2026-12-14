/**
 * Real-browser frontend workflow test (playwright-core driving the system Google Chrome).
 *
 * Spawns `node src/server.js` on a free port against the explicitly named student target
 * (STUDENT_ITEST_BRANCH / STUDENT_ITEST_DATABASE), creates one disposable student, and
 * drives the SPA: login -> dashboard -> diagnostic -> submit -> results -> weaknesses ->
 * progress -> concept practice -> reassessment -> sign out -> sign back in. Also checks a
 * phone-sized viewport for horizontal overflow. The student is deactivated, never deleted.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { prepareStudentTarget, createDisposableStudent, deactivateStudents } from '../integration-students/helpers/students.js';
import { freePort, startServer, stopServer } from '../integration-students/helpers/server.js';

await prepareStudentTarget();
const { getPrisma, disconnectDatabase } = await import('../../src/config/database.js');

let server; let browser; let student; let base;

before(async () => {
  student = await createDisposableStudent(getPrisma(), 'ui');
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  server = await startServer(port);
  browser = await chromium.launch({ channel: 'chrome', headless: true });
});

after(async () => {
  await browser?.close().catch(() => {});
  await stopServer(server, 'SIGKILL').catch(() => {});
  if (student) await deactivateStudents(getPrisma(), [student.id]);
  await disconnectDatabase();
});

async function noHorizontalOverflow(page, where) {
  const { sw, cw } = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  assert.ok(sw <= cw + 1, `${where}: page is ${sw}px wide in a ${cw}px viewport`);
}

/** Fails if render() leaked stringified arrays/null/undefined into the page as text. */
async function noRenderJunk(page, where) {
  const junk = await page.evaluate(() => {
    const text = document.getElementById('app').innerText;
    const strays = [...document.getElementById('app').childNodes]
      .filter((n) => n.nodeType === 3 && /^(null|undefined|false)$/.test(n.textContent.trim()))
      .map((n) => n.textContent.trim());
    const at = text.indexOf('[object ');
    return { object: at >= 0 ? text.slice(Math.max(0, at - 80), at + 40) : null, strays };
  });
  assert.equal(junk.object, null, `${where}: "[object …]" text rendered`);
  assert.deepEqual(junk.strays, [], `${where}: stray null/undefined text rendered`);
}

/** Answers every q<idx> group on the current form by picking its first input. */
async function answerAll(page) {
  const names = await page.$$eval('form input[name^="q"]', (els) => [...new Set(els.map((e) => e.name))]);
  for (const n of names) await page.locator(`form input[name="${n}"]`).first().check();
  return names.length;
}

async function login(page) {
  await page.goto(`${base}/#/login`);
  await page.fill('input[name=email]', student.email);
  await page.fill('input[name=password]', student.password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForURL(/#\/dashboard/);
  await page.getByRole('heading', { name: 'Dashboard' }).waitFor();
}

test('full student workflow in a real browser, desktop and phone', async () => {
  const errors = [];
  for (const [label, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone', { width: 390, height: 844 }]]) {
    const ctx = await browser.newContext({ viewport });
    const page = await ctx.newPage();
    page.on('pageerror', (e) => errors.push(`${label}: ${e.message}`));
    page.on('dialog', (d) => d.accept());

    // 1. Login; nav appears.
    await page.goto(base);
    await page.waitForURL(/#\/login/);
    await noHorizontalOverflow(page, `${label} login`);
    await login(page);
    assert.ok(await page.locator('#nav').isVisible(), 'nav visible after login');
    await noHorizontalOverflow(page, `${label} dashboard`);
    await noRenderJunk(page, `${label} dashboard`);

    // 2-5. Diagnostic practice: start, answer, submit, see results.
    await page.getByRole('button', { name: /Start a diagnostic practice|Mixed diagnostic/ }).first().click();
    await page.waitForURL(/#\/practice\//);
    await page.getByRole('button', { name: 'Submit answers' }).waitFor();
    await noHorizontalOverflow(page, `${label} practice`);
    const n = await answerAll(page);
    assert.ok(n > 0, 'practice has questions');
    await page.getByRole('button', { name: 'Submit answers' }).click();
    await page.getByRole('heading', { name: /^Score: / }).waitFor();
    assert.equal(await page.locator('article.result').count(), n, 'one result card per question');
    await noHorizontalOverflow(page, `${label} results`);
    await noRenderJunk(page, `${label} results`);

    // 6-7. Weaknesses & recommended resources.
    await page.getByRole('link', { name: 'Weaknesses & resources' }).click();
    await page.getByRole('heading', { name: 'Weaknesses & recommended resources' }).waitFor();
    await noRenderJunk(page, `${label} weaknesses`);
    // Either real weakness cards (each with resources and actions) or the empty state.
    const weakCards = page.locator('#app section.card');
    if (await weakCards.count()) {
      assert.ok(await page.getByRole('button', { name: /Practise/ }).count() >= 1, 'weak concept offers practice');
    } else {
      await page.getByText('No weak concepts detected yet.').waitFor();
    }
    await noHorizontalOverflow(page, `${label} weaknesses`);

    // 3. Progress, then concept practice.
    await page.goto(`${base}/#/progress`);
    await page.getByRole('button', { name: 'Practise this concept' }).first().waitFor();
    await noHorizontalOverflow(page, `${label} progress`);
    await noRenderJunk(page, `${label} progress`);
    await page.getByRole('button', { name: 'Practise this concept' }).first().click();
    await page.waitForURL(/#\/practice\//);
    await page.getByRole('button', { name: 'Submit answers' }).waitFor();
    await answerAll(page);
    await page.getByRole('button', { name: 'Submit answers' }).click();
    await page.getByRole('heading', { name: /^Score: / }).waitFor();

    // 8. Reassessment: reuse a pending one from the dashboard, else request one from Progress.
    await page.goto(`${base}/#/dashboard`);
    await page.getByRole('heading', { name: 'Dashboard' }).waitFor();
    const pending = page.getByRole('link', { name: 'Take your pending reassessment' });
    if (await pending.count()) {
      await pending.click();
    } else {
      await page.goto(`${base}/#/progress`);
      const buttons = page.getByRole('button', { name: 'Reassess', exact: true });
      await buttons.first().waitFor();
      const total = await buttons.count();
      for (let i = 0; i < total && !/#\/reassessment\//.test(page.url()); i += 1) {
        await buttons.nth(i).click();
        await page.waitForTimeout(1500);
      }
    }
    await page.waitForURL(/#\/reassessment\//);
    await page.getByRole('button', { name: 'Submit reassessment' }).waitFor();
    await noHorizontalOverflow(page, `${label} reassessment`);
    await answerAll(page);
    await page.getByRole('button', { name: 'Submit reassessment' }).click();
    await page.getByRole('heading', { name: /^Outcome: / }).waitFor();

    // History and reassessment list render.
    await page.goto(`${base}/#/reassessments`);
    await page.getByRole('heading', { name: 'Reassessments' }).waitFor();
    assert.ok((await page.locator('table tbody tr').count()) >= 1, 'reassessment listed');
    await page.goto(`${base}/#/history`);
    await page.locator('main h1, h1').first().waitFor();
    await noHorizontalOverflow(page, `${label} history`);
    await noRenderJunk(page, `${label} history`);

    // 9. Sign out -> back at login, protected pages bounce to login.
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(/#\/login/);
    await page.goto(`${base}/#/dashboard`);
    await page.waitForURL(/#\/login/);

    // 11-12. Sign back in; dashboard shows recorded work.
    await login(page);
    const answered = await page.locator('.stat').filter({ hasText: 'Questions answered' }).innerText();
    assert.match(answered, /[1-9]/, 'questions answered persists across logout');
    await ctx.close();
  }
  assert.deepEqual(errors, [], 'no uncaught page errors');
});
