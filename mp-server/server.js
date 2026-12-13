/* ============================================================
   BLACKOUT — Multiplayer server
   ------------------------------------------------------------
   Lives in mp-server/.  The game HTML sits in the parent folder.
   Node + `ws`.  Two jobs:
     1. serve the static game (parent directory)
     2. matchmaking + relay for real-player matches
        - TDM  : two squads (target 10, starts at >= 2)
        - DUEL: 1v1 test mode, starts the moment 2 players queue
        - BR   : free-for-all, up to 20
   The server owns hp, alive, score and respawn. Clients only send
   position and "I hit <pid>". A dropped player can rejoin for 20s.
   ============================================================ */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');
const { verifyIdToken } = require('./auth');
const { fromEnv: firestoreFromEnv } = require('./firestore');

const num = (v, d) => (v != null && v !== '' && !Number.isNaN(Number(v))) ? Number(v) : d;
const PORT        = num(process.env.PORT, 8080);
const ROOT        = path.resolve(__dirname, '..');   // folder that holds topdown-shooter.html
const TDM_TEAM    = num(process.env.MP_TDM_TEAM, 5);
const TDM_TARGET  = num(process.env.MP_TDM_TARGET, TDM_TEAM * 2);
const TDM_MIN     = num(process.env.MP_TDM_MIN, 2);
const BR_TARGET   = num(process.env.MP_BR_TARGET, 20);
const BR_MIN      = num(process.env.MP_BR_MIN, 2);
const TDM_FILL_MS = num(process.env.MP_TDM_FILL_MS, 12000);
const BR_FILL_MS  = num(process.env.MP_BR_FILL_MS, 18000);
const TDM_SCORE   = 25;
const DUEL_SCORE  = 10;      // short target so a 1v1 test match ends quickly
const RESPAWN_MS  = 3000;
const SNAP_MS     = Math.max(16, num(process.env.MP_SNAP_MS, 20));   // default 20ms = 50Hz snapshots (ping < 50ms target)
const REJOIN_MS   = num(process.env.MP_REJOIN_MS, 20000);
const HIT_SLACK   = 180;     // hit marker must land near the victim's last position
const HIT_REACH   = 9000;    // snipers cover a full battle-royale map
const DMG_CAP     = 400;     // above the strongest upgraded gun
const TDM_MAPS    = ['arena', 'crossfire', 'bunker', 'neon'];
const BR_MAPS     = ['wasteland', 'megacity'];

/* ============================================================
   RANKED PROGRESSION  (server-authoritative)
   ------------------------------------------------------------
   XP, coins aur RP sirf server yahan calculate karta hai. Client
   sirf dikhata hai, isliye console se rank edit nahi ho sakti.
   Data ek JSON file me save hota hai (MP_DATA_FILE se path badal
   sakte ho). Railway/Render par persistent volume lagana hoga,
   warna redeploy par file reset ho jayegi.
   ============================================================ */
const DATA_FILE   = process.env.MP_DATA_FILE || path.join(__dirname, 'data', 'profiles.json');
const RP_START    = num(process.env.MP_RP_START, 100);   // Bronze floor ke thoda upar
const RANK_BAND   = num(process.env.MP_RANK_BAND, 350);        // ranked pairing me max RP gap
const RANK_WIDEN_MS = num(process.env.MP_RANK_WIDEN_MS, 12000); // itni der baad band thoda khulta hai
const XP_PER_LEVEL = num(process.env.MP_XP_LEVEL, 400);
// Google login + Firestore. Service account na ho to sab kuch local JSON
// par chalta rahega (guest mode) — game kabhi login ki wajah se band nahi hota.
const GOOGLE_CLIENT_ID = (process.env.GOOGLE_CLIENT_ID || '').trim();
const ALLOW_GUEST     = process.env.MP_ALLOW_GUEST !== '0';
const FS = firestoreFromEnv();
const STORE_MODE = (FS.ready && process.env.MP_STORE !== 'json') ? 'firestore' : 'json';
const AUTH_ON = !!(GOOGLE_CLIENT_ID && STORE_MODE === 'firestore');

const RANKS = [
  { name: 'BRONZE',   rp: 0,    color: '#b0794a' },
  { name: 'SILVER',   rp: 400,  color: '#b9c3cf' },
  { name: 'GOLD',     rp: 900,  color: '#e0b64a' },
  { name: 'PLATINUM', rp: 1500, color: '#6fd0c8' },
  { name: 'DIAMOND',  rp: 2200, color: '#6fa6f0' },
  { name: 'MASTER',   rp: 3000, color: '#c07ae0' },
  { name: 'LEGEND',   rp: 4000, color: '#e06a5a' },
];

// Weapon store catalog: tools/gen-store.py HTML ke WEAPONS se banata hai.
// Server hi price verify karta hai — client se aayi price par bharosa nahi.
let STORE_ITEMS = new Map();
(function loadStore() {
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'store.json'), 'utf8');
    const doc = JSON.parse(raw);
    (doc.items || []).forEach(it => { if (it && it.id) STORE_ITEMS.set(String(it.id), it); });
    console.log('  Store  : ' + STORE_ITEMS.size + ' weapons in catalog');
  } catch (e) {
    console.log('  Store  : catalog missing (' + e.message + ') — purchases off');
  }
})();
const profiles = new Map();     // pid -> { pid, name, xp, coins, rp, wins, losses, kills, matches, ... }
// UID ka malik server hai: device key -> 10-digit UID. Client sirf apni device key
// rakhta hai, isliye localStorage se UID badalna / duplicate banana kaam nahi karta.
const pidByDevice = new Map();
const isUid = v => typeof v === 'string' && /^[1-9]\d{9}$/.test(v);
function newUid() {
  let n = 0;
  do { n = String(1000000000 + Math.floor(Math.random() * 9000000000)); }
  while (profiles.has(n) || directory.has(n));
  return n;
}
function bindDevice(device, pid, p) {
  if (!device || !pid) return;
  pidByDevice.set(device, pid);
  if (p) p.device = device;
}
let profileSaveTimer = null;
let profileSavePending = false;

