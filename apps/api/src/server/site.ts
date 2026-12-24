import http from 'node:http';
import https from 'node:https';

const LIMIT_MS = 20_000;

export interface SiteAnswer {
  status: number;
  body: string;
}

export interface SiteQuestion {
  path: string;
  headers?: Record<string, string>;
  /** Sent as JSON; without one the site is only asked. */
  body?: unknown;
}

/**
 * Asks the site as anybody does: by its name, and then straight at its address, for a server that takes the name for one
 * of its own websites (BEDO_SITE_ADDRESS). Null: no answer of the site itself.
 */
export async function askSite(site: URL, address: string | undefined, { path, headers = {}, body }: SiteQuestion): Promise<SiteAnswer | null> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  const all = { host: site.host, 'user-agent': 'bedo-live', ...(text === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)) }), ...headers };
  for (const place of address ? [undefined, address] : [undefined]) {
    const answer = await new Promise<SiteAnswer | null>((resolve) => {
      const request = (site.protocol === 'https:' ? https : http).request(
        { method: text === undefined ? 'GET' : 'POST', host: place ?? site.hostname, port: site.port || undefined, servername: site.hostname, path, headers: all },
        (response) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }));
          response.on('error', () => resolve(null));
        },
      );
      const limit = setTimeout(() => request.destroy(new Error('too long')), LIMIT_MS);
      request.on('close', () => clearTimeout(limit));
      request.on('error', () => resolve(null));
      request.end(text);
    });
    if (answer && (answer.status === 200 || answer.body.startsWith('{'))) return answer;
  }
  return null;
}
