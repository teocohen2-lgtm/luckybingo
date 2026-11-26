'use strict';
// Lucky Bingo Pro client — WebSocket real-time, instant local updates, reliable voice.
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>'"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[c]));
const money = (v) => '₱' + Number(v || 0).toFixed(2);

let token = localStorage.getItem('bingoToken') || '';
let room = null, me = null, myId = null;
let ws = null, wsReady = false, retry = 0, rid = 0;
const waiting = new Map();
let lastAnnId = null, lastCallAt = 0, readyDeadline = 0, firstSnapshot = true;
let cardKey = '', calledBuiltFor = 0;
const pendingMarks = new Set();

// ---------------- toast / UI helpers ----------------
let toastTimer;
function toast(m) { $('toast').textContent = m; $('toast').classList.add('show'); clearTimeout(toastTimer); toastTimer = setTimeout(() => $('toast').classList.remove('show'), 2300); }
function setConn(ok, text) {
  for (const el of [$('conn'), $('homeConn')]) { el.classList.toggle('off', !ok); el.innerHTML = `<i></i>${esc(text)}`; }
}

// ---------------- WebSocket with auto-reconnect ----------------
function connect() {
  const url = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;
  ws = new WebSocket(url);
  setConn(false, retry ? 'Reconnecting…' : 'Connecting…');
  ws.onopen = () => {
    wsReady = true; retry = 0; setConn(true, 'Live');
    if (token) rpc('resume', { token }).catch((e) => {
      if (e.expired) { token = ''; localStorage.removeItem('bingoToken'); showHome(); toast('Your previous room has ended.'); }
    });
  };
  ws.onmessage = (ev) => {
    let m; try { m = JSON.parse(ev.data); } catch { return; }
    if (m.t === 'ack') {
      const w = waiting.get(m.rid); if (!w) { if (!m.ok && m.error) toast(m.error); return; }
      waiting.delete(m.rid); clearTimeout(w.timer);
      if (m.ok) w.resolve(m); else { const e = new Error(m.error || 'Failed'); e.expired = !!m.expired; w.reject(e); }
    } else if (m.t === 'welcome') {
      token = m.token; myId = m.pid; localStorage.setItem('bingoToken', token);
    } else if (m.t === 'room') {
      const prev = room; room = m.room; onRoom(prev);
    } else if (m.t === 'me') {
      me = m.me; for (const n of me.marked) pendingMarks.delete(n); render();
    }
  };
  ws.onclose = () => {
    wsReady = false;
    for (const [, w] of waiting) { clearTimeout(w.timer); w.reject(new Error('Connection lost, retrying…')); }
    waiting.clear();
    const delay = Math.min(5000, 300 * 2 ** retry++) + Math.random() * 300;
    setConn(false, 'Reconnecting…');
    setTimeout(connect, delay);
  };
  ws.onerror = () => { try { ws.close(); } catch {} };
}
function rpc(t, data = {}) {
  return new Promise((resolve, reject) => {
    if (!wsReady) return reject(new Error('Connecting… try again in a second.'));
    const id = ++rid;
    const timer = setTimeout(() => { waiting.delete(id); reject(new Error('Server is slow, please retry.')); }, 8000);
    waiting.set(id, { resolve, reject, timer });
    ws.send(JSON.stringify({ t, rid: id, ...data }));
  });
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) return;
  if (ws && ws.readyState > 1) { retry = 0; connect(); }
  if (audioCtx && audioCtx.state === 'suspended' && voiceOn) audioCtx.resume().catch(() => {});
});
// keep mobile connections warm & detect dead sockets
setInterval(() => { if (wsReady) ws.send(JSON.stringify({ t: 'ping', at: Date.now() })); }, 15000);