function rankOf(rp) {
  const r = Math.max(0, Math.round(rp || 0));
  let i = 0;
  for (let k = 0; k < RANKS.length; k++) if (r >= RANKS[k].rp) i = k;
  const tier = RANKS[i], next = RANKS[i + 1] || null;
  const span = next ? (next.rp - tier.rp) : 1;
  const progress = next ? Math.max(0, Math.min(1, (r - tier.rp) / span)) : 1;
  return {
    name: tier.name, color: tier.color, rp: r,
    next: next ? next.name : null, nextRp: next ? next.rp : null,
    progress: Math.round(progress * 1000) / 1000,
  };
}
function levelOf(xp) {
  const x = Math.max(0, xp || 0);
  const lvl = 1 + Math.floor(x / XP_PER_LEVEL);
  return { level: lvl, into: x % XP_PER_LEVEL, need: XP_PER_LEVEL,
           progress: Math.round(((x % XP_PER_LEVEL) / XP_PER_LEVEL) * 1000) / 1000 };
}
function profileOf(pid, name) {
  let p = profiles.get(pid);
  if (!p) {
    p = { pid, name: name || 'Player', xp: 0, coins: 0, gems: 0, rp: RP_START,
          wins: 0, losses: 0, kills: 0, matches: 0, rankedWins: 0, rankedLosses: 0,
          dailyStreak: 0, dailyLast: '', weapons: ['pistol'], device: '',
          createdAt: now(), updatedAt: now() };
    profiles.set(pid, p);
  }
  if (name) p.name = name;
  return p;
}
function ownedWeapons(p) {
  const list = Array.isArray(p.weapons) ? p.weapons : [];
  return list.includes('pistol') ? list : ['pistol', ...list];
}
// Server-side kharidari: price catalog se, paisa profile se, ownership profile me.
function purchaseWeapon(client, m) {
  const deny = (msg, code) => send(client.ws, {
    t: 'purchase', ok: false, code: code || 'error', msg,
    credits: client.pid ? (profiles.get(client.pid) || {}).coins || 0 : 0,
    gems: client.pid ? (profiles.get(client.pid) || {}).gems || 0 : 0,
  });
  if (!client || !client.pid) return deny('Pehle login/hello karo.', 'noauth');
  const id = String((m && m.weaponId) || '');
  const item = STORE_ITEMS.get(id);
  if (!item) return deny('Ye weapon store me nahi hai.', 'unknown');
  const p = profileOf(client.pid, client.name || 'Player');
  if (ownedWeapons(p).includes(id)) return deny('Ye weapon already tumhare paas hai.', 'owned');
  const cur = (m && m.currency === 'gems') ? 'gems' : 'credits';
  const cost = cur === 'gems' ? item.gems : item.price;
  const have = cur === 'gems' ? (p.gems || 0) : (p.coins || 0);
  if (have < cost) return deny(cur === 'gems'
    ? 'Gems kam hain — ' + cost + ' chahiye, tumhare paas ' + have + ' hain.'
    : 'Credits kam hain — ' + cost + ' chahiye, tumhare paas ' + have + ' hain.', 'funds');
  if (cur === 'gems') p.gems = have - cost; else p.coins = have - cost;
  p.weapons = ownedWeapons(p).concat([id]);
  p.updatedAt = now();
  persistProfile(p.pid);
  console.log('  Store : ' + p.pid + ' bought ' + id + ' for ' + cost + ' ' + cur);
  send(client.ws, {
    t: 'purchase', ok: true, weaponId: id, name: item.name, currency: cur, cost,
    credits: p.coins, gems: p.gems, weapons: ownedWeapons(p), profile: publicProfile(p),
  });
}
function dailyState(p) {
  const today = dayKey(clockMs()), last = p.dailyLast || '';
  const streak = Math.max(0, p.dailyStreak || 0);
  const canClaim = last !== today;
  const next = canClaim ? (last && clockMs() - Date.parse(last + 'T00:00:00Z') < 2 * DAILY_MS
    ? Math.min(7, streak + 1) : 1) : Math.min(7, streak || 1);
  return { streak, last, canClaim, nextDay: next, reward: DAILY_REWARDS[next - 1],
           rewards: DAILY_REWARDS };
}
function claimDaily(client) {
  if (!client || !client.pid) { send(client.ws, { t: 'daily', ok: false, msg: 'Pehle login/hello karo.' }); return; }
  const p = profileOf(client.pid, client.name || 'Player');
  const st = dailyState(p);
  if (!st.canClaim) {
    send(client.ws, { t: 'daily', ok: false, msg: 'Aaj ka reward already claim ho chuka — kal phir aana.',
                      credits: p.coins, gems: p.gems, daily: st });
    return;
  }
  const day = st.nextDay, reward = DAILY_REWARDS[day - 1];
  p.coins = (p.coins || 0) + reward.credits;
  // Gems jaan-boojh kar add nahi karte: free gems = economy break.
  if (reward.gems) console.log('  Daily: WARN reward me gems hai — ignore kiya');
  p.dailyStreak = day;
  p.dailyLast = dayKey(clockMs());
  p.updatedAt = now();
  persistProfile(p.pid);
  console.log('  Daily: ' + p.pid + ' day ' + day + ' +' + reward.credits + ' credits');
  send(client.ws, { t: 'daily', ok: true, day, reward, credits: p.coins, gems: p.gems,
                    daily: dailyState(p), profile: publicProfile(p) });
}

function publicProfile(p) {
  const rk = rankOf(p.rp), lv = levelOf(p.xp);
  return {
    pid: p.pid, name: p.name, xp: p.xp, coins: p.coins, gems: p.gems || 0, rp: p.rp,
    rank: rk, level: lv,
    wins: p.wins || 0, losses: p.losses || 0, kills: p.kills || 0, matches: p.matches || 0,
    rankedWins: p.rankedWins || 0, rankedLosses: p.rankedLosses || 0,
    daily: dailyState(p),
    weapons: ownedWeapons(p),
  };
}
function loadProfiles() {
  try {
    const raw = fs.readFileSync(DATA_FILE, 'utf8');
    const obj = JSON.parse(raw);
    const arr = Array.isArray(obj) ? obj : Object.values(obj || {});
    for (const p of arr) if (p && p.pid) profiles.set(String(p.pid), p);
    for (const p of profiles.values()) {
      hydrateSocialFromProfile(p);
      if (p.device) pidByDevice.set(String(p.device), String(p.pid));
    }
    console.log('  Profiles: ' + profiles.size + ' loaded from ' + DATA_FILE);
  } catch (e) {
    if (e && e.code !== 'ENOENT') console.log('  Profiles: load skip (' + e.message + ')');
  }
}
function saveProfilesNow() {
  if (profileSaveTimer) { clearTimeout(profileSaveTimer); profileSaveTimer = null; }
  profileSavePending = false;
  try {
    fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
    const out = {};
    for (const [pid, p] of profiles) out[pid] = p;
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(out), 'utf8');
    fs.renameSync(tmp, DATA_FILE);      // atomic replace — aadhi likhi file kabhi nahi
  } catch (e) { console.log('  Profiles: save fail — ' + e.message); }
}
function scheduleSave() {
  profileSavePending = true;
  if (profileSaveTimer) return;
  profileSaveTimer = setTimeout(() => { profileSaveTimer = null; if (profileSavePending) saveProfilesNow(); }, 800);
  if (profileSaveTimer.unref) profileSaveTimer.unref();
}
function sendProfile(client) {
  if (!client.pid) return;
  const p = profileOf(client.pid, client.name);
  const out = publicProfile(p);
  out.linked = !!p.googleSub;
  send(client.ws, { t: 'profile', profile: out });
}

/* ---------- Persistence: Firestore (ya local JSON fallback) ---------- */
const googlePid = new Map();     // googleSub -> pid  (cache)
function genPid() {
  let pid;
  do { pid = String(1000000000 + Math.floor(Math.random() * 9000000000)); }
  while (profiles.has(pid) || directory.has(pid));
  return pid;
}
function profileDoc(p) {
  return {
    pid: p.pid, name: p.name || 'Player', googleSub: p.googleSub || '',
    xp: p.xp || 0, coins: p.coins || 0, gems: p.gems || 0, rp: p.rp || 0,
    dailyStreak: p.dailyStreak || 0, dailyLast: p.dailyLast || '',
    weapons: ownedWeapons(p),
    wins: p.wins || 0, losses: p.losses || 0, kills: p.kills || 0, matches: p.matches || 0,
    rankedWins: p.rankedWins || 0, rankedLosses: p.rankedLosses || 0,
    friends: [...(friendsOf.get(p.pid) || [])],
    pendingFriends: [...(friendReqs.get(p.pid) || new Map()).entries()]
      .map(([pid, v]) => ({ pid, name: v.fromName, at: v.at })),
    device: p.device || '',
    createdAt: p.createdAt || now(), updatedAt: now(),
  };
}
// Fire-and-forget: game loop kabhi Firestore ka intezaar nahi karta.
function persistProfile(pid) {
  if (!pid) return;
  if (STORE_MODE === 'json') { scheduleSave(); return; }
  const p = profiles.get(pid);
  if (!p) return;
  FS.setDoc('players', pid, profileDoc(p))
    .catch(e => console.log('  Firestore: save ' + pid + ' fail — ' + e.message));
}
function loadProfile(pid) {
  if (!pid) return Promise.resolve(null);
  if (STORE_MODE !== 'firestore') {          // JSON mode: profiles map hi source hai
    const p = profiles.get(pid) || null;
    hydrateSocialFromProfile(p);
    return Promise.resolve(p);
  }
  return FS.getDoc('players', pid).then(doc => {
    if (!doc) return null;
    const p = profileOf(pid, doc.name);
    p.xp = doc.xp || 0; p.coins = doc.coins || 0; p.rp = doc.rp || 0;
    p.gems = doc.gems || 0; p.dailyStreak = doc.dailyStreak || 0; p.dailyLast = doc.dailyLast || '';
    if (Array.isArray(doc.weapons)) p.weapons = doc.weapons.filter(x => typeof x === 'string' && x);
    p.wins = doc.wins || 0; p.losses = doc.losses || 0; p.kills = doc.kills || 0;
    p.matches = doc.matches || 0;
    p.rankedWins = doc.rankedWins || 0; p.rankedLosses = doc.rankedLosses || 0;
    if (doc.googleSub) p.googleSub = doc.googleSub;
    if (Array.isArray(doc.friends)) {
      friendsOf.set(pid, new Set(doc.friends.filter(x => typeof x === 'string' && x)));
    }
    if (Array.isArray(doc.pendingFriends)) p.pendingFriends = doc.pendingFriends;
    if (doc.device) p.device = doc.device;
    hydrateSocialFromProfile(p);
    return p;
  }).catch(e => { console.log('  Firestore: load ' + pid + ' fail — ' + e.message); return null; });
}
async function pidForGoogle(sub, name) {
  if (googlePid.has(sub)) return googlePid.get(sub);
  if (STORE_MODE === 'firestore') {
    try {
      const d = await FS.getDoc('google', sub);
      if (d && d.pid) { googlePid.set(sub, String(d.pid)); return String(d.pid); }
    } catch (e) { console.log('  Firestore: google map fail — ' + e.message); }
  } else {
    for (const [pid, p] of profiles) if (p.googleSub === sub) { googlePid.set(sub, pid); return pid; }
  }
  const pid = genPid();
  googlePid.set(sub, pid);
  const p = profileOf(pid, name);
  p.googleSub = sub;
  if (STORE_MODE === 'firestore') {
    try { await FS.setDoc('google', sub, { pid }); } catch (e) { console.log('  Firestore: link fail — ' + e.message); }
  }
  persistProfile(pid);
  return pid;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json; charset=utf-8'
};

