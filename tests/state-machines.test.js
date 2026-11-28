#!/usr/bin/env node
/*
 * Browser tests for the explicit state machines in index.html.
 *
 * Run:  node tests/state-machines.test.js
 * Needs: Playwright (`npm i -D playwright` + `npx playwright install chromium`
 *        if it is not already available globally).
 *
 * Tests read the read-only state attributes on `.app-shell`
 * (data-play-state, data-play-mode, data-tab, data-teacher, data-modal)
 * and use Playwright's fake clock, so timeouts are tested without waiting.
 */
'use strict';
const path = require('path');
const assert = require('assert');
const { chromium } = require('playwright');

const APP_URL = 'file://' + path.resolve(__dirname, '..', 'index.html');
const STORAGE_KEY = 'mawari_math_sprint_v1';

/* ---------------- helpers ---------------- */
async function freshPage(browser) {
  const context = await browser.newContext();
  const page = await context.newPage();
  await page.clock.install();
  await page.goto(APP_URL);
  await page.fill('#onboardNameInput', 'Budi');
  await page.click('#btnSaveOnboarding');
  return page;
}
const attr = (page, name) => page.getAttribute('.app-shell', 'data-' + name);
const saved = (page) => page.evaluate((k) => JSON.parse(localStorage.getItem(k)), STORAGE_KEY);
const overlayActive = (page) => page.evaluate(() => document.getElementById('playStateOverlay').classList.contains('active'));

/** Solves the Tier-1 question on screen (a + b / a − b). */
async function correctAnswerFor(page) {
  const text = await page.textContent('#questionText');
  const m = text.match(/(-?\d+)\s*([+−])\s*(-?\d+)/);
  if (!m) throw new Error('Unexpected question format: ' + text);
  return m[2] === '+' ? Number(m[1]) + Number(m[3]) : Number(m[1]) - Number(m[3]);
}
async function typeDigits(page, value) {
  for (const ch of String(value)) await page.click(`[data-key="${ch === '-' ? '-' : ch}"]`);
}
async function answerCorrect(page) {
  await typeDigits(page, await correctAnswerFor(page)); // auto-submits on exact match
}
async function answerWrong(page) {
  await typeDigits(page, '9999');
  await page.click('[data-key="SUBMIT"]');
}
async function unlockTeacher(page) {
  await page.click('[data-tab="tabTeacher"]');
  await page.fill('#teacherPinInput', '9909');
  await page.press('#teacherPinInput', 'Enter');
}

