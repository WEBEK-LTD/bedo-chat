// Plays Cloudflare for the tests of the live site (D-76): its dashboard, where the owner allows the server to make a way;
// its records of names; and its edge, which leads a visitor of such a name to the server through the connection that the
// server's cloudflared opened to port 7844. The server's side of it is cloudflared.py and connector.mjs.
//
// On that connection the roles are turned around, as at the real one: the edge asks, with HTTP/2, and the server answers.
// The first request is not for a visitor. It stays open, and the server says on it which way it serves, and when it is
// about to stop: from then on it gets no new visitors, and has time for those that it is still answering.
//
// Files: it reads authorized (the owner pressed Authorize), not-authorized, other-entry (the name has another record),
// name-takes (seconds until a new name is known everywhere), no-tunnels (nobody gets through to port 7844; those that are
// open are cut), robots (it takes the website for a robot once in so many requests). It writes connections.log.
import { randomBytes, randomUUID } from 'node:crypto';
import http2 from 'node:http2';
import net from 'node:net';
import { setInterval } from 'node:timers';

const ACCOUNT = randomBytes(16).toString('hex');
/** What Cloudflare adds to what the server answers. */
const MARKS = () => ({ server: 'cloudflare', 'cf-ray': `${randomBytes(8).toString('hex')}-SYD`, 'cf-cache-status': 'DYNAMIC', 'alt-svc': 'h3=":443"; ma=86400' });

export function cloudflare({ there, read, note }) {
  const certificates = new Set();
  /** id -> { name, secret, connectors } */
  const tunnels = new Map();
  /** name -> { tunnel, from } */
  const records = new Map();
  let turn = 0;
  let visits = 0;

  const answers = async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    const say = (status, said) => response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(said));
    if (request.url === '/login') {
      if (there('not-authorized')) return say(403, { error: 'the owner said no' });
      if (!there('authorized')) return say(202, {});
      const certificate = randomBytes(24).toString('hex');
      certificates.add(certificate);
      return say(200, { certificate });
    }
    if (!certificates.has(body.certificate)) return say(403, { error: 'Authentication error (code: 10000)' });
    if (request.url === '/tunnels') {
      const [id, secret] = [randomUUID(), randomBytes(32).toString('base64')];
      tunnels.set(id, { name: body.name, secret, connectors: new Set() });
      return say(200, { AccountTag: ACCOUNT, TunnelSecret: secret, TunnelID: id, Endpoint: '' });
    }
    if (request.url === '/records') {
      const tunnel = [...tunnels].find(([, { name }]) => name === body.tunnel)?.[0];
      if (!tunnel) return say(404, { error: `there is no tunnel ${body.tunnel}` });
      if ((records.has(body.hostname) || there('other-entry')) && !body.overwrite) {
        return say(409, { error: 'An A, AAAA, or CNAME record with that host already exists. (code: 1003)' });
      }
      records.set(body.hostname, { tunnel, from: Date.now() + Number(read('name-takes') ?? 0) * 1000 });
      return say(200, { id: tunnel });
    }
    return say(404, {});
  };

  /** A visitor of a name that leads to the server. */
  const visit = (name, request, response) => {
    const refuse = (status, code) => {
      request.resume();
      response.writeHead(status, { 'content-type': 'text/plain', ...MARKS() }).end(`error code: ${code}`);
    };
    visits += 1;
    if (there('robots') && visits % Number(read('robots')) === 0) {
      request.resume();
      return response.writeHead(403, { 'content-type': 'text/html; charset=UTF-8', ...MARKS(), 'cf-mitigated': 'challenge' }).end('<!DOCTYPE html><title>Just a moment...</title>');
    }
    const record = records.get(name);
    if (!record || Date.now() < record.from) return refuse(530, 1016);
    const open = [...tunnels.get(record.tunnel).connectors].filter(({ leaving, session }) => !leaving && !session.closed && !session.destroyed);
    if (open.length === 0) return refuse(530, 1033);
    turn += 1;
    const { session, seen } = open[turn % open.length];
    seen.requests += 1;
    const headers = Object.fromEntries(Object.entries(request.headers).filter(([header]) => !header.startsWith(':') && !['connection', 'host', 'transfer-encoding', 'keep-alive', 'upgrade'].includes(header)));
    const stream = session.request({
      ...headers,
      ':method': request.method,
      ':path': request.url,
      ':scheme': 'https',
      ':authority': name,
      'cf-connecting-ip': '198.51.100.7',
      'cf-ray': '1-SYD',
      'cf-visitor': '{"scheme":"https"}',
      'cdn-loop': 'cloudflare; loops=1',
      'x-forwarded-for': '198.51.100.7',
      'x-forwarded-proto': 'https',
    });
    request.pipe(stream);
    stream.on('response', ({ ':status': status, ...answered }) => {
      response.writeHead(status, { ...Object.fromEntries(Object.entries(answered).filter(([header]) => !header.startsWith(':'))), ...MARKS(), 'set-cookie': [answered['set-cookie'] ?? [], '__cf_bm=1; Path=/; HttpOnly; Secure'].flat() });
      stream.pipe(response);
    });
    // The server is gone with the question: nobody knows whether it was carried out.
    const lost = () => {
      if (response.headersSent) return response.destroy();
      note('connections.log', `lost ${request.method} ${request.url}`);
      refuse(502, 502);
    };
    stream.on('error', lost);
    stream.on('close', () => void (response.headersSent || lost()));
  };

  const sockets = new Set();
  const tunnelsPort = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    const session = http2.connect('http://server', { createConnection: () => socket });
    session.on('error', () => undefined);
    const control = session.request({ ':method': 'POST', ':path': '/', 'cf-cloudflared-proxy-connection-upgrade': 'control-stream' }, { endStream: false });
    control.on('error', () => undefined);
    let tunnel;
    let connector;
    let text = '';
    control.on('data', (chunk) => {
      text += chunk;
      for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n')) {
        const said = JSON.parse(text.slice(0, end));
        text = text.slice(end + 1);
        if (said.register) {
          tunnel = tunnels.get(said.register.id);
          if (!tunnel || tunnel.secret !== said.register.secret) return session.destroy();
          connector = { session, leaving: false, seen: { requests: 0 } };
          tunnel.connectors.add(connector);
          note('connections.log', `open ${tunnel.name}`);
        }
        if (said.register) control.write('{"done":true}\n');
        if (said.unregister && connector && !connector.leaving) {
          connector.leaving = true;
          note('connections.log', `leaving ${tunnel.name} after ${connector.seen.requests}`);
          control.end('{"done":true}\n');
        }
      }
    });
    session.on('close', () => {
      if (!connector) return;
      tunnel.connectors.delete(connector);
      note('connections.log', `${connector.leaving ? 'closed' : 'CUT'} ${tunnel.name}`);
    });
  });
  let listening = false;

  return {
    names: (name) => name === 'cloudflare.example.test' || name.startsWith('api.') && name.endsWith('.site.example.test'),
    answer: (name, request, response) => (name === 'cloudflare.example.test' ? answers(request, response) : visit(name, request, response)),
    listen(port) {
      setInterval(() => {
        const wanted = !there('no-tunnels');
        if (wanted === listening) return;
        listening = wanted;
        if (wanted) tunnelsPort.listen(port);
        else {
          tunnelsPort.close();
          for (const socket of sockets) socket.destroy();
        }
      }, 100).unref();
    },
  };
}