const httpServer = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  if (urlPath === '/auth-config.json') {
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ googleClientId: GOOGLE_CLIENT_ID, auth: AUTH_ON, guest: ALLOW_GUEST, store: STORE_MODE }));
    return;
  }
  if (urlPath === '/manifest.webmanifest' || urlPath === '/manifest.json') {
    // PWA: Add to Home Screen -> standalone + landscape (iPhone par bhi kaam aata hai)
    fs.readFile(path.join(ROOT, 'manifest.webmanifest'), (err, buf) => {
      if (err) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'content-type': 'application/manifest+json; charset=utf-8',
                           'cache-control': 'no-cache' });
      res.end(buf);
    });
    return;
  }
  let rel = urlPath === '/' ? '/topdown-shooter.html' : urlPath;
  if (rel.includes('\0') || rel.startsWith('/mp-server')) { res.writeHead(403); res.end('forbidden'); return; }
  const file = path.resolve(ROOT, '.' + rel);
  if (file !== ROOT && !file.startsWith(ROOT + path.sep)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(buf);
  });
});

const wss = new WebSocketServer({ server: httpServer });
let nextId = 1;
// Queue key = `${mode}:${ranked ? 'r' : 'c'}`. Ranked aur casual ek dusre se
// bilkul alag rehte hain, warna ranked match casual pool me chala jata.
const queues = new Map();
const queueTimer = new Map();
const qkey = (mode, ranked) => mode + ':' + (ranked ? 'r' : 'c');
function qlist(key) { if (!queues.has(key)) queues.set(key, []); return queues.get(key); }
function qranked(key) { return key.endsWith(':r'); }
function qmode(key) { return key.split(':')[0]; }
function rpOfClient(c) { return profileOf(c.pid, c.name).rp; }
function queueModes() { return [...queues.keys()]; }
const rooms = new Map();
const lobbies = new Map();     // pre-match lobby: invite -> chat + mode select -> host match start karta hai
const directory = new Map();   // pid -> { name, online, ws, client }
// ---- Friends system (in-memory; server restart par reset) ----
const friendsOf = new Map();      // pid -> Set<friendPid>
const friendReqs = new Map();     // pid -> Map<fromPid, {fromName, at}>  (pending incoming)
const REQUEST_TTL_MS = 7 * 24 * 3600 * 1000;
// Friends/requests ka SINGLE source of truth server hai. Memory me fast copy rakhte hain,
// lekin har change profile (JSON ya Firestore) me bhi likha jata hai — isliye server
// restart / device badalne par bhi list aur pending invites bachi rehti hain.
function friendsSet(pid) {
  if (!friendsOf.has(pid)) {
    const p = profiles.get(pid);
    const set = new Set();
    if (p) {
      if (Array.isArray(p.friends)) p.friends.forEach(f => { if (typeof f === 'string' && f && f !== pid) set.add(f); });
      if (Array.isArray(p.pendingFriends)) {
        const rm = reqMap(pid);
        p.pendingFriends.forEach(r => {
          if (r && typeof r.pid === 'string' && r.pid && r.pid !== pid && !rm.has(r.pid)) {
            rm.set(r.pid, { fromName: r.name || 'Player', at: r.at || now() });
          }
        });
      }
    }
    friendsOf.set(pid, set);
  }
  return friendsOf.get(pid);
}
function reqMap(pid) { if (!friendReqs.has(pid)) friendReqs.set(pid, new Map()); return friendReqs.get(pid); }
// Memory -> profile (persist se pehle call hota hai)
function syncSocialToProfile(pid) {
  const p = profiles.get(pid); if (!p) return;
  p.friends = [...friendsSet(pid)];
  p.pendingFriends = [...reqMap(pid).entries()].map(([f, v]) => ({ pid: f, name: v.fromName, at: v.at }));
}
// Profile -> memory (startup, login, Firestore load ke baad)
function hydrateSocialFromProfile(p) {
  if (!p || !p.pid) return;
  const pid = p.pid;
  const set = friendsOf.has(pid) ? friendsOf.get(pid) : new Set();
  if (Array.isArray(p.friends)) p.friends.forEach(f => { if (typeof f === 'string' && f && f !== pid) set.add(f); });
  friendsOf.set(pid, set);
  const rm = reqMap(pid);
  if (Array.isArray(p.pendingFriends)) {
    p.pendingFriends.forEach(r => {
      if (r && typeof r.pid === 'string' && r.pid && r.pid !== pid && !rm.has(r.pid)) {
        rm.set(r.pid, { fromName: r.name || 'Player', at: r.at || now() });
      }
    });
  }
}
function socialSave(pid) { syncSocialToProfile(pid); persistProfile(pid); }
function pruneRequests(pid) {
  const m = friendReqs.get(pid); if (!m) return;
  const t = now();
  for (const [k, v] of m) if (t - v.at > REQUEST_TTL_MS) m.delete(k);
}
function friendState(pid) {
  const info = directory.get(pid);
  const pf = profiles.get(pid), rk = rankOf(pf ? pf.rp : 0);
  const nm = (info && info.name) || (pf && pf.name) || null;   // offline ho to profile se naam
  return { pid, name: nm, online: !!(info && info.online),
           inMatch: !!(info && info.client && info.client.room && !info.client.room.over),
           rank: rk.name, rp: rk.rp };
}
function friendsPayload(pid) {
  pruneRequests(pid);
  const friends = [...friendsSet(pid)].map(friendState);
  const incoming = [...reqMap(pid).entries()].map(([p, v]) => ({ pid: p, name: v.fromName, at: v.at }));
  // Outgoing (maine kisko request bheji) — client isse "Requested" state dikhata hai
  const outgoing = [];
  for (const [target, reqs] of friendReqs) {
    if (target === pid) continue;
    const r = reqs.get(pid);
    if (r) outgoing.push({ pid: target, name: (findPlayer(target) || {}).name || r.fromName || 'Player' });
  }
  return { friends, incoming, outgoing };
}
function sendFriends(client) {
  if (!client.pid) return;
  send(client.ws, { t: 'friends', ...friendsPayload(client.pid) });
}
function notifyFriends(pid, obj) {   // ek player ka presence change uske sab friends ko
  const set = friendsOf.get(pid); if (!set) return;
  const st = friendState(pid);
  for (const f of set) {
    const fi = directory.get(f);
    if (fi && fi.online && fi.client) send(fi.client.ws, { t: 'friendPresence', pid, name: st.name, online: st.online, inMatch: st.inMatch });
  }
  if (obj) { const self = directory.get(pid); if (self && self.online && self.client) send(self.client.ws, obj); }
}

const uid = () => Math.random().toString(36).slice(2, 10);
const now = () => Date.now();
// Test/dev me din badalne ke liye clock shift (default 0 = asli time)
const clockMs = () => Date.now() + Number(process.env.MP_CLOCK_OFFSET_MS || 0);
const dayKey = ms => { const d = new Date(ms); return d.getUTCFullYear() + '-' +
  String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0'); };
// 7-din ka daily cycle: SIRF credits. Gems kabhi free nahi — wo sirf paid
// top-up se aate hain, isliye daily/match/reward se gems add nahi hote.
const DAILY_REWARDS = [
  { credits: 100, gems: 0 }, { credits: 125, gems: 0 }, { credits: 150, gems: 0 },
  { credits: 175, gems: 0 }, { credits: 200, gems: 0 }, { credits: 250, gems: 0 },
  { credits: 400, gems: 0 },
];
const DAILY_MS = 24 * 60 * 60 * 1000;
const send = (ws, obj) => { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch (_) {} } };
// Broadcast ek hi string sabko (pehle har client ke liye alag stringify hota tha).
// Slow client par purane snapshots queue nahi hote — naya packet bufferedBytes
// zyada hone par skip, taaki lag dheere-dheere badhta na jaye.
const BACKLOG_MAX = 16 * 1024;   // 16KB upar backlog = purana snapshot, drop karo (lag spike nahi)
function broadcast(room, obj, live) {
  const s = JSON.stringify(obj);
  for (const rc of room.clients) {
    const ws = rc.c && rc.c.ws;
    if (!ws || ws.readyState !== 1) continue;
    if (live && ws.bufferedAmount > BACKLOG_MAX) continue;
    try { ws.send(s); } catch (_) {}
  }
}

