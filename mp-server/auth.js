/* ============================================================
   Google ID token verification (server-side)
   ------------------------------------------------------------
   Client Google Identity Services se ID token leta hai. Server
   usko Google ke public keys se verify karta hai — isliye koi
   client apna randa "sub" nahi bana sakta.

   JWKS URL ko env se override kiya ja sakta hai, taaki tests
   local keys se asli verification chala sakein.
   ============================================================ */
'use strict';

const crypto = require('crypto');

const JWKS_URL = () => process.env.MP_GOOGLE_JWKS || 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];

let cache = { keys: null, at: 0 };

const b64decode = s => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');

async function jwks(force) {
  const now = Date.now();
  if (!force && cache.keys && now - cache.at < 3600 * 1000) return cache.keys;
  const res = await fetch(JWKS_URL());
  if (!res.ok) throw new Error('jwks fetch failed ' + res.status);
  const json = await res.json();
  cache = { keys: json.keys || [], at: now };
  return cache.keys;
}

function pickKey(keys, kid, alg) {
  const byKid = keys.filter(k => !kid || k.kid === kid);
  const pool = byKid.length ? byKid : keys;
  return pool.find(k => (k.alg || alg) === alg && (k.kty === 'RSA' || !k.kty)) || pool[0] || null;
}

/**
 * @returns {{ok:true, sub, email, name, picture}|{ok:false, error}}
 */
async function verifyIdToken(token, opts) {
  const o = opts || {};
  if (!token || typeof token !== 'string') return { ok: false, error: 'missing token' };
  const parts = token.split('.');
  if (parts.length !== 3) return { ok: false, error: 'malformed token' };
  let header, payload;
  try {
    header = JSON.parse(b64decode(parts[0]).toString('utf8'));
    payload = JSON.parse(b64decode(parts[1]).toString('utf8'));
  } catch (_) { return { ok: false, error: 'bad token json' }; }
  if (header.alg !== 'RS256') return { ok: false, error: 'bad alg' };

  const aud = o.clientId;
  if (aud && payload.aud !== aud) return { ok: false, error: 'bad audience' };
  if (!ISSUERS.includes(payload.iss)) return { ok: false, error: 'bad issuer' };
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp <= now) return { ok: false, error: 'expired' };
  if (payload.iat && payload.iat > now + 120) return { ok: false, error: 'future token' };
  if (!payload.sub) return { ok: false, error: 'no subject' };

  let keys = await jwks(false);
  let key = pickKey(keys, header.kid, 'RS256');
  let verified = false;
  try {
    if (key) {
      const pub = crypto.createPublicKey({ key, format: 'jwk' });
      const v = crypto.createVerify('RSA-SHA256');
      v.update(parts[0] + '.' + parts[1]);
      verified = v.verify(pub, b64decode(parts[2]));
    }
  } catch (_) { verified = false; }
  if (!verified) {                       // key rotate ho sakti hai — ek force refresh
    keys = await jwks(true);
    key = pickKey(keys, header.kid, 'RS256');
    try {
      if (key) {
        const pub = crypto.createPublicKey({ key, format: 'jwk' });
        const v = crypto.createVerify('RSA-SHA256');
        v.update(parts[0] + '.' + parts[1]);
        verified = v.verify(pub, b64decode(parts[2]));
      }
    } catch (_) { verified = false; }
  }
  if (!verified) return { ok: false, error: 'bad signature' };

  return {
    ok: true, sub: String(payload.sub), email: payload.email || '',
    name: (payload.name || payload.given_name || '').slice(0, 18) || 'Player',
    picture: payload.picture || '',
  };
}

module.exports = { verifyIdToken };