/* ---------------- tests ---------------- */
const tests = {
  async 'onboarding starts the first question'(page) {
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
    assert.strictEqual(await attr(page, 'modal'), 'none');
  },

  async 'correct answer → feedback → next question, points awarded'(page) {
    await answerCorrect(page);
    assert.strictEqual(await attr(page, 'play-state'), 'feedback');
    await page.clock.runFor(700);
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
    const s = await saved(page);
    assert.ok(s.points >= 10, 'points awarded');
    assert.strictEqual(s.stats.streak, 1);
  },

  async 'timeout records one wrong answer and continues'(page) {
    await page.clock.runFor(10100);
    assert.strictEqual(await attr(page, 'play-state'), 'feedback');
    await page.clock.runFor(1300);
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
    assert.strictEqual((await saved(page)).stats.totalAnswered, 1);
  },

  async 'BUG FIX: Stop during feedback stays stopped'(page) {
    await answerWrong(page);
    await page.click('#btnStopGame');
    await page.clock.runFor(2000);
    assert.strictEqual(await attr(page, 'play-state'), 'stopped');
    assert.ok(await overlayActive(page));
  },

  async 'BUG FIX: leaving the tab during feedback does not run a hidden timer'(page) {
    await answerWrong(page);
    await page.click('[data-tab="tabShop"]');
    await page.clock.runFor(30000);
    assert.strictEqual(await attr(page, 'play-state'), 'idle');
    assert.strictEqual((await saved(page)).stats.totalAnswered, 1);
  },

  async 'returning to Latihan from another tab shows a new question (kept behaviour)'(page) {
    await page.click('[data-tab="tabShop"]');
    await page.click('[data-tab="tabPlay"]');
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
  },

  async 're-tapping the active Latihan tab does not skip the question'(page) {
    const before = await page.textContent('#questionText');
    await page.clock.runFor(3000);
    await page.click('[data-tab="tabPlay"]');
    assert.strictEqual(await page.textContent('#questionText'), before);
    assert.match(await page.textContent('#timerText'), /^⏱️ [67]\./);
  },

  async 'pause uses quota, hides question, resume loads a new one'(page) {
    await page.click('#btnPauseGame');
    assert.strictEqual(await attr(page, 'play-state'), 'paused');
    assert.strictEqual((await saved(page)).daily.pausesUsed, 1);
    await page.clock.runFor(30000);
    assert.strictEqual((await saved(page)).stats.totalAnswered, 0, 'no timeout while paused');
    await page.click('#btnResumePractice');
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
  },

  async 'pause quota runs out after 3'(page) {
    for (let i = 0; i < 3; i++) {
      await page.click('#btnPauseGame');
      await page.click('#btnResumePractice');
    }
    assert.ok(await page.isDisabled('#btnPauseGame'));
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
  },

  async 'stop → resume resets session counters'(page) {
    await answerCorrect(page);
    await page.click('#btnStopGame');
    assert.match(await page.textContent('#overlaySessionStats'), /\+1\d Poin/);
    await page.click('#btnResumePractice');
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
    await page.click('#btnPauseGame');
    assert.match(await page.textContent('#overlaySessionStats'), /\+0 Poin/);
  },

  async 'tier change while stopped keeps the overlay'(page) {
    await page.click('#btnStopGame');
    await page.click('.tier-btn[data-tier="2"]');
    assert.strictEqual(await attr(page, 'play-state'), 'stopped');
    assert.strictEqual((await saved(page)).profile.selectedTier, 2);
  },

  async 'BUG FIX: phone screen off does not pile up timeouts'(page) {
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.clock.runFor(120000);
    assert.strictEqual((await saved(page)).stats.totalAnswered, 1, 'only the in-flight question timed out');
    assert.strictEqual(await attr(page, 'play-state'), 'idle');
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
  },

  async 'BUG FIX: Naik Kelas modal can be cancelled (button and Escape)'(page) {
    await page.click('[data-tab="tabSettings"]');
    await page.click('#btnRaiseGradeModal');
    assert.strictEqual(await attr(page, 'modal'), 'onboarding');
    await page.click('#btnCancelOnboarding');
    assert.strictEqual(await attr(page, 'modal'), 'none');
    await page.click('#btnRaiseGradeModal');
    await page.keyboard.press('Escape');
    assert.strictEqual(await attr(page, 'modal'), 'none');
  },

  async 'BUG FIX: saving Naik Kelas does not start a hidden timer'(page) {
    await page.click('[data-tab="tabSettings"]');
    await page.click('#btnRaiseGradeModal');
    await page.selectOption('#onboardGradeSelect', '4');
    await page.click('#btnSaveOnboarding');
    await page.clock.runFor(30000);
    assert.strictEqual((await saved(page)).stats.totalAnswered, 0);
    assert.strictEqual((await saved(page)).profile.selectedTier, 2);
  },

  async 'first-run onboarding cannot be dismissed with Escape'(browser) {
    const context = await browser.newContext();
    const page = await context.newPage();
    await page.goto(APP_URL);
    await page.keyboard.press('Escape');
    assert.strictEqual(await attr(page, 'modal'), 'onboarding');
    assert.ok(!(await page.isVisible('#btnCancelOnboarding')));
    await context.close();
  },

  async 'BUG FIX: teacher panel locks when leaving its tab'(page) {
    await unlockTeacher(page);
    assert.strictEqual(await attr(page, 'teacher'), 'unlocked');
    await page.click('[data-tab="tabShop"]');
    assert.strictEqual(await attr(page, 'teacher'), 'locked');
    await page.click('[data-tab="tabTeacher"]');
    assert.ok(!(await page.isVisible('#teacherPanelContent')));
  },

  async 'BUG FIX: starting an exam locks the teacher panel'(page) {
    await unlockTeacher(page);
    await page.click('#btnStartVerificationExam');
    assert.strictEqual(await attr(page, 'teacher'), 'locked');
    assert.strictEqual(await attr(page, 'play-mode'), 'exam');
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
  },

  async 'exam starts even if practice was paused'(page) {
    await page.click('#btnPauseGame');
    await unlockTeacher(page);
    await page.click('#btnStartVerificationExam');
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
    assert.strictEqual(await attr(page, 'play-mode'), 'exam');
    assert.ok(!(await overlayActive(page)));
  },

  async 'full exam run shows the result and stops'(page) {
    await unlockTeacher(page);
    await page.selectOption('#examSourceMode', 'random');
    await page.selectOption('#examTierSelect', '1');
    await page.click('#btnStartVerificationExam');
    for (let i = 0; i < 5; i++) {
      await answerCorrect(page);
      await page.clock.runFor(950);
    }
    assert.strictEqual(await attr(page, 'modal'), 'examResult');
    assert.strictEqual(await attr(page, 'play-state'), 'stopped');
    assert.strictEqual(await attr(page, 'play-mode'), 'practice');
    assert.match(await page.textContent('#examResultDetails'), /5 \/ 5/);
  },

  async 'BUG FIX: Stop mid-exam ends the exam and stays stopped'(page) {
    await unlockTeacher(page);
    await page.selectOption('#examSourceMode', 'random');
    await page.click('#btnStartVerificationExam');
    await answerWrong(page);
    await page.click('#btnStopGame');
    await page.clock.runFor(2000);
    assert.strictEqual(await attr(page, 'play-state'), 'stopped');
    assert.strictEqual(await attr(page, 'play-mode'), 'practice');
    assert.strictEqual(await attr(page, 'modal'), 'none');
  },

  async 'cancel exam during feedback returns to practice cleanly'(page) {
    await unlockTeacher(page);
    await page.selectOption('#examSourceMode', 'random');
    await page.click('#btnStartVerificationExam');
    await answerWrong(page);
    await page.click('#btnCancelExam');
    await page.clock.runFor(2000);
    assert.strictEqual(await attr(page, 'play-mode'), 'practice');
    assert.strictEqual(await attr(page, 'play-state'), 'answering');
    assert.strictEqual(await attr(page, 'modal'), 'none');
  },

  async 'reward claim: Enter submits PIN, Escape cancels'(page) {
    await page.evaluate((k) => {
      const s = JSON.parse(localStorage.getItem(k)); s.points = 500; localStorage.setItem(k, JSON.stringify(s));
    }, STORAGE_KEY);
    await page.reload();
    await page.click('[data-tab="tabShop"]');
    await page.click('[data-claim-id="r1"]');
    assert.strictEqual(await attr(page, 'modal'), 'claim');
    await page.keyboard.press('Escape');
    assert.strictEqual(await attr(page, 'modal'), 'none');
    await page.click('[data-claim-id="r1"]');
    await page.fill('#claimPinInput', '9909');
    await page.press('#claimPinInput', 'Enter');
    assert.strictEqual(await attr(page, 'modal'), 'none');
    assert.strictEqual((await saved(page)).points, 200);
  },

  async 'importing partial JSON keeps defaults for missing fields'(page) {
    await page.click('[data-tab="tabSettings"]');
    await page.fill('#jsonBackupTextarea', JSON.stringify({ profile: { name: 'Sari' }, stats: { streak: 2 } }));
    await page.click('#btnImportFromTextarea');
    await page.fill('#importPinInput', '9909');
    await page.press('#importPinInput', 'Enter');
    const s = await saved(page);
    assert.strictEqual(s.profile.name, 'Sari');
    assert.strictEqual(s.profile.grade, 1);
    assert.strictEqual(s.stats.bestStreak, 0);
    assert.notStrictEqual(await page.textContent('#statBestStreak'), '🔥 undefined');
  },

  async 'SECURITY: backup text and download never contain the teacher PIN'(page) {
    await page.click('[data-tab="tabSettings"]');
    const text = await page.inputValue('#jsonBackupTextarea');
    assert.ok(text.includes('"profile"'), 'backup has data');
    assert.ok(!text.includes('teacherPin') && !text.includes('9909'), 'no PIN in textarea');
    const [download] = await Promise.all([page.waitForEvent('download'), page.click('#btnExportJsonFile')]);
    const file = require('fs').readFileSync(await download.path(), 'utf8');
    assert.ok(!file.includes('teacherPin') && !file.includes('9909'), 'no PIN in downloaded file');
  },

  async 'SECURITY: restoring a backup requires the teacher PIN'(page) {
    await page.click('[data-tab="tabSettings"]');
    await page.fill('#jsonBackupTextarea', JSON.stringify({ profile: { name: 'Budi' }, points: 99999 }));
    await page.click('#btnImportFromTextarea');
    assert.strictEqual(await attr(page, 'modal'), 'importBackup');
    assert.match(await page.textContent('#importSummary'), /99\.999/);
    await page.fill('#importPinInput', '0000');
    await page.click('#btnConfirmImport');
    assert.strictEqual(await attr(page, 'modal'), 'importBackup', 'stays open on wrong PIN');
    assert.strictEqual((await saved(page)).points, 0);
    await page.keyboard.press('Escape');
    assert.strictEqual(await attr(page, 'modal'), 'none');
    assert.strictEqual((await saved(page)).points, 0);
  },

  async 'SECURITY: a backup cannot replace the device PIN'(page) {
    await page.click('[data-tab="tabSettings"]');
    await page.fill('#jsonBackupTextarea', JSON.stringify({ profile: { name: 'Budi' }, teacherPin: '0000' }));
    await page.click('#btnImportFromTextarea');
    await page.fill('#importPinInput', '9909');
    await page.click('#btnConfirmImport');
    assert.strictEqual(await attr(page, 'modal'), 'none');
    assert.strictEqual((await saved(page)).teacherPin, '9909');
    await page.click('[data-tab="tabTeacher"]');
    await page.fill('#teacherPinInput', '0000');
    await page.click('#btnUnlockTeacher');
    assert.strictEqual(await attr(page, 'teacher'), 'locked');
  }
};

/* ---------------- runner ---------------- */
(async () => {
  const browser = await chromium.launch();
  let failed = 0;
  for (const [name, fn] of Object.entries(tests)) {
    let page;
    try {
      if (fn.length === 1 && name.startsWith('first-run')) {
        await fn(browser);
      } else {
        page = await freshPage(browser);
        await fn(page);
      }
      console.log('  ✓ ' + name);
    } catch (err) {
      failed++;
      console.log('  ✗ ' + name + '\n      ' + (err && err.message));
    } finally {
      if (page) await page.context().close();
    }
  }
  await browser.close();
  console.log(`\n${Object.keys(tests).length - failed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
