"""Pre-generate every announcer clip ONCE (run on your own PC, then commit public/audio/).

    pip install edge-tts
    python tools/generate_audio.py

Creates public/audio/{size}-{number}.mp3 for 3x3, 4x4 and 5x5 cards (125 clips),
win.mp3, and manifest.json. The game server just serves these as static files,
so nothing is generated while people are playing.
Re-run with --force after you edit shared/announcements.json.
"""
import asyncio
import json
import sys
from pathlib import Path

import edge_tts

ROOT = Path(__file__).resolve().parent.parent
TEXT = json.loads((ROOT / 'shared' / 'announcements.json').read_text(encoding='utf-8'))
OUT = ROOT / 'public' / 'audio'
VOICES = ('fil-PH-AngeloNeural', 'en-PH-JamesNeural')
TOTALS = {3: 15, 4: 35, 5: 75}
FORCE = '--force' in sys.argv


def letter_for(n, size):
    for letter, lo, hi in TEXT['layouts'][str(size)]:
        if lo <= n <= hi:
            return letter
    return '?'


def announcement(n, size):
    # must match announcementText() in src/game.js
    return f"{letter_for(n, size)}. {TEXT['numberWords'][str(n)]}. {TEXT['special'].get(str(n), '')}".strip()


async def make(text, path, sem):
    if path.exists() and path.stat().st_size > 500 and not FORCE:
        return True
    async with sem:
        for voice in VOICES:
            for attempt in range(3):
                try:
                    tmp = path.with_suffix('.part')
                    await edge_tts.Communicate(text, voice, rate='+4%', pitch='-1Hz').save(str(tmp))
                    if tmp.stat().st_size > 500:
                        tmp.replace(path)
                        print('ok ', path.name, '|', voice)
                        return True
                except Exception as exc:  # noqa: BLE001
                    print('retry', path.name, voice, type(exc).__name__, exc)
                    await asyncio.sleep(1 + attempt)
    print('FAILED', path.name)
    return False


async def main():
    OUT.mkdir(parents=True, exist_ok=True)
    sem = asyncio.Semaphore(4)
    jobs = [(TEXT['winText'], OUT / 'win.mp3')]
    for size, total in TOTALS.items():
        for n in range(1, total + 1):
            jobs.append((announcement(n, size), OUT / f'{size}-{n}.mp3'))
    await asyncio.gather(*(make(t, p, sem) for t, p in jobs))
    files = sorted(p.name for p in OUT.glob('*.mp3') if p.stat().st_size > 500)
    (OUT / 'manifest.json').write_text(json.dumps({'files': files}), encoding='utf-8')
    print(f'\n{len(files)} clips ready in {OUT}. Commit the public/audio folder.')


if __name__ == '__main__':
    asyncio.run(main())
