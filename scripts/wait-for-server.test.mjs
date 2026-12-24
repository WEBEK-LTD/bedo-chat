// D-76: the pages of a new version wait for the owner's server, and only when the site works on it.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { SERVER_PATH } from '../apps/web/front.mjs';
import { QUESTION, verdict, waitForServer } from './wait-for-server.mjs';

const [before, mine, newer] = ['a', 'b', 'c'].map((letter) => letter.repeat(40));
const open = (updates) => ({ site: 'closed', server: 'open', milliseconds: 5, updates });
const at = (ms) => new Date(ms).toISOString();

/** A wait in which time passes only when it is waited: one answer after the other, and the last one again and again. */
async function wait(answers) {
  let time = Date.parse('2027-01-01T00:00:00Z');
  const began = time;
  const lines = [];
  let asked = 0;
  const ask = async () => {
    const answer = answers[Math.min(asked, answers.length - 1)];
    asked += 1;
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer(time) : answer;
  };
  const said = await waitForServer({ commit: mine, ask, say: (line) => lines.push(line), now: () => time, pause: async (ms) => void (time += ms) }).then(
    (go) => ({ go }),
    (error) => ({ fail: error.message }),
  );
  return { ...said, lines, asked, seconds: (time - began) / 1000 };
}

test('it asks the path that the site answers', () => assert.equal(QUESTION.split('?')[0], SERVER_PATH));

test('a site that works with its own database, or knows of no server, is not waited for', async () => {
  for (const answer of [
    { site: 'open', server: null },
    { site: 'open', server: 'closed', updates: { running: before, main: before, looked: at(0), failed: null } },
    { error: { code: 'NOT_FOUND', message: 'Not found.' } },
  ]) {
    const { go, seconds } = await wait([answer]);
    assert.ok(go, JSON.stringify(answer));
    assert.equal(seconds, 0);
  }
});

test('the pages go online as soon as the server has the version', async () => {
  const old = open({ running: before, main: before, looked: at(Date.parse('2026-12-31T23:59:00Z')), failed: null });
  const making = (time) => open({ running: before, main: mine, looked: at(time), failed: null });
  const { go, lines, seconds } = await wait([old, making, making, open({ running: mine, main: mine, looked: null, failed: null })]);
  assert.match(go, /has this version \(bbbbbbb\)/);
  assert.equal(seconds, 15);
  assert.deepEqual(lines, ['The server has the version aaaaaaa and is not ready with bbbbbbb yet. Waiting.']); // said once
});

test('a newer version is as good, when the server looked for it after this build', async () => {
  const { go } = await wait([(time) => open({ running: newer, main: newer, looked: at(time + 1000), failed: null })]);
  assert.match(go, /newer version \(ccccccc\)/);
  // What it knew before that can also be an older version.
  assert.ok(verdict(open({ running: before, main: before, looked: at(1000), failed: null }), mine, 2000).wait);
  assert.ok(verdict(open({ running: before, main: before, looked: null, failed: null }), mine, 2000).wait);
});

test('when the server cannot take it, the build fails at once, and nothing goes online', async () => {
  const mineFailed = await wait([open({ running: before, main: mine, looked: at(0), failed: mine })]);
  assert.match(mineFailed.fail, /could not take the version bbbbbbb/);
  assert.equal(mineFailed.seconds, 0);
  assert.match((await wait([(time) => open({ running: before, main: newer, looked: at(time + 1000), failed: newer })])).fail, /could not take the version ccccccc/);
  // An older one that failed says nothing about this one.
  assert.ok(verdict(open({ running: before, main: before, looked: at(0), failed: newer }), mine, 2000).wait);
});

test('it does not wait for ever', async () => {
  const { fail, seconds } = await wait([open({ running: before, main: before, looked: null, failed: null })]);
  assert.match(fail, /does not wait any longer/);
  assert.equal(seconds, 600);
  assert.match((await wait([open(undefined)])).fail, /does not say yet which version it has\. This build/);
});

test('a site that does not answer, or is on its way, is asked again for a minute', async () => {
  const away = new Error('fetch failed');
  const ready = open({ running: mine, main: mine, looked: null, failed: null });
  const { go, lines } = await wait([away, { site: 'closed', server: 'moving' }, { site: 'closed', server: 'away', why: 'TimeoutError' }, ready]);
  assert.match(go, /has this version/);
  assert.equal(lines.length, 3);
  for (const answer of [away, { site: 'closed', server: 'away' }, { site: 'away', server: 'closed' }]) {
    const gone = await wait([answer]);
    assert.match(gone.go, /do not wait for that/);
    assert.equal(gone.seconds, 60);
  }
});

test('a server that was there without the version, and is away for a while then, is waited for', async () => {
  const waiting = open({ running: before, main: mine, looked: null, failed: null });
  for (const away of [new Error('fetch failed'), { site: 'closed', server: 'away' }]) {
    const back = await wait([waiting, ...Array(40).fill(away), open({ running: mine, main: mine, looked: null, failed: null })]);
    assert.match(back.go, /has this version/);
    assert.equal(back.seconds, 205);
    const gone = await wait([away, waiting, away]);
    assert.match(gone.fail, /This build does not wait any longer/);
    assert.equal(gone.seconds, 600);
  }
});

test('only the build of the live site waits', () => {
  const script = fileURLToPath(new URL('wait-for-server.mjs', import.meta.url));
  const run = (env) => execFileSync(process.execPath, [script], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8' });
  const live = { BEDO_API_ORIGIN: 'https://api.example.test', CONTEXT: 'production', COMMIT_REF: mine, URL: 'https://example.test' };
  for (const missing of [{ BEDO_API_ORIGIN: undefined }, { CONTEXT: 'deploy-preview' }, { CONTEXT: undefined }, { COMMIT_REF: undefined }, { URL: undefined }]) {
    assert.match(run({ ...live, ...missing }), /does not wait for a server/);
  }
});
