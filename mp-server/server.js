/* ============================================================
   BLACKOUT — Multiplayer server
   ------------------------------------------------------------
   Node + `ws`.  Two jobs:
     1. serve the static game files (so every client shares one origin)
     2. run the real-player matchmaking + relay for "Multiplayer Mode"
        - TDM  : two squads of real players (target 10, starts with >=2)
        - BR   : one big free-for-all, up to 20 real players
   Movement is client-authoritative; the server keeps the roster, the
   score, and an hp tally, then broadcasts snapshots ~20 times a second.
   Player IDs are persistent, so a future "search player ID & challenge"
   feature only needs to look in the `directory` map below.
   ============================================================ */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

/* ---------------- config ---------------- */
const num = (v, d) => (v != null && v !== '' && !Number.isNaN(Number(v))) ? Number(v) : d;
const PORT        = num(process.env.PORT, 8080);
const ROOT        = path.resolve(__dirname, '..');   // workspace root (holds the .html)
const TDM_TEAM    = num(process.env.MP_TDM_TEAM, 5);  // players per squad -> target = TDM_TEAM * 2
const TDM_TARGET  = num(process.env.MP_TDM_TARGET, TDM_TEAM * 2);
const TDM_MIN     = num(process.env.MP_TDM_MIN, 2);   // fill-timeout floor (1v1 works)
const BR_TARGET   = num(process.env.MP_BR_TARGET, 20);
const BR_MIN      = num(process.env.MP_BR_MIN, 2);
const TDM_FILL_MS = num(process.env.MP_TDM_FILL_MS, 12000);  // hold queue before starting with whoever is there
const BR_FILL_MS  = num(process.env.MP_BR_FILL_MS, 18000);
const TDM_SCORE   = 25;                               // first squad to this many kills wins
const RESPAWN_MS  = 3000;                             // TDM respawn delay
const SNAP_MS     = 50;                               // snapshot broadcast rate (20 Hz)
const TDM_MAPS    = ['arena', 'crossfire', 'bunker', 'neon'];
const BR_MAPS     = ['wasteland', 'megacity'];

/* ---------------- static file server ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
               '.css': 'text/css; charset=utf-8', '.json': 'application/json',
               '.png': 'image/png', '.jpg': 'image/jpeg', '.svg': 'image/svg+xml',
               '.ico': 'image/x-icon' };
const httpServer = http.createServer((req, res) => {
  const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
  let rel = urlPath === '/' ? '/topdown-shooter.html' : urlPath;
  const file = path.join(ROOT, rel);
  if (!file.startsWith(ROOT)) { res.writeHead(403); res.end('forbidden'); return; }
  fs.readFile(file, (err, buf) => {
    if (err) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(buf);
  });
});

/* ---------------- state ---------------- */
const wss = new WebSocketServer({ server: httpServer });
let nextId = 1;
const queues = { tdm: [], br: [] };   // arrays of client records waiting for a match
let queueTimer = { tdm: null, br: null };
const rooms = new Map();              // roomId -> room
const directory = new Map();          // pid -> { name, online, ws }  (future: search + challenge)

const uid = () => Math.random().toString(36).slice(2, 10);
const now = () => Date.now();
const send = (ws, obj) => { if (ws && ws.readyState === 1) { try { ws.send(JSON.stringify(obj)); } catch (_) {} } };

/* ---------------- matchmaking ---------------- */
function targetFor(mode) { return mode === 'br' ? BR_TARGET : TDM_TARGET; }
function minFor(mode)    { return mode === 'br' ? BR_MIN    : TDM_MIN; }

function queueCount(mode) { return queues[mode].length; }

function pushQueueStatus(mode) {
  const q = queues[mode];
  const need = targetFor(mode);
  for (const c of q) send(c.ws, { t: 'queued', mode, count: q.length, need, min: minFor(mode) });
}

function enqueue(client, mode) {
  leaveQueue(client, true);
  client.queuedMode = mode;
  queues[mode].push(client);
  pushQueueStatus(mode);
  if (queues[mode].length >= targetFor(mode)) { startMatch(mode); return; }
  if (!queueTimer[mode]) {
    queueTimer[mode] = setTimeout(() => {
      queueTimer[mode] = null;
      if (queues[mode].length >= minFor(mode)) startMatch(mode);
      else pushQueueStatus(mode);   // still too few — keep waiting, refresh the count
    }, mode === 'br' ? BR_FILL_MS : TDM_FILL_MS);
  }
}

function leaveQueue(client, silent) {
  for (const mode of ['tdm', 'br']) {
    const i = queues[mode].indexOf(client);
    if (i >= 0) { queues[mode].splice(i, 1); if (!silent) pushQueueStatus(mode); }
  }
  client.queuedMode = null;
}

