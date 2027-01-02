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
  ['::', 96], // This machine, and an old way to write an IPv4 address
  ['64:ff9b:1::', 48], // For translating to IPv4 inside a network, so there is no telling where it goes
  ['2001::', 32], // Teredo, which hides an IPv4 address in it
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10], // What fc00:: replaced
  ['ff00::', 8],
];
// These have an IPv4 address in them, and a router on the way sends the request there. The last number is
// where it starts, in groups of four digits
const TRANSLATED: [string, number, number][] = [
  ['64:ff9b::', 96, 6], // NAT64, which networks with only IPv6 use to reach the rest
  ['::ffff:0:0:0', 96, 6],
  ['2002::', 16, 1], // 6to4
];

const blocked = new BlockList();
for (const [network, prefix] of PRIVATE_IPV4) blocked.addSubnet(network, prefix, 'ipv4');
for (const [network, prefix] of PRIVATE_IPV6) blocked.addSubnet(network, prefix, 'ipv6');

const translators = TRANSLATED.map(([network, prefix, start]) => {
  const list = new BlockList();
  list.addSubnet(network, prefix, 'ipv6');
  return { list, start };
});

/** All eight groups of an IPv6 address, as numbers */
const readGroups = (address: string): number[] => {
  // This writes every address in the same way, without an IPv4 one at the end
  const { hostname } = new URL(`http://[${address}]`);
  const [start, end] = hostname
    .slice(1, -1)
    .split('::')
    .map((part) => part.split(':').filter(Boolean));
  const groups = end
    ? [...start, ...Array(8 - start.length - end.length).fill('0'), ...end]
    : start;
  return groups.map((group) => parseInt(group, 16));
};

/** The IPv4 address that an IPv6 one leads to, if a router translates it */
const findTranslated = (address: string): string | undefined => {
  const translator = translators.find(({ list }) => list.check(address, 'ipv6'));
  if (!translator) return undefined;
  const [high, low] = readGroups(address).slice(translator.start);
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
};

/** Whether an IP address is not on the public internet. Also true if it isn't an address at all */
export const isPrivateAddress = (address: string | undefined): boolean => {
  // An IPv4 address can be written as an IPv6 one
  const plain = (address ?? '').replace(/^::ffff:(?=\d+\.)/i, '');
  const version = isIP(plain);
  if (version !== 6) return version === 0 || blocked.check(plain, 'ipv4');
  const translated = findTranslated(plain);
  return (
    blocked.check(plain, 'ipv6') || (translated !== undefined && blocked.check(translated, 'ipv4'))
  );
};
