"""Fixture server and browser launch shared by run.py and demo.py."""
import asyncio
import http.server
import os
import random
import shutil
import socketserver
import tempfile
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FIXTURES = os.path.join(ROOT, 'test', 'fixtures')
PORT = 8931
HOSTS = 'MAP *.test 127.0.0.1, MAP *.co.uk 127.0.0.1, MAP *.hop 127.0.0.1'
NO_SYNC = bytes(b for b in range(256) if b != 0x47)


def packets(seed, n):
    """n MPEG-TS packets: 188 bytes each, sync byte first."""
    r = random.Random(seed)
    return b''.join(b'\x47' + r.randbytes(187) for _ in range(n))


def decoy(seed, size):
    """A JPEG-looking prefix with no TS sync byte in it."""
    r = random.Random(seed)
    return b'\xff\xd8\xff\xe1' + bytes(r.choice(NO_SYNC) for _ in range(size - 4))


def build_media():
    m = {}
    for tag in ('hi', 'lo'):
        for i in range(6):
            m[f'/hls/{tag}{i}.ts'] = (f'[{tag}{i}]' * 2000).encode()
        for i in range(5):
            m[f'/staticp/{tag}{i}.jpg'] = decoy(f'decoy-{tag}{i}', 3016 + 137 * i) + packets(f'{tag}{i}', 40)
    for i in range(5):
        m[f'/tok/seg/hi{i}.ts'] = packets(f'tok-hi{i}', 30)
        m[f'/staticp/tlo{i}.jpg'] = decoy(f'decoy-tlo{i}', 2004) + packets(f'tok-lo{i}', 30)
    return m


MEDIA = build_media()


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {**http.server.SimpleHTTPRequestHandler.extensions_map,
                      '.m3u8': 'application/vnd.apple.mpegurl'}

    def __init__(self, *a, **k):
        super().__init__(*a, directory=FIXTURES, **k)

    def do_GET(self):
        path = self.path.split('?')[0]
        if path.startswith('/tok/') and 'token=good' not in self.path:
            self.send_response(401)
            self.end_headers()
            return
        body = MEDIA.get(path)
        if body is None:
            return super().do_GET()
        self.send_response(200)
        self.send_header('Content-Type', 'video/mp2t' if path.endswith('.ts') else 'image/jpeg')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def guess_type(self, path):
        # /plp/ and /tok/ playlists have no extension and are served as plain text on purpose
        p = str(path)
        if '/plp/' in p or '/tok/' in p:
            return 'text/plain; charset=utf-8'
        return super().guess_type(path)

    def end_headers(self):
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()

    def log_message(self, *a):
        pass


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def start_server():
    srv = Server(('127.0.0.1', PORT), Handler)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    return srv


class Browser:
    """Chromium with the extension loaded, driven through the popup page opened as a tab."""

    tmp = None

    async def start(self, p, headless=True, args=(), **extra):
        if not self.tmp:
            # snap Chromium cannot read /tmp or ~/.cache, so the profile and downloads live in the repo
            base = os.path.join(ROOT, 'test', '.tmp')
            os.makedirs(base, exist_ok=True)
            self.tmp = tempfile.mkdtemp(dir=base)
            self.downloads = os.path.join(self.tmp, 'downloads')
            os.makedirs(self.downloads)
        opts = dict(headless=False, downloads_path=self.downloads, args=[
            f'--disable-extensions-except={ROOT}', f'--load-extension={ROOT}',
            '--no-first-run', f'--host-resolver-rules={HOSTS}', *args], **extra)
        if headless:
            opts['args'].insert(0, '--headless=new')
        if os.environ.get('CHROME_PATH'):
            opts['executable_path'] = os.environ['CHROME_PATH']
        self.ctx = await p.chromium.launch_persistent_context(os.path.join(self.tmp, 'profile'), **opts)
        for _ in range(100):
            if self.ctx.service_workers:
                break
            await asyncio.sleep(0.1)
        if not self.ctx.service_workers:
            raise RuntimeError('the extension service worker never started')
        self.id = self.ctx.service_workers[0].url.split('/')[2]
        self.ext = await self.ctx.new_page()
        await self.ext.goto(f'chrome-extension://{self.id}/popup/popup.html')
        return self

    async def stop(self):
        await self.ctx.close()
        shutil.rmtree(self.tmp, ignore_errors=True)
        try:
            os.rmdir(os.path.dirname(self.tmp))
        except OSError:
            pass

    async def bg(self, msg):
        return await self.ext.evaluate(
            'm => Promise.race([chrome.runtime.sendMessage(m), new Promise(r => setTimeout(() => r("TIMEOUT"), 6000))])', msg)

    async def tab_id(self, page):
        return await self.ext.evaluate(
            'async u => { const m = (await chrome.tabs.query({})).find(x => x.url === u); return m ? m.id : null }', page.url)

    async def protect(self, page, on=True):
        tid = await self.tab_id(page)
        await self.bg({'type': 'setActive', 'tabId': tid, 'url': page.url, 'active': on})
        await page.reload()
        await asyncio.sleep(0.6)
        return tid

    async def tab(self, page):
        return await self.bg({'type': 'getTab', 'tabId': await self.tab_id(page), 'url': page.url})

    async def badge(self, tid):
        return await self.ext.evaluate('id => chrome.action.getBadgeText({tabId: id})', tid)