function parseMode(mode) {
  if (mode === 'br') return 'br';
  if (mode === 'duel' || mode === '1v1') return 'duel';
  return 'tdm';
}
function teamMode(mode) { return mode === 'tdm' || mode === 'duel'; }
function scoreFor(mode) { return mode === 'duel' ? DUEL_SCORE : (mode === 'tdm' ? TDM_SCORE : 0); }
function targetFor(mode) { return mode === 'br' ? BR_TARGET : (mode === 'duel' ? 2 : TDM_TARGET); }
function minFor(mode)    { return mode === 'br' ? BR_MIN    : 2; }
function fillMs(mode)    { return mode === 'br' ? BR_FILL_MS : (mode === 'duel' ? 1000 : TDM_FILL_MS); }

function pushQueueStatus(key) {
  const q = qlist(key), mode = qmode(key), ranked = qranked(key);
  const names = q.map(c => c.name || 'Player');
  const need = targetFor(mode);
  q.forEach((c, i) => send(c.ws, { t: 'queued', mode, ranked, count: q.length, need,
                                    min: minFor(mode), names, you: i }));
}

function armTimer(key) {
  if (queueTimer.get(key) || qlist(key).length === 0) return;
  queueTimer.set(key, setTimeout(() => {
    queueTimer.delete(key);
    const q = qlist(key);
    if (q.length >= minFor(qmode(key))) startMatch(key);
    else pushQueueStatus(key);
  }, fillMs(qmode(key))));
}

// ---------- Pre-match lobby (chat + mode select, host start) ----------
function lobbyMembers(lob) {
  return lob.members.map(pid => {
    const info = directory.get(pid);
    const c = info && info.client;
    const pf = profiles.get(pid), rk = rankOf(pf ? pf.rp : 0);
    return { pid, name: (c && c.name) || (info && info.name) || 'Player',
             rank: rk.name, rp: rk.rp,
             online: !!(info && info.online), inMatch: !!(c && c.room && !c.room.over) };
  });
}
function pushLobby(lob, event) {
  const msg = { t: 'lobby', lobbyId: lob.id, mode: lob.mode, host: lob.host, members: lobbyMembers(lob), event: event || null };
  for (const pid of lob.members) {
    const info = directory.get(pid);
    if (info && info.online && info.client) send(info.client.ws, msg);
  }
}
function destroyLobby(lob, silent) {
  if (!lob) return;
  lobbies.delete(lob.id);
  for (const pid of lob.members) {
    const info = directory.get(pid);
    if (info && info.client && info.client.lobbyId === lob.id) {
      info.client.lobbyId = null;
      if (!silent && info.online) send(info.client.ws, { t: 'lobbyClosed' });
    }
  }
}
function createLobby(hostClient) {
  let lob = { id: uid(), host: hostClient.pid, mode: 'duel', members: [hostClient.pid] };
  lobbies.set(lob.id, lob);
  hostClient.lobbyId = lob.id;
  return lob;
}
function joinLobby(client, lob) {
  leaveCurrentLobby(client, true);
  leaveQueue(client, true);
  if (!lob.members.includes(client.pid)) lob.members.push(client.pid);
  client.lobbyId = lob.id;
  pushLobby(lob, 'joined');
}
function leaveCurrentLobby(client, silent) {
  if (!client.lobbyId) return;
  const lob = lobbies.get(client.lobbyId);
  client.lobbyId = null;
  if (!lob) return;
  lob.members = lob.members.filter(p => p !== client.pid);
  if (lob.host === client.pid && lob.members.length) lob.host = lob.members[0];  // host gaya to next member host
  if (!lob.members.length) { destroyLobby(lob, true); return; }
  pushLobby(lob, 'left');
}
function onLobbyChat(client, m) {
  if (!client.pid || !client.lobbyId) return;
  const lob = lobbies.get(client.lobbyId);
  if (!lob || !lob.members.includes(client.pid)) return;
  const msgText = String(m.msg || '').trim().slice(0, 140);
  if (!msgText) return;
  const msg = { t: 'lobbyChat', pid: client.pid, name: client.name, msg: msgText };
  for (const pid of lob.members) {
    const info = directory.get(pid);
    if (info && info.online && info.client) send(info.client.ws, msg);
  }
}
function onLobbyMode(client, m) {
  if (!client.pid || !client.lobbyId) return;
  const lob = lobbies.get(client.lobbyId);
  if (!lob) return;
  lob.mode = parseMode(m.mode);   // koi bhi member mode suggest kar sakta hai; host Start dabata hai
  pushLobby(lob, 'mode');
}
function onLobbyStart(client) {
  if (!client.pid || !client.lobbyId) return;
  const lob = lobbies.get(client.lobbyId);
  if (!lob) return;
  if (lob.host !== client.pid) { send(client.ws, { t: 'notice', msg: 'Sirf lobby host match start kar sakta hai.' }); return; }
  const present = lob.members.map(pid => { const i = directory.get(pid); return i && i.online ? i.client : null; }).filter(Boolean)
    .filter(c => !(c.room && !c.room.over));
  if (present.length < 2) { send(client.ws, { t: 'notice', msg: 'Match ke liye dono players ka lobby me hona zaroori hai.' }); return; }
  const mode = lob.mode || 'duel';
  const members = [...lob.members];
  // Lobby khatm — members match me ja rahe hain
  for (const pid of members) {
    const info = directory.get(pid);
    if (info && info.client && info.client.lobbyId === lob.id) info.client.lobbyId = null;
  }
  lobbies.delete(lob.id);
  for (const c of present) leaveQueue(c, true);
  startMatchWith(present, mode, false);   // friend/invite lobby = casual (rank farming nahi)
}
function onLobbyLeave(client) {
  leaveCurrentLobby(client, false);
  send(client.ws, { t: 'lobbyClosed' });
}
// Voice signaling relay — scope server par enforce hota hai (client par bharosa nahi):
//   1v1  -> dono players ek doosre se baat kar sakte hain
//   TDM  -> sirf same team (enemy ki awaaz kabhi relay nahi hoti)
//   BR   -> free-for-all, sab
function voiceScopeOk(room, fromPid, toPid) {
  if (!room) return false;
  const a = room.clients.find(rc => rc.pid === fromPid);
  const b = room.clients.find(rc => rc.pid === toPid);
  if (!a || !b) return false;
  if (room.mode === 'tdm') return a.team === b.team;
  return true;
}
function onVoiceSignal(client, m) {
  if (!client.pid) return;
  const room = client.room && !client.room.over ? client.room : null;
  if (!room) return;
  const to = String(m.to || '');
  const target = room.clients.find(rc => rc.pid === to && !rc.hold && rc.c);
  if (!target || to === client.pid) return;
  if (!voiceScopeOk(room, client.pid, to)) return;   // TDM me enemy ko drop
  send(target.c.ws, { t: 'voiceSignal', from: client.pid, kind: String(m.kind || 'offer').slice(0, 16), data: m.data });
}

function enqueue(client, mode, ranked) {
  if (!client.pid) { send(client.ws, { t: 'notice', msg: 'Pehle connection ready hone do.' }); return; }
  if (client.room && !client.room.over) { send(client.ws, { t: 'notice', msg: 'Pehle se ek match mein ho.' }); return; }
  leaveCurrentLobby(client, true);
  leaveQueue(client, true);
  const key = qkey(mode, ranked);
  client.queuedMode = mode;
  client.queuedRanked = !!ranked;
  client.queuedAt = now();
  qlist(key).push(client);
  pushQueueStatus(key);
  if (qlist(key).length >= targetFor(mode)) { startMatch(key); return; }
  armTimer(key);
}

function leaveQueue(client, silent) {
  for (const key of queueModes()) {
    const q = queues.get(key), i = q ? q.indexOf(client) : -1;
    if (i >= 0) { q.splice(i, 1); if (!silent) pushQueueStatus(key); }
  }
  client.queuedMode = null;
  client.queuedRanked = false;
}

function rosterOf(room) {
  return room.clients.map(rc => ({
    pid: rc.pid, name: rc.name || 'Player', team: rc.team, spawnIndex: rc.spawnIndex, alive: rc.alive !== false && !rc.hold,
  }));
}

function sendMatchStart(rc, room, rejoin) {
  if (!rc.c) return;
  const msg = {
    t: 'matchStart', room: room.id, mode: room.mode, mapId: room.mapId, seed: room.seed,
    ranked: !!room.ranked,
    team: rc.team, spawnIndex: rc.spawnIndex, roster: rosterOf(room),
    scoreTarget: scoreFor(room.mode),
  };
  if (rejoin && rc.state && !rc.hold) {
    msg.x = rc.state.x; msg.y = rc.state.y; msg.hp = rc.hp; msg.alive = !!rc.alive;
  }
  send(rc.c.ws, msg);
}