// ---------------- home screen ----------------
for (let i = 2; i <= 50; i++) $('max').insertAdjacentHTML('beforeend', `<option ${i === 20 ? 'selected' : ''}>${i}</option>`);
$('name').value = localStorage.getItem('bingoName') || '';
function tab(join) {
  $('tabJoin').classList.toggle('active', join); $('tabCreate').classList.toggle('active', !join);
  $('joinFields').classList.toggle('hidden', !join); $('createFields').classList.toggle('hidden', join);
}
$('tabCreate').onclick = () => tab(false); $('tabJoin').onclick = () => tab(true);
const qsRoom = new URLSearchParams(location.search).get('room');
if (qsRoom) { tab(true); $('joinCode').value = qsRoom.toUpperCase().slice(0, 5); }

async function guarded(btn, fn) {
  if (btn.disabled) return; btn.disabled = true;
  try { await fn(); } catch (e) { toast(e.message); } finally { btn.disabled = false; }
}
$('create').onclick = () => guarded($('create'), async () => {
  localStorage.setItem('bingoName', $('name').value.trim());
  await rpc('create', {
    name: $('name').value, cardSize: +$('size').value, maxPlayers: +$('max').value, callMode: $('mode').value,
    autoInterval: +$('interval').value,
    prizes: { row: +$('pRow').value, column: +$('pColumn').value, diagonal: +$('pDiagonal').value, all_out: +$('pAll').value },
  });
});
$('join').onclick = () => guarded($('join'), async () => {
  localStorage.setItem('bingoName', $('name').value.trim());
  await rpc('join', { name: $('name').value, code: $('joinCode').value });
});
function showHome() { room = null; me = null; $('game').classList.add('hidden'); $('home').classList.remove('hidden'); }

// ---------------- game state ----------------
function onRoom(prev) {
  const a = room.announcement;
  if (a && a.id !== lastAnnId) {
    const isNew = !firstSnapshot; // don't replay an old call right after page load
    lastAnnId = a.id;
    if (isNew) { voice.play(a); if (a.kind === 'winner' && a.winnerId !== myId) toast(room.message); }
  } else if (!a) lastAnnId = null;
  firstSnapshot = false;
  lastCallAt = room.lastCallAgoMs == null ? 0 : Date.now() - room.lastCallAgoMs;
  readyDeadline = room.readiness.remainingMs ? Date.now() + room.readiness.remainingMs : 0;
  if (prev && me) {
    const myOld = prev.players.find((p) => p.id === myId), myNew = room.players.find((p) => p.id === myId);
    if (myOld && myNew && myNew.wins > myOld.wins) coinShower();
  }
  render();
}

