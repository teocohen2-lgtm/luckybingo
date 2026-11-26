'use strict';
// Load test: node tools/loadtest.js [url] [rooms] [playersPerRoom]
// Bots join, auto-mark every called number, shout bingo, and we measure latency.
const WebSocket = require('ws');
const URL_ = process.argv[2] || 'ws://localhost:5000/ws';
const ROOMS = +(process.argv[3] || 2), PER = +(process.argv[4] || 20);

const lat = { ack: [], callSpread: [] };
function bot(name) {
  return new Promise((resolve) => {
    const ws = new WebSocket(URL_); let rid = 0; const w = new Map();
    const b = { ws, room: null, me: null, onRoom: null, calls: new Map() };
    b.rpc = (t, d = {}) => new Promise((res, rej) => { const id = ++rid; w.set(id, { res, rej, at: Date.now() }); ws.send(JSON.stringify({ t, rid: id, ...d })); });
    ws.on('message', (raw) => {
      const m = JSON.parse(raw);
      if (m.t === 'ack') { const x = w.get(m.rid); if (x) { w.delete(m.rid); lat.ack.push(Date.now() - x.at); m.ok ? x.res(m) : x.rej(new Error(m.error)); } }
      if (m.t === 'room') { b.room = m.room; b.onRoom && b.onRoom(m.room); }
      if (m.t === 'me') b.me = m.me;
    });
    ws.on('open', () => resolve(b));
  });
}

async function runRoom(i) {
  const host = await bot('host' + i);
  await host.rpc('create', { name: 'Host' + i, cardSize: 5, maxPlayers: 50, callMode: 'auto', autoInterval: 3 });
  const code = host.room.code;
  const bots = [host];
  for (let k = 1; k < PER; k++) { const b = await bot('p' + k); await b.rpc('join', { name: `P${i}-${k}`, code }); bots.push(b); }
  const seen = new Map(); // announcement id -> first receive time
  let done;
  const finished = new Promise((r) => (done = r));
  for (const b of bots) {
    let last = null;
    b.onRoom = (room) => {
      const a = room.announcement;
      if (a && a.kind === 'number' && a.id !== last) {
        last = a.id;
        const t = Date.now();
        if (!seen.has(a.id)) seen.set(a.id, [t, t]); else seen.get(a.id)[1] = t;
        // human-ish reaction time 200-1500ms
        setTimeout(() => {
          if (b.me && b.me.card.flat().some((c) => c.value === a.number)) b.rpc('mark', { n: a.number }).then(() => b.rpc('bingo').catch(() => {})).catch(() => {});
        }, 200 + Math.random() * 1300);
      }
      if (room.status === 'finished') done();
    };
  }
  const t0 = Date.now();
  await host.rpc('start');
  await finished;
  for (const [, [a, z]] of seen) lat.callSpread.push(z - a);
  for (const b of bots) b.ws.close();
  return { code, calls: host.room.called.length, secs: ((Date.now() - t0) / 1000).toFixed(0), winners: Object.values(host.room.prizes).map((p) => p.winners.length) };
}

(async () => {
  console.log(`Load test: ${ROOMS} rooms × ${PER} players against ${URL_}`);
  const res = await Promise.all(Array.from({ length: ROOMS }, (_, i) => runRoom(i)));
  const pct = (a, p) => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * p))]; };
  console.table(res);
  console.log(`actions answered: ${lat.ack.length}  ack latency p50=${pct(lat.ack, .5)}ms p95=${pct(lat.ack, .95)}ms p99=${pct(lat.ack, .99)}ms`);
  console.log(`call broadcast spread (first→last player): p50=${pct(lat.callSpread, .5)}ms max=${Math.max(...lat.callSpread)}ms`);
  process.exit(0);
})();
