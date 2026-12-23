import { describe, expect, it } from 'vitest';
import { CLIENT_IP_HEADER, clientIp } from '../src/serverless.js';

const from = (headers: Record<string, string>) => clientIp(new Request('https://bedochat.test/api/v1/me', { headers }));

describe("the visitor's address (D-36, D-69)", () => {
  it('is the address that connected to Netlify, whatever else the client writes', () => {
    expect(from({ [CLIENT_IP_HEADER]: '203.0.113.7' })).toBe('203.0.113.7');
    expect(from({ [CLIENT_IP_HEADER]: '2001:db8::7' })).toBe('2001:db8::7');
    expect(from({ [CLIENT_IP_HEADER]: '203.0.113.7', 'x-forwarded-for': '192.0.2.1', 'x-real-ip': '192.0.2.1' })).toBe('203.0.113.7');
    // A client that connects itself cannot name another address with Cloudflare's header.
    expect(from({ [CLIENT_IP_HEADER]: '203.0.113.7', 'cf-connecting-ip': '192.0.2.1' })).toBe('203.0.113.7');
    expect(from({ 'cf-connecting-ip': '192.0.2.1' })).toBe('0.0.0.0');
    expect(from({ [CLIENT_IP_HEADER]: 'not-an-ip', 'cf-connecting-ip': '192.0.2.1' })).toBe('0.0.0.0');
  });

  it("is the visitor Cloudflare names when the connection comes from Cloudflare's proxy", () => {
    for (const edge of ['172.68.86.108', '162.158.2.22', '104.22.127.17', '172.69.186.230', '104.16.0.0', '104.27.255.255', '2a06:98c0::1', '2606:4700:10::ac42:1', '::ffff:172.68.86.108']) {
      expect(from({ [CLIENT_IP_HEADER]: edge, 'cf-connecting-ip': '203.0.113.7' }), edge).toBe('203.0.113.7');
      expect(from({ [CLIENT_IP_HEADER]: edge, 'cf-connecting-ip': '2001:db8::7' }), edge).toBe('2001:db8::7');
      // Without a usable name, Cloudflare's own address is all there is.
      expect(from({ [CLIENT_IP_HEADER]: edge }), edge).toBe(edge);
      expect(from({ [CLIENT_IP_HEADER]: edge, 'cf-connecting-ip': 'someone' }), edge).toBe(edge);
    }
    // Next to Cloudflare's networks, not in them.
    for (const neighbour of ['172.72.0.1', '104.28.0.1', '104.15.255.255', '162.160.0.1', '2606:4701::1']) {
      expect(from({ [CLIENT_IP_HEADER]: neighbour, 'cf-connecting-ip': '192.0.2.1' }), neighbour).toBe(neighbour);
    }
  });
});