function render() {
  if (!room || !me) return;
  if (!$('home').classList.contains('hidden')) { $('home').classList.add('hidden'); $('game').classList.remove('hidden'); }
  const n = room.cardSize, called = new Set(room.called), marked = new Set([...me.marked, ...pendingMarks]);
  const last = room.called.length ? room.called[room.called.length - 1] : null;
  const isHost = room.hostId === myId;

  $('roomCode').textContent = room.code; $('roundNo').textContent = room.roundNumber;
  $('remaining').textContent = room.remainingNumbers;
  $('calledCount').textContent = `${room.called.length}/${room.totalNumbers}`;
  $('playerCount').textContent = `${room.players.length}/${room.maxPlayers}`;
  $('message').textContent = room.message;
  $('autoBadge').textContent = room.callMode === 'auto' ? '🎙 Auto Announcer is ON' : 'Manual Caller';
  $('announcementText').textContent = room.announcement?.text || 'Waiting for the first number…';
  $('lastNumber').textContent = last ?? '—'; $('ball').textContent = last ?? '?';
  $('gameState').textContent = room.status === 'lobby' ? 'Waiting Room' : room.status === 'playing' ? 'Game Running' : 'Round Finished';

  $('hostControls').classList.toggle('hidden', !isHost);
  $('start').classList.toggle('hidden', room.status !== 'lobby');
  $('call').classList.toggle('hidden', room.status !== 'playing' || room.callMode !== 'manual');
  $('nextRound').classList.toggle('hidden', room.status !== 'finished');

  $('players').innerHTML = room.players.map((p) => `<div class="player"><span><span class="dot ${p.online ? '' : 'off'}"></span>${p.id === room.hostId ? '👑 ' : ''}${esc(p.name)}${p.id === myId ? ' <small style="color:var(--muted)">(you)</small>' : ''}${p.id === room.hostId ? '<span class="host">Host</span>' : ''}</span><span class="money">${money(p.earnings)}</span></div>`).join('');
  const mine = room.players.find((p) => p.id === myId) || { earnings: 0, wins: 0 };
  $('myMoney').textContent = money(mine.earnings);
  $('myWins').textContent = `${mine.wins} prize win${mine.wins === 1 ? '' : 's'}`;
  $('leaderboard').innerHTML = room.players.map((p, i) => `<div class="leader"><span>${['🥇', '🥈', '🥉'][i] || i + 1 + '.'} ${esc(p.name)}</span><b>${money(p.earnings)}</b></div>`).join('');
  $('prizes').innerHTML = Object.values(room.prizes).map((p) => `<div class="prize ${p.status}"><strong>${esc(p.label)}</strong><div>${money(p.amount)}</div><small>${p.winners.length ? p.winners.map((w) => `${esc(w.name)} ${money(w.share)}`).join('<br>') : (p.status === 'closed' ? 'No winner' : 'Open')}</small></div>`).join('');

  // card: rebuild DOM only when the card itself changes, otherwise just toggle classes
  const key = me.round + ':' + JSON.stringify(me.card);
  if (key !== cardKey) {
    cardKey = key;
    $('headers').style.gridTemplateColumns = `repeat(${n},1fr)`; $('card').style.gridTemplateColumns = `repeat(${n},1fr)`;
    $('headers').innerHTML = room.headers.map((x) => `<div>${esc(x)}</div>`).join('');
    $('card').innerHTML = me.card.flat().map((c) => c.free ? '<div class="cell free">★<br>FREE</div>' : `<button class="cell" data-n="${c.value}">${c.value}</button>`).join('');
  }
  for (const b of $('card').querySelectorAll('[data-n]')) {
    const v = +b.dataset.n, isM = marked.has(v);
    b.classList.toggle('called', called.has(v));
    b.classList.toggle('latest', v === last && !isM);
    b.classList.toggle('marked', isM);
    b.classList.toggle('pending', pendingMarks.has(v));
    b.disabled = isM;
  }

  if (calledBuiltFor !== room.totalNumbers) {
    calledBuiltFor = room.totalNumbers;
    $('called').innerHTML = Array.from({ length: room.totalNumbers }, (_, i) => `<div class="num" data-c="${i + 1}">${i + 1}</div>`).join('');
  }
  for (const d of $('called').children) d.classList.toggle('on', called.has(+d.dataset.c));

  const r = room.readiness;
  $('readyBox').classList.toggle('hidden', !r.number);
  updateReadyTitle();
  $('readyList').innerHTML = r.players.map((p) => `<span class="chip ${p.status}">${p.status === 'marked' ? '✓' : p.status === 'waiting' ? '…' : p.status === 'offline' ? '⏸' : '—'} ${esc(p.name)}</span>`).join('');

  $('history').innerHTML = room.roundHistory.length ? room.roundHistory.slice().reverse().map((h) => `<div class="history-item"><b>Round ${h.round}</b><br>${Object.entries(h.prizes).map(([k, w]) => `${esc(k)}: ${w.length ? w.map((x) => esc(x.name) + ' ' + money(x.share)).join(', ') : '—'}`).join('<br>')}</div>`).join('') : '<span style="color:var(--muted)">No completed rounds yet.</span>';
}
function updateReadyTitle() {
  if (!room || !room.readiness.number) return;
  const r = room.readiness, secs = readyDeadline ? Math.max(0, Math.ceil((readyDeadline - Date.now()) / 1000)) : 0;
  $('readyTitle').textContent = `Ready ${r.ready}/${r.required} · ${secs}s`;
}
setInterval(() => {
  $('ago').textContent = lastCallAt ? `${Math.max(0, Math.floor((Date.now() - lastCallAt) / 1000))} sec ago` : 'Not started';
  updateReadyTitle();
}, 500);

