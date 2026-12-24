import { handleApiRequest } from '@bedo/api/serverless';
import { after } from 'next/server';
import { answerHereOrThere } from '../_on-server/site-or-server';

/**
 * D-36: the Bedo Family API, served by this website at /api/* (https://bedochat.com/api/...). Every request is
 * answered by the API application in this same server function; there is no separate API host. Work the API
 * continues after the response (one-time codes, push, realtime signals, housekeeping) is kept alive with
 * after(), which Netlify backs with waitUntil. D-76: in a build that knows the owner's server, that one answers once the
 * site has moved there.
 */
export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const answer = process.env.BEDO_API_ORIGIN ? answerHereOrThere : handleApiRequest;

function handle(request: Request): Promise<Response> {
  return answer(request, { after: (work) => after(work) });
}

export { handle as DELETE, handle as GET, handle as HEAD, handle as OPTIONS, handle as PATCH, handle as POST, handle as PUT };
