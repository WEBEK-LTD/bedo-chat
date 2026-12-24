// Plays cloudflared for the tests of the trial (D-73). The installer fetches the real one and checks it, but the tests
// never start it: that would put them on the internet. This one says what cloudflared says, and leads
// https://words-of-the-test.trycloudflare.com, a name that only the test's server knows, to the address it is given.
//
//   node tunnel.mjs tunnel --no-autoupdate --config <file> --url http://127.0.0.1:<port>
//
// Next to it are its certificate and, when a test wants that it fails, a file named "fail".
import { existsSync, readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';

const beside = (name) => fileURLToPath(new URL(name, import.meta.url));
const log = (level, text) => console.error(`${new Date().toISOString().slice(0, 19)}Z ${level} ${text}`);
const options = process.argv.slice(2);
const value = (name) => options[options.indexOf(name) + 1];

if (options[0] !== 'tunnel' || !options.includes('--no-autoupdate') || !readFileSync(value('--config'), 'utf8')) process.exit(64);
log('INF', 'Requesting new quick Tunnel on trycloudflare.com...');
if (existsSync(beside('fail'))) {
  log('ERR', 'failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": dial tcp: lookup api.trycloudflare.com: no such host');
  process.exit(1);
}
const target = new URL(value('--url'));
const onward = (request) => ({
  host: target.hostname,
  port: target.port,
  method: request.method,
  path: request.url,
  headers: { ...request.headers, 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '198.51.100.7', 'x-forwarded-proto': 'https' },
});
const server = https.createServer({ cert: readFileSync(beside('tunnel.crt')), key: readFileSync(beside('tunnel.key')) }, (request, response) => {
  const passed = http.request(onward(request), (answer) => {
    response.writeHead(answer.statusCode, answer.headers);
    answer.pipe(response);
  });
  passed.on('error', () => response.writeHead(502).end());
  request.pipe(passed);
});
server.on('upgrade', (request, visitor) => {
  const passed = http.request(onward(request));
  passed.on('upgrade', (answer, connection, first) => {
    visitor.write(`HTTP/1.1 101 Switching Protocols\r\n${Object.entries(answer.headers).map(([name, text]) => `${name}: ${text}`).join('\r\n')}\r\n\r\n`);
    visitor.write(first);
    visitor.pipe(connection).pipe(visitor);
    for (const [one, other] of [[visitor, connection], [connection, visitor]]) one.on('error', () => other.destroy()).on('close', () => other.destroy());
  });
  passed.on('response', () => visitor.destroy());
  passed.on('error', () => visitor.destroy());
  passed.end();
});
server.listen(Number(process.env.BEDO_TEST_TUNNEL_PORT ?? 443), () => {
  const line = '+--------------------------------------------------------------------------------------------+';
  log('INF', line);
  log('INF', '|  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |');
  log('INF', '|  https://words-of-the-test.trycloudflare.com                                               |');
  log('INF', line);
  setTimeout(() => log('INF', 'Registered tunnel connection connIndex=0 connection=00000000-0000-0000-0000-000000000000 event=0 ip=198.51.100.1 location=fra01 protocol=quic'), 500);
});
process.on('SIGTERM', () => process.exit(0));
