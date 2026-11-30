// Address policy: the gateway may only bind to, and accept peers from, loopback or private ranges.
// Private = RFC1918, CGNAT 100.64/10 (e.g. a WireGuard/Tailscale-style overlay), IPv6 ULA fc00::/7.
// Wildcards (0.0.0.0, ::), link-local and every public address are refused.
import { BlockList, isIP } from 'node:net';

const PRIVATE = new BlockList();
PRIVATE.addSubnet('127.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('10.0.0.0', 8, 'ipv4');
PRIVATE.addSubnet('172.16.0.0', 12, 'ipv4');
PRIVATE.addSubnet('192.168.0.0', 16, 'ipv4');
PRIVATE.addSubnet('100.64.0.0', 10, 'ipv4');
PRIVATE.addAddress('::1', 'ipv6');
PRIVATE.addSubnet('fc00::', 7, 'ipv6');

export function normalizeIp(addr) {
  if (typeof addr !== 'string') return '';
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  return m ? m[1] : addr;
}

export function isPrivateAddress(addr) {
  const ip = normalizeIp(addr);
  const v = isIP(ip);
  if (!v) return false;
  return PRIVATE.check(ip, v === 4 ? 'ipv4' : 'ipv6');
}
