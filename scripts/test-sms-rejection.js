import { chromium } from 'playwright-core';
import { phoneRejection } from '../src/google/sms-verify.js';

const CHROME = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const b = await chromium.launch({ executablePath: CHROME, headless: true });
const p = await b.newPage();
const cases = [
  ['用户原文（英文）', `This number has been used too many times for verification. Enter a different phone number where you can receive a text message. It doesn't need to be associated with your account.`, 'used_too_many'],
  ['短句 used too many', `This number has been used too many times`, 'used_too_many'],
  ['中文：多次用于验证', '此电话号码已多次用于验证，请输入其他电话号码', 'used_too_many'],
  ['不可用（旧文案）', `This phone number can't be used`, 'no_numbers'],
  ['正常的填号页', '输入您的手机号 手机号码 Enter your phone number', ''],
  ['验证码输入页', '输入您收到的验证码 6 位', '']
];
let pass = 0;
for (const [name, html, want] of cases) {
  await p.setContent(`<html><body><div>${html}</div></body></html>`);
  const got = await phoneRejection(p);
  const ok = got === want;
  if (ok) pass++;
  console.log(`[${ok ? 'PASS' : 'FAIL'}] ${name.padEnd(20)} want='${want}' got='${got}'`);
}
console.log(`\n通过 ${pass}/${cases.length}`);
await b.close();
process.exit(pass === cases.length ? 0 : 1);

