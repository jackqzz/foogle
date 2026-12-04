#!/usr/bin/env node
/**
 * 辅助邮箱（recovery email / challenge/kpe）自动登录离线自检。
 * 不联网、不起浏览器、不修改 data/db.json。
 *
 * 用法：node --test scripts/test-recovery-login.js
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { parseImportLine } from '../src/store.js';
import {
  normalizeRecoveryEmail,
  matchesContainerCredentialPage,
  autoRecoveryEmail
} from '../src/google/login.js';

const LOGIN_SRC = fs.readFileSync(path.resolve('src/google/login.js'), 'utf8');

function extractBraced(text, marker) {
  const start = text.indexOf(marker);
  assert.ok(start >= 0, `missing marker: ${marker}`);
  const open = text.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(open, i + 1);
    }
  }
  throw new Error(`unclosed brace for ${marker}`);
}

function extractFn(text, name) {
  const re = new RegExp(`(?:export\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(text);
  assert.ok(m, `missing function: ${name}`);
  const fnStart = text.indexOf('function', m.index);
  const open = text.indexOf('{', fnStart);
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '{') depth++;
    else if (text[i] === '}') {
      depth--;
      if (depth === 0) return text.slice(fnStart, i + 1);
    }
  }
  throw new Error(`unclosed fn ${name}`);
}

const classifyRuntime = new Function(`
${extractFn(LOGIN_SRC, 'parseUrl')}
const NEEDLE = ${extractBraced(LOGIN_SRC, 'const NEEDLE = ')};
const isQrChallengeUrl = () => false;
${extractFn(LOGIN_SRC, 'classify')}
return { classify };
`)();

test('colon-separated email:password:recovery line parses cleanly without totp', () => {
  const rec = parseImportLine('user.demo01@gmail.com:PassWord1234:backup.demo99@gmail.com');
  assert.equal(rec.email, 'user.demo01@gmail.com');
  assert.equal(rec.password, 'PassWord1234');
  assert.equal(rec.recovery, 'backup.demo99@gmail.com');
  assert.equal(rec.totp, '');
});

test('normalizeRecoveryEmail accepts valid emails and rejects invalid inputs', () => {
  assert.equal(normalizeRecoveryEmail('  backup@gmail.com  '), 'backup@gmail.com');
  assert.equal(normalizeRecoveryEmail(''), '');
  assert.equal(normalizeRecoveryEmail('not-an-email'), '');
  assert.equal(normalizeRecoveryEmail(null), '');
});

test('classify identifies /challenge/kpe and /challenge/selection instead of misclassifying as captcha', () => {
  const verifyYouText = 'Verify it’s you Confirm your recovery email 下一步';
  const hint = { noPassword: true, rendered: true, text: '', captcha: false };

  const kpe = classifyRuntime.classify(
    'https://accounts.google.com/v3/signin/challenge/kpe?TL=abc&flowName=GlifWebSignIn',
    verifyYouText,
    hint
  );
  assert.equal(kpe?.state, 'recovery_email');

  const sel = classifyRuntime.classify(
    'https://accounts.google.com/v3/signin/challenge/selection?TL=abc&flowName=GlifWebSignIn',
    'Verify it’s you Choose how you want to sign in Confirm your recovery email',
    hint
  );
  assert.equal(sel?.state, 'needs_verification');
});

test('matchesContainerCredentialPage validates kpe path, visible input, and canonical gmail identity', async () => {
  const cases = [
    ['https://accounts.google.com/v3/signin/challenge/kpe', 'user.demo@gmail.com', true, true],
    ['https://accounts.google.com/v3/signin/challenge/kpe', 'userdemo@gmail.com', true, true],
    ['https://accounts.google.com/v3/signin/challenge/kpe', 'other@gmail.com', true, false],
    ['https://accounts.google.com/v3/signin/challenge/kpe', 'user.demo@gmail.com', false, false],
    ['https://accounts.google.com/v3/signin/challenge/ipp', 'user.demo@gmail.com', true, false]
  ];
  for (const [rawUrl, shownEmail, hasInput, expected] of cases) {
    const el = { textContent: shownEmail, getClientRects: () => [{}], getAttribute: () => null };
    const dom = {
      location: new URL(rawUrl),
      getComputedStyle: () => ({ visibility: 'visible' }),
      document: {
        querySelectorAll: (q) => (q.startsWith('input') ? (hasInput ? [el] : []) : shownEmail ? [el] : [])
      }
    };
    const p = { evaluate: async (fn, arg) => vm.runInNewContext('(' + fn.toString() + ')', dom)(arg) };
    assert.equal(await matchesContainerCredentialPage(p, 'userdemo@gmail.com', 'kpe'), expected, `${rawUrl} ${shownEmail}`);
  }
});

function makeKpeMockPage({ advanceOnSubmit = true, rejectText = '', pageOwner = 'userdemo@gmail.com' } = {}) {
  let currentUrl = 'https://accounts.google.com/v3/signin/challenge/kpe?TL=mock';
  let bodyText = 'Confirm your recovery email';
  const filled = [];
  const clicked = [];

  const makeLoc = (sel) => ({
    first() { return this; },
    async count() {
      if (sel === 'input#knowledge-preregistered-email-response') return 1;
      if (sel === 'button[jsname="Njthtb"]') return 1;
      return 0;
    },
    async isVisible() { return (await this.count()) > 0; },
    async waitFor() {
      if ((await this.count()) === 0) throw new Error('not visible');
    },
    async click() {
      clicked.push(sel);
      if (sel === 'button[jsname="Njthtb"]') {
        if (advanceOnSubmit) currentUrl = 'https://myaccount.google.com/';
        else if (rejectText) bodyText = rejectText;
      }
    },
    async fill(v) { if (v) filled.push({ sel, v }); },
    async type(v) { filled.push({ sel, v }); },
    async press() {}
  });

  const el = { textContent: pageOwner, getClientRects: () => [{}], getAttribute: () => null };
  const dom = {
    location: new URL(currentUrl),
    getComputedStyle: () => ({ visibility: 'visible' }),
    document: {
      body: { get innerText() { return bodyText; } },
      querySelectorAll: (q) => (q.startsWith('input') ? [el] : pageOwner ? [el] : [])
    }
  };

  return {
    filled,
    clicked,
    url: () => currentUrl,
    locator: (sel) => makeLoc(sel),
    evaluate: async (fn, arg) => {
      dom.location = new URL(currentUrl);
      return vm.runInNewContext('(' + fn.toString() + ')', dom)(arg);
    }
  };
}

test('autoRecoveryEmail fills account.recovery, submits, and detects advancement', async () => {
  const page = makeKpeMockPage({ advanceOnSubmit: true });
  const r = await autoRecoveryEmail(
    page,
    { email: 'userdemo@gmail.com', recovery: 'backup.demo99@gmail.com' },
    true
  );
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'advanced');
  assert.ok(page.filled.some((x) => x.v === 'backup.demo99@gmail.com'));
  assert.ok(page.clicked.includes('button[jsname="Njthtb"]'));
});

test('autoRecoveryEmail reports rejection when Google rejects the recovery email', async () => {
  const page = makeKpeMockPage({ advanceOnSubmit: false, rejectText: "Wrong email. Try again." });
  const r = await autoRecoveryEmail(
    page,
    { email: 'userdemo@gmail.com', recovery: 'wrong@gmail.com' },
    false
  );
  assert.equal(r.ok, false);
  assert.equal(r.rejected, true);
});

test('autoRecoveryEmail refuses to submit on bound container identity mismatch', async () => {
  const page = makeKpeMockPage({ advanceOnSubmit: true, pageOwner: 'someoneelse@gmail.com' });
  const r = await autoRecoveryEmail(
    page,
    { email: 'userdemo@gmail.com', recovery: 'backup.demo99@gmail.com' },
    true
  );
  assert.equal(r.ok, false);
  assert.equal(r.state, 'session_unconfirmed');
  assert.equal(page.filled.length, 0);
});
