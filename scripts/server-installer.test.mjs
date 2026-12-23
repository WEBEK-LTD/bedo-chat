// D-71: the installer of the new server and its copies (deploy/server). These checks need no server; the ones that do
// are in deploy/server/test/run.sh.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const server = (name) => fileURLToPath(new URL(`../deploy/server/${name}`, import.meta.url));
const read = (name) => readFileSync(server(name), 'utf8');

/** The fingerprint of the first key in an armored OpenPGP file (version 4: SHA-1 over the key packet). */
function fingerprint(armored) {
  const data = Buffer.from(armored.replace(/-----[^-]+-----/g, '').replace(/^=.{4}$/m, ''), 'base64');
  assert.equal(data[0], 0x99, 'an old-format public key packet with a two-byte length');
  const packet = data.subarray(0, 3 + data.readUInt16BE(1));
  assert.equal(packet[3], 4, 'a version 4 key');
  return createHash('sha1').update(packet).digest('hex').toUpperCase();
}

test('only packages signed with the PostgreSQL project\'s key for Red Hat systems are opened', () => {
  // https://yum.postgresql.org, "PostgreSQL RPM Repository <pgsql-pkg-yum@lists.postgresql.org>"
  assert.equal(fingerprint(read('postgresql-signing-key.asc')), 'D4BF08AE67A0B4C7A1DBCCD240BCA2B408B40D20');
  assert.match(read('install.sh'), /digests signatures OK/);
});

test('the server trusts the same certificate authority as the site (packages/db)', () => {
  const source = readFileSync(new URL('../packages/db/src/supabase-ca.ts', import.meta.url), 'utf8');
  assert.ok(source.includes(read('supabase-root-2021.crt').trim()));
});

test('the newest PostgreSQL 17 that was built for the system, or for an earlier release of it, is chosen', () => {
  const choose = /^newest_build\(\) \{[\s\S]*?^\}/m.exec(read('install.sh'))?.[0];
  assert.ok(choose);
  const builds = ['17.0-2PGDG.rhel9', '17.7-1PGDG.rhel9', '17.7-3PGDG.rhel9.6', '17.10-1PGDG.rhel9.6', '17.9-1PGDG.rhel9.7', '17.12-1PGDG.rhel9.7',
    '17.12-1PGDG.rhel9.8', '17.12-1PGDG.rhel9.9', '17.12-2PGDG.rhel8.10', '17.7-3PGDGrhel10.0', '17.12-1PGDG.rhel10.3'];
  const listing = builds.flatMap((build) => ['server', 'libs'].map((part) => `<a href="postgresql17-${part}-${build}.x86_64.rpm">…</a>`)).join('\n');
  const newest = (major, minor, input = listing) =>
    execFileSync('bash', ['-c', `${choose}\nnewest_build ${major} ${minor} || true`], { input, encoding: 'utf8' }).trim();
  assert.equal(newest(9, 9), '17.12-1PGDG.rhel9.9');
  assert.equal(newest(9, 7), '17.12-1PGDG.rhel9.7');
  assert.equal(newest(9, 6), '17.10-1PGDG.rhel9.6');
  assert.equal(newest(9, 4), '17.7-1PGDG.rhel9');
  assert.equal(newest(9, 99), '17.12-1PGDG.rhel9.9');
  assert.equal(newest(8, 10), '17.12-2PGDG.rhel8.10');
  assert.equal(newest(10, 3), '17.12-1PGDG.rhel10.3');
  assert.equal(newest(9, 9, '<html>not found</html>'), '');
});

test('a copy has every schema of the migrations, and is compared by the same ones', () => {
  const folder = new URL('../supabase/migrations/', import.meta.url);
  const made = new Set();
  for (const file of readdirSync(folder).filter((name) => name.endsWith('.sql'))) {
    for (const [, name] of readFileSync(new URL(file, folder), 'utf8').matchAll(/^\s*create schema (?:if not exists )?(\w+)/gim)) made.add(name);
  }
  // app_meta is made by the migrator (packages/db), extensions by bedo-copy itself.
  const site = [...new Set([...made, 'app_meta'])].filter((name) => name !== 'extensions').sort();
  assert.deepEqual([...read('read-old.sql').matchAll(/--schema=(\w+)/g)].map(([, name]) => name).sort(), site);
  for (const file of ['compare.sql', 'counters.sql']) {
    const compared = /where (?:n\.)?nspname in \(([^)]+)\)/.exec(read(file))?.[1];
    assert.deepEqual(compared?.split(',').map((name) => name.trim().replaceAll("'", '')).sort(), site, file);
  }
});

test('the old database is only read: the programs of the server send it nothing else', () => {
  assert.match(read('read-old.sql'), /^begin transaction isolation level repeatable read, read only;$/m);
  const words = ['read-old.sql', 'compare.sql', 'counters.sql'].map(read).join('\n').replace(/--.*$/gm, '');
  assert.doesNotMatch(words, /^\s*(insert|update|delete|truncate|drop|alter|create|grant|revoke)\b/im);
  // The copying program opens the old database in one place only.
  assert.equal(read('bedo-copy').match(/psql "\$OLD"/g)?.length, 1);
});

test('a counter of the copy has to stand between the two readings of the old one', () => {
  const check = /^counters_out_of_place\(\) \{[\s\S]*?^\}/m.exec(read('bedo-copy'))?.[0];
  assert.ok(check);
  const folder = mkdtempSync(path.join(tmpdir(), 'bedo-counters-'));
  const wrong = (...readings) => {
    const files = readings.map((lines, index) => {
      const file = path.join(folder, `${index}.txt`);
      writeFileSync(file, lines.map((line) => `sequence ${line}\n`).join(''));
      return file;
    });
    return execFileSync('bash', ['-c', `${check}\ncounters_out_of_place "$@"`, 'check', ...files], { encoding: 'utf8' }).trim();
  };
  try {
    // The live site counts its own checks once a minute; this one moved while the first copy on the real server was read.
    assert.equal(wrong(['app.a 106486 true', 'app.b 1 false'], ['app.a 106487 true', 'app.b 1 false'], ['app.a 106486 true', 'app.b 1 false']), '');
    assert.equal(wrong(['app.a 5 true'], ['app.a 9 true'], ['app.a 7 true']), '');
    assert.equal(wrong(['app.a 1 false'], ['app.a 1 true'], ['app.a 1 false']), '');
    assert.equal(wrong(['app.a 1 false'], ['app.a 1 true'], ['app.a 1 true']), '');
    assert.equal(wrong(['app.a 5 true'], ['app.a 9 true'], ['app.a 4 true']), 'the counter app.a is at 4 and has to be between 5 and 9');
    assert.equal(wrong(['app.a 5 true'], ['app.a 9 true'], ['app.a 10 true']), 'the counter app.a is at 10 and has to be between 5 and 9');
    assert.equal(wrong(['app.a 1 true'], ['app.a 1 true'], ['app.a 1 false']), 'the counter app.a is at 0 and has to be between 1 and 1');
    assert.equal(wrong(['app.a 5 true', 'app.b 2 true'], ['app.a 5 true', 'app.b 2 true'], ['app.a 5 true']), 'the counter app.b is missing');
    assert.match(wrong(['app.a 5 true'], ['app.a 5 true'], ['app.a 5 true', 'app.c 3 true']), /^the counter app\.c is at 3 /);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('the shell scripts can be read by bash', () => {
  for (const name of ['install.sh', 'bedo-copy', 'test/run.sh']) execFileSync('bash', ['-n', server(name)]);
});
