import { BlockList, isIP } from 'node:net';

const PRIVATE_IPV4: [string, number][] = [
  ['0.0.0.0', 8], // This machine
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // Between a provider and its customers, also used by some clouds and VPNs
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // Where clouds give a server its credentials
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];
const PRIVATE_IPV6: [string, number][] = [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7],
  ['fe80::', 10],
  ['ff00::', 8],
];

const blocked = new BlockList();
for (const [network, prefix] of PRIVATE_IPV4) blocked.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of PRIVATE_IPV6) blocked.addSubnet(network, prefix, 'ipv6');

/** Whether an IP address is not on the public internet. Also true if it isn't an address at all */
export const isPrivateAddress = (address: string | undefined): boolean => {
  // An IPv4 address can be written as an IPv6 one
  const plain = (address ?? '').replace(/^::ffff:(?=\d+\.)/i, '');
  const version = isIP(plain);
  return version === 0 || blocked.check(plain, version === 6 ? 'ipv6' : 'ipv4');
};
