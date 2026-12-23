import { BlockList, isIP, isIPv6 } from 'node:net';

/** Where Cloudflare names the visitor it passes a request on for. */
export const CLOUDFLARE_VISITOR_HEADER = 'cf-connecting-ip';

/** The addresses Cloudflare connects from: https://www.cloudflare.com/ips (unchanged since 2021). */
const CLOUDFLARE_NETWORKS = [
  '173.245.48.0/20',
  '103.21.244.0/22',
  '103.22.200.0/22',
  '103.31.4.0/22',
  '141.101.64.0/18',
  '108.162.192.0/18',
  '190.93.240.0/20',
  '188.114.96.0/20',
  '197.234.240.0/22',
  '198.41.128.0/17',
  '162.158.0.0/15',
  '104.16.0.0/13',
  '104.24.0.0/14',
  '172.64.0.0/13',
  '131.0.72.0/22',
  '2400:cb00::/32',
  '2606:4700::/32',
  '2803:f800::/32',
  '2405:b500::/32',
  '2405:8100::/32',
  '2a06:98c0::/29',
  '2c0f:f248::/32',
];

const networks = new BlockList();
for (const network of CLOUDFLARE_NETWORKS) {
  const [address, prefix] = network.split('/') as [string, string];
  networks.addSubnet(address, Number(prefix), isIPv6(address) ? 'ipv6' : 'ipv4');
}

/**
 * The visitor behind a request that reached Netlify from Cloudflare's proxy (D-69), or null. The domain's DNS records
 * are at Cloudflare, and while its proxy is on for them every visitor arrives from one of Cloudflare's addresses: all
 * of them would share the per-address limits, and the security history would name Cloudflare. The header is believed
 * only on a connection from Cloudflare itself; anyone else can write what they like in it.
 */
export function visitorBehindCloudflare(connection: string, headers: Headers): string | null {
  const visitor = headers.get(CLOUDFLARE_VISITOR_HEADER)?.trim();
  if (!visitor || !isIP(visitor) || !networks.check(connection, isIPv6(connection) ? 'ipv6' : 'ipv4')) {
    return null;
  }
  return visitor;
}
