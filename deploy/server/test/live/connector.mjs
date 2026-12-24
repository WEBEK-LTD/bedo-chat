// The server's side of the way from Cloudflare (cloudflare.mjs) in the tests of the live site (D-76), as cloudflared's own:
// it opens the connection, and what comes for the name in its settings goes to the socket of the site's program. Told to
// stop, it says so first, answers what it has, and ends. When the connection is lost it opens it again.
//
//   node connector.mjs <link.yml>
import { readFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { setTimeout } from 'node:timers';

const settings = readFileSync(process.argv[2], 'utf8');
/** Only what bedo-live writes is understood here; the real program has looked at it too (live.sh). */
const [, credentials] = /^credentials-file: (\S+)$/m.exec(settings);
const [, hostname, target] = /^ingress:\n {2}- hostname: (\S+)\n {4}service: unix:(\S+)\n {2}- service: http_status:404\n$/m.exec(settings);
if (!/^protocol: http2$/m.test(settings)) throw new Error('the test knows only http2');
const { TunnelID, TunnelSecret } = JSON.parse(readFileSync(credentials, 'utf8'));
const agent = new http.Agent({ keepAlive: true });

let stopping = false;
let leave = () => process.exit(0);
process.on('SIGTERM', () => {
  if (stopping) return; // systemd and cloudflared.py both say it
  stopping = true;
  leave();
});

function visitor(stream, headers) {
  const { ':method': method, ':path': path, ':authority': host, ...rest } = headers;
  if (host !== hostname) return void stream.respond({ ':status': 404 }, { endStream: true });
  const plain = Object.fromEntries(Object.entries(rest).filter(([name]) => !name.startsWith(':')));
  const request = http.request({ socketPath: target, agent, method, path, headers: { ...plain, host } }, (answer) => {
    const passed = Object.fromEntries(Object.entries(answer.headers).filter(([name]) => !['connection', 'keep-alive', 'transfer-encoding'].includes(name)));
    stream.respond({ ':status': answer.statusCode, ...passed });
    answer.pipe(stream);
  });
  request.on('error', (error) => {
    console.error(`ERR Request failed error="Unable to reach the origin service. The service may be down or it may not be responding to traffic from cloudflared: ${error.message}"`);
    if (stream.headersSent || stream.destroyed) stream.close();
    else stream.respond({ ':status': 502 }, { endStream: true });
  });
  stream.on('error', () => request.destroy());
  stream.pipe(request);
}

let connected = false;
function connect(wait) {
  const socket = net.connect(7844, 'region1.v2.argotunnel.com');
  socket.on('connect', () => {
    const session = http2.performServerHandshake(socket);
    session.on('error', () => undefined);
    session.on('stream', (stream, headers) => {
      if (!headers['cf-cloudflared-proxy-connection-upgrade']) return visitor(stream, headers);
      stream.on('error', () => undefined);
      stream.respond({ ':status': 200 });
      stream.write(`${JSON.stringify({ register: { id: TunnelID, secret: TunnelSecret } })}\n`);
      stream.once('data', () => {
        console.error('INF Registered tunnel connection connIndex=0 location=syd01 protocol=http2');
        if (!connected) process.stdout.write('connected\n');
        connected = true;
        wait = 250;
        stream.resume();
      });
      // Cloudflare sends nobody here any more. What it sent before is still answered.
      stream.on('end', () => {
        if (!stopping) return;
        stream.end();
        session.close(() => process.exit(0));
      });
      leave = () => stream.write('{"unregister":true}\n');
    });
  });
  socket.on('error', (error) => console.error(`ERR Unable to establish connection with Cloudflare edge error="${error.message}"`));
  socket.on('close', () => {
    if (stopping) process.exit(0);
    leave = () => process.exit(0);
    setTimeout(() => connect(Math.min(wait * 2, 5_000)), wait);
  });
}
connect(250);
