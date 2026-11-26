'use strict';
// Pure game logic for Lucky Bingo Pro. No networking here, so it is easy to test.
const crypto = require('crypto');
const TEXT = require('../shared/announcements.json');

const LAYOUTS = {};
for (const [k, v] of Object.entries(TEXT.layouts)) LAYOUTS[+k] = v.map(([l, lo, hi]) => ({ letter: l, lo, hi }));
const TOTALS = { 3: 15, 4: 35, 5: 75 };
const PRIZE_KEYS = ['row', 'column', 'diagonal', 'all_out'];
const PRIZE_LABELS = { row: 'Row', column: 'Column', diagonal: 'Diagonal', all_out: 'All Out' };
const DEFAULT_PRIZES = { row: 10, column: 10, diagonal: 10, all_out: 30 };
const AUTO_INTERVALS = [3, 5, 8, 10, 15];
const MIN_PLAYERS = 2;
const MAX_PLAYERS = Math.max(2, parseInt(process.env.MAX_PLAYERS || '50', 10));
const MAX_READY_WAIT_MS = 25_000;
const FIRST_CALL_DELAY_MS = 1_500;
const HOST_HANDOVER_MS = 45_000; // offline host is replaced so manual games never freeze
const ROOM_IDLE_TTL_MS = 2 * 60 * 60 * 1000; // delete rooms nobody is connected to

const rooms = new Map(); // code -> room
const tokens = new Map(); // token -> { code, pid }

const now = () => Date.now();
const id = (bytes = 12) => crypto.randomBytes(bytes).toString('hex');
const randInt = (n) => crypto.randomInt(n);
const cleanName = (v) => String(v ?? '').trim().split(/\s+/).join(' ').slice(0, 24);
function cleanMoney(v, def) {
  const a = Math.round(Number(v) * 100) / 100;
  return Number.isFinite(a) && a >= 0 && a <= 1_000_000 ? a : def;
}
const round2 = (v) => Math.round(v * 100) / 100;

function sample(lo, hi, k) {
  const arr = [];
  for (let i = lo; i <= hi; i++) arr.push(i);
  for (let i = arr.length - 1; i > 0; i--) { const j = randInt(i + 1); [arr[i], arr[j]] = [arr[j], arr[i]]; }
  return arr.slice(0, k);
}

function letterFor(n, size) {
  for (const c of LAYOUTS[size]) if (n >= c.lo && n <= c.hi) return c.letter;
  return '?';
}

function announcementText(n, size) {
  return `${letterFor(n, size)}. ${TEXT.numberWords[n]}. ${TEXT.special[n] || ''}`.trim();
}

function makeCard(size) {
  const cols = LAYOUTS[size].map((c) => sample(c.lo, c.hi, size));
  const card = [];
  for (let r = 0; r < size; r++) {
    const row = [];
    for (let c = 0; c < size; c++) row.push({ value: cols[c][r], free: false });
    card.push(row);
  }
  if (size % 2) { const m = size >> 1; card[m][m] = { value: 'FREE', free: true }; }
  return card;
}
const cardKey = (card) => card.flat().filter((c) => !c.free).map((c) => c.value).join(',');

function uniqueCard(room) {
  const existing = new Set([...room.players.values()].map((p) => cardKey(p.card)));
  for (let i = 0; i < 1000; i++) { const c = makeCard(room.cardSize); if (!existing.has(cardKey(c))) return c; }
  return makeCard(room.cardSize);
}

function cardNumbers(card) { return new Set(card.flat().filter((c) => !c.free).map((c) => c.value)); }

function patterns(player, calledSet) {
  const card = player.card, n = card.length;
  const g = card.map((row) => row.map((c) => c.free || (player.marked.has(c.value) && calledSet.has(c.value))));
  const rows = [], cols = [], diags = [];
  for (let i = 0; i < n; i++) {
    if (g[i].every(Boolean)) rows.push(i);
    if (g.every((r) => r[i])) cols.push(i);
  }
  if (g.every((r, i) => r[i])) diags.push('main');
  if (g.every((r, i) => r[n - 1 - i])) diags.push('reverse');
  return { row: rows, column: cols, diagonal: diags, all_out: g.every((r) => r.every(Boolean)) ? [true] : [] };
}

function roomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I confusion
  for (;;) {
    let c = '';
    for (let i = 0; i < 5; i++) c += chars[randInt(chars.length)];
    if (!rooms.has(c)) return c;
  }
}

function newPlayer(room, name) {
  const p = {
    id: id(8), token: id(24), name, card: null, nums: null, marked: new Set(),
    earnings: 0, wins: 0, roundClaims: [], sockets: new Set(), lastSeen: now(), dirty: true,
  };
  p.card = room ? uniqueCard(room) : null;
  if (p.card) p.nums = cardNumbers(p.card);
  return p;
}