function presenceChanged(client) { if (client.pid) notifyFriends(client.pid); }

// Ranked me teams RP ke hisaab se barabar baanti jati hain (greedy: har player
// us team me jata hai jiska total abhi kam hai). Casual me simple alternate.
function assignTeams(taken, mode, ranked) {
  if (mode === 'br') return taken.map(() => 'f');
  if (!ranked) return taken.map((c, i) => (i % 2 === 0 ? 'a' : 'e'));
  const sorted = [...taken].sort((a, b) => rpOfClient(b) - rpOfClient(a));
  const sum = { a: 0, e: 0 }, teams = new Map();
  for (const c of sorted) {
    const t = sum.a <= sum.e ? 'a' : 'e';
    teams.set(c, t); sum[t] += rpOfClient(c);
  }
  return taken.map(c => teams.get(c));
}

function startMatchWith(taken, mode, ranked) {
  if (!taken.length) return;
  const roomId = uid();
  const maps = mode === 'br' ? BR_MAPS : TDM_MAPS;
  const mapId = maps[Math.floor(Math.random() * maps.length)];
  const room = {
    id: roomId, mode, mapId, seed: (Math.random() * 0x7fffffff) | 0,
    ranked: !!ranked, clients: [], score: { a: 0, e: 0 }, scoreTarget: scoreFor(mode),
    over: false, startedAt: now(), timer: null, finishOrder: [],
  };
  const teams = assignTeams(taken, mode, ranked);
  taken.forEach((c, i) => {
    const team = teams[i];
    const rc = { c, team, pid: c.pid, name: c.name || 'Player', spawnIndex: i, hp: 100, alive: true,
                 state: null, hold: false, holdTimer: null, hits: [], kills: 0, place: null };
    room.clients.push(rc);
    c.room = room; c.team = team; c.queuedMode = null; c.queuedRanked = false;
  });
  rooms.set(roomId, room);
  for (const rc of room.clients) sendMatchStart(rc, room, false);
  for (const c of taken) presenceChanged(c);
  room.timer = setInterval(() => broadcastSnapshot(room), SNAP_MS);
  console.log(`[room ${roomId}] ${mode.toUpperCase()} started — ${taken.length} player(s), map ${mapId}`);
}

// Ranked pairing: sabse kam RP-spread wala group chunte hain. Spread band se
// zyada ho to thoda wait karte hain (widen window ke baad accept).
function takeGroup(key) {
  const mode = qmode(key), ranked = qranked(key), q = qlist(key);
  if (q.length < 1) return [];
  const size = Math.min(targetFor(mode), q.length);
  if (!ranked) return q.splice(0, size);
  const arr = [...q].sort((a, b) => rpOfClient(a) - rpOfClient(b));
  const oldest = Math.max(...arr.map(c => now() - (c.queuedAt || now())));
  let best = null;
  for (let i = 0; i + size <= arr.length; i++) {
    const spread = rpOfClient(arr[i + size - 1]) - rpOfClient(arr[i]);
    if (!best || spread < best.spread) best = { i, spread };
  }
  if (!best) return [];
  if (best.spread > RANK_BAND && oldest < RANK_WIDEN_MS) return [];
  const chosen = arr.slice(best.i, best.i + size);
  for (const c of chosen) { const idx = q.indexOf(c); if (idx >= 0) q.splice(idx, 1); }
  return chosen;
}

function startMatch(key) {
  const mode = qmode(key), ranked = qranked(key);
  const taken = takeGroup(key);
  if (queueTimer.get(key)) { clearTimeout(queueTimer.get(key)); queueTimer.delete(key); }
  if (taken.length < 1) {
    // Ranked band ke bahar hai (ya queue chhoti) — thodi der baad dobara koshish.
    if (qlist(key).length > 0) armTimer(key);
    return;
  }
  startMatchWith(taken, mode, ranked);
  if (qlist(key).length >= targetFor(mode)) startMatch(key);
  else if (qlist(key).length > 0) armTimer(key);
}

function broadcastSnapshot(room) {
  if (room.over) return;
  const players = [];
  for (const rc of room.clients) {
    const s = rc.state, pv = rc._prev;
    const hp = rc.hp == null ? 100 : rc.hp, al = !!rc.alive && !rc.hold, w = s ? s.w || 0 : 0;
    // Epsilon: jo player hil nahi raha aur hp/alive/team nahi badla, use dobara
    // nahi bhejna — BR 20 players me ~90% bandwidth yahin bachta hai.
    if (pv && s && pv.al === al && pv.hp === hp && pv.w === w && pv.team === rc.team
        && Math.abs(s.x - pv.x) < 0.5 && Math.abs(s.y - pv.y) < 0.5 && Math.abs(s.a - pv.a) < 0.01) continue;
    if (!s) { if (pv && pv.al === al && pv.hp === hp) continue; }
    rc._prev = { x: s ? s.x : 0, y: s ? s.y : 0, a: s ? s.a : 0, w, hp, al, team: rc.team };
    players.push({
      pid: rc.pid, team: rc.team, x: s ? s.x : 0, y: s ? s.y : 0, a: s ? s.a : 0,
      hp, al, w,
    });
  }
  // Koi change nahi (score bhi same) → packet hi nahi bhejna.
  const key = room.score.a + ':' + room.score.e;
  if (!players.length && room._scoreKey === key) return;
  room._scoreKey = key;
  // Per-client snapshot: har player ko sirf DUSRON ka state milta hai.
  // (Pehle sabko sabka state milta tha — apna hi state wapas aane se client par
  //  "clone" dikhta tha, aur bandwidth bhi waste hota tha.)
  for (const rc of room.clients) {
    if (!rc.c || !rc.c.ws || rc.c.ws.readyState !== 1) continue;
    const others = players.filter(p => p.pid !== rc.pid);
    if (rc.c.ws.bufferedAmount > BACKLOG_MAX) continue;
    send(rc.c.ws, { t: 'snap', players: others, score: room.score });
  }
}

function roomOf(client) { return client.room && !client.room.over ? client.room : null; }

function onState(rc, m) {
  const x = +m.x || 0, y = +m.y || 0, a = +m.a || 0, w = m.w | 0;
  if (rc.state) {
    const d = Math.hypot(x - rc.state.x, y - rc.state.y);
    if (d > 700) { rc.state = { x: rc.state.x, y: rc.state.y, a, w }; return; }
  }
  rc.state = { x, y, a, w };
  // hp / alive are server-owned — ignore whatever the client claims
}

function onShot(room, rc, m) {
  const msg = { t: 'shot', pid: rc.pid, x: +m.x || 0, y: +m.y || 0, a: +m.a || 0, w: m.w | 0 };
  const s = JSON.stringify(msg);
  for (const other of room.clients) if (other !== rc && other.c && other.c.ws.readyState === 1) { try { other.c.ws.send(s); } catch (_) {} }
}

function onHit(room, rc, m) {
  if (rc.hold || !rc.alive) return;
  const victim = room.clients.find(o => o.pid === m.target);
  if (!victim || victim === rc || !victim.alive || victim.hold) return;
  if (teamMode(room.mode) && victim.team === rc.team) return;
  const t = now();
  rc.hits = (rc.hits || []).filter(ts => t - ts < 250);
  if (rc.hits.length > 30) return;          // shotgun burst is fine, a flood is not
  rc.hits.push(t);
  const dmg = Math.max(1, Math.min(DMG_CAP, +m.dmg || 10));
  const hx = +m.hx || 0, hy = +m.hy || 0;
  if (victim.state && Math.hypot((victim.state.x || 0) - hx, (victim.state.y || 0) - hy) > HIT_SLACK) return;
  if (rc.state && Math.hypot((rc.state.x || 0) - hx, (rc.state.y || 0) - hy) > HIT_REACH) return;
  victim.hp = (victim.hp == null ? 100 : victim.hp) - dmg;
  if (victim.hp > 0) {
    broadcast(room, { t: 'hurt', pid: victim.pid, hp: victim.hp, hx, hy, by: rc.pid });
    return;
  }
  victim.alive = false; victim.hp = 0;
  rc.kills = (rc.kills || 0) + 1;
  if (room.mode === 'br') {
    // Placement: marte waqt kitne alive the — wahi final place (respawn nahi hota).
    victim.place = room.clients.filter(o => o.alive && !o.hold).length + 1;
  }
  if (teamMode(room.mode)) room.score[rc.team] = (room.score[rc.team] || 0) + 1;
  const killMsg = {
    t: 'kill', killer: rc.pid, killerTeam: rc.team, victim: victim.pid, victimTeam: victim.team,
    x: victim.state?.x || hx, y: victim.state?.y || hy, score: room.score,
  };
  broadcast(room, killMsg);
  if (teamMode(room.mode)) {
    const victimRef = victim;
    setTimeout(() => {
      if (room.over) return;
      victimRef.alive = true; victimRef.hp = 100; victimRef.state = null;
      victimRef._prev = null;
      if (victimRef.c) send(victimRef.c.ws, { t: 'respawn' });
      broadcastSnapshot(room);
    }, RESPAWN_MS);
  }
  maybeEnd(room);
}

