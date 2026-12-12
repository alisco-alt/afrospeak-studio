'use strict';
const dns = require('dns').promises;
const net = require('net');

function isPrivateAddress(address) {
  const family = net.isIP(address);
  if (family === 4) {
    const p = address.split('.').map(Number);
    return p[0] === 0 || p[0] === 10 || p[0] === 127 || p[0] >= 224
      || (p[0] === 100 && p[1] >= 64 && p[1] <= 127)
      || (p[0] === 169 && p[1] === 254)
      || (p[0] === 172 && p[1] >= 16 && p[1] <= 31)
      || (p[0] === 192 && (p[1] === 0 || p[1] === 168))
      || (p[0] === 198 && (p[1] === 18 || p[1] === 19));
  }
  if (family === 6) {
    const a = address.toLowerCase();
    return a === '::' || a === '::1' || a.startsWith('fc') || a.startsWith('fd')
      || /^fe[89ab]/.test(a) || a.startsWith('ff') || a.startsWith('::ffff:');
  }
  return true;
}

async function resolvePublicHttpUrl(input, { lookup = dns.lookup } = {}) {
  let url;
  try { url = new URL(String(input)); } catch (_) { throw new Error('URL invalide'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Seules les URL HTTP(S) sont autorisées');
  if (url.username || url.password) throw new Error('URL avec identifiants intégrés refusée');
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Hôte local/interne refusé');
  }
  const literalFamily = net.isIP(host);
  const addresses = literalFamily ? [{ address: host, family: literalFamily }] : await lookup(host, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(record => isPrivateAddress(record.address))) {
    throw new Error('Adresse privée, réservée ou non résolue refusée');
  }
  return { url, host, addresses };
}
async function validatePublicHttpUrl(input, options = {}) {
  return (await resolvePublicHttpUrl(input, options)).url;
}

module.exports = { isPrivateAddress, resolvePublicHttpUrl, validatePublicHttpUrl };
