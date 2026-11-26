'use strict';
// Quick logic tests: node tools/test-game.js
const assert = require('assert');
const G = require('../src/game');

for (const s of [3, 4, 5]) {
  const c = G.makeCard(s);
  assert.strictEqual(c.length, s);
  G.LAYOUTS[s].forEach((col, ci) => c.forEach((row) => { const v = row[ci]; if (!v.free) assert(v.value >= col.lo && v.value <= col.hi); }));
  if (s % 2) assert(c[s >> 1][s >> 1].free);
}
assert.strictEqual(G.announcementText(12, 5).startsWith('B. twelve.'), true);
assert.strictEqual(G.letterFor(12, 3), 'O');

// full game: 3 players, auto mode, simulated clock
const { room, player: host } = G.createRoom({ name: 'Host', cardSize: 5, maxPlayers: 10, callMode: 'auto', autoInterval: 3, prizes: { row: 10, column: 10, diagonal: 10, all_out: 30 } });
const a = G.joinRoom({ name: 'Ana', code: room.code }).player;
const b = G.joinRoom({ name: 'Ben', code: room.code }).player;
for (const p of room.players.values()) p.sockets.add({}); // pretend online
assert.throws(() => G.actions.start(room, a), /Host only/);
G.actions.start(room, host);
let t = Date.now() + 2000;
G.tickRoom(room, t);
assert.strictEqual(room.called.length, 1, 'first ball after start delay');

let guard = 0, winners = 0;
while (room.status === 'playing' && guard++ < 1000) {
  for (const p of room.players.values()) {
    const n = room.called[room.called.length - 1];
    if (p.nums.has(n)) G.actions.mark(room, p, { n });
    try { G.actions.bingo(room, p); winners++; } catch (e) { assert(e instanceof G.GameError); }
  }
  t += 1000; G.tickRoom(room, t); // readySince set
  t += 3100; G.tickRoom(room, t); // next call
}
assert.strictEqual(room.status, 'finished');
const total = Object.values(room.prizes).reduce((s, p) => s + Object.values(p.shares).reduce((x, y) => x + y, 0), 0);
const paid = [...room.players.values()].reduce((s, p) => s + p.earnings, 0);
assert(Math.abs(total - paid) < 0.01, 'earnings match prize shares');
assert(Object.values(room.prizes).every((p) => p.winners.length >= 1), 'every prize got a winner');
console.log('game finished after', room.called.length, 'calls, prize claims:', winners, 'paid', paid.toFixed(2));

// offline player must not block auto calling
G.actions.next(room, host);
b.sockets.clear();
t = Date.now() + 2000; G.tickRoom(room, t);
const n1 = room.called[0];
for (const p of [host, a]) if (p.nums.has(n1)) G.actions.mark(room, p, { n: n1 });
const r = G.readiness(room);
assert(r.allReady, 'offline player ignored for readiness');
t += 100; G.tickRoom(room, t); t += 3100; G.tickRoom(room, t);
assert.strictEqual(room.called.length, 2, 'game continued without offline player');

// host handover
host.sockets.clear();
G.tickRoom(room, t); G.tickRoom(room, t + 46_000);
assert.strictEqual(room.hostId, a.id, 'host handed to online player');

// leave closes empty room
for (const p of [...room.players.values()]) G.actions.leave(room, p);
assert(!G.rooms.has(room.code));
console.log('all logic tests passed');