function startMatch(mode) {
  const taken = queues[mode].splice(0, targetFor(mode));
  if (queueTimer[mode]) { clearTimeout(queueTimer[mode]); queueTimer[mode] = null; }
  if (taken.length < 1) return;
  const roomId = uid();
  const mapId = (mode === 'br' ? BR_MAPS : TDM_MAPS)[Math.floor(Math.random() * (mode === 'br' ? BR_MAPS : TDM_MAPS).length)];
  const room = {
    id: roomId, mode, mapId, seed: (Math.random() * 0x7fffffff) | 0,
    clients: [], score: { a: 0, e: 0 }, over: false, startedAt: now(), timer: null,
  };
  taken.forEach((c, i) => {
    const team = mode === 'br' ? 'f' : (i % 2 === 0 ? 'a' : 'e');
    room.clients.push({ c, team, pid: c.pid, spawnIndex: i, hp: 100, alive: true });
    c.room = room; c.team = team; c.queuedMode = null;
  });
  const roster = room.clients.map(rc => ({ pid: rc.pid, name: rc.c.name, team: rc.team, spawnIndex: rc.spawnIndex }));
  for (const rc of room.clients) {
    send(rc.c.ws, {
      t: 'matchStart', room: roomId, mode, mapId, seed: room.seed,
      team: rc.team, spawnIndex: rc.spawnIndex, roster, scoreTarget: mode === 'tdm' ? TDM_SCORE : 0,
    });
  }
  rooms.set(roomId, room);
  room.timer = setInterval(() => broadcastSnapshot(room), SNAP_MS);
  console.log(`[room ${roomId}] ${mode.toUpperCase()} started — ${roster.length} player(s), map ${mapId}, seed ${room.seed}`);
}

/* ---------------- snapshots ---------------- */
function broadcastSnapshot(room) {
  if (room.over) return;
  const players = room.clients.map(rc => {
    const s = rc.state || { x: 0, y: 0, a: 0, hp: rc.hp == null ? 100 : rc.hp, w: 0 };
    return { pid: rc.pid, team: rc.team, x: s.x, y: s.y, a: s.a, hp: rc.hp == null ? 100 : rc.hp, al: !!rc.alive, w: s.w || 0 };
  });
  const msg = { t: 'snap', players, score: room.score };
  for (const rc of room.clients) send(rc.c.ws, msg);
}

/* ---------------- in-room messages ---------------- */
function roomOf(client) { return client.room && !client.room.over ? client.room : null; }

function onState(rc, m) {
  rc.state = { x: +m.x || 0, y: +m.y || 0, a: +m.a || 0, w: m.w | 0 };
  if (typeof m.hp === 'number') rc.hp = m.hp;   // client-authoritative hp seed (server tracks the rest)
  if (typeof m.al === 'boolean') rc.alive = m.al;
}

function onShot(room, rc, m) {
  for (const other of room.clients) {
    if (other === rc) continue;
    send(other.c.ws, { t: 'shot', pid: rc.pid, x: +m.x || 0, y: +m.y || 0, a: +m.a || 0, w: m.w | 0 });
  }
}

function onHit(room, rc, m) {
  const victim = room.clients.find(o => o.pid === m.target);
  if (!victim || victim === rc || !victim.alive) return;
  if (room.mode === 'tdm' && victim.team === rc.team) return;   // no friendly fire
  const dmg = Math.max(1, Math.min(120, +m.dmg || 10));
  const hx = +m.hx || victim.state?.x || 0, hy = +m.hy || victim.state?.y || 0;
  victim.hp = (victim.hp == null ? 100 : victim.hp) - dmg;
  if (victim.hp > 0) {
    for (const other of room.clients) send(other.c.ws, { t: 'hurt', pid: victim.pid, hp: victim.hp, hx, hy, by: rc.pid });
    return;
  }
  // killed
  victim.alive = false; victim.hp = 0;
  if (room.mode === 'tdm') { room.score[rc.team] = (room.score[rc.team] || 0) + 1; }
  const killMsg = { t: 'kill', killer: rc.pid, killerTeam: rc.team, victim: victim.pid, victimTeam: victim.team, x: victim.state?.x || 0, y: victim.state?.y || 0, score: room.score };
  for (const other of room.clients) send(other.c.ws, killMsg);
  // schedule TDM respawn
  if (room.mode === 'tdm') {
    setTimeout(() => {
      if (room.over) return;
      victim.alive = true; victim.hp = 100;
      send(victim.c.ws, { t: 'respawn' });
      broadcastSnapshot(room);
    }, RESPAWN_MS);
  }
  // win condition
  const T = room.mode === 'tdm' ? TDM_SCORE : Infinity;
  if (room.score.a >= T || room.score.e >= T) endMatch(room, room.score.a >= T ? 'a' : 'e');
  else if (room.mode === 'br') {
    const alive = room.clients.filter(o => o.alive);
    if (alive.length <= 1) endMatch(room, alive[0] ? alive[0].team : null, alive[0] ? alive[0].pid : null);
  }
}

