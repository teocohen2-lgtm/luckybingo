# Lucky Bingo Pro v2 — real-time (Node.js + WebSockets)

Same game, same look, rebuilt for speed:

| | Old (Flask long-polling) | New (Node + WebSocket) |
|---|---|---|
| Updates | each phone re-asks every 25 s, holding a server thread | server pushes instantly over one open connection |
| Capacity | ~30 threads total → stalls after ~10 players | tested 300 players / 6 rooms, p99 action reply 4 ms |
| Voice | generated live by edge-tts under one global lock | pre-made MP3 files served statically, phone speech as fallback |
| Auto caller | background thread + host heartbeat every 800 ms | server clock, no host needed |
| Disconnects | offline player blocks the call for 25 s | offline players are skipped; host auto-handover after 45 s |

## Project layout

```
server.js                 HTTP + WebSocket server (only dependency: ws)
src/game.js               all game rules (cards, prizes, readiness, auto calling)
shared/announcements.json announcer texts used by server AND audio generator
public/index.html, app.js the game UI
public/audio/             pre-generated voice clips + manifest.json
tools/generate_audio.py   makes the voice clips (run once on your PC)
tools/test-game.js        logic tests      → npm test
tools/loadtest.js         bot load test     → npm run loadtest -- ws://localhost:5000/ws 2 20
```

## Run locally

```bash
npm install
npm start            # http://localhost:5000
```

## Voice clips (do this once, then commit)

```bash
pip install edge-tts
python tools/generate_audio.py
git add public/audio && git commit -m "Add announcer clips"
```

Until the clips exist the game still talks, using the phone's built-in voice.
Edit texts in `shared/announcements.json`, then run `python tools/generate_audio.py --force`.

## Deploy on Render

Create a **new Web Service** from this repo (runtime **Node**), or use `render.yaml` as a Blueprint:

- Build command: `npm install --omit=dev`
- Start command: `node server.js`
- Health check path: `/health`

Keep it to **one instance**: rooms live in memory. A free instance sleeps after inactivity,
so the first visit after a break takes ~30–60 s to wake; a paid instance avoids that.
