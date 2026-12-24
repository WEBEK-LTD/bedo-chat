// D-71: the installer of the new server and its copies (deploy/server). These checks need no server; the ones that do
// are in deploy/server/test/run.sh.
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectLine } from '../apps/admin/app/_lib/connect-line.ts';
import { COPY_SERVER_HEADER, copyServerReportBodySchema, SERVER_COPY_RULES, SERVER_COPY_STEPS } from '../packages/contracts/src/server-copies.ts';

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
  assert.deepEqual([...read('read-site.sql').matchAll(/--schema=(\w+)/g)].map(([, name]) => name).sort(), site);
  for (const file of ['compare.sql', 'counters.sql']) {
    const compared = /where (?:n\.)?nspname in \(([^)]+)\)/.exec(read(file))?.[1];
    assert.deepEqual(compared?.split(',').map((name) => name.trim().replaceAll("'", '')).sort(), site, file);
  }
});

test('the database that the site works with is only read: the copies send it nothing else', () => {
  assert.match(read('read-site.sql'), /^begin transaction isolation level repeatable read, read only;$/m);
  const files = ['compare.sql', 'counters.sql', 'list-files.sql', 'read-site.sql'];
  assert.doesNotMatch(files.map(read).join('\n').replace(/--.*$/gm, ''), /^\s*(insert|update|delete|truncate|drop|alter|create|grant|revoke)\b/im);
  // The program opens it with these files only: one reading; the list of the photos and files, which is always in the old
  // one; and the question whether the site works with the database on this server (D-76).
  assert.deepEqual(
    [...read('bedo-copy').matchAll(/psql "\$(SOURCE|OLD|OWN)" [^>]*?(?:share\/([\w-]+\.sql)" >|-c '([^']+)')/g)].map(([, database, file, question]) => [database, file ?? question]),
    [
      ['OWN', 'select state from bedo_move.state()'],
      ['SOURCE', 'read-site.sql'],
      ['OLD', 'list-files.sql'],
    ],
  );
  // Both installers bring all of them.
  for (const installer of ['install.sh', 'live/install.sh']) {
    const brought = /\{([\w,-]+)\}\.sql "\$(?:PROGRAM|COPIES)\/share\/"$/m.exec(read(installer))?.[1].split(',').map((name) => `${name}.sql`);
    assert.deepEqual(brought?.sort(), files, installer);
  }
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

test('what the server tells the site is what the site understands (D-72)', () => {
  const program = read('bedo-copy');
  const functions = ['quoted', 'result'].map((name) => new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}`, 'm').exec(program)?.[0]);
  assert.ok(functions.every(Boolean));
  const told = (...line) => {
    const sent = JSON.parse(execFileSync('bash', ['-c', `${functions.join('\n')}\nresult "$@"`, 'result', ...line.map(String)], { encoding: 'utf8' }));
    assert.deepEqual(copyServerReportBodySchema.parse(sent), sent);
    return sent;
  };
  const numbers = { tables: 75, rows: 146705, users: 418, chats: 34, messages: 557 };
  const complete = ['2026-12-23T17:46:42Z', 'complete', 'bedo_20261223_174508', 75, 146705, 418, 34, 557, 21_800_000, 94];
  const same = { state: 'complete', attempt: '20261223_174508', finishedAt: '2026-12-23T17:46:42Z', seconds: 94, ...numbers };
  assert.deepEqual(told(...complete, '-', 816, 68312866, 2), { ...same, files: 816, fileBytes: 68312866, missingFiles: 2 });
  // Without the photos and files, and as the first version wrote its lines.
  for (const rest of [['-', '-', '-', '-'], ['-']]) assert.deepEqual(told(...complete, ...rest), { ...same, files: null, fileBytes: null, missingFiles: null });
  const failed = (name, reason) => told('2026-12-24T00:00:10Z', 'failed', name, 0, 0, 0, 0, 0, 0, 25, reason);
  assert.deepEqual(failed('bedo_20261223_235945', 'psql: "a\\b" 100% $(id) — قاعدة'), {
    state: 'failed', attempt: '20261223_235945', finishedAt: '2026-12-24T00:00:10Z', seconds: 25, reason: 'psql: "a\\b" 100% $(id) — قاعدة',
  });
  assert.equal(failed('-', 'x').attempt, '20261223_235945');

  assert.ok(program.includes(`printf '${COPY_SERVER_HEADER}: %s\\n'`));
  assert.ok(program.includes(`split -l ${SERVER_COPY_RULES.filesPerRequest} `));
  assert.deepEqual([...program.matchAll(/^ +tell (\w+)$/gm)].map(([, step]) => step), [...SERVER_COPY_STEPS]);
});

test('the server calls the live site, and never gives its token to a command line', () => {
  const deployment = readFileSync(new URL('../docs/DEPLOYMENT.md', import.meta.url), 'utf8');
  const [, host, address] = /SITE_HOST:-([\w.]+)\}\}\nSITE_ADDRESS=\$\{BEDO_SITE_ADDRESS:-\$\{SITE_ADDRESS:-([\d.]+)\}\}/.exec(read('install.sh')) ?? [];
  assert.equal(host, 'bedochat.com');
  assert.ok(deployment.includes(address), 'the address of the site in docs/DEPLOYMENT.md');
  const program = read('bedo-copy');
  assert.match(program, /head=\(-H "@\$TOKEN"\)/);
  // Certificates are always checked, and nothing but https is spoken.
  assert.doesNotMatch(program + read('install.sh'), /--insecure|curl[^\n]* -k\b|http:\/\//);
  assert.equal(program.match(/\bcurl -q /g)?.length, 1);
});

test('the line that the dashboard shows is the one of the README, with the commit and the code in it', () => {
  const readme = /```bash\n(mkdir .*)\n```/.exec(read('README.md'))?.[1];
  assert.ok(readme);
  assert.equal(connectLine('7K3M-9XQD-VT2P-B6WR', 'COMMIT'), readme.replace('&& bash', '&& BEDO_CODE=7K3M-9XQD-VT2P-B6WR bash'));
  assert.equal(connectLine('7K3M-9XQD-VT2P-B6WR', ''), 'bedo-copy connect 7K3M-9XQD-VT2P-B6WR');
  // The build gets the commit from Netlify through turbo, which hides variables that are not listed.
  assert.ok(JSON.parse(readFileSync(new URL('../turbo.json', import.meta.url), 'utf8')).globalPassThroughEnv.includes('COMMIT_REF'));
  assert.match(readFileSync(new URL('../apps/admin/next.config.ts', import.meta.url), 'utf8'), /BEDO_COMMIT: .*process\.env\.COMMIT_REF/);
});

test('the program on the server is made with the versions of the project, and nothing unknown is opened (D-73, D-76)', () => {
  const program = read('api/program.sh');
  const root = (name) => fileURLToPath(new URL(`../${name}`, import.meta.url));
  const value = (name) => new RegExp(`^${name}=(.+)$`, 'm').exec(program)?.[1];
  assert.equal(value('NODE')?.split('.')[0], readFileSync(root('.nvmrc'), 'utf8').trim());
  assert.equal(`pnpm@${value('PNPM')}`, JSON.parse(readFileSync(root('package.json'), 'utf8')).packageManager);
  assert.match(value('NODE_SHA256') ?? '', /^[0-9a-f]{64}$/);
  assert.match(value('PNPM_SHA512') ?? '', /^[0-9a-f]{128}$/);
  assert.match(value('CLOUDFLARED_SHA256') ?? '', /^[0-9a-f]{64}$/);
  // Every download goes through the one function that compares the checksum.
  assert.equal(program.match(/\bcurl\b/g)?.length, 1);
  assert.equal(program.match(/^\s*get "https:\/\/[^"]+" "[^"]+" sha(?:256|512)sum "\$\w+_SHA(?:256|512)"$/gm)?.length, 3);
  for (const installer of ['api/install.sh', 'live/install.sh']) assert.doesNotMatch(read(installer), /\bcurl\b/, installer);
  const parts = /^PARTS=\(([^)]+)\)$/m.exec(program)?.[1].split(/\s+/) ?? [];
  assert.ok(parts.includes('supabase/migrations'));
  for (const part of parts) assert.ok(existsSync(root(part)), part);
});

test('the live site on the server: its programs get every setting that they ask for (D-76)', () => {
  const [installer, common, command, update] = ['install.sh', 'common.sh', 'bedo-live', 'update.sh'].map((name) => read(`live/${name}`));
  const source = (name) => readFileSync(new URL(`../apps/api/src/server/${name}`, import.meta.url), 'utf8');
  const asked = (...names) => [...new Set(names.flatMap((name) => [...source(name).matchAll(/\bBEDO_[A-Z_]+/g)].map(([found]) => found)))];
  /** What one of the two files with settings gets: the lines of printf that end in it. */
  const settings = (file) => [...(new RegExp(`printf '%s\\\\n'((?:(?!printf)[\\s\\S])*?)\\| install -m 0644 /dev/stdin "\\$CONFIG/${file}"`).exec(installer)?.[1] ?? '').matchAll(/\b(BEDO_[A-Z_]+)=/g)].map(([, name]) => name);
  const unit = read('live/bedo-live@.service');
  const own = { BEDO_READY_FILE: /^Environment=BEDO_READY_FILE=\/run\/bedo-live-%i\/ready$/m };
  // BEDO_LISTEN is for a program without systemd; the two times are for tests, and for somebody who wants others.
  for (const name of asked('main.ts', 'run.ts', 'settings.ts', 'keys-main.ts', 'key-main.ts', 'checks-main.ts', 'try-main.ts')) {
    if (name !== 'BEDO_LISTEN') assert.ok(settings('program.env').includes(name) || own[name]?.test(unit), `program.env: ${name}`);
  }
  for (const name of asked('keeper-main.ts')) {
    if (name !== 'BEDO_MOVE_SECONDS' && name !== 'BEDO_PATIENCE_MS') assert.ok(settings('keeper.env').includes(name), `keeper.env: ${name}`);
  }
  // Every program that the server starts is one that the project has.
  const programs = new Set([...`${common}${command}${update}${readdirSync(server('live')).filter((name) => name.endsWith('.service')).map((name) => read(`live/${name}`)).join('')}`.matchAll(/([\w-]*main)\.js/g)].map(([, name]) => name));
  assert.deepEqual([...programs].sort(), ['checks-main', 'keeper-main', 'key-main', 'keys-main', 'main', 'status-main', 'try-main']);
  for (const name of programs) assert.ok(source(`${name}.ts`), name);
});

test('the live site on the server: every unit is put in its place, and taken away again (D-76)', () => {
  const units = readdirSync(server('live')).filter((name) => /\.(?:service|socket|timer)$/.test(name)).sort();
  assert.equal(units.length, 9);
  const written = (text) => /bedo-live(\{\.socket,[^}]+\})/.exec(text)?.[1] ?? '';
  const named = (text) => execFileSync('bash', ['-c', `printf '%s\\n' bedo-live${written(text)}`], { encoding: 'utf8' }).trim().split('\n').sort();
  assert.deepEqual(named(read('live/install.sh')), units);
  assert.deepEqual(named(read('live/bedo-live')), units);
});

test('the live site on the server: what has a network can open neither the databases nor the copies (D-76)', () => {
  for (const name of ['live/bedo-live@.service', 'live/bedo-live-link@.service']) {
    const unit = read(name);
    assert.match(unit, /^InaccessiblePaths=\/etc\/bedo-db -@COPIES@ -@DATA@ -\/run\/bedo-db$/m, name);
    for (const wall of ['ProtectSystem=strict', 'ProtectHome=yes', 'CapabilityBoundingSet=', 'NoNewPrivileges=yes']) assert.match(unit, new RegExp(`^${wall}$`, 'm'), `${name}: ${wall}`);
  }
  assert.match(read('live/bedo-live-db.service'), /^PrivateNetwork=yes$/m);
  assert.match(read('live/postgresql.conf'), /^listen_addresses = ''$/m);
  // Nobody gets in without being the system user that belongs to the database's user.
  for (const line of read('live/pg_hba.conf').split('\n').filter((text) => text && !text.startsWith('#'))) assert.match(line, /^local \w+ \w+ peer map=bedo$/);
  // The line that puts everything right is the one of the README, for the newest version. The owner runs it, by hand.
  const line = /^rm -rf \/root\/bedo-live && .*COMMIT.*$/m.exec(read('README.md'))?.[0];
  const shown = /^rm -rf \/root\/bedo-live && .*$/m.exec(read('live/bedo-live'))?.[0];
  assert.ok(line && shown);
  assert.match(read('live/common.sh'), /SOURCE_AT=https:\/\/github\.com\/WEBEK-LTD\/bedo-chat$/m);
  assert.equal(shown.replace('${SOURCE_AT/github.com/codeload.github.com}', 'https://codeload.github.com/WEBEK-LTD/bedo-chat'), line.replace('COMMIT', 'main'));
  // Certificates are always checked, and nothing but https is spoken.
  for (const name of ['common.sh', 'bedo-live', 'update.sh']) {
    const text = read(`live/${name}`).replace(shown, '');
    assert.doesNotMatch(text, /--insecure|curl[^\n]* -k\b|http:\/\//, name);
    for (const call of text.match(/\bcurl -[^\n]*/g) ?? []) assert.match(call, /^curl -q -sS .*--proto '=https' --tlsv1\.2 /, name);
  }
});

test('the live site on the server: root runs nothing that was made from packages (D-76)', () => {
  const scripts = ['install.sh', 'common.sh', 'bedo-live', 'update.sh'].flatMap((name) => read(`live/${name}`).replaceAll('\\\n', ' ').split('\n'));
  const started = scripts.filter((line) => /(?<!-e )"\$\w+\/node"/.test(line));
  assert.equal(started.length, 2);
  for (const line of started) assert.match(line, /runuser -u bedo-db -- .*\/node"|systemd-run .* -p User=bedo-live .*\/node"/);
  for (const name of readdirSync(server('live')).filter((file) => file.endsWith('.service'))) {
    if (read(`live/${name}`).includes('/current/node')) assert.match(read(`live/${name}`), /^User=bedo-(?:live|db)$/m, name);
  }
});

test('a program on the server is complete only with every file as it was made (D-73, D-76)', () => {
  const functions = ['is_complete', 'say_complete'].map((name) => new RegExp(`^${name}\\(\\) \\{(?:.*\\}.*$|[\\s\\S]*?^\\})`, 'm').exec(read('api/program.sh'))?.[0]);
  assert.ok(functions.every(Boolean));
  const folder = mkdtempSync(path.join(tmpdir(), 'bedo-complete-'));
  const made = path.join(folder, 'made');
  const run = (command) => execFileSync('bash', ['-euo', 'pipefail', '-c', `${functions.join('\n')}\n${command}`, 'run', made], { encoding: 'utf8' }).trim();
  const complete = () => run('if is_complete "$1"; then echo yes; else echo no; fi');
  try {
    mkdirSync(path.join(made, 'a folder'), { recursive: true });
    const files = ['main.js', 'a folder/x y.js', 'a folder/نص.js'].map((name) => path.join(made, name));
    for (const file of files) writeFileSync(file, `// ${file}`);
    symlinkSync('main.js', path.join(made, 'link.js'));
    assert.equal(complete(), 'no');
    run('say_complete "$1"');
    assert.equal(complete(), 'yes');
    assert.deepEqual(readdirSync(folder), ['made']);
    const text = readFileSync(files[1]);
    writeFileSync(files[1], ''); // what a loss of power can leave behind
    assert.equal(complete(), 'no');
    writeFileSync(files[1], text);
    assert.equal(complete(), 'yes');
    rmSync(files[2]);
    assert.equal(complete(), 'no');
  } finally {
    rmSync(folder, { recursive: true });
  }
});

/**
 * What the installer, the command and the updates of the live site have in common, in a folder of its own and without a
 * server: systemctl only writes down what it was asked (calls), and the program that keeps the databases equal writes its
 * report. BROKEN is a version whose programs do not start, SILENT one that keeps nothing equal, CUT a unit at which the
 * whole script is killed.
 */
function liveScripts() {
  const folder = mkdtempSync(path.join(tmpdir(), 'bedo-live-'));
  const [program, keeper] = [path.join(folder, 'program'), path.join(folder, 'keeper')];
  for (const made of [keeper, ...['a', 'b', 'c'].map((name) => path.join(program, 'releases', name))]) mkdirSync(made, { recursive: true });
  for (const name of ['a', 'b', 'c']) writeFileSync(path.join(program, 'releases', name, 'complete'), 'yes');
  const release = (name) => path.join(program, 'releases', name);
  symlinkSync(release('a'), path.join(program, 'current'));
  writeFileSync(path.join(keeper, 'report.json'), 'the first');
  const script = `set -Eeuo pipefail
    trap 'echo "STOPPED in line $LINENO: $BASH_COMMAND" >&2' ERR
    ${read('live/common.sh').replaceAll('/opt/bedo-live', program).replaceAll('/run/bedo-live-keeper', keeper)}
    SHARE=${server('api')}
    stand_here() { echo closed; }
    own() { :; }
    journalctl() { echo "what $2 said"; }
    sleep() { :; }
    systemctl() {
      local now=$(readlink "$CURRENT")
      echo "\${now##*/}: $*" >> '${folder}/calls'
      [ "$2" != "\${CUT:-}" ] || kill -KILL "$$" "$BASHPID"
      case $* in
        restart*) [ "\${now##*/}" != "\${BROKEN:-}" ] ;;
        'start bedo-live-keep.service') [ "\${now##*/}" = "\${SILENT:-}" ] || { echo "$RANDOM" > "$KEEPER/new" && mv "$KEEPER/new" "$KEEPER/report.json"; } ;;
      esac
    }
  `;
  return {
    folder,
    program,
    release,
    run(command, env = {}) {
      rmSync(path.join(folder, 'calls'), { force: true });
      const { status, stdout, stderr } = spawnSync('bash', ['-c', `${script}\n${command}`], { encoding: 'utf8', env: { ...process.env, ...env } });
      const calls = existsSync(path.join(folder, 'calls')) ? readFileSync(path.join(folder, 'calls'), 'utf8').trim().split('\n') : [];
      return { status, said: `${stdout}${stderr}`, calls, runs: path.basename(readlinkSync(path.join(program, 'current'))) };
    },
  };
}

test('the live site on the server: a new version takes over completely, or the one before it goes on (D-76)', () => {
  const { folder, program, release, run } = liveScripts();
  const take = (name, env) => run(`RELEASE='${release(name)}'; put_in_place`, env);
  const both = (name) => [1, 2].map((number) => `${name}: restart bedo-live@${number}.service`);
  const keep = (name) => `${name}: start bedo-live-keep.service`;
  const changing = path.join(program, 'changing');
  try {
    const good = take('b');
    assert.deepEqual([good.status, good.runs, good.calls], [0, 'b', [...both('b'), keep('b')]]);
    assert.ok(!existsSync(changing));

    const broken = take('c', { BROKEN: 'c' });
    assert.deepEqual([broken.status, broken.runs, broken.calls], [1, 'b', [both('c')[0], ...both('b')]]);
    assert.match(broken.said, /what bedo-live@1\.service said[\s\S]*STOPPED: the program does not start; the lines above say why\. The one before it goes on\.$/m);
    const silent = take('c', { SILENT: 'c' });
    assert.deepEqual([silent.status, silent.runs, silent.calls.slice(-2)], [1, 'b', both('b')]);
    assert.match(silent.said, /what bedo-live-keep\.service said[\s\S]*STOPPED: the program that keeps the two databases equal does not run;/);
    assert.ok(!existsSync(changing));

    // Killed between the two programs: the first one is new then, and the second one is not.
    const cut = take('c', { CUT: 'bedo-live@2.service' });
    assert.deepEqual([cut.runs, cut.calls], ['c', both('c')]);
    assert.equal(readFileSync(changing, 'utf8'), `${release('b')}\n`);
    // The same version once more, and it turns out that it does not work: the one that worked before the cut comes back.
    const worse = take('c', { BROKEN: 'c' });
    assert.deepEqual([worse.status, worse.runs, worse.calls], [1, 'b', [both('c')[0], ...both('b')]]);
    take('c', { CUT: 'bedo-live@2.service' });
    const whole = take('c');
    assert.deepEqual([whole.status, whole.runs, whole.calls], [0, 'c', [...both('c'), keep('c')]]);
    assert.ok(!existsSync(changing));
    // The first one of all has none before it.
    const only = take('c', { BROKEN: 'c' });
    assert.match(only.said, /STOPPED: the program does not start; the lines above say why\.\n$/);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('the live site on the server: a version that was left out is tried again, and one that was cut off too (D-76)', () => {
  const { folder, program, release, run } = liveScripts();
  const [one, two] = ['1', '2'].map((digit) => digit.repeat(40));
  const updates = () => JSON.parse(readFileSync(path.join(program, 'updates.json'), 'utf8'));
  const leftOut = path.join(program, 'left-out');
  const look = (main, { how = 'by-itself', name = 'b', ...env } = {}) => {
    rmSync(path.join(folder, 'made'), { force: true });
    const result = run(`${read('live/update.sh')}
      newest_version() { echo ${main}; }
      fetch_source() { mkdir "$WORKSHOP/source"; }
      source_is_here() { :; }
      bring_node() { [ -z "\${ODD:-}" ] || false; }
      bring_program() {
        echo made >> '${folder}/made'
        [ -z "\${AWAY:-}" ] || stop 'the program could not be made; the lines above say why.'
        RELEASE='${release(name)}'
      }
      as_program() { :; }
      keep_two_releases() { :; }
      update ${how}`, env);
    return { ...result, made: existsSync(path.join(folder, 'made')) ? readFileSync(path.join(folder, 'made'), 'utf8').trim().split('\n').length : 0 };
  };
  try {
    const away = look(one, { AWAY: 'yes' });
    assert.deepEqual([away.status, away.made, away.runs], [1, 2, 'a']);
    assert.deepEqual({ ...updates(), looked: null }, { running: null, main: one, looked: null, failed: one, why: 'the program could not be made' });
    // Only what stopped it is said, and not where the script was.
    assert.doesNotMatch(away.said, /STOPPED in line/);
    assert.deepEqual([look(one).made, look(one).status], [0, 0]);
    assert.equal(updates().failed, one);
    const before = new Date(Date.now() - 61 * 60_000);
    utimesSync(leftOut, before, before);
    const back = look(one);
    assert.deepEqual([back.status, back.made, back.runs], [0, 1, 'b']);
    assert.deepEqual({ ...updates(), looked: null }, { running: one, main: one, looked: null, failed: null, why: null });
    assert.deepEqual([look(one).made, look(one, { how: '' }).made], [0, 0]);

    // Killed while it takes over: the next look goes on with it, although this version is the current one already.
    const cut = look(two, { name: 'c', CUT: 'bedo-live@2.service' });
    assert.deepEqual([cut.runs, updates().running, updates().failed], ['c', one, null]);
    const again = look(two, { name: 'c' });
    assert.deepEqual([again.status, again.calls.slice(0, 2)], [0, ['c: restart bedo-live@1.service', 'c: restart bedo-live@2.service']]);
    assert.equal(updates().running, two);
    // A newer commit in which nothing is new for this server: nobody starts again.
    assert.deepEqual([look(one, { name: 'c' }).calls, updates().running], [[], one]);
    // Something that nobody has thought of says where it stopped.
    const odd = look(two, { ODD: 'yes' });
    assert.deepEqual([odd.status, odd.runs, updates().why], [1, 'c', 'false']);
    assert.equal(odd.said.match(/STOPPED in line \d+: false/g)?.length, 2);
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('the live site on the server: Ctrl-C in a check leaves nothing behind that holds the lock of the installer (D-76)', async () => {
  const run = /^run_keeper\(\) \{[\s\S]*?^\}/m.exec(read('live/bedo-live'))?.[0];
  assert.ok(run);
  const folder = mkdtempSync(path.join(tmpdir(), 'bedo-window-'));
  const lock = path.join(folder, 'lock');
  const program = (name, text) => writeFileSync(path.join(folder, name), `#!/bin/bash\n${text}\n`, { mode: 0o755 });
  try {
    program('systemctl', '[ "$1" != start ] || { echo began; exec sleep 30; }');
    program('journalctl', '[[ $* != *-f* ]] || exec sleep 30');
    for (const [what, wanted] of [['check', /This was only a look, and nothing was changed\./], ['move', /It goes on without this window\. To see how it ended: bedo-live status/]]) {
      const child = spawn('bash', ['-c', `set -Eeuo pipefail
        exec 9> '${lock}'
        flock -n 9
        ${run}
        run_keeper ${what}`], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: `${folder}:${process.env.PATH}` } });
      let said = '';
      const began = new Promise((resolve) => child.stdout.on('data', (data) => { said += data; if (said.includes('began')) resolve(); }));
      const ended = new Promise((resolve) => child.on('close', resolve));
      await began;
      process.kill(-child.pid, 'SIGINT'); // the terminal sends it to all of them
      const code = await Promise.race([ended, sleep(10_000)]);
      if (code === undefined) process.kill(-child.pid, 'SIGKILL'); // whatever is left
      assert.equal(code, 130, what);
      assert.match(said, wanted);
      execFileSync('flock', ['-n', lock, 'true']);
    }
  } finally {
    rmSync(folder, { recursive: true });
  }
});

test('a trial gets every setting its programs ask for, and its units and database are the ones that are made', () => {
  const command = read('api/bedo-api');
  const source = (name) => readFileSync(new URL(`../apps/api/src/trial/${name}`, import.meta.url), 'utf8');
  for (const name of new Set([...`${source('main.ts')}${source('front-main.ts')}`.matchAll(/\bBEDO_\w+/g)].map(([found]) => found))) {
    assert.ok(new RegExp(`\\b${name}[ =]`).test(command), name);
  }
  const units = readdirSync(server('api')).filter((name) => name.startsWith('bedo-trial'));
  assert.deepEqual(units.sort(), ['bedo-trial-front.service', 'bedo-trial-link.service', 'bedo-trial.service', 'bedo-trial.socket']);
  for (const unit of units) assert.ok(command.includes(unit), unit);
  const [, role, database] = /postgresql:\/\/([\w-]+)@%2Frun%2Fbedo-db\/(\w+)'/.exec(command) ?? [];
  assert.ok(database);
  assert.match(command, new RegExp(`^ADMIT='local ${database} ${role} peer'$`, 'm'));
  assert.match(read('api/trial.sql'), new RegExp(`!~ '\\^${database}'`));
});

test('the program of a trial has no network, and what has one has neither the database nor its keys', () => {
  const program = read('api/bedo-trial.service');
  assert.match(program, /^PrivateNetwork=yes$/m);
  assert.match(program, /^RestrictAddressFamilies=AF_UNIX AF_NETLINK$/m);
  assert.match(read('api/bedo-api'), /-p PrivateNetwork=yes -p 'RestrictAddressFamilies=AF_UNIX AF_NETLINK'/);
  for (const name of ['api/bedo-trial-front.service', 'api/bedo-trial-link.service']) {
    const unit = read(name);
    assert.match(unit, /^InaccessiblePaths=\/etc\/bedo-db -\/var\/lib\/bedo-db \/run\/bedo-db \/var\/lib\/bedo-trial$/m, name);
    assert.doesNotMatch(unit, /program\.env|bedo-db$/m, name);
  }
});

test('the README says how the trial is installed and removed', () => {
  const readme = read('README.md');
  assert.match(readme, /^rm -rf \/root\/bedo-api && mkdir -p \/root\/bedo-api && curl -fsSL https:\/\/codeload\.github\.com\/WEBEK-LTD\/bedo-chat\/tar\.gz\/COMMIT \| tar xz -C \/root\/bedo-api --strip-components=1 && bash \/root\/bedo-api\/deploy\/server\/api\/install\.sh$/m);
  const remove = /^```bash remove-api\n([\s\S]*?)^```/m.exec(readme)?.[1] ?? '';
  for (const what of ['bedo-api trial stop', '/opt/bedo-api', '/usr/local/bin/bedo-api', 'userdel bedo-trial']) assert.ok(remove.includes(what), what);
});

test('the shell scripts can be read by bash', () => {
  for (const name of ['install.sh', 'bedo-copy', 'test/run.sh', 'test/live.sh', ...['install.sh', 'build.sh', 'program.sh', 'bedo-api'].map((file) => `api/${file}`),
    ...['install.sh', 'bedo-live', 'common.sh', 'update.sh', 'wait-until-ready', 'pg_dump'].map((file) => `live/${file}`)]) execFileSync('bash', ['-n', server(name)]);
});