// ---------- room lifecycle ----------
function createRoom(data) {
  const name = cleanName(data.name);
  if (!name) throw new GameError('Enter your name.');
  const size = parseInt(data.cardSize, 10);
  if (!LAYOUTS[size]) throw new GameError('Invalid card size.');
  const maxPlayers = parseInt(data.maxPlayers, 10);
  if (!(maxPlayers >= MIN_PLAYERS && maxPlayers <= MAX_PLAYERS)) throw new GameError(`Players must be ${MIN_PLAYERS} to ${MAX_PLAYERS}.`);
  const callMode = data.callMode === 'manual' ? 'manual' : 'auto';
  const iv = parseInt(data.autoInterval, 10);
  const prizesIn = data.prizes || {};
  const room = {
    code: roomCode(), hostId: null, status: 'lobby', cardSize: size, maxPlayers, callMode,
    autoInterval: AUTO_INTERVALS.includes(iv) ? iv : 5,
    prizeAmounts: Object.fromEntries(PRIZE_KEYS.map((k) => [k, cleanMoney(prizesIn[k], DEFAULT_PRIZES[k])])),
    roundNumber: 1, roundHistory: [], players: new Map(), called: [], calledSet: new Set(), available: [],
    callDeadline: 0, readySince: null, firstCallAt: 0, prizes: {}, message: '', announcement: null,
    emptySince: null, hostOfflineSince: null, dirty: true,
  };
  const p = newPlayer(null, name);
  room.players.set(p.id, p);
  room.hostId = p.id;
  rooms.set(room.code, room);
  tokens.set(p.token, { code: room.code, pid: p.id });
  resetRound(room, true);
  return { room, player: p };
}

function joinRoom(data) {
  const name = cleanName(data.name);
  if (!name) throw new GameError('Enter your name.');
  const code = String(data.code || '').toUpperCase().trim();
  const room = rooms.get(code);
  if (!room) throw new GameError('Room not found.');
  if (room.players.size >= room.maxPlayers) throw new GameError('Room is full.');
  if (!['lobby', 'finished'].includes(room.status)) throw new GameError('Round already in progress. Join when this round ends.');
  const p = newPlayer(room, name);
  room.players.set(p.id, p);
  tokens.set(p.token, { code, pid: p.id });
  room.message = `${name} joined.`;
  room.dirty = true;
  return { room, player: p };
}

function resolveToken(token) {
  const m = tokens.get(String(token || ''));
  if (!m) return null;
  const room = rooms.get(m.code);
  const player = room && room.players.get(m.pid);
  if (!player) { tokens.delete(token); return null; }
  return { room, player };
}

function resetRound(room, first = false) {
  if (!first) room.roundNumber += 1;
  room.status = first ? 'lobby' : 'playing';
  room.called = []; room.calledSet = new Set();
  room.available = Array.from({ length: TOTALS[room.cardSize] }, (_, i) => i + 1);
  room.callDeadline = 0; room.readySince = null;
  room.firstCallAt = room.status === 'playing' ? now() + FIRST_CALL_DELAY_MS : 0;
  room.prizes = Object.fromEntries(PRIZE_KEYS.map((k) => [k, { status: 'open', winners: [], callIndex: null, amount: room.prizeAmounts[k], shares: {} }]));
  const dealt = new Set();
  for (const p of room.players.values()) {
    let card = makeCard(room.cardSize);
    for (let i = 0; i < 1000 && dealt.has(cardKey(card)); i++) card = makeCard(room.cardSize);
    dealt.add(cardKey(card));
    p.card = card; p.nums = cardNumbers(card); p.marked = new Set(); p.roundClaims = []; p.dirty = true;
  }
  room.message = first ? 'Waiting for players to join…' : `Round ${room.roundNumber} started!`;
  room.announcement = null;
  room.dirty = true;
}

// ---------- calling ----------
function isOnline(p) { return p.sockets.size > 0; }

function readiness(room) {
  const latest = room.called.length ? room.called[room.called.length - 1] : null;
  const players = []; let required = 0, ready = 0;
  if (latest !== null) {
    for (const p of room.players.values()) {
      let status;
      if (!p.nums.has(latest)) status = 'not_on_card';
      else if (p.marked.has(latest)) { status = 'marked'; required++; ready++; }
      else if (!isOnline(p)) status = 'offline'; // disconnected players never block the game
      else { status = 'waiting'; required++; }
      players.push({ id: p.id, name: p.name, status });
    }
  }
  const d = room.callDeadline;
  return {
    number: latest, players, required, ready,
    allReady: latest === null || ready >= required,
    remainingMs: d ? Math.max(0, d - now()) : 0,
    timedOut: !!(d && now() >= d),
  };
}

