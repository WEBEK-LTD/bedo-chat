// Plays people who write and read through the website while something happens to it, in the tests of the live site (D-76).
//
//   node people.mjs <folder of the world> <name>
//
// Everyone writes a message every few seconds, as the app does: one that is told to wait is sent again, with the same
// number, until it is taken. Between them they read what is new. When <name>.stop appears nobody writes anything new; what
// still waits is sent, and then the program ends. It writes <name>.taken (the number and the text of every message that the
// site has taken, sorted) and <name>.json: how many, how often somebody was told to wait, every answer that the app does
// not wait for, and for how long nobody's message was taken.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { TokenService } from '../../../../apps/api/dist/auth/token.service.js';
/* global AbortSignal, fetch, performance */

const [folder, name] = process.argv.slice(2);
const site = `https://${path.basename(path.resolve(folder)).replaceAll('_', '-')}.site.example.test`;
const { site: keys } = JSON.parse(readFileSync(path.join(folder, 'keys.json'), 'utf8'));
/** [{ user, session, chat }] */
const people = JSON.parse(readFileSync(path.join(folder, 'people.json'), 'utf8'));
const tokens = new TokenService(keys);
/** What the app gets when the token before it is about to end. */
async function signIn(person) {
  const { token, expiresIn } = await tokens.issue({ userId: person.user, sessionId: person.session });
  Object.assign(person, { token, until: Date.now() + expiresIn * 500 });
}
const stopped = () => existsSync(path.join(folder, `${name}.stop`));

const taken = [];
const others = new Map();
let waits = 0;
let reads = 0;
let last = 0;
let longest = { ms: 0, at: null };
const milliseconds = [];

async function call(person, method, route, body) {
  try {
    const response = await fetch(`${site}/api/v1/${route}`, {
      method,
      headers: { authorization: `Bearer ${person.token}`, 'x-test-address': person.address, ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  } catch (error) {
    return { status: 0, body: { error: { code: String(error.cause?.code ?? error.name) } } };
  }
}

const note = (what, { status, body }) => {
  const said = `${what} ${status} ${body?.error?.code ?? ''}`.trim();
  others.set(said, (others.get(said) ?? 0) + 1);
};

async function write(person, number) {
  const message = { clientId: randomUUID(), text: `${name} ${person.number}/${number} مرحبا 🎓 "x" \\ 'y'` };
  const began = performance.now();
  for (;;) {
    const answer = await call(person, 'POST', `chats/${person.chat}/messages`, message);
    if (answer.status === 200 || answer.status === 201) {
      if (answer.body.text !== message.text) note('another text came back for a message', answer);
      const now = performance.now();
      milliseconds.push(now - began);
      if (last && now - last > longest.ms) longest = { ms: Math.round(now - last), at: new Date().toISOString() };
      last = now;
      return void taken.push(`${message.clientId} ${message.text}`);
    }
    if (answer.status === 429 && answer.body?.error?.code === 'RATE_LIMITED') waits += 1;
    else note('write', answer);
    if (answer.status >= 400 && answer.status < 500 && answer.status !== 429) return; // refused for good
    // After anything else the app says that it was not sent, and the person sends it again.
    await sleep(Math.min(answer.body?.error?.retryAfterSeconds ?? 2, 5) * 1000);
  }
}

async function read(person) {
  const answer = await call(person, 'GET', `sync?since=${person.seq}`);
  if (answer.status !== 200) {
    if (answer.status !== 503 || answer.body?.error?.code !== 'SERVICE_UNAVAILABLE' || !answer.body.error.retryAfterSeconds) note('read', answer);
    else waits += 1;
    return;
  }
  reads += 1;
  person.seq = Math.max(person.seq, answer.body.seq ?? person.seq);
}

await Promise.all(people.map(async (person, index) => {
  Object.assign(person, { number: index + 1, address: `10.9.${index >> 8}.${index & 255}`, until: 0, seq: 0 });
  await sleep((index * 2_600) / people.length);
  for (let number = 1; !stopped(); number += 1) {
    const next = Date.now() + 2_600; // the site takes thirty a minute from everyone
    if (Date.now() > person.until) await signIn(person);
    await write(person, number);
    await read(person);
    while (Date.now() < next && !stopped()) await sleep(100);
  }
}));

milliseconds.sort((a, b) => a - b);
writeFileSync(path.join(folder, `${name}.taken`), `${taken.sort().join('\n')}\n`);
writeFileSync(path.join(folder, `${name}.json`), JSON.stringify({
  taken: taken.length, reads, waits, others: [...others].map(([what, times]) => `${times}x ${what}`), longestPauseSeconds: Math.round(longest.ms / 100) / 10, pauseEnded: longest.at,
  usualMs: Math.round(milliseconds[milliseconds.length >> 1] ?? 0),
}));