function maybeEnd(room) {
  if (!room || room.over) return;
  const present = room.clients.filter(rc => !rc.hold);
  if (present.length === 0) { endMatch(room, null, null); return; }
  if (teamMode(room.mode)) {
    const need = room.scoreTarget || TDM_SCORE;
    if (room.score.a >= need || room.score.e >= need) { endMatch(room, room.score.a >= need ? 'a' : 'e'); return; }
    const a = present.filter(rc => rc.team === 'a').length;
    const e = present.filter(rc => rc.team === 'e').length;
    if (a === 0 && e > 0) endMatch(room, 'e');
    else if (e === 0 && a > 0) endMatch(room, 'a');
  } else {
    const alive = present.filter(rc => rc.alive);
    if (alive.length <= 1) endMatch(room, alive[0] ? alive[0].team : null, alive[0] ? alive[0].pid : null);
  }
}

const expectedScore = (mine, opp) => 1 / (1 + Math.pow(10, (opp - mine) / 400));
function xpGainFor(ranked, win, kills) {
  const base = ranked ? 30 : 12;
  const killXp = ranked ? 9 : 3;
  const winXp = ranked ? 55 : 15;
  return Math.max(4, Math.round(base + kills * killXp + (win ? winXp : 0)));
}
// Sab kuch server par: RP Elo-style (BR me placement-based), XP + coins.
function settleMatch(room, winnerTeam, winnerPid) {
  const list = room.clients, mode = room.mode, ranked = !!room.ranked;
  const n = Math.max(2, list.length);
  if (mode === 'br') {
    const survivors = list.filter(rc => rc.alive && !rc.hold);
    survivors.sort((a, b) => (b.kills || 0) - (a.kills || 0));
    survivors.forEach((rc, i) => { rc.place = i + 1; });
    let next = survivors.length + 1;
    list.filter(rc => !survivors.includes(rc))
      .sort((a, b) => (a.place || 999) - (b.place || 999))
      .forEach(rc => { if (!rc.place) rc.place = next++; });
  }
  const out = {};
  for (const rc of list) {
    const p = profileOf(rc.pid, rc.name);
    const prevRp = p.rp || 0;
    const before = rankOf(prevRp), beforeLv = levelOf(p.xp || 0);
    const win = mode === 'br' ? (rc.pid === winnerPid) : (!!winnerTeam && rc.team === winnerTeam);
    let delta = 0;
    if (ranked) {
      if (mode === 'br') {
        const place = rc.place || list.length;
        const s = 1 - (place - 1) / Math.max(1, n - 1);
        delta = Math.round(26 * (s - 0.5));
        if (win) delta = Math.max(delta, 8);
      } else {
        const enemies = list.filter(o => o.team !== rc.team);
        const opp = enemies.length
          ? enemies.reduce((a, o) => a + (profileOf(o.pid, o.name).rp || 0), 0) / enemies.length
          : prevRp;
        const K = mode === 'duel' ? 32 : 24;
        delta = Math.round(K * ((win ? 1 : 0) - expectedScore(prevRp, opp)));
        if (win) delta = Math.max(delta, 4);
        if (!win) delta = Math.min(delta, -3);
      }
      delta = Math.max(-40, Math.min(40, delta));
    }
    p.rp = Math.max(0, prevRp + delta);
    const after = rankOf(p.rp);
    const kills = rc.kills || 0;
    const xpGain = xpGainFor(ranked, win, kills);
    const coinGain = Math.round(xpGain * (ranked ? 0.7 : 0.4));
    p.xp = (p.xp || 0) + xpGain;
    p.coins = (p.coins || 0) + coinGain;
    p.matches = (p.matches || 0) + 1;
    if (win) p.wins = (p.wins || 0) + 1; else p.losses = (p.losses || 0) + 1;
    if (ranked) { if (win) p.rankedWins = (p.rankedWins || 0) + 1; else p.rankedLosses = (p.rankedLosses || 0) + 1; }
    p.kills = (p.kills || 0) + kills;
    if (rc.name) p.name = rc.name;
    p.updatedAt = now();
    persistProfile(rc.pid);
    const afterLv = levelOf(p.xp);
    out[rc.pid] = {
      pid: rc.pid, name: rc.name, team: rc.team, ranked, win, kills,
      place: rc.place || null,
      rpBefore: before.rp, rpAfter: after.rp, rpDelta: after.rp - before.rp,
      rankBefore: before, rankAfter: after,
      xpGain, coins: coinGain, levelBefore: beforeLv.level, levelAfter: afterLv.level,
      level: afterLv, profile: publicProfile(p),
    };
  }
  scheduleSave();
  return out;
}

function endMatch(room, winnerTeam, winnerPid) {
  if (room.over) return;
  room.over = true;
  clearInterval(room.timer);
  const results = settleMatch(room, winnerTeam, winnerPid);
  const standings = room.clients.map(rc => ({
    pid: rc.pid, name: rc.name, team: rc.team, kills: rc.kills || 0,
    place: rc.place || null, win: results[rc.pid] ? results[rc.pid].win : false }));
  standings.sort((a, b) => ((a.place || 99) - (b.place || 99)) || (b.kills - a.kills));
  for (const rc of room.clients) {
    if (rc.holdTimer) clearTimeout(rc.holdTimer);
    if (!rc.c) continue;
    send(rc.c.ws, {
      t: 'matchEnd', winnerTeam: winnerTeam || null, winnerPid: winnerPid || null,
      score: room.score, ranked: !!room.ranked, result: results[rc.pid] || null, standings,
    });
    rc.c.room = null;
    presenceChanged(rc.c);
  }
  rooms.delete(room.id);
  console.log(`[room ${room.id}] ${room.ranked ? 'RANKED' : 'CASUAL'} ${room.mode} ended — winner ${winnerPid || winnerTeam || 'nobody'}`);
}

// Match chhodne wala (rejoin window ke baad bhi wapas nahi aaya) = forfeit.
// Warna ranked me log haar se bachne ke liye app band kar dete.
function applyForfeit(room, rc) {
  if (!rc || rc.__forfeit) return;
  rc.__forfeit = true;
  const p = profileOf(rc.pid, rc.name);
  const prevRp = p.rp || 0;
  if (room.ranked) p.rp = Math.max(0, prevRp - 8);
  p.matches = (p.matches || 0) + 1;
  p.losses = (p.losses || 0) + 1;
  if (room.ranked) p.rankedLosses = (p.rankedLosses || 0) + 1;
  p.updatedAt = now();
  if (STORE_MODE === 'json') scheduleSave(); else persistProfile(rc.pid);
  if (room.ranked) console.log(`[room ${room.id}] forfeit ${rc.pid} — RP ${prevRp} -> ${p.rp}`);
}

function removeHeld(room, rc) {
  if (room.over) return;
  applyForfeit(room, rc);
  room.clients = room.clients.filter(o => o !== rc);
  if (rc.c) rc.c.room = null;
  if (room.clients.length === 0) {
    clearInterval(room.timer); room.over = true; rooms.delete(room.id); return;
  }
  broadcast(room, { t: 'roster', players: rosterOf(room) });
  maybeEnd(room);
}

function dropFromRoom(client) {
  const room = client.room;
  if (!room) return;
  const rc = room.clients.find(r => r.c === client);
  client.room = null;
  if (client.pid) presenceChanged(client);
  if (!rc || room.over) return;
  rc.hold = true;
  rc.c = null;
  if (rc.holdTimer) clearTimeout(rc.holdTimer);
  rc.holdTimer = setTimeout(() => removeHeld(room, rc), REJOIN_MS);
  broadcast(room, { t: 'roster', players: rosterOf(room) });
}

function tryRejoin(client) {
  for (const room of rooms.values()) {
    if (room.over) continue;
    const rc = room.clients.find(r => r.pid === client.pid && r.hold);
    if (!rc) continue;
    if (rc.holdTimer) clearTimeout(rc.holdTimer);
    rc.hold = false;
    rc.holdTimer = null;
    rc._prev = null;
    rc.c = client;
    rc.name = client.name || rc.name;
    client.room = room;
    client.team = rc.team;
    sendMatchStart(rc, room, true);
    return true;
  }
  return false;
}