// ---------------- actions ----------------
$('card').addEventListener('click', (e) => {
  const b = e.target.closest('[data-n]'); if (!b || b.disabled) return;
  const n = +b.dataset.n;
  if (!room.called.includes(n)) return toast('That number has not been called.');
  pendingMarks.add(n); render(); // instant feedback, server confirms
  rpc('mark', { n }).catch((err) => { pendingMarks.delete(n); render(); toast(err.message); });
});
$('catch').onclick = () => guarded($('catch'), async () => { const r = await rpc('catchup'); toast(`Marked ${r.marked} missed number(s)`); });
$('bingo').onclick = () => guarded($('bingo'), async () => { await rpc('bingo'); toast('BINGO confirmed!'); });
$('start').onclick = () => guarded($('start'), () => rpc('start'));
$('call').onclick = () => guarded($('call'), () => rpc('call'));
$('nextRound').onclick = () => guarded($('nextRound'), async () => { await rpc('next'); toast('New round started'); });
$('leave').onclick = async () => {
  if (!confirm('Leave this room? Your session on this phone will be removed.')) return;
  try { await rpc('leave'); } catch {}
  token = ''; localStorage.removeItem('bingoToken'); cardKey = ''; lastAnnId = null; firstSnapshot = true; showHome();
};
$('copyCode').onclick = async () => { try { await navigator.clipboard.writeText(room.code); toast('Room code copied'); } catch { toast(room.code); } };
async function shareRoom() {
  const url = `${location.origin}/?room=${room.code}`, text = `Join my Lucky Bingo room ${room.code}`;
  if (navigator.share) { try { await navigator.share({ title: 'Lucky Bingo Pro', text, url }); return; } catch {} }
  try { await navigator.clipboard.writeText(`${text} ${url}`); toast('Invite copied'); } catch { toast(url); }
}
$('invite').onclick = shareRoom; $('copyInvite').onclick = shareRoom;
document.querySelectorAll('[data-go]').forEach((b) => b.onclick = () => $(b.dataset.go)?.scrollIntoView({ behavior: 'smooth', block: 'start' }));
function coinShower() {
  for (let i = 0; i < (innerWidth < 650 ? 28 : 55); i++) {
    const c = document.createElement('span'); c.className = 'coin'; c.textContent = '🪙';
    c.style.left = Math.random() * 100 + '%'; c.style.animationDelay = Math.random() * 0.55 + 's';
    $('coins').appendChild(c); setTimeout(() => c.remove(), 3000);
  }
}

// ---------------- voice ----------------
// Pre-made neural MP3 clips are static files (instant, CDN/browser cached).
// If a clip is missing or fails, the phone's built-in speech engine reads the text.
let audioCtx = null, voiceOn = false, currentSource = null, manifest = null;
const clipBytes = new Map(); // url -> Promise<ArrayBuffer> (raw bytes; decoded only when played to save memory)
fetch('/audio/manifest.json', { cache: 'no-cache' }).then((r) => r.ok ? r.json() : null).then((m) => { manifest = m ? new Set(m.files) : new Set(); }).catch(() => { manifest = new Set(); });

function loadClip(url) {
  if (!clipBytes.has(url)) {
    const p = fetch(url).then((r) => { if (!r.ok) throw new Error('missing'); return r.arrayBuffer(); });
    p.catch(() => clipBytes.delete(url));
    clipBytes.set(url, p);
  }
  return clipBytes.get(url);
}
function hasClip(url) { return manifest && manifest.has(url.replace('/audio/', '')); }