function endMatch(room, winnerTeam, winnerPid) {
  if (room.over) return;
  room.over = true;
  clearInterval(room.timer);
  const msg = { t: 'matchEnd', winnerTeam: winnerTeam || null, winnerPid: winnerPid || null, score: room.score };
  for (const rc of room.clients) { send(rc.c.ws, msg); rc.c.room = null; }
  rooms.delete(room.id);
  console.log(`[room ${room.id}] ended — winner ${winnerPid || winnerTeam || 'nobody'}`);
}

function dropFromRoom(client) {
  const room = client.room;
  if (!room) return;
  room.clients = room.clients.filter(rc => rc.c !== client);
  client.room = null;
  if (room.clients.length === 0) { clearInterval(room.timer); room.over = true; rooms.delete(room.id); return; }
  const msg = { t: 'roster', players: room.clients.map(rc => ({ pid: rc.pid, name: rc.c.name, team: rc.team, alive: rc.alive !== false })) };
  for (const rc of room.clients) send(rc.c.ws, msg);
}

/* ---------------- challenge relay (future feature hook) ---------------- */
function onChallenge(client, m) {
  const target = directory.get(m.to);
  if (!target || !target.online) { send(client.ws, { t: 'notice', msg: 'Us player ID ka koi online player nahi mila.' }); return; }
  send(target.ws, { t: 'challenged', from: client.pid, fromName: client.name, mode: m.mode || 'tdm' });
  send(client.ws, { t: 'notice', msg: 'Challenge bheja gaya.' });
}
function onSearch(client, m) {
  const q = (m.q || '').toLowerCase();
  const hits = [];
  for (const [pid, info] of directory) {
    if (pid.toLowerCase().includes(q) || (info.name || '').toLowerCase().includes(q)) hits.push({ pid, name: info.name, online: !!info.online });
    if (hits.length >= 20) break;
  }
  send(client.ws, { t: 'searchResult', hits });
}

/* ---------------- websocket wiring ---------------- */
wss.on('connection', ws => {
  const client = { id: nextId++, ws, pid: null, name: 'Player', room: null, team: null, queuedMode: null, state: null, hp: 100, alive: true };
  ws.on('message', raw => {
    let m; try { m = JSON.parse(raw); } catch (_) { return; }
    if (!m || typeof m.t !== 'string') return;
    switch (m.t) {
      case 'hello': {
        client.pid = String(m.pid || ('guest-' + client.id)).slice(0, 40);
        client.name = String(m.name || 'Player').slice(0, 18) || 'Player';
        directory.set(client.pid, { name: client.name, online: true, ws });
        send(ws, { t: 'welcome', pid: client.pid, id: client.id });
        break;
      }
      case 'queue': enqueue(client, m.mode === 'br' ? 'br' : 'tdm'); break;
      case 'cancel': leaveQueue(client, false); send(ws, { t: 'cancelled' }); break;
      case 'state': { const room = roomOf(client); const rc = room && room.clients.find(r => r.c === client); if (rc) onState(rc, m); break; }
      case 'shot': { const room = roomOf(client); const rc = room && room.clients.find(r => r.c === client); if (rc) onShot(room, rc, m); break; }
      case 'hit': { const room = roomOf(client); const rc = room && room.clients.find(r => r.c === client); if (rc) onHit(room, rc, m); break; }
      case 'chat': { const room = roomOf(client); if (room) { const msg = { t: 'chat', pid: client.pid, name: client.name, msg: String(m.msg || '').slice(0, 140) }; for (const rc of room.clients) send(rc.c.ws, msg); } break; }
      case 'challenge': onChallenge(client, m); break;
      case 'search': onSearch(client, m); break;
      case 'ping': send(ws, { t: 'pong', ts: m.ts }); break;
      default: break;
    }
  });
  ws.on('close', () => {
    leaveQueue(client, false);
    dropFromRoom(client);
    if (client.pid && directory.get(client.pid)?.ws === ws) directory.get(client.pid).online = false;
  });
  ws.on('error', () => {});
});

httpServer.listen(PORT, () => {
  console.log(`BLACKOUT multiplayer server running`);
  console.log(`  Game   : http://localhost:${PORT}/  (ya LAN IP:${PORT} doosre devices ke liye)`);
  console.log(`  TDM    : ${TDM_TARGET} players (${TDM_TEAM}v${TDM_TEAM}), min ${TDM_MIN}`);
  console.log(`  BR     : ${BR_TARGET} players, min ${BR_MIN}`);
});
