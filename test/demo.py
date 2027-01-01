#!/usr/bin/env python3
"""Records docs/demo.gif: the same click on fixtures/demo.html with protection off, then on.

Needs Xvfb, ffmpeg and libXtst. The browser runs headed on a virtual display and is
driven with real pointer events, so the tab strip, the popup and the badge are the real ones.

    CHROME_PATH=/snap/bin/chromium python3 test/demo.py
"""
import asyncio
import ctypes
import json
import os
import signal
import subprocess
import sys
import time

sys.dont_write_bytecode = True

from playwright.async_api import async_playwright  # noqa: E402

import lib  # noqa: E402

DISPLAY = ':99'
W, H = 1000, 640
# Toolbar positions for a 1000x640 window. Check them again after a Chromium update.
FIRST_TAB = (150, 20)
ICON = (849, 63)
TOGGLE = (834, 238)
FONT = '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf'
OUT = os.path.join(lib.ROOT, 'docs', 'demo.gif')
ARGS = ['--window-position=0,0', f'--window-size={W},{H}']


class Pointer:
    """The real X pointer, moved with XTest so the screen capture shows it."""

    def __init__(self):
        self.x11 = ctypes.CDLL('libX11.so.6')
        self.xtst = ctypes.CDLL('libXtst.so.6')
        self.x11.XOpenDisplay.restype = ctypes.c_void_p
        self.d = ctypes.c_void_p(self.x11.XOpenDisplay(DISPLAY.encode()))
        self.pos = (W * 0.72, H * 0.8)
        self.move(*self.pos)

    def move(self, x, y):
        self.xtst.XTestFakeMotionEvent(self.d, -1, int(x), int(y), 0)
        self.x11.XFlush(self.d)
        self.pos = (x, y)

    async def glide(self, x, y, secs=0.45):
        x0, y0 = self.pos
        steps = max(2, int(secs * 60))
        for i in range(1, steps + 1):
            t = i / steps
            e = t * t * (3 - 2 * t)
            self.move(x0 + (x - x0) * e, y0 + (y - y0) * e)
            await asyncio.sleep(secs / steps)

    async def click(self, x, y):
        await self.glide(x, y)
        await asyncio.sleep(0.18)
        for down in (1, 0):
            self.xtst.XTestFakeButtonEvent(self.d, 1, down, 0)
            self.x11.XFlush(self.d)
            await asyncio.sleep(0.08)


async def record(p, raw):
    b = lib.Browser()
    try:
        # first launch only creates the profile, so the toolbar icon can be pinned in it
        await b.start(p, headless=False, args=ARGS)
        await b.ctx.close()
        prefs = os.path.join(b.tmp, 'profile', 'Default', 'Preferences')
        data = json.load(open(prefs))
        data.setdefault('extensions', {})['pinned_extensions'] = [b.id]
        json.dump(data, open(prefs, 'w'))

        await b.start(p, headless=False, args=ARGS, no_viewport=True, ignore_default_args=['--enable-automation'])
        await b.ext.close()
        pg = await b.ctx.new_page()
        await b.ctx.pages[0].close()
        await pg.goto(f'http://nightstream.test:{lib.PORT}/demo.html')
        await asyncio.sleep(1.5)
        play = await pg.evaluate('''() => {
            const r = document.getElementById("play").getBoundingClientRect();
            return [screenX + r.left + r.width / 2, screenY + outerHeight - innerHeight + r.top + r.height / 2];
        }''')

        ptr = Pointer()
        ff = subprocess.Popen(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'x11grab', '-draw_mouse', '1', '-framerate', '20',
                               '-video_size', f'{W}x{H}', '-i', DISPLAY, '-c:v', 'libx264', '-qp', '0', '-preset', 'ultrafast', raw])
        await asyncio.sleep(1.0)
        t0 = time.time()
        marks = [0.0]

        async def wait_pages(n):
            for _ in range(40):
                if len(b.ctx.pages) >= n:
                    return
                await asyncio.sleep(0.05)

        await asyncio.sleep(0.6)
        for i in range(2):
            await ptr.click(*play)
            await wait_pages(2 + i)
            await asyncio.sleep(1.1)
            await ptr.click(*FIRST_TAB)
            await asyncio.sleep(0.45)
        ads_off = len(b.ctx.pages) - 1
        played_off = await pg.evaluate('() => document.getElementById("player").classList.contains("on")')

        marks.append(time.time() - t0)
        await ptr.click(*ICON)
        await asyncio.sleep(0.8)
        await ptr.click(*TOGGLE)
        await asyncio.sleep(1.3)
        await ptr.click(*ICON)
        await asyncio.sleep(0.4)

        marks.append(time.time() - t0)
        n = len(b.ctx.pages)
        await ptr.click(*play)
        await asyncio.sleep(3.4)
        marks.append(time.time() - t0)
        ads_on = len(b.ctx.pages) - n
        played_on = await pg.evaluate('() => document.getElementById("player").classList.contains("on")')

        ff.send_signal(signal.SIGINT)
        ff.wait()
        print(f'off: {ads_off} ad tabs, playing={played_off}   on: {ads_on} ad tabs, playing={played_on}')
        if not (ads_off == 2 and not played_off and ads_on == 0 and played_on):
            sys.exit('the recording does not show the expected result, not writing the GIF')
        return marks
    finally:
        await b.stop()


def render(raw, marks):
    captions = ['Without Ghostblock, every click opens an ad', 'Turn it on for this tab', 'With Ghostblock, the click reaches the player']
    colors = ['0xff5470', '0xe8eaf0', '0x4ade80']
    text = ''.join(
        f",drawtext=fontfile={FONT}:text='{c}':fontcolor={col}:fontsize=24:x=(w-text_w)/2:y=h-39:enable='between(t,{a:.2f},{z:.2f})'"
        for c, col, a, z in zip(captions, colors, marks, marks[1:]))
    base = f'[0:v]trim=0:{marks[-1]:.2f},fps=12,pad=iw:ih+56:0:0:color=0x0d0f14{text},scale=840:-1:flags=lanczos'
    graph = f'{base},split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle'
    subprocess.run(['ffmpeg', '-y', '-loglevel', 'error', '-i', raw, '-filter_complex', graph, OUT], check=True)
    print(f'{OUT}: {os.path.getsize(OUT) / 1e6:.1f} MB, {marks[-1]:.1f} s')


async def main():
    xvfb = subprocess.Popen(['Xvfb', DISPLAY, '-screen', '0', f'{W}x{H}x24', '-ac'], stderr=subprocess.DEVNULL)
    time.sleep(1)
    os.environ['DISPLAY'] = DISPLAY
    raw = os.path.join(lib.ROOT, 'test', '.tmp-demo.mkv')
    try:
        lib.start_server()
        async with async_playwright() as p:
            marks = await record(p, raw)
        render(raw, marks)
    finally:
        xvfb.terminate()
        if os.path.exists(raw) and not os.environ.get('KEEP_RAW'):
            os.remove(raw)


if __name__ == '__main__':
    asyncio.run(main())