function closePending(room) {
  for (const pr of Object.values(room.prizes)) if (pr.status === 'pending') pr.status = 'closed';
}

function performCall(room) {
  closePending(room);
  room.dirty = true;
  if (PRIZE_KEYS.every((k) => room.prizes[k].status === 'closed')) {
    room.status = 'finished';
    room.message = 'All prize categories are complete. Start the next round when ready.';
    return false;
  }
  if (!room.available.length) {
    room.status = 'finished'; room.message = 'All numbers have been called.'; return false;
  }
  const idx = randInt(room.available.length);
  const n = room.available.splice(idx, 1)[0];
  room.called.push(n); room.calledSet.add(n);
  room.callDeadline = now() + MAX_READY_WAIT_MS;
  room.lastCallAt = now();
  room.readySince = null;
  room._timedOutShown = false;
  room.announcement = {
    id: id(6), kind: 'number', number: n, text: announcementText(n, room.cardSize),
    audio: `/audio/${room.cardSize}-${n}.mp3`,
  };
  room.message = `${letterFor(n, room.cardSize)}-${n} called. Waiting for players who have it.`;
  return true;
}

// Called by the server clock every ~250 ms. Returns true when something changed.
function tickRoom(room, t = now()) {
  let changed = false;
  // host handover if host has been offline for a while
  const host = room.players.get(room.hostId);
  if (host && !isOnline(host)) {
    room.hostOfflineSince ??= t;
    if (t - room.hostOfflineSince > HOST_HANDOVER_MS) {
      const next = [...room.players.values()].find(isOnline);
      if (next) { room.hostId = next.id; room.hostOfflineSince = null; room.message = `${next.name} is now the host.`; room.dirty = changed = true; }
    }
  } else room.hostOfflineSince = null;

  if (room.status !== 'playing') return changed;
  if (!room.called.length) {
    if (room.callMode === 'auto' && t >= room.firstCallAt) return performCall(room) || true;
    return changed;
  }
  const r = readiness(room);
  if (room.callMode === 'manual') {
    // keep "ready" display fresh when the deadline passes
    if (r.timedOut && !room._timedOutShown) { room._timedOutShown = true; room.dirty = true; return true; }
    return changed;
  }
  if (r.allReady) {
    if (room.readySince === null) { room.readySince = t; room.dirty = true; return true; }
    if (t >= room.readySince + room.autoInterval * 1000) return performCall(room) || true;
    return changed;
  }
  if (r.timedOut) return performCall(room) || true;
  if (room.readySince !== null) { room.readySince = null; room.dirty = true; return true; }
  return changed;
}

// ---------- player actions ----------
class GameError extends Error {}
const requireHost = (room, p) => { if (room.hostId !== p.id) throw new GameError('Host only.'); };

