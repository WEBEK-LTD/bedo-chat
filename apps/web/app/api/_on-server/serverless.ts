import { passOn } from '../../../front.mjs';

/**
 * D-74: takes the place of @bedo/api/serverless in a build with BEDO_API_ORIGIN (next.config.ts). The API itself is not
 * in such a build, so this site has no way to a database of its own: what comes here is passed on to the server.
 */
export function handleApiRequest(request: Request): Promise<Response> {
  return passOn(request, {
    origin: process.env.BEDO_API_ORIGIN!, // written into the build (next.config.ts)
    secret: process.env.ACCESS_TOKEN_SECRET,
    address: request.headers.get('x-nf-client-connection-ip'),
  });
}
