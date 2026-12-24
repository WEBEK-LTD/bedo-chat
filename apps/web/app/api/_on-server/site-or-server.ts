import { type ApiRequestOptions, handleApiRequest } from '@bedo/api/serverless';
import { again, bodyOf, HANDED_BACK_HEADER, passOn, SERVER_PATH, tooLarge } from '../../../front.mjs';

/** Where Netlify says which address a visitor comes from. */
const VISITOR_ADDRESS = 'x-nf-client-connection-ip';
/** After an answer of the open server, requests go straight to it for this long. */
const SERVER_MS = 60_000;

let serverUntil = 0;

/** The server was asked already, or cannot be. */
const nobody = () => Promise.resolve(null);

/**
 * D-76: the site's /api route in a build that knows the owner's server (BEDO_API_ORIGIN). The site's own API answers, as
 * without a server, as long as its database lets it. A request that finds the database closed, because the site moves or
 * has moved, was not carried out, and goes to the server; and as long as that is the open one, the next requests go there
 * at once. On the way back the server says that it is closed, and the site's own API answers again. It also does so when
 * the server is lost in the middle of a move: then its database is opened again after a time (apps/api/src/serverless.ts).
 */
export async function answerHereOrThere(request: Request, options: ApiRequestOptions): Promise<Response> {
  const way = {
    origin: process.env.BEDO_API_ORIGIN!, // written into the build (next.config.ts)
    secret: process.env.ACCESS_TOKEN_SECRET,
  };
  if (new URL(request.url).pathname === SERVER_PATH) return whoAnswers(request, way);

  /** The server's answer when it takes the request, and what it says about itself. */
  const toServer = async (asked: Request) => {
    const body = await bodyOf(asked);
    if (body === null) return { response: tooLarge(), body: undefined };
    const { state, response } = await passOn(asked, body, { ...way, address: asked.headers.get(VISITOR_ADDRESS) });
    serverUntil = state === 'open' ? Date.now() + SERVER_MS : 0;
    return { response: state === 'open' || state === 'moving' ? response : null, body };
  };

  // The edge has asked the server already. Its answer may be lost, and nothing is sent there twice.
  if (request.headers.has(HANDED_BACK_HEADER)) return handleApiRequest(request, { ...options, moved: nobody });
  if (Date.now() < serverUntil) {
    const { response, body } = await toServer(request);
    return response ?? handleApiRequest(again(request, body), { ...options, moved: nobody });
  }
  return handleApiRequest(request, { ...options, moved: async (same) => (await toServer(same)).response });
}

/**
 * What the server asks before it moves the site and after it, because only the site can try the way from here to there:
 * whether the site's own database is open for it, and what the server says about itself, or why it was not reached. The
 * site's build asks too, whether the server has the version that it needs (scripts/wait-for-server.mjs): with
 * `?unless=open` nobody looks for a server that the site does not work with, and that perhaps is not there yet.
 */
async function whoAnswers(request: Request, way: { origin: string; secret: string | undefined }): Promise<Response> {
  const began = Date.now();
  const address = request.headers.get(VISITOR_ADDRESS);
  const headers = new Headers();
  for (const [name, value] of [['host', request.headers.get('host')], [VISITOR_ADDRESS, address]] as const) if (value) headers.set(name, value);
  const question = (path: string) => new Request(new URL(path, request.url), { headers });
  const say = (answer: { site: string; server: string | null; why?: string; updates?: unknown }) =>
    Response.json({ ...answer, milliseconds: Date.now() - began }, { headers: { 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' } });
  let closed = false;
  const own = await handleApiRequest(question('/api/health/ready'), {
    moved: (_question, why) => {
      closed = why === 'closed';
      return Promise.resolve(new Response(null, { status: 503 }));
    },
  });
  await own.body?.cancel();
  // away: it was not reached. Then nobody knows here whether it is open, and the server does not go on because of it.
  const site = closed ? 'closed' : own.status === 200 ? 'open' : 'away';
  if (site === 'open' && new URL(request.url).searchParams.get('unless') === 'open') return say({ site, server: null });
  const { state: server, response, why, updates } = await passOn(question('/api/health/live'), undefined, { ...way, address });
  await response.body?.cancel();
  return say({ site, server, why, updates: updates && JSON.parse(updates) });
}