function onChallenge(client, m) {
  if (!client.pid) return;
  const to = String(m.to || '');
  if (!to || to === client.pid) { send(client.ws, { t: 'notice', msg: 'Khud ko challenge nahi kar sakte.' }); return; }
  const target = directory.get(to);
  if (!target || !target.online || !target.client) { send(client.ws, { t: 'notice', msg: 'Us player ID ka koi online player nahi mila.' }); return; }
  if (target.client.room && !target.client.room.over) { send(client.ws, { t: 'notice', msg: 'Wo player pehle se match mein hai.' }); return; }
  const mode = parseMode(m.mode);
  target.client.incoming = { from: client.pid, fromName: client.name, mode, at: now() };
  // Invite bhejne wala apni lobby me wait karega — accept karte hi dusra player usi lobby me aayega
  let lob = client.lobbyId ? lobbies.get(client.lobbyId) : null;
  if (!lob) lob = createLobby(client);
  lob.mode = mode;
  pushLobby(lob, 'invited');
  send(target.ws, { t: 'challenged', from: client.pid, fromName: client.name, mode });
  send(client.ws, { t: 'notice', msg: 'Challenge bheja gaya.' });
}

function onAccept(client) {
  // Accept = sidha match nahi. Pehle dono ek pre-match lobby me milte hain —
  // wahan chat + mode select hoga, host Start dabayega tabhi match shuru hoga.
  const inc = client.incoming;
  client.incoming = null;
  if (!inc) return;
  const fromInfo = directory.get(inc.from);
  const from = fromInfo && fromInfo.client;
  if (!from || !fromInfo.online) { send(client.ws, { t: 'notice', msg: 'Challenge karne wala ab online nahi hai.' }); return; }
  if ((client.room && !client.room.over) || (from.room && !from.room.over)) {
    send(client.ws, { t: 'notice', msg: 'Dono ka free hona zaroori hai.' }); return;
  }
  let lob = from.lobbyId ? lobbies.get(from.lobbyId) : null;
  if (!lob) { lob = createLobby(from); }
  lob.mode = parseMode(inc.mode);
  joinLobby(client, lob);
}

function onDecline(client) {
  const inc = client.incoming;
  client.incoming = null;
  if (!inc) return;
  const fromInfo = directory.get(inc.from);
  if (fromInfo && fromInfo.online) send(fromInfo.ws, { t: 'notice', msg: (client.name || 'Player') + ' ne challenge decline kar diya.' });
}

// UID se player dhoondho: pehle live directory, phir cloud profile (offline ho to bhi milta hai).
function findPlayer(pid) {
  const id = String(pid || '').trim();
  if (!id) return null;
  const info = directory.get(id);
  const p = profiles.get(id);
  if (!info && !p) return null;
  const name = (info && info.name) || (p && p.name) || 'Player';
  const online = !!(info && info.online);
  return { pid: id, name, online,
           inMatch: !!(info && info.client && info.client.room && !info.client.room.over) };
}
function onFriendRequest(client, m) {
  if (!client.pid) return;
  const to = String(m.to || '').trim();
  if (!/^[1-9]\d{9}$/.test(to)) { send(client.ws, { t: 'notice', msg: 'Player ID 10 digit ka hota hai.' }); return; }
  if (to === client.pid) { send(client.ws, { t: 'notice', msg: 'Khud ko friend request nahi bhej sakte.' }); return; }
  const target = findPlayer(to);
  if (!target) { send(client.ws, { t: 'notice', msg: 'Ye ID nahi mili. Sahi Player ID daalo (friend apni ID copy karke bhejega).' }); return; }
  if (friendsSet(client.pid).has(target.pid)) {
    send(client.ws, { t: 'notice', msg: (target.name || 'Player') + ' pehle se tumhari friend list me hai.' });
    sendFriends(client);
    return;
  }
  pruneRequests(target.pid);
  const rm = reqMap(target.pid);
  if (rm.has(client.pid)) {
    send(client.ws, { t: 'notice', msg: 'Request pehle se bheji hui hai — ' + (target.name || 'Player') + ' online aate hi dekhega.' });
    sendFriends(client);
    return;
  }
  rm.set(client.pid, { fromName: client.name, at: now() });
  socialSave(target.pid);            // request cloud me: restart / offline target, dono safe
  const live = directory.get(target.pid);
  if (live && live.online && live.client) {
    send(live.client.ws, { t: 'friendRequest', from: client.pid, fromName: client.name });
    sendFriends(live.client);
    send(client.ws, { t: 'notice', msg: (target.name || 'Player') + ' ko friend request bhej di.' });
  } else {
    send(client.ws, { t: 'notice', msg: (target.name || 'Player') + ' offline hai — request save ho gayi, online aate hi accept kar payega.' });
  }
  send(client.ws, { t: 'friendRequested', pid: target.pid, name: target.name, online: !!target.online });
  sendFriends(client);
}
function onAcceptFriend(client, m) {
  if (!client.pid) return;
  const from = String(m.from || '');
  pruneRequests(client.pid);
  const rm = reqMap(client.pid);
  if (!rm.has(from)) { send(client.ws, { t: 'notice', msg: 'Ye request ab valid nahi hai.' }); return; }
  rm.delete(from);
  friendsSet(client.pid).add(from); friendsSet(from).add(client.pid);
  // Reverse pending request bhi saaf karo (agar dono ne ek dusre ko bheja tha)
  const rev = friendReqs.get(from); if (rev) rev.delete(client.pid);
  socialSave(client.pid); socialSave(from);   // dono taraf friend list cloud me
  sendFriends(client);
  const fi = directory.get(from);
  if (fi && fi.online && fi.client) {
    sendFriends(fi.client);
    send(fi.client.ws, { t: 'notice', msg: (client.name || 'Player') + ' ne friend request accept kar li.' });
    send(fi.client.ws, { t: 'friendAccepted', pid: client.pid, name: client.name || 'Player' });
  }
  send(client.ws, { t: 'notice', msg: 'Friend add ho gaya.' });
  send(client.ws, { t: 'friendAccepted', pid: from, name: (findPlayer(from) || {}).name || 'Player' });
  notifyFriends(client.pid); notifyFriends(from);
}
function onDeclineFriend(client, m) {
  if (!client.pid) return;
  const from = String(m.from || '');
  reqMap(client.pid).delete(from);
  socialSave(client.pid);            // decline bhi cloud me yaad rahe
  const fi = directory.get(from);
  if (fi && fi.online && fi.client) send(fi.client.ws, { t: 'notice', msg: (client.name || 'Player') + ' ne friend request decline kar di.' });
  sendFriends(client);
}
function onRemoveFriend(client, m) {
  if (!client.pid) return;
  const pid = String(m.pid || '');
  friendsSet(client.pid).delete(pid);
  const other = friendsOf.get(pid); if (other) other.delete(client.pid);
  socialSave(client.pid); socialSave(pid);
  sendFriends(client);
  notifyFriends(pid, null);
  const fi = directory.get(pid);
  if (fi && fi.online && fi.client) sendFriends(fi.client);
}
// Search cloud profiles par chalta hai (offline player bhi milta hai), live directory
// sirf online/in-match status ke liye. Exact UID match sabse upar aata hai.
function onSearch(client, m) {
  const q = String(m.q || '').trim().toLowerCase();
  if (!q) { send(client.ws, { t: 'searchResult', hits: [] }); return; }
  const ids = new Set([...profiles.keys(), ...directory.keys()]);
  const me = client.pid || '';
  const myFriends = me ? friendsSet(me) : null;
  const myReqs = me ? friendReqs.get(me) : null;
  const hits = [];
  for (const id of ids) {
    if (id === me) continue;
    const info = directory.get(id);
    const p = profiles.get(id);
    const name = (info && info.name) || (p && p.name) || 'Player';
    const pidMatch = id.toLowerCase().includes(q);
    const nameMatch = name.toLowerCase().includes(q);
    if (!pidMatch && !nameMatch) continue;
    const req = friendReqs.get(id);
    hits.push({
      pid: id, name,
      online: !!(info && info.online),
      inMatch: !!(info && info.client && info.client.room && !info.client.room.over),
      friend: !!(myFriends && myFriends.has(id)),
      requested: !!(req && me && req.has(me)),
      incoming: !!(myReqs && myReqs.has(id)),
      exact: id === q ? 1 : 0,
    });
  }
  hits.sort((a, b) => (b.exact - a.exact) || (b.online - a.online) || (a.name || '').localeCompare(b.name || ''));
  send(client.ws, { t: 'searchResult', hits: hits.slice(0, 20) });
}