function speak(text) {
  if (!('speechSynthesis' in window)) return false;
  const u = new SpeechSynthesisUtterance(text.replace(/\b([BINGO])\. /, '$1, '));
  const voices = speechSynthesis.getVoices();
  u.voice = voices.find((v) => /fil|tl/i.test(v.lang)) || voices.find((v) => /en-PH/i.test(v.lang)) || voices.find((v) => /^en/i.test(v.lang)) || null;
  u.rate = 1.02;
  speechSynthesis.cancel(); speechSynthesis.speak(u);
  return true;
}

const voice = {
  async play(a, force = false) {
    if (!a) { if (force) toast('No announcement yet'); return; }
    if (!voiceOn) { if (force) toast('Tap Enable Voice first'); return; }
    try {
      if (!hasClip(a.audio)) throw new Error('no clip');
      const bytes = await loadClip(a.audio);
      if (!force && room?.announcement?.id !== a.id) return; // a newer call already arrived
      if (audioCtx.state === 'suspended') await audioCtx.resume();
      const buf = await audioCtx.decodeAudioData(bytes.slice(0));
      if (currentSource) { try { currentSource.stop(); } catch {} }
      speechSynthesis?.cancel?.();
      const src = audioCtx.createBufferSource(); src.buffer = buf; src.connect(audioCtx.destination);
      src.onended = () => { if (currentSource === src) currentSource = null; };
      currentSource = src; src.start(0);
    } catch {
      if (!speak(a.text) && force) toast('Voice is not supported on this browser');
    }
  },
};

async function enableVoice(silent = false) {
  try {
    const C = window.AudioContext || window.webkitAudioContext;
    if (C && !audioCtx) audioCtx = new C();
    if (audioCtx?.state === 'suspended') await audioCtx.resume();
    if (audioCtx) { // play a silent blip inside the tap to unlock iOS/Android audio
      const o = audioCtx.createOscillator(), g = audioCtx.createGain(); g.gain.value = 0.00001;
      o.connect(g); g.connect(audioCtx.destination); o.start(); o.stop(audioCtx.currentTime + 0.03);
    }
    if ('speechSynthesis' in window) { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); }
    voiceOn = true; localStorage.setItem('bingoVoice', '1');
    $('voice').textContent = '🎙 Voice: ON'; $('voice').classList.add('voice-on');
    if (!silent) { toast('Announcer voice enabled'); if (room?.announcement) voice.play(room.announcement, true); }
    // warm the cache for this card size in the background (bytes only, small)
    if (room && manifest) prefetchAll(room.cardSize);
  } catch (e) {
    voiceOn = false; toast('Voice could not start. Raise media volume and tap again.');
  }
}
function disableVoice() {
  voiceOn = false; localStorage.removeItem('bingoVoice');
  try { currentSource?.stop(); } catch {} speechSynthesis?.cancel?.();
  $('voice').textContent = '🔊 Enable Voice'; $('voice').classList.remove('voice-on');
}
let prefetched = 0;
async function prefetchAll(size) {
  if (prefetched === size) return; prefetched = size;
  const urls = [...manifest].filter((f) => f.startsWith(size + '-') || f === 'win.mp3').map((f) => '/audio/' + f);
  for (let i = 0; i < urls.length; i += 3) await Promise.allSettled(urls.slice(i, i + 3).map(loadClip));
}
$('voice').onclick = () => voiceOn ? disableVoice() : enableVoice();
$('repeat').onclick = () => voice.play(room?.announcement, true);
// if voice was on before a reload, re-unlock on the very first tap anywhere
if (localStorage.getItem('bingoVoice')) {
  const once = () => { document.removeEventListener('pointerdown', once, true); if (!voiceOn) enableVoice(true); };
  document.addEventListener('pointerdown', once, true);
}
if ('speechSynthesis' in window) speechSynthesis.getVoices();

connect();
