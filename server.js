'use strict';
// Lucky Bingo Pro — real-time server (Node.js + WebSockets).
// One process, event-driven: hundreds of players per instance, no thread pool to exhaust.
const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { WebSocketServer } = require('ws');
const G = require('./src/game');

const PORT = parseInt(process.env.PORT || '5000', 10);
const PUBLIC = path.join(__dirname, 'public');
const FLUSH_MS = 40; // coalesce bursts (e.g. 30 players marking at once) into one update
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

// ---------- static files (cached in memory, gzip for text) ----------
const fileCache = new Map();
function loadStatic(rel) {
  const full = path.normalize(path.join(PUBLIC, rel));
  if (!full.startsWith(PUBLIC + path.sep) && full !== PUBLIC) return null;
  if (fileCache.has(full)) return fileCache.get(full);
  let body;
  try { if (!fs.statSync(full).isFile()) return null; body = fs.readFileSync(full); } catch { return null; }
  const ext = path.extname(full).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  const gz = /text|json|javascript|svg/.test(type) ? zlib.gzipSync(body) : null;
  const entry = { body, gz, type, ext };
  fileCache.set(full, entry);
  return entry;
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  let p = decodeURIComponent(url.pathname);
  if (p === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, rooms: G.rooms.size, sockets: wss.clients.size, uptime: Math.round(process.uptime()) }));
  }
  if (p === '/' || p === '') p = '/index.html';
  const f = loadStatic(p);
  if (!f) {
    // audio clips are optional: the browser falls back to built-in speech
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Cache-Control': p.startsWith('/audio/') ? 'public, max-age=300' : 'no-store' });
    return res.end('Not found');
  }
  const headers = {
    'Content-Type': f.type,
    'Cache-Control': f.ext === '.html' ? 'no-cache' : (p.startsWith('/audio/') ? 'public, max-age=604800' : 'public, max-age=3600'),
    'X-Content-Type-Options': 'nosniff',
  };
  if (f.gz && /\bgzip\b/.test(req.headers['accept-encoding'] || '')) {
    headers['Content-Encoding'] = 'gzip'; headers['Vary'] = 'Accept-Encoding';
    res.writeHead(200, headers); return res.end(req.method === 'HEAD' ? undefined : f.gz);
  }
  res.writeHead(200, headers); res.end(req.method === 'HEAD' ? undefined : f.body);
});

// ---------- websocket layer ----------
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 8 * 1024, perMessageDeflate: false });

function send(ws, obj) { if (ws.readyState === 1) ws.send(typeof obj === 'string' ? obj : JSON.stringify(obj)); }

const pending = new Set();
let flushTimer = null;
function schedule(room) {
  pending.add(room);
  if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
}
function flush() {
  flushTimer = null;
  for (const room of pending) {
    if (!G.rooms.has(room.code)) continue;
    if (room.dirty) {
      room.dirty = false;
      const msg = JSON.stringify({ t: 'room', room: G.sharedState(room) }); // built once for everyone
      for (const p of room.players.values()) for (const ws of p.sockets) send(ws, msg);
    }
    for (const p of room.players.values()) {
      if (!p.dirty) continue;
      p.dirty = false;
      const msg = JSON.stringify({ t: 'me', me: G.privateState(room, p) });
      for (const ws of p.sockets) send(ws, msg);
    }
  }
  pending.clear();
}

function attach(ws, room, player) {
  if (ws.session) detach(ws);
  ws.session = { code: room.code, pid: player.id };
  const wasOffline = player.sockets.size === 0;
  player.sockets.add(ws);
  player.lastSeen = Date.now();
  if (wasOffline) room.dirty = true; // online indicator / readiness changed
  // send a full snapshot right away to this socket only
  send(ws, { t: 'welcome', token: player.token, pid: player.id });
  send(ws, { t: 'room', room: G.sharedState(room) });
  send(ws, { t: 'me', me: G.privateState(room, player) });
  schedule(room);
}

function detach(ws) {
  const s = ws.session; ws.session = null;
  if (!s) return;
  const room = G.rooms.get(s.code); const p = room && room.players.get(s.pid);
  if (!p) return;
  p.sockets.delete(ws); p.lastSeen = Date.now();
  if (p.sockets.size === 0) { room.dirty = true; schedule(room); }
}

function current(ws) {
  const s = ws.session; if (!s) return null;
  const room = G.rooms.get(s.code); const player = room && room.players.get(s.pid);
  return player ? { room, player } : null;
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.bucket = { tokens: 30, at: Date.now() };
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('close', () => detach(ws));
  ws.on('error', () => {});
  ws.on('message', (raw) => {
    // simple rate limit: 30 burst, 15/sec refill
    const b = ws.bucket, t = Date.now();
    b.tokens = Math.min(30, b.tokens + ((t - b.at) / 1000) * 15); b.at = t;
    if (b.tokens < 1) return send(ws, { t: 'ack', rid: null, ok: false, error: 'Too many actions, slow down.' });
    b.tokens -= 1;

    let msg; try { msg = JSON.parse(raw); } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;
    const rid = msg.rid ?? null;
    const ack = (ok, extra = {}) => send(ws, { t: 'ack', rid, ok, ...extra });
    try {
      if (msg.t === 'ping') return send(ws, { t: 'pong', at: msg.at });
      if (msg.t === 'create') { const { room, player } = G.createRoom(msg); attach(ws, room, player); return ack(true); }
      if (msg.t === 'join') { const { room, player } = G.joinRoom(msg); attach(ws, room, player); return ack(true); }
      if (msg.t === 'resume') {
        const r = G.resolveToken(msg.token);
        if (!r) return ack(false, { error: 'Room session expired.', expired: true });
        attach(ws, r.room, r.player); return ack(true);
      }
      const cur = current(ws);
      if (!cur) return ack(false, { error: 'Not connected to a room.', expired: true });
      const fn = G.actions[msg.t];
      if (!fn) return ack(false, { error: 'Unknown action.' });
      const out = fn(cur.room, cur.player, msg) || {};
      if (msg.t === 'leave') {
        ws.session = null;
        if (!out.closed) schedule(cur.room);
        return ack(true, out);
      }
      schedule(cur.room);
      ack(true, out);
    } catch (e) {
      if (e instanceof G.GameError) return ack(false, { error: e.message });
      console.error('action failed', msg.t, e);
      ack(false, { error: 'Server error.' });
    }
  });
});

// ---------- server clock: auto caller, timeouts, keep-alive ----------
setInterval(() => {
  const t = Date.now();
  for (const room of G.rooms.values()) {
    try { if (G.tickRoom(room, t)) schedule(room); } catch (e) { console.error('tick failed', room.code, e); }
  }
}, 250);

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false; ws.ping();
  }
  G.sweep();
}, 20_000);

server.listen(PORT, '0.0.0.0', () => console.log(`Lucky Bingo Pro listening on :${PORT}`));

module.exports = { server, wss };
