import { BlockList, isIP } from 'node:net';
import { networkInterfaces } from 'node:os';

/** The addresses Tailscale gives to machines. https://tailscale.com/kb/1015/100.x-addresses */
const ranges = new BlockList();
ranges.addSubnet('100.64.0.0', 10, 'ipv4');
ranges.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');

export function inTailnet(address: string | undefined): boolean {
  // A listener for both kinds tells an IPv4 address in the form of an IPv6 one.
  const plain = address?.replace(/^::ffff:/i, '') ?? '';
  const family = isIP(plain);
  return family !== 0 && ranges.check(plain, family === 6 ? 'ipv6' : 'ipv4');
}

/** The network interfaces Tailscale makes, on macOS and on Linux. */
const tailscaleInterface = /^(?:utun\d+|tailscale\d*)$/;

/**
 * This machine's own address in the tailnet; null when there is none. The range alone does not prove
 * it: some internet providers give such addresses to their customers, so the interface has to fit too.
 */
export function findTailnetAddress(interfaces = networkInterfaces()): string | null {
  for (const [name, addresses] of Object.entries(interfaces)) {
    if (!tailscaleInterface.test(name)) continue;
    const own = addresses?.find(({ address, family }) => family === 'IPv4' && inTailnet(address));
    if (own) return own.address;
  }
  return null;
}