// Cloud UID: device key se pehle se bana UID wapas milta hai, warna naya banta hai.
// Client ka bheja hua pid sirf migration ke liye — aur wahi, jab wo kisi doosri device
// se bound na ho (warna duplicate UID ho jati).
async function resolveUid(m) {
  const device = String((m && m.device) || '').slice(0, 80);
  const claimed = String((m && m.pid) || '').trim();
  let pid = '';
  if (device) {
    const mem = pidByDevice.get(device);
    if (isUid(mem) && profiles.has(mem)) pid = mem;
    else if (STORE_MODE === 'firestore') {
      const d = await FS.getDoc('devices', device).catch(() => null);
      if (d && isUid(String(d.pid))) { pid = String(d.pid); await loadProfile(pid).catch(() => null); }
    }
  }
  if (!pid && isUid(claimed)) {
    const owner = profiles.get(claimed);
    const ownerDevice = owner && owner.device;
    if (!ownerDevice || ownerDevice === device || !device) pid = claimed;
  }
  if (!pid && STORE_MODE === 'firestore') {
    for (let i = 0; i < 6 && !pid; i++) {
      const cand = newUid();
      const doc = await FS.getDoc('players', cand).catch(() => null);
      if (!doc) pid = cand;
    }
  }
  if (!pid) pid = newUid();
  return { pid, device };
}

async function onHello(client, m) {
  const token = typeof m.token === 'string' ? m.token : '';
  if (AUTH_ON && token) {
    const v = await verifyIdToken(token, { clientId: GOOGLE_CLIENT_ID });
    if (!v.ok) {
      send(client.ws, { t: 'authRequired', error: v.error });
      console.log('  Auth: reject (' + v.error + ')');
      return;
    }
    const pid = await pidForGoogle(v.sub, v.name);
    client.pid = pid;
    client.googleSub = v.sub;
    await loadProfile(pid);
    const p = profileOf(pid, v.name);
    p.googleSub = v.sub;
    if (!p.name || p.name === 'Player') p.name = v.name;
    client.name = p.name || v.name;
    claimPid(client, pid, client.name);
    persistProfile(pid);
    return;
  }
  if (AUTH_ON && !ALLOW_GUEST) { send(client.ws, { t: 'authRequired', error: 'login required' }); return; }
  const uidInfo = await resolveUid(m);
  client.pid = uidInfo.pid;
  client.device = uidInfo.device;
  client.name = String(m.name || 'Player').slice(0, 18) || 'Player';
  await loadProfile(client.pid);
  const p = profileOf(client.pid, client.name);
  bindDevice(client.device, client.pid, p);
  if (STORE_MODE === 'firestore' && client.device) {
    FS.setDoc('devices', client.device, { pid: client.pid, updatedAt: now() })
      .catch(e => console.log('  Firestore: device map fail — ' + e.message));
  }
  persistProfile(client.pid);
  claimPid(client, client.pid, client.name);
  if (profiles.has(client.pid)) sendProfile(client);
}

function claimPid(client, pid, name) {
  const prev = directory.get(pid);
  if (prev && prev.client && prev.client !== client) {
    const old = prev.client;
    if (old.room && !old.room.over) {
      const rc = old.room.clients.find(r => r.pid === pid);
      if (rc) {
        if (rc.holdTimer) clearTimeout(rc.holdTimer);
        rc.hold = false; rc.holdTimer = null; rc.c = client; rc.name = name; rc._prev = null;
        client.room = old.room; client.team = rc.team;
        old.room = null;
        try { old.ws.close(); } catch (_) {}
        directory.set(pid, { name, online: true, ws: client.ws, client });
        send(client.ws, { t: 'welcome', pid, id: client.id, name });
        sendMatchStart(rc, client.room, true);
        return;
      }
    }
    leaveQueue(old, true);
    old.room = null;
    try { old.ws.close(); } catch (_) {}
  }
  directory.set(pid, { name, online: true, ws: client.ws, client });
  send(client.ws, { t: 'welcome', pid, id: client.id, name });
  sendProfile(client);   // rank / XP / coins (server-authoritative)
  // Login par: pending friend requests + friends list bhejo (offline requests yahi deliver hongi)
  sendFriends(client);
  notifyFriends(client.pid);
  tryRejoin(client);
}

wss.on('connection', ws => {
  // Nagle OFF: chhote packets ko 40ms (kuch OS par 200ms) rokna = seedha lag.
  // Sabse bada ping fix yahi hai. Socket keepalive dead peers jaldi pakadta hai.
  try { ws._socket.setNoDelay(true); ws._socket.setKeepAlive(true, 10000); } catch (_) {}
  const client = { id: nextId++, ws, pid: null, name: 'Player', room: null, team: null, queuedMode: null, incoming: null, lobbyId: null };
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    if (!m || typeof m.t !== 'string') return;
    switch (m.t) {
      case 'hello': onHello(client, m).catch(e => console.log('hello fail: ' + e.message)); break;
      case 'queue': enqueue(client, parseMode(m.mode), !!m.ranked); break;
      case 'cancel': leaveQueue(client, false); send(ws, { t: 'cancelled' }); break;
      case 'state': { const room = roomOf(client); const rc = room && room.clients.find(r => r.c === client); if (rc && !rc.hold) onState(rc, m); break; }
      case 'shot':  { const room = roomOf(client); const rc = room && room.clients.find(r => r.c === client); if (rc && !rc.hold && rc.alive) onShot(room, rc, m); break; }
      case 'hit':   { const room = roomOf(client); const rc = room && room.clients.find(r => r.c === client); if (rc) onHit(room, rc, m); break; }
      case 'lobbyChat': onLobbyChat(client, m); break;
      case 'lobbyMode': onLobbyMode(client, m); break;
      case 'lobbyStart': onLobbyStart(client); break;
      case 'lobbyLeave': onLobbyLeave(client); break;
      case 'voiceSignal': onVoiceSignal(client, m); break;
      case 'chat': break;   // match me text chat band hai — sirf lobby chat chalti hai, match me mic hai
      case 'challenge': onChallenge(client, m); break;
      case 'accept': onAccept(client); break;
      case 'decline': onDecline(client); break;
      case 'search': onSearch(client, m); break;
      case 'friendRequest': onFriendRequest(client, m); break;
      case 'acceptFriend': onAcceptFriend(client, m); break;
      case 'declineFriend': onDeclineFriend(client, m); break;
      case 'removeFriend': onRemoveFriend(client, m); break;
      case 'getFriends': sendFriends(client); break;
      case 'claimDaily': claimDaily(client); break;
      case 'purchase': purchaseWeapon(client, m); break;
      case 'store': send(client.ws, { t: 'store', items: [...STORE_ITEMS.values()],
        weapons: client.pid ? ownedWeapons(profileOf(client.pid, client.name)) : ['pistol'] }); break;
      case 'ping': send(ws, { t: 'pong', ts: m.ts }); break;
      default: break;
    }
  });
  ws.on('close', () => {
    leaveQueue(client, false);
    leaveCurrentLobby(client, true);
    dropFromRoom(client);
    const info = client.pid && directory.get(client.pid);
    if (info && info.ws === ws) { info.online = false; info.client = info.client === client ? null : info.client; }
    if (client.pid) notifyFriends(client.pid);
  });
  ws.on('error', () => {});
});

// Dead-connection sweep: aadhe-band connections 2 min me saaf.
const keepaliveTimer = setInterval(() => {
  wss.clients.forEach(ws => {
    if (ws.isAlive === false) { try { ws.terminate(); } catch (_) {} return; }
    ws.isAlive = false;
    try { ws.ping(); } catch (_) {}
  });
}, 30000);
keepaliveTimer.unref();

loadProfiles();
httpServer.listen(PORT, () => {
  const html = path.join(ROOT, 'topdown-shooter.html');
  console.log('BLACKOUT multiplayer server running');
  console.log('  Game   : http://localhost:' + PORT + '/');
  console.log('  HTML   : ' + html + (fs.existsSync(html) ? '' : '  (MISSING)'));
  console.log('  TDM    : ' + TDM_TARGET + ' players, min ' + TDM_MIN + ', first to ' + TDM_SCORE);
  console.log('  1v1    : 2 players, starts immediately, first to ' + DUEL_SCORE);
  console.log('  BR     : ' + BR_TARGET + ' players, min ' + BR_MIN);
  console.log('  Store  : ' + STORE_MODE + (STORE_MODE === 'firestore' ? ' (' + FS.projectId + ')' : ' — local JSON'));
  console.log('  Google : ' + (AUTH_ON ? 'login ON' : 'login OFF (guest UID)'));
  console.log('  Data   : ' + DATA_FILE);
});
process.on('SIGTERM', () => { saveProfilesNow(); process.exit(0); });
process.on('SIGINT',  () => { saveProfilesNow(); process.exit(0); });
