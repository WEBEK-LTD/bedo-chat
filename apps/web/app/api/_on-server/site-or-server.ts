import { type ApiRequestOptions, handleApiRequest } from '@bedo/api/serverless';
import { again, bodyOf, HANDED_BACK_HEADER, passOn, tooLarge } from '../../../front.mjs';

/** After an answer of the open server, requests go straight to it for this long. */
const SERVER_MS = 60_000;

let serverUntil = 0;

/**
 * D-76: the site's /api route in a build that knows the owner's server (BEDO_API_ORIGIN). The site's own API answers, as
 * without a server, as long as its database lets it. A request that finds the database closed, because the site moves or
 * has moved, was not carried out, and goes to the server; and as long as that is the open one, the next requests go there
 * at once. On the way back the server says that it is closed, and the site's own API answers again.
 */
export async function answerHereOrThere(request: Request, options: ApiRequestOptions): Promise<Response> {
  const toServer = async (asked: Request) => {
    const body = await bodyOf(asked);
    if (body === null) return { state: 'open' as const, response: tooLarge(), body: undefined };
    const told = await passOn(asked, body, {
      origin: process.env.BEDO_API_ORIGIN!, // written into the build (next.config.ts)
      secret: process.env.ACCESS_TOKEN_SECRET,
      address: asked.headers.get('x-nf-client-connection-ip'),
    });
    serverUntil = told.state === 'open' ? Date.now() + SERVER_MS : 0;
    return { ...told, body };
  };

  // The edge has asked the server already. Its answer may be lost, and nothing is sent there twice.
  if (request.headers.has(HANDED_BACK_HEADER)) return handleApiRequest(request, options);
  if (Date.now() < serverUntil) {
    const { state, response, body } = await toServer(request);
    if (state === 'open' || state === 'moving') return response;
    return handleApiRequest(again(request, body), options);
  }
  return handleApiRequest(request, { ...options, moved: async (same) => (await toServer(same)).response });
}
