'use strict';
const dns = require('dns').promises;
const net = require('net');

// IANA IPv4/IPv6 Special-Purpose Address Registries (RFC 6890/8190).
// Outbound downloads are deliberately limited to globally routable unicast.
const IPV4_NON_PUBLIC = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24],
  ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4], ['255.255.255.255', 32],
].map(([address, prefix]) => [ipv4ToBigInt(address), prefix]);

const IPV6_NON_PUBLIC = [
  ['::', 96],                   // IPv4-compatible (deprecated; includes unspecified/loopback)
  ['::ffff:0:0', 96],          // IPv4-mapped; reject the representation entirely
  ['::ffff:0:0:0', 96],        // IPv4-translatable
  ['64:ff9b::', 96],           // well-known NAT64 translation prefix
  ['64:ff9b:1::', 48],         // local-use NAT64 prefix
  ['100::', 64],               // discard-only
  ['2001::', 23],              // IETF protocol assignments, including ORCHID/Teredo
  ['2001:db8::', 32],          // documentation
  ['2002::', 16],              // 6to4 (encodes IPv4 destinations)
  ['3fff::', 20],              // documentation
  ['fc00::', 7],               // unique-local
  ['fe80::', 10],              // link-local
  ['ff00::', 8],               // multicast
].map(([address, prefix]) => [ipv6ToBigInt(address), prefix]);

function ipv4ToBigInt(address) {
  if (net.isIP(address) !== 4) throw new Error('Adresse IPv4 invalide');
  return address.split('.').reduce((value, part) => (value << 8n) | BigInt(Number(part)), 0n);
}
function ipv6ToBigInt(address) {
  let source = String(address).toLowerCase();
  if (source.includes('%')) throw new Error('Identifiant de zone IPv6 refusé');
  if (source.includes('.')) {
    const split = source.lastIndexOf(':');
    if (split < 0) throw new Error('Adresse IPv6 invalide');
    const v4 = ipv4ToBigInt(source.slice(split + 1));
    source = `${source.slice(0, split)}:${((v4 >> 16n) & 0xffffn).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  if ((source.match(/::/g) || []).length > 1) throw new Error('Adresse IPv6 invalide');
  const [leftText, rightText = ''] = source.split('::');
  const left = leftText ? leftText.split(':') : [];
  const right = rightText ? rightText.split(':') : [];
  if (left.concat(right).some(part => !/^[0-9a-f]{1,4}$/.test(part))) throw new Error('Adresse IPv6 invalide');
  const missing = 8 - left.length - right.length;
  if ((source.includes('::') && missing < 1) || (!source.includes('::') && missing !== 0)) throw new Error('Adresse IPv6 invalide');
  const groups = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) throw new Error('Adresse IPv6 invalide');
  return groups.reduce((value, part) => (value << 16n) | BigInt(parseInt(part, 16)), 0n);
}
function inCidr(value, base, prefix, bits) {
  const shift = BigInt(bits - prefix);
  return (value >> shift) === (base >> shift);
}
function isNonPublicV4(address) {
  let value;
  try { value = ipv4ToBigInt(address); } catch (_) { return true; }
  return IPV4_NON_PUBLIC.some(([base, prefix]) => inCidr(value, base, prefix, 32));
}
function isPrivateAddress(address) {
  const source = String(address || '').trim();
  const family = net.isIP(source);
  if (family === 4) return isNonPublicV4(source);
  if (family !== 6) return true;
  let value;
  try { value = ipv6ToBigInt(source); } catch (_) { return true; }
  // In addition to special IPv6 prefixes, recognize embedded IPv4 forms and
  // reject them when they encode a non-public destination. The mapped and
  // NAT64 prefixes themselves are conservatively denied above.
  return IPV6_NON_PUBLIC.some(([base, prefix]) => inCidr(value, base, prefix, 128));
}

async function resolvePublicHttpUrl(input, { lookup = dns.lookup } = {}) {
  let url;
  try { url = new URL(String(input)); } catch (_) { throw new Error('URL invalide'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Seules les URL HTTP(S) sont autorisées');
  if (url.username || url.password) throw new Error('URL avec identifiants intégrés refusée');
  const host = url.hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  const hostname = host.endsWith('.') ? host.slice(0, -1) : host;
  if (!hostname || hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')
      || hostname.endsWith('.internal') || hostname.endsWith('.test') || hostname.endsWith('.invalid')
      || hostname.endsWith('.example') || hostname.endsWith('.onion') || hostname.endsWith('.home.arpa')) {
    throw new Error('Hôte local/interne/réservé refusé');
  }
  const literalFamily = net.isIP(hostname);
  let addresses;
  if (literalFamily) addresses = [{ address: hostname, family: literalFamily }];
  else {
    try { addresses = await lookup(hostname, { all: true, verbatim: true }); }
    catch (_) { throw new Error('Adresse DNS non résolue ou refusée'); }
  }
  if (!Array.isArray(addresses) || !addresses.length || addresses.some(record => !record
      || ![4, 6].includes(record.family) || net.isIP(record.address) !== record.family)) {
    throw new Error('Adresse privée, réservée ou non résolue refusée');
  }
  if (addresses.some(record => isPrivateAddress(record.address))) {
    throw new Error('Adresse privée, réservée ou non résolue refusée');
  }
  return { url, host: hostname, addresses };
}
async function validatePublicHttpUrl(input, options = {}) {
  return (await resolvePublicHttpUrl(input, options)).url;
}

module.exports = { isPrivateAddress, resolvePublicHttpUrl, validatePublicHttpUrl, ipv6ToBigInt };
