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
const REJOIN_MS   = 20000;
const HIT_SLACK   = 180;     // hit marker must land near the victim's last position
const HIT_REACH   = 9000;    // snipers cover a full battle-royale map
const DMG_CAP     = 400;     // above the strongest upgraded gun
const TDM_MAPS    = ['arena', 'crossfire', 'bunker', 'neon'];
const BR_MAPS     = ['wasteland', 'megacity'];

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const httpServer = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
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
const queues = { tdm: [], br: [], duel: [] };
const queueTimer = { tdm: null, br: null, duel: null };
const rooms = new Map();
const lobbies = new Map();     // pre-match lobby: invite -> chat + mode select -> host match start karta hai
const directory = new Map();   // pid -> { name, online, ws, client }
// ---- Friends system (in-memory; server restart par reset) ----
const friendsOf = new Map();      // pid -> Set<friendPid>
const friendReqs = new Map();     // pid -> Map<fromPid, {fromName, at}>  (pending incoming)
const REQUEST_TTL_MS = 7 * 24 * 3600 * 1000;
function friendsSet(pid) { if (!friendsOf.has(pid)) friendsOf.set(pid, new Set()); return friendsOf.get(pid); }
function reqMap(pid) { if (!friendReqs.has(pid)) friendReqs.set(pid, new Map()); return friendReqs.get(pid); }
function pruneRequests(pid) {
  const m = friendReqs.get(pid); if (!m) return;
  const t = now();
  for (const [k, v] of m) if (t - v.at > REQUEST_TTL_MS) m.delete(k);
}
function friendState(pid) {
  const info = directory.get(pid);
  return { pid, name: info ? info.name : null, online: !!(info && info.online),
           inMatch: !!(info && info.client && info.client.room && !info.client.room.over) };
}
function sendFriends(client) {
  if (!client.pid) return;
  pruneRequests(client.pid);
  const friends = [...friendsSet(client.pid)].map(friendState);
  const incoming = [...reqMap(client.pid).entries()].map(([pid, v]) => ({ pid, name: v.fromName, at: v.at }));
  send(client.ws, { t: 'friends', friends, incoming });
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

function pushQueueStatus(mode) {
  const q = queues[mode];
  const names = q.map(c => c.name || 'Player');
  const need = targetFor(mode);
  q.forEach((c, i) => send(c.ws, { t: 'queued', mode, count: q.length, need, min: minFor(mode), names, you: i }));
}

function armTimer(mode) {
  if (queueTimer[mode] || queues[mode].length === 0) return;
  queueTimer[mode] = setTimeout(() => {
    queueTimer[mode] = null;
    if (queues[mode].length >= minFor(mode)) startMatch(mode);
    else pushQueueStatus(mode);
  }, fillMs(mode));
}

// ---------- Pre-match lobby (chat + mode select, host start) ----------
function lobbyMembers(lob) {
  return lob.members.map(pid => {
    const info = directory.get(pid);
    const c = info && info.client;
    return { pid, name: (c && c.name) || (info && info.name) || 'Player',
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
  startMatchWith(present, mode);
}
function onLobbyLeave(client) {
  leaveCurrentLobby(client, false);
  send(client.ws, { t: 'lobbyClosed' });
}
// Voice signaling: sirf match room ke andar members ke beech relay (password nahi, ekdum chhota packet)
function onVoiceSignal(client, m) {
  if (!client.pid) return;
  const room = client.room && !client.room.over ? client.room : null;
  if (!room) return;
  const to = String(m.to || '');
  const target = room.clients.find(rc => rc.pid === to && !rc.hold && rc.c);
  if (!target || to === client.pid) return;
  send(target.c.ws, { t: 'voiceSignal', from: client.pid, kind: String(m.kind || 'offer').slice(0, 16), data: m.data });
}

function enqueue(client, mode) {
  if (!client.pid) { send(client.ws, { t: 'notice', msg: 'Pehle connection ready hone do.' }); return; }
  if (client.room && !client.room.over) { send(client.ws, { t: 'notice', msg: 'Pehle se ek match mein ho.' }); return; }
  leaveCurrentLobby(client, true);
  leaveQueue(client, true);
  client.queuedMode = mode;
  queues[mode].push(client);
  pushQueueStatus(mode);
  if (queues[mode].length >= targetFor(mode)) { startMatch(mode); return; }
  armTimer(mode);
}

function leaveQueue(client, silent) {
  for (const mode of ['tdm', 'br', 'duel']) {
    const i = queues[mode].indexOf(client);
    if (i >= 0) { queues[mode].splice(i, 1); if (!silent) pushQueueStatus(mode); }
  }
  client.queuedMode = null;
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
    team: rc.team, spawnIndex: rc.spawnIndex, roster: rosterOf(room),
    scoreTarget: scoreFor(room.mode),
  };
  if (rejoin && rc.state && !rc.hold) {
    msg.x = rc.state.x; msg.y = rc.state.y; msg.hp = rc.hp; msg.alive = !!rc.alive;
  }
  send(rc.c.ws, msg);
}

function presenceChanged(client) { if (client.pid) notifyFriends(client.pid); }

function startMatchWith(taken, mode) {
  if (!taken.length) return;
  const roomId = uid();
  const maps = mode === 'br' ? BR_MAPS : TDM_MAPS;
  const mapId = maps[Math.floor(Math.random() * maps.length)];
  const room = {
    id: roomId, mode, mapId, seed: (Math.random() * 0x7fffffff) | 0,
    clients: [], score: { a: 0, e: 0 }, scoreTarget: scoreFor(mode),
    over: false, startedAt: now(), timer: null,
  };
  taken.forEach((c, i) => {
    const team = mode === 'br' ? 'f' : (i % 2 === 0 ? 'a' : 'e');
    const rc = { c, team, pid: c.pid, name: c.name || 'Player', spawnIndex: i, hp: 100, alive: true, state: null, hold: false, holdTimer: null, hits: [] };
    room.clients.push(rc);
    c.room = room; c.team = team; c.queuedMode = null;
  });
  rooms.set(roomId, room);
  for (const rc of room.clients) sendMatchStart(rc, room, false);
  for (const c of taken) presenceChanged(c);
  room.timer = setInterval(() => broadcastSnapshot(room), SNAP_MS);
  console.log(`[room ${roomId}] ${mode.toUpperCase()} started — ${taken.length} player(s), map ${mapId}`);
}

function startMatch(mode) {
  const taken = queues[mode].splice(0, targetFor(mode));
  if (queueTimer[mode]) { clearTimeout(queueTimer[mode]); queueTimer[mode] = null; }
  if (taken.length < 1) return;
  startMatchWith(taken, mode);
  if (queues[mode].length >= targetFor(mode)) startMatch(mode);
  else if (queues[mode].length > 0) armTimer(mode);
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

function endMatch(room, winnerTeam, winnerPid) {
  if (room.over) return;
  room.over = true;
  clearInterval(room.timer);
  for (const rc of room.clients) {
    if (rc.holdTimer) clearTimeout(rc.holdTimer);
    if (rc.c) { send(rc.c.ws, { t: 'matchEnd', winnerTeam: winnerTeam || null, winnerPid: winnerPid || null, score: room.score }); rc.c.room = null; presenceChanged(rc.c); }
  }
  rooms.delete(room.id);
  console.log(`[room ${room.id}] ended — winner ${winnerPid || winnerTeam || 'nobody'}`);
}

function removeHeld(room, rc) {
  if (room.over) return;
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

function onFriendRequest(client, m) {
  if (!client.pid) return;
  const to = String(m.to || '').trim();
  if (!to || to === client.pid) { send(client.ws, { t: 'notice', msg: 'Khud ko friend request nahi bhej sakte.' }); return; }
  if (friendsSet(client.pid).has(to)) { send(client.ws, { t: 'notice', msg: 'Ye player pehle se tumhari friend list me hai.' }); return; }
  // PID kabhi server par aaya hi nahi ho to bhi accept karna useless hoga —
  // lekin jo player pehle login kar chuka hai (directory me hai, ab offline hai)
  // use request store hogi aur next login par notification dikhegi.
  const target = directory.get(to);
  if (!target) { send(client.ws, { t: 'notice', msg: 'Ye ID nahi mili. Sahi Player ID daalo (friend apni ID copy karke bhejega).' }); return; }
  pruneRequests(to);
  const rm = reqMap(to);
  if (rm.has(client.pid)) { send(client.ws, { t: 'notice', msg: 'Request pehle se bheji hui hai.' }); return; }
  rm.set(client.pid, { fromName: client.name, at: now() });
  if (target.online && target.client) {
    send(target.client.ws, { t: 'friendRequest', from: client.pid, fromName: client.name });
    send(client.ws, { t: 'notice', msg: (target.name || 'Player') + ' ko friend request bhej di.' });
  } else {
    send(client.ws, { t: 'notice', msg: (target.name || 'Player') + ' offline hai — game kholte hi request dikhegi.' });
  }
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
  sendFriends(client);
  const fi = directory.get(from);
  if (fi && fi.online && fi.client) { sendFriends(fi.client); send(fi.client.ws, { t: 'notice', msg: (client.name || 'Player') + ' ne friend request accept kar li.' }); }
  send(client.ws, { t: 'notice', msg: 'Friend add ho gaya.' });
  notifyFriends(client.pid); notifyFriends(from);
}
function onDeclineFriend(client, m) {
  if (!client.pid) return;
  const from = String(m.from || '');
  reqMap(client.pid).delete(from);
  const fi = directory.get(from);
  if (fi && fi.online && fi.client) send(fi.client.ws, { t: 'notice', msg: (client.name || 'Player') + ' ne friend request decline kar di.' });
  sendFriends(client);
}
function onRemoveFriend(client, m) {
  if (!client.pid) return;
  const pid = String(m.pid || '');
  friendsSet(client.pid).delete(pid);
  const other = friendsOf.get(pid); if (other) other.delete(client.pid);
  sendFriends(client);
  notifyFriends(pid, null);
  const fi = directory.get(pid);
  if (fi && fi.online && fi.client) sendFriends(fi.client);
}
function onSearch(client, m) {
  const q = String(m.q || '').toLowerCase();
  const hits = [];
  for (const [pid, info] of directory) {
    if (!q || pid.toLowerCase().includes(q) || (info.name || '').toLowerCase().includes(q)) {
      hits.push({ pid, name: info.name, online: !!info.online });
    }
    if (hits.length >= 20) break;
  }
  send(client.ws, { t: 'searchResult', hits });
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
        send(client.ws, { t: 'welcome', pid, id: client.id });
        sendMatchStart(rc, client.room, true);
        return;
      }
    }
    leaveQueue(old, true);
    old.room = null;
    try { old.ws.close(); } catch (_) {}
  }
  directory.set(pid, { name, online: true, ws: client.ws, client });
  send(client.ws, { t: 'welcome', pid, id: client.id });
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
      case 'hello': {
        client.pid = String(m.pid || ('guest-' + client.id)).slice(0, 40);
        client.name = String(m.name || 'Player').slice(0, 18) || 'Player';
        claimPid(client, client.pid, client.name);
        break;
      }
      case 'queue': enqueue(client, parseMode(m.mode)); break;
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

httpServer.listen(PORT, () => {
  const html = path.join(ROOT, 'topdown-shooter.html');
  console.log('BLACKOUT multiplayer server running');
  console.log('  Game   : http://localhost:' + PORT + '/');
  console.log('  HTML   : ' + html + (fs.existsSync(html) ? '' : '  (MISSING)'));
  console.log('  TDM    : ' + TDM_TARGET + ' players, min ' + TDM_MIN + ', first to ' + TDM_SCORE);
  console.log('  1v1    : 2 players, starts immediately, first to ' + DUEL_SCORE);
  console.log('  BR     : ' + BR_TARGET + ' players, min ' + BR_MIN);
});