const actions = {
  start(room, p) {
    requireHost(room, p);
    if (room.players.size < MIN_PLAYERS) throw new GameError('At least 2 players are required.');
    if (room.status !== 'lobby') throw new GameError('Round already started.');
    room.status = 'playing'; room.readySince = null; room.firstCallAt = now() + FIRST_CALL_DELAY_MS;
    room.message = 'Game started. First ball is coming…'; room.dirty = true;
  },
  call(room, p) {
    requireHost(room, p);
    if (room.status !== 'playing') throw new GameError('Game not playing.');
    const r = readiness(room);
    if (room.called.length && !(r.allReady || r.timedOut)) throw new GameError('Waiting for players who have the latest number.');
    performCall(room);
  },
  mark(room, p, msg) {
    const n = parseInt(msg.n, 10);
    if (!Number.isInteger(n)) throw new GameError('Invalid number.');
    if (!room.calledSet.has(n)) throw new GameError('That number has not been called.');
    if (!p.nums.has(n)) throw new GameError('Number is not on your card.');
    if (p.marked.has(n)) return;
    p.marked.add(n); p.dirty = true; room.dirty = true;
  },
  catchup(room, p) {
    let added = 0;
    for (const n of room.called) if (p.nums.has(n) && !p.marked.has(n)) { p.marked.add(n); added++; }
    p.dirty = true; room.dirty = true;
    return { marked: added };
  },
  bingo(room, p) {
    if (room.status !== 'playing') throw new GameError('Game not playing.');
    const found = patterns(p, room.calledSet);
    const awarded = [];
    for (const key of PRIZE_KEYS) {
      const prize = room.prizes[key];
      if (found[key].length && prize.status !== 'closed' && !prize.winners.includes(p.id)) {
        // first winner opens a same-call sharing window until the next ball
        if (prize.status === 'open') { prize.status = 'pending'; prize.callIndex = room.called.length; }
        if (prize.callIndex === room.called.length) {
          prize.winners.push(p.id); p.wins++; p.roundClaims.push(key); awarded.push(key);
          finalizePrize(room, key);
        }
      }
    }
    if (!awarded.length) throw new GameError('No new valid prize pattern yet.');
    const names = awarded.map((k) => PRIZE_LABELS[k]).join(', ');
    room.message = `${p.name} won ${names}!`;
    room.announcement = {
      id: id(6), kind: 'winner', number: null, winnerId: p.id,
      text: `Congratulations, ${p.name}! You won ${names}. Panalo ka!`, audio: '/audio/win.mp3',
    };
    room.dirty = true;
    return { awarded };
  },
  next(room, p) {
    requireHost(room, p);
    if (room.status === 'lobby') throw new GameError('Start the game first.');
    room.roundHistory.push({
      round: room.roundNumber,
      prizes: Object.fromEntries(Object.entries(room.prizes).map(([k, pr]) => [k,
        pr.winners.filter((w) => room.players.has(w)).map((w) => ({ name: room.players.get(w).name, share: pr.shares[w] || 0 }))])),
    });
    if (room.roundHistory.length > 30) room.roundHistory.shift();
    resetRound(room, false);
  },
  leave(room, p) {
    room.players.delete(p.id); tokens.delete(p.token);
    if (!room.players.size) { rooms.delete(room.code); return { closed: true }; }
    if (room.hostId === p.id) room.hostId = ([...room.players.values()].find(isOnline) || room.players.values().next().value).id;
    room.message = `${p.name} left the room.`; room.dirty = true;
    return {};
  },
};

function finalizePrize(room, key) {
  const prize = room.prizes[key];
  if (!prize.winners.length) return;
  const share = round2(prize.amount / prize.winners.length);
  for (const pid of prize.winners) {
    const pl = room.players.get(pid); if (!pl) continue;
    const old = prize.shares[pid] || 0;
    pl.earnings = round2(pl.earnings + round2(share - old));
    prize.shares[pid] = share;
  }
}

// ---------- serialisation ----------
// Shared state is identical for everyone in the room, so it is built and
// stringified once per update and sent to all sockets.
function sharedState(room) {
  const r = readiness(room);
  return {
    code: room.code, status: room.status, roundNumber: room.roundNumber, cardSize: room.cardSize,
    headers: LAYOUTS[room.cardSize].map((c) => c.letter), totalNumbers: TOTALS[room.cardSize],
    maxPlayers: room.maxPlayers, hostId: room.hostId, callMode: room.callMode, autoInterval: room.autoInterval,
    called: room.called, lastCallAgoMs: room.called.length ? now() - room.lastCallAt : null, remainingNumbers: room.available.length, message: room.message,
    announcement: room.announcement,
    readiness: { number: r.number, players: r.players, required: r.required, ready: r.ready, remainingMs: r.remainingMs, timedOut: r.timedOut },
    prizes: Object.fromEntries(Object.entries(room.prizes).map(([k, pr]) => [k, {
      label: PRIZE_LABELS[k], status: pr.status, amount: pr.amount,
      winners: pr.winners.filter((w) => room.players.has(w)).map((w) => ({ id: w, name: room.players.get(w).name, share: pr.shares[w] || 0 })),
    }])),
    players: [...room.players.values()].map((q) => ({ id: q.id, name: q.name, earnings: q.earnings, wins: q.wins, online: isOnline(q) }))
      .sort((a, b) => b.earnings - a.earnings || b.wins - a.wins || a.name.localeCompare(b.name)),
    roundHistory: room.roundHistory.slice(-10),
  };
}

function privateState(room, p) {
  return { id: p.id, name: p.name, card: p.card, marked: [...p.marked], round: room.roundNumber };
}

// remove rooms that nobody has been connected to for a long time
function sweep(t = now()) {
  for (const room of rooms.values()) {
    const anyOnline = [...room.players.values()].some(isOnline);
    if (anyOnline) { room.emptySince = null; continue; }
    room.emptySince ??= t;
    if (t - room.emptySince > ROOM_IDLE_TTL_MS) {
      for (const p of room.players.values()) tokens.delete(p.token);
      rooms.delete(room.code);
    }
  }
}

module.exports = {
  rooms, tokens, createRoom, joinRoom, resolveToken, actions, tickRoom, sharedState, privateState,
  readiness, patterns, makeCard, announcementText, letterFor, sweep, GameError, MAX_PLAYERS, TOTALS, LAYOUTS,
};
