// Plays the Super Admin in the dashboard for the tests of the live site (D-76), through the site's own routes.
//
//   node admin.mjs <folder of the world> code            makes a code with which a server connects, and prints it
//   node admin.mjs <folder of the world> allow <code>    gives the site's keys to the server that shows this code
//   node admin.mjs <folder of the world> refuse          says no to that
//   node admin.mjs <folder of the world> show            prints what the page shows
import { readFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { hotp } from '../../../../apps/api/dist/admin/totp.js';
/* global fetch */

const [folder, what, given] = process.argv.slice(2);
const site = `https://${path.basename(path.resolve(folder)).replaceAll('_', '-')}.site.example.test`;
const { admin } = JSON.parse(readFileSync(path.join(folder, 'keys.json'), 'utf8'));
let cookie = '';

async function ask(method, route, body) {
  const response = await fetch(`${site}/api/v1/admin/${route}`, {
    method,
    headers: { origin: site, 'x-bedo-csrf': '1', cookie, 'x-test-address': '203.0.113.200', ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body && JSON.stringify(body),
  });
  const answer = await response.json();
  const given = response.headers.getSetCookie().map((line) => line.split(';')[0]);
  if (given.length > 0) cookie = given.join('; ');
  return { status: response.status, answer };
}

/** With a code of the authenticator app: the one before this one, or this one. None is taken twice, so later it is the next one. */
async function withCode(before, use) {
  for (let tries = 0; tries < 3; tries += 1) {
    const said = await use(hotp(Buffer.from(admin.totp, 'hex'), Math.floor(Date.now() / 30_000) - (tries === 0 ? before : 0)));
    if (said.answer.error?.code !== 'TOTP_INVALID') return said;
    await sleep(30_000 - (Date.now() % 30_000) + 200);
  }
  throw new Error('no code was accepted');
}
const right = ({ status, answer }) => {
  if (status !== 200) throw new Error(`${status} ${JSON.stringify(answer)}`);
  return answer;
};

const { pendingToken } = right(await ask('POST', 'auth/password/login', { phone: admin.phone, password: admin.password }));
right(await withCode(1, (code) => ask('POST', 'auth/totp/verify', { pendingToken, code })));
if (what === 'code') console.log(right(await ask('POST', 'server-copies/connect')).code);
else if (what === 'allow') console.log(right(await withCode(0, (totpCode) => ask('POST', 'server-copies/keys', { code: given, totpCode }))).keys.state);
else if (what === 'refuse') console.log(right(await ask('DELETE', 'server-copies/keys')).keys.state);
else if (what === 'show') console.log(JSON.stringify(right(await ask('GET', 'server-copies'))));
else throw new Error('code, allow, refuse or show?');
