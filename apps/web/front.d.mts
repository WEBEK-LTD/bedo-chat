export type ServerState = 'open' | 'moving' | 'closed' | 'away';
type Body = Uint8Array<ArrayBuffer> | undefined;

export const HANDED_BACK_HEADER: string;
export const SERVER_PATH: string;
export function tooLarge(): Response;
export function bodyOf(request: Request): Promise<Body | null>;
export function passOn(
  request: Pick<Request, 'method' | 'url' | 'headers'>,
  body: Body,
  options: { origin: string; secret: string | undefined; address: string | null | undefined },
): Promise<{ state: ServerState; response: Response; why?: string; updates?: string }>;
export function again(request: Request, body: Body, more?: Record<string, string>): Request;
export function atEdge(
  request: Request,
  context: { ip?: string; next: (request: Request) => Promise<Response> },
  options: { origin: string; secret: string | undefined },
): Promise<Response | undefined>;
export function apiOrigin(value: string): string;
