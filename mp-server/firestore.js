/* ============================================================
   Firestore REST client (server-side, service account)
   ------------------------------------------------------------
   Kyun REST? Server ko sirf 3-4 chhote document chahiye (player
   profile, google->pid map). REST se heavy SDK ki zaroorat nahi
   padti aur Node 20 ka global fetch kaafi hai.

   Client kabhi Firestore ko direct nahi chhuta — sab reads/writes
   yahan se hote hain, isliye rank/XP client se edit nahi ho sakte.
   ============================================================ */
'use strict';

const crypto = require('crypto');

const b64url = b => Buffer.from(b).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');

const emulatorHost = () => (process.env.FIRESTORE_EMULATOR_HOST || '').trim();
const baseUrl = () => {
  const host = emulatorHost();
  return host ? 'http://' + host + '/v1' : 'https://firestore.googleapis.com/v1';
};

function encodeValue(v) {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'string') return { stringValue: v };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(encodeValue) } };
  if (typeof v === 'object') return { mapValue: { fields: encodeFields(v) } };
  return { nullValue: null };
}

function encodeFields(obj) {
  const fields = {};
  for (const [k, v] of Object.entries(obj || {})) fields[k] = encodeValue(v);
  return fields;
}

function decodeValue(v) {
  if (!v || typeof v !== 'object') return null;
  if ('nullValue' in v) return null;
  if ('stringValue' in v) return v.stringValue;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('timestampValue' in v) return Date.parse(v.timestampValue);
  if ('arrayValue' in v) return ((v.arrayValue && v.arrayValue.values) || []).map(decodeValue);
  if ('mapValue' in v) return decodeFields(v.mapValue.fields);
  return null;
}

function decodeFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) out[k] = decodeValue(v);
  return out;
}

class Firestore {
  constructor({ projectId, clientEmail, privateKey, tokenUrl } = {}) {
    this.projectId = projectId || '';
    this.clientEmail = clientEmail || '';
    this.privateKey = (privateKey || '').replace(/\\n/g, '\n');
    this.tokenUrl = tokenUrl || 'https://oauth2.googleapis.com/token';
    this._token = null;
    this._tokenExp = 0;
  }

  get ready() { return !!(this.projectId && (emulatorHost() || (this.clientEmail && this.privateKey))); }

  async accessToken() {
    if (emulatorHost()) return 'owner';                       // emulator: auth nahi chahiye
    if (this._token && Date.now() < this._tokenExp) return this._token;
    const now = Math.floor(Date.now() / 1000);
    const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
    const claim = b64url(JSON.stringify({
      iss: this.clientEmail, scope: 'https://www.googleapis.com/auth/datastore',
      aud: this.tokenUrl, iat: now, exp: now + 3600,
    }));
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(header + '.' + claim);
    const jwt = header + '.' + claim + '.' + b64url(signer.sign(this.privateKey));
    const body = new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: jwt,
    });
    const res = await fetch(this.tokenUrl, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || !json.access_token) throw new Error('firestore auth failed: ' + (json.error_description || res.status));
    this._token = json.access_token;
    this._tokenExp = Date.now() + Math.max(60, (json.expires_in || 3600) - 300) * 1000;
    return this._token;
  }

  docUrl(col, id) {
    const p = encodeURIComponent(this.projectId);
    const c = encodeURIComponent(col);
    return baseUrl() + '/projects/' + p + '/databases/(default)/documents/' + c + '/' +
      encodeURIComponent(String(id));
  }

  async req(method, url, body) {
    const headers = { 'content-type': 'application/json' };
    const token = await this.accessToken();
    if (token && token !== 'owner') headers.authorization = 'Bearer ' + token;
    const res = await fetch(url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    if (res.status === 404) return null;
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error('firestore ' + method + ' ' + res.status + ' ' +
      ((json.error && json.error.message) || '').slice(0, 160));
    return json;
  }

  async getDoc(col, id) {
    const j = await this.req('GET', this.docUrl(col, id));
    return j && j.fields ? decodeFields(j.fields) : null;
  }

  // PATCH + updateMask: sirf diye gaye fields replace hote hain, baaki safe.
  async setDoc(col, id, obj) {
    const keys = Object.keys(obj || {});
    if (!keys.length) return null;
    const mask = keys.map(k => 'updateMask.fieldPaths=' + encodeURIComponent(k)).join('&');
    const url = this.docUrl(col, id) + '?' + mask;
    const j = await this.req('PATCH', url, { fields: encodeFields(obj) });
    return j && j.fields ? decodeFields(j.fields) : null;
  }

  async deleteDoc(col, id) {
    const token = await this.accessToken();
    const headers = token && token !== 'owner' ? { authorization: 'Bearer ' + token } : {};
    await fetch(this.docUrl(col, id), { method: 'DELETE', headers }).catch(() => {});
  }
}

function fromEnv() {
  let creds = null;
  const raw = (process.env.FIREBASE_SERVICE_ACCOUNT || '').trim();
  const file = (process.env.FIREBASE_SERVICE_ACCOUNT_PATH || '').trim();
  try {
    if (raw) creds = JSON.parse(raw);
    else if (file) creds = JSON.parse(require('fs').readFileSync(file, 'utf8'));
  } catch (e) {
    console.log('  Firestore: service account parse fail — ' + e.message);
  }
  const projectId = process.env.FIREBASE_PROJECT_ID || (creds && creds.project_id) || '';
  return new Firestore({
    projectId,
    clientEmail: creds && creds.client_email,
    privateKey: creds && creds.private_key,
    tokenUrl: process.env.FIREBASE_TOKEN_URL || undefined,
  });
}

module.exports = { Firestore, fromEnv, encodeFields, decodeFields };
