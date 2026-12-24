// Plays the site for the tests of the copies (D-72): the four routes that bedo-copy calls, answered as the real API does,
// and the store of the photos and files, which has an address of its own (files.example.test). Every request is checked
// with the site's own rules (packages/contracts).
//
//   node site.mjs <folder>
//
// The folder has the certificate and one folder for every test, named like the first part of the address it is called by.
// A test talks to it with files in there. It writes: code (the code that is open now), wanted (a copy is asked for), away
// (the site is down), mended (every file is as it should be). It reads: token, calls.log, files.log, reports.log,
// pages.log and problems.log.
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import path from 'node:path';
import {
  COPY_SERVER_HEADER,
  copyServerConnectBodySchema,
  copyServerFilesBodySchema,
  copyServerReportBodySchema,
} from '../../../packages/contracts/dist/index.js';

const root = process.argv[2];

/** What a file is made of: its last name, as often as the number that it begins with. The old database says the same. */
const content = (name) => {
  const last = name.split('/').at(-1);
  return Buffer.from(`${last}\n`.repeat(Number.parseInt(last, 10)));
};

const server = createServer({ cert: readFileSync(path.join(root, 'site.crt')), key: readFileSync(path.join(root, 'site.key')) }, async (request, response) => {
  const file = /^\/(\w+)\/[\w-]+\/([^?]+)\?token=signed$/.exec(request.headers.host === 'files.example.test' ? request.url : '');
  const test = path.join(root, file?.[1] ?? String(request.headers.host).split('.')[0]);
  mkdirSync(test, { recursive: true });
  const there = (name) => existsSync(path.join(test, name));
  const read = (name) => (there(name) ? readFileSync(path.join(test, name), 'utf8').trim() : null);
  const note = (name, text) => appendFileSync(path.join(test, name), `${text}\n`);
  const answer = (status, body) => response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(body));
  const refuse = (status, code) => answer(status, { error: { code, message: 'No.', requestId: 'req-1' } });
  const understand = (schema, body) => {
    const read = schema.safeParse(body);
    if (!read.success) note('problems.log', `${request.url}: ${JSON.stringify(body)}: ${read.error.message.replace(/\s+/g, ' ')}`);
    return read.data;
  };

  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  if (there('away')) return void response.writeHead(502, { 'content-type': 'text/html' }).end('<html><body>Bad gateway</body></html>');

  if (file) {
    const name = decodeURIComponent(file[2]);
    const right = content(name);
    const first = !(read('files.log') ?? '').split('\n').includes(name);
    note('files.log', name);
    const head = { 'content-type': 'image/jpeg', 'content-length': right.length };
    if (!there('mended')) {
      if (name.startsWith('wrong/')) return void response.writeHead(200, head).end(Buffer.alloc(right.length, 'x'));
      if (name.startsWith('cut/')) return void response.writeHead(200, head).write(right.subarray(0, right.length / 2), () => response.destroy());
      if (name.startsWith('refused/')) return void answer(400, { statusCode: '400', error: 'InvalidJWT', message: 'jwt expired' });
      if (name.startsWith('slow/')) return void response.writeHead(200, head).write(right.subarray(0, right.length / 2)); // the rest never comes
    }
    if (name.startsWith('busy/') && first) return void response.writeHead(503).end();
    return void response.writeHead(200, head).end(right);
  }

  // A page of the site, for the trial (D-73), which shows the site's pages as its own.
  if (request.method === 'GET' && request.url === '/') {
    note('pages.log', JSON.stringify(request.headers));
    return void response.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'live=1' }).end('<html>The page of the site</html>');
  }

  const route = /^\/api\/v1\/internal\/copies\/(\w+)$/.exec(request.url)?.[1];
  if (request.method !== 'POST' || !route) return void response.writeHead(404, { 'content-type': 'text/html' }).end('<html>Not found</html>');
  note('calls.log', route);
  if (request.headers['content-type'] !== 'application/json') note('problems.log', `${request.url}: ${request.headers['content-type']}`);
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));

  if (route === 'connect') {
    const wish = understand(copyServerConnectBodySchema, body);
    if (!wish) return refuse(400, 'VALIDATION_FAILED');
    if (read('code') === null || wish.code !== read('code')) return refuse(404, 'NOT_FOUND');
    const token = randomBytes(32).toString('base64url');
    rmSync(path.join(test, 'code'));
    writeFileSync(path.join(test, 'token'), token);
    writeFileSync(path.join(test, 'name'), wish.server);
    return answer(200, { token });
  }
  if (read('token') === null || request.headers[COPY_SERVER_HEADER] !== read('token')) return refuse(404, 'NOT_FOUND');
  if (route === 'next') return answer(200, { wanted: there('wanted') });
  if (route === 'report') {
    const report = understand(copyServerReportBodySchema, body);
    if (!report) return refuse(400, 'VALIDATION_FAILED');
    note('reports.log', JSON.stringify(report));
    // The copy that begins is the one that was asked for; so is one of which only the end is heard, if it ended after that.
    if (there('wanted') && (report.state === 'running' || new Date(report.finishedAt).getTime() + 1000 > statSync(path.join(test, 'wanted')).mtimeMs)) rmSync(path.join(test, 'wanted'));
    return answer(200, { ok: true });
  }
  if (route === 'files') {
    const asked = understand(copyServerFilesBodySchema, body);
    if (!asked) return refuse(400, 'VALIDATION_FAILED');
    return answer(200, {
      links: asked.files.map(({ bucket, name }) =>
        name.startsWith('gone/') ? null : `https://files.example.test/${path.basename(test)}/${bucket}/${name.split('/').map(encodeURIComponent).join('/')}?token=signed`,
      ),
    });
  }
  return refuse(404, 'NOT_FOUND');
});
server.listen(443, () => console.log('The site answers.'));
