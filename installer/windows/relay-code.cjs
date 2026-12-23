'use strict';
const fs = require('node:fs');
function readCode(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 5500) throw Error();
    const code = fs.readFileSync(file,'utf8').trim();
    if (!/^AE1\.[A-Za-z0-9_-]{20,5467}$/.test(code)) throw Error();
    const encoded = code.slice(4);
    const raw = Buffer.from(encoded, 'base64url');
    if (raw.toString('base64url') !== encoded || raw.length > 4096) throw Error();
    const v = JSON.parse(raw.toString('utf8'));
    if (!v || Object.keys(v).sort().join(',') !== 'expiresAt,installationId,relayUrl,token,version' ||
      v.version !== 1 || typeof v.installationId !== 'string' || !/^[A-Za-z0-9_-]{8,80}$/.test(v.installationId) ||
      typeof v.expiresAt !== 'string' || !Number.isFinite(Date.parse(v.expiresAt)) || Date.parse(v.expiresAt) <= Date.now() ||
      typeof v.token !== 'string' || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(v.token) || v.token.length > 2048 ||
      typeof v.relayUrl !== 'string') throw Error();
    const url = new URL(v.relayUrl);
    if (url.protocol !== 'https:' || url.hostname !== 'script.google.com' || url.port || url.username || url.password || url.hash || url.search || !/^\/macros\/s\/[A-Za-z0-9_-]{10,256}\/exec$/.test(url.pathname)) throw Error();
    const claims = JSON.parse(Buffer.from(v.token.split('.')[0], 'base64url').toString('utf8'));
    if (claims.id !== v.installationId || !Number.isSafeInteger(claims.exp) || claims.exp * 1000 !== Date.parse(v.expiresAt)) throw Error();
    return v;
  } catch { throw new Error('Invalid or expired mail authorization'); }
}
module.exports = { readCode };
if (require.main === module) {
  try { if (process.argv.length !== 3) throw Error(); readCode(process.argv[2]); }
  catch { process.exitCode = 1; }
}
