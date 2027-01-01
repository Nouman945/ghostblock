#!/usr/bin/env python3
"""Loads the extension in headless Chromium and checks it against the pages in fixtures/.

    python3 test/run.py              all groups
    python3 test/run.py hls token    only these groups

Set CHROME_PATH to use a Chromium other than Playwright's.
"""
import asyncio
import glob
import os
import sys

sys.dont_write_bytecode = True  # a __pycache__ folder stops Chrome loading the repo as an extension

from playwright.async_api import async_playwright  # noqa: E402

import lib  # noqa: E402

P = lib.PORT
SITE = f'http://site.test:{P}'
AD = f'http://ads.test:{P}/blank.html'
RESULTS = []
GROUPS = {}


def group(fn):
    GROUPS[fn.__name__] = fn
    return fn


def check(name, ok, detail=''):
    RESULTS.append((name, bool(ok)))
    print(('PASS ' if ok else 'FAIL ') + name + (f'  :: {detail}' if detail != '' else ''), flush=True)


async def opened(b, act, wait=0.6):
    """Run act, then count and close the tabs it opened."""
    n0 = len(b.ctx.pages)
    await act()
    await asyncio.sleep(wait)
    new = b.ctx.pages[n0:]
    for x in new:
        await x.close()
    return len(new)


async def page(b, path, protect=False, host='site.test'):
    pg = await b.ctx.new_page()
    await pg.goto(f'http://{host}:{P}/{path}')
    tid = await b.protect(pg) if protect else await b.tab_id(pg)
    return pg, tid


async def download(b, pg, tid, url, name, variant=None):
    """Start a download from the background and return its final state and the saved bytes."""
    msg = {'type': 'download', 'tabId': tid, 'url': url, 'name': name}
    if variant is not None:
        msg['variant'] = variant
    await b.bg(msg)
    st = None
    for _ in range(150):
        st = (await b.tab(pg))['dl']
        if st and st['status'] in ('done', 'error', 'cancelled'):
            break
        await asyncio.sleep(0.1)
    await asyncio.sleep(0.4)
    files = sorted(glob.glob(b.downloads + '/*'), key=os.path.getmtime)
    body = open(files[-1], 'rb').read() if files else b''
    for f in files:
        os.remove(f)
    return st or {}, body


def dl_detail(st, body, exp):
    return f"{st.get('status')} {st.get('name')} {st.get('error')} bytes={len(body)}/{len(exp)}"


@group
async def unload(b):
    pg, tid = await page(b, 'plain.html')
    await asyncio.sleep(0.8)
    check('unprotected tab keeps window.onbeforeunload working',
          await pg.evaluate('() => { const f = () => 1; window.onbeforeunload = f; return window.onbeforeunload === f }'))
    check('unprotected tab has native hooks restored', await pg.evaluate(
        '() => window.open.toString().includes("[native code]") && !Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, "submit").value.toString().includes("blockedForm")'))
    await pg.goto(f'{SITE}/unload.html')
    await asyncio.sleep(0.8)
    check('handler set before the stand-down is handed back',
          await pg.evaluate('() => typeof window.__h === "function" && window.onbeforeunload === window.__h'))
    n = await opened(b, lambda: pg.evaluate(f'() => {{ window.open("{AD}") }}'))
    tid = await b.tab_id(pg)
    badge = await b.badge(tid)
    check('unprotected tab: popups open and no badge appears', n == 1 and badge == '', f'{n} badge={badge!r}')
    await pg.close()


@group
async def popup(b):
    pg, tid = await page(b, 'plain.html', protect=True)
    n0 = len(b.ctx.pages)
    stub = await pg.evaluate(f'() => {{ const w = window.open("{AD}"); return !!w && typeof w.closed === "boolean" }}')
    await asyncio.sleep(0.5)
    check('cross-site window.open is stubbed on a protected tab', stub and len(b.ctx.pages) == n0, len(b.ctx.pages) - n0)
    for arg, label in (('""', "window.open('')"), ('', 'window.open()'), ('"about:blank"', "window.open('about:blank')")):
        n = await opened(b, lambda: pg.evaluate(f'() => {{ window.open({arg}) }}'))
        check(f'{label} without a click is stubbed', n == 0, n)
    n = await opened(b, lambda: pg.evaluate('() => { window.open("/blank.html") }'))
    check('same-site window.open still opens', n == 1, n)
    n = await opened(b, lambda: pg.evaluate(
        '() => { document.getElementById("ext").dispatchEvent(new MouseEvent("click", {bubbles: true, cancelable: true})) }'))
    check('synthetic click on a cross-site _blank link is blocked', n == 0, n)
    await pg.evaluate('() => { const a = document.getElementById("ext"); a.style.cssText = "display:inline-block;padding:20px"; a.textContent = "real link" }')
    n = await opened(b, lambda: pg.click('#ext'), wait=0.8)
    check('a real user click on a visible cross-site link still opens', n == 1, n)
    n = await opened(b, lambda: pg.evaluate(
        f'() => {{ const f = document.createElement("iframe"); document.body.appendChild(f); f.contentDocument.defaultView.open("{AD}"); f.remove() }}'))
    check('clean open taken through iframe.contentDocument is stubbed', n == 0, n)
    check('hooks still read as native', await pg.evaluate(
        '() => [window.open, HTMLFormElement.prototype.submit, Function.prototype.toString].every(f => String(f).includes("[native code]"))'))

    await pg.evaluate('() => { dispatchEvent(new CustomEvent("__gb_cfg", {detail: {enabled: false}})) }')
    n = await opened(b, lambda: pg.evaluate(f'() => {{ window.open("{AD}") }}'))
    check('page cannot disable the hooks with a forged __gb_cfg', n == 0, n)
    before = (await b.tab(pg))['count']
    await pg.evaluate('() => { for (let i = 0; i < 20; i++) dispatchEvent(new CustomEvent("__gb_hit", {detail: {kind: "popup", detail: "fake"}})) }')
    await asyncio.sleep(0.6)
    after = (await b.tab(pg))['count']
    check('page cannot forge hit counts with __gb_hit', after == before, f'{before}->{after}')
    await pg.close()


@group
async def hijack(b):
    """Four popunder tricks behind one invisible link stretched over a Play button."""
    for on in (False, True):
        pg, tid = await page(b, 'hijack.html', protect=on)
        await asyncio.sleep(1.0)
        n0 = len(b.ctx.pages)
        for _ in range(3):
            await pg.mouse.click(300, 240)
            await asyncio.sleep(0.8)
        new = b.ctx.pages[n0:]
        for x in new:
            await x.close()
        played = await pg.evaluate('() => window.played || 0')
        if on:
            check('protected: 3 clicks open no ad tab and all reach the Play button', len(new) == 0 and played == 3, f'tabs={len(new)} played={played}')
        else:
            check('unprotected: the same clicks open ad tabs and never reach Play', len(new) >= 3 and played == 0, f'tabs={len(new)} played={played}')
        await pg.close()


@group
async def reload(b):
    pg, tid = await page(b, 'plain.html')
    await b.ext.evaluate('m => { chrome.runtime.sendMessage(m) }',
                         {'type': 'setActive', 'tabId': tid, 'url': pg.url, 'active': True, 'reload': True})
    await asyncio.sleep(1.5)
    st = await b.tab(pg)
    badge = await b.badge(tid)
    ui = await pg.evaluate('() => !!document.querySelector("[data-gb-ui]")')
    check('switching on reloads the tab from the background and it comes up protected',
          st['active'] and badge == 'on' and ui, f"active={st['active']} badge={badge!r}")
    rules = await b.ext.evaluate('() => chrome.declarativeNetRequest.getSessionRules().then(r => r.length)')
    check('network rules are applied to the protected tab', rules >= 10, rules)
    await pg.close()

    pg, tid = await page(b, 'plain.html', protect=True)
    check("badge shows 'on' right after protecting a tab", (await b.badge(tid)) == 'on', await b.badge(tid))
    await pg.evaluate(f'() => {{ window.open("{AD}") }}')
    await asyncio.sleep(0.6)
    c1 = (await b.tab(pg))['count']
    await pg.reload()
    await asyncio.sleep(0.6)
    c2 = (await b.tab(pg))['count']
    check('reload resets the per-page count', c1 >= 1 and c2 == 0, f'{c1}->{c2}')
    check("badge returns to 'on' after reload", (await b.badge(tid)) == 'on', await b.badge(tid))
    await pg.close()


@group
async def sleep(b):
    pg, tid = await page(b, 'plain.html', protect=True)
    await pg.evaluate(f'() => {{ window.open("{AD}") }}')
    await asyncio.sleep(0.6)
    c1 = (await b.tab(pg))['count']
    cdp = await b.ctx.new_cdp_session(b.ext)
    await cdp.send('ServiceWorker.enable')
    await cdp.send('ServiceWorker.stopAllWorkers')
    await asyncio.sleep(1.0)
    c2 = (await b.tab(pg))['count']
    check('count survives a service worker restart', c1 >= 1 and c2 == c1, f'{c1}->{c2}')
    await pg.close()


@group
async def frames(b):
    await b.bg({'type': 'setSite', 'url': f'{SITE}/', 'always': True})
    hits = []
    for i in range(4):
        pg, _ = await page(b, f'frames.html?{i}')
        res = []
        for _ in range(80):
            res = await pg.evaluate('() => window.results')
            if len(res) >= 10:
                break
            await asyncio.sleep(0.1)
        hits.append(sum(1 for x in res if x['hit']))
        await pg.close()
    rules = await b.ext.evaluate('() => chrome.declarativeNetRequest.getSessionRules().then(r => r.length)')
    check('always-on site: every frame of every new tab comes up protected', all(x == 10 for x in hits), f'{hits} session rules={rules}')
    await b.bg({'type': 'setSite', 'url': f'{SITE}/', 'always': False})


@group
async def hosts(b):
    pg, _ = await page(b, 'hidden-frame.html', protect=True)
    await asyncio.sleep(2.5)
    r = await pg.evaluate('() => [document.getElementById("px").getAttribute("data-gb"), document.getElementById("ok").getAttribute("data-gb")]')
    check('ad frame cannot hide behind a safe host name in its query', r[0] is not None, r)
    await pg.close()
    pg, _ = await page(b, 'couk.html', protect=True, host='a.site.co.uk')
    await asyncio.sleep(2.5)
    r = await pg.evaluate('() => document.getElementById("px").getAttribute("data-gb")')
    check('other.co.uk is third-party to site.co.uk', r is not None, r)
    await pg.close()


@group
async def hls(b):
    for host in ('site.test', 'localhost'):
        pg, tid = await page(b, 'player.html', protect=True, host=host)
        await pg.wait_for_function('window.loaded === true')
        await asyncio.sleep(1.2)
        media = (await b.tab(pg))['media']
        check(f'[{host}] master playlist listed once, variants folded in',
              len(media) == 1 and media[0].get('master') is True, [(m['url'].split('/')[-1], m.get('master')) for m in media])
        if media:
            for variant, tag in ((None, 'hi'), (1, 'lo')):
                st, body = await download(b, pg, tid, media[0]['url'], 'gbtest-' + tag, variant)
                exp = b''.join(lib.MEDIA[f'/hls/{tag}{i}.ts'] for i in range(6))
                left = await pg.evaluate('async () => { try { const r = await navigator.storage.getDirectory(); const n = []; for await (const k of r.keys()) n.push(k); return n.length } catch { return -1 } }')
                # site.test is not a secure origin, so it has no OPFS and reports -1
                check(f'[{host}] HLS download ({tag}) completes with the right bytes and leaves no part file',
                      st.get('status') == 'done' and body == exp and left <= 0, dl_detail(st, body, exp) + f' parts={left}')
        await pg.close()


@group
async def classify(b):
    pg = await b.ctx.new_page()
    await pg.set_viewport_size({'width': 1200, 'height': 800})
    await pg.goto(f'{SITE}/decoys.html')
    await b.protect(pg)
    await asyncio.sleep(3.5)
    ids = ['maxz', 'px', 'off', 'alink', 'late', 'modal', 'trailer', 'bg', 'wrap', 'player', 'nested', 'btn']
    got = await pg.evaluate('ids => Object.fromEntries(ids.map(i => [i, document.getElementById(i).getAttribute("data-gb")]))', ids)
    # #alink is hidden by hide.css, which leaves no data-gb mark
    got['alink'] = await pg.evaluate('() => getComputedStyle(document.getElementById("alink")).display === "none" ? "hide.css" : null')
    hit = ['maxz', 'px', 'off', 'alink', 'late']
    clean = ['modal', 'trailer', 'bg', 'wrap', 'player', 'btn']
    check('decoys are caught', all(got[i] for i in hit), {i: got[i] for i in hit})
    check('modal, backdrop, player and its wrapper are untouched', all(got[i] is None for i in clean), {i: got[i] for i in clean})
    await pg.evaluate('() => window.arm()')
    await asyncio.sleep(0.1)
    await pg.mouse.click(140, 490)
    await asyncio.sleep(0.4)
    r = await pg.evaluate('() => [document.getElementById("nested").getAttribute("data-gb"), document.activeElement && document.activeElement.id]')
    check('overlay armed just before the click is peeled and focus goes to what was under it', r[0] is not None and r[1] == 'btn', r)
    n = (await b.tab(pg))['count']
    check('popup count matches what was blocked', n == 5, n)
    await pg.close()


@group
async def added(b):
    for name in ('plain.html', 'player.html'):
        pg, _ = await page(b, name, protect=True)
        await pg.evaluate('() => { const d = document.createElement("div"); d.id = "layerx"; d.style.cssText = "position:fixed;inset:0;z-index:2147483640"; document.body.appendChild(d) }')
        await asyncio.sleep(1.0)
        r = await pg.evaluate('() => document.getElementById("layerx").getAttribute("data-gb")')
        check(f'layer appended after load is caught ({name})', r is not None, r)
        await pg.close()


@group
async def disguised(b):
    pg, tid = await page(b, 'disguised.html', protect=True)
    await pg.wait_for_function('window.loaded === true')
    await asyncio.sleep(1.5)
    media = (await b.tab(pg))['media']
    ok = len(media) == 1 and media[0].get('master') is True and [v['q'] for v in media[0]['variants']] == ['1080p', '720p']
    check('playlist with no .m3u8 and text/plain is listed, variants folded in', ok,
          [(m['url'].split('/')[-1], m.get('master'), [v.get('q') for v in m.get('variants', [])]) for m in media])
    if media:
        for variant, tag in ((0, 'hi'), (1, 'lo')):
            st, body = await download(b, pg, tid, media[0]['url'], 'gbtest-' + tag, variant)
            exp = b''.join(lib.packets(f'{tag}{i}', 40) for i in range(5))
            check(f'decoy image is cut off every segment ({tag})', st.get('status') == 'done' and body == exp, dl_detail(st, body, exp))
    await pg.close()


@group
async def token(b):
    pg, tid = await page(b, 'token.html', protect=True)
    await pg.wait_for_function('window.loaded === true')
    await asyncio.sleep(1.5)
    media = (await b.tab(pg))['media']
    check('variant fetched with a token folds into its master',
          len(media) == 1 and media[0].get('master') is True, [(m['url'].split('/')[-1], m.get('master')) for m in media])
    master = next((m for m in media if m.get('master')), None)
    if master:
        for variant, tag in ((0, 'hi'), (1, 'lo')):
            st, body = await download(b, pg, tid, master['url'], 'gbtok-' + tag, variant)
            exp = b''.join(lib.packets(f'tok-{tag}{i}', 30) for i in range(5))
            check(f'token-signed stream downloads ({tag})', st.get('status') == 'done' and body == exp, dl_detail(st, body, exp))
    await pg.close()


@group
async def redirect(b):
    async def fresh(pg, query=''):
        await pg.goto(f'{SITE}/redirect.html{query}')
        await asyncio.sleep(0.8)

    async def click(pg, sel):
        await pg.click(sel)
        await asyncio.sleep(1.0)

    pg = await b.ctx.new_page()
    await fresh(pg)
    await click(pg, '#js')
    check('unprotected tab: script redirect goes through', 'ads.test' in pg.url, pg.url)

    await pg.goto(f'{SITE}/redirect.html')
    await b.protect(pg)
    await click(pg, '#js')
    reasons = [x['reason'] for x in (await b.tab(pg))['items']]
    check('script redirect to another site is stopped', 'site.test' in pg.url and 'redirect blocked' in reasons, f'{pg.url} {reasons}')
    box = await pg.evaluate('() => { const h = [...document.querySelectorAll("[data-gb-ui]")].map(e => e.getBoundingClientRect()).filter(r => r.width > 150)[0]; return h ? [h.left, h.top, h.width, h.height] : null }')
    check('a notice with the way out is shown', box is not None, box)
    if box:
        await pg.mouse.click(box[0] + box[2] - 45, box[1] + box[3] / 2)
        await asyncio.sleep(1.2)
        check('"Go anyway" on the notice follows the redirect', 'ads.test' in pg.url and 'js' in pg.url, pg.url)

    await fresh(pg)
    await click(pg, '#hop')
    check('redirect to the same name on another TLD passes', 'site.hop' in pg.url, pg.url)
    await fresh(pg)
    await click(pg, '#same')
    check('same-site script navigation passes', pg.url.endswith('blank.html?same'), pg.url)
    await fresh(pg)
    await click(pg, '#link')
    check('a link the user clicks still navigates', 'ads.test' in pg.url and 'link' in pg.url, pg.url)
    await pg.goto(f'{SITE}/redirect.html?timer')
    await asyncio.sleep(2.5)
    check('timer redirect with no click is stopped', 'site.test' in pg.url, pg.url)
    await pg.close()


@group
async def overlay(b):
    pg, _ = await page(b, 'interstitial.html', protect=True)
    await asyncio.sleep(3.5)
    got = await pg.evaluate('() => Object.fromEntries(["container-abc", "closex", "low", "intercom-messenger-frame"].map(i => [i, document.getElementById(i) && document.getElementById(i).getAttribute("data-gb")]))')
    check('script-written overlay frame and its close button are hidden',
          got['container-abc'] == 'injected overlay frame' and got['closex'] == 'overlay control', got)
    check('chat widget frame and a low z-index frame are left alone', got['low'] is None and got['intercom-messenger-frame'] is None, got)
    await pg.close()


async def main(only):
    unknown = [n for n in only if n not in GROUPS]
    if unknown:
        sys.exit(f'unknown group: {", ".join(unknown)}. Groups: {", ".join(GROUPS)}')
    lib.start_server()
    async with async_playwright() as p:
        b = await lib.Browser().start(p)
        try:
            for name, fn in GROUPS.items():
                if only and name not in only:
                    continue
                try:
                    await fn(b)
                except Exception as e:
                    check(f'{name}: ran to the end', False, f'{type(e).__name__}: {str(e)[:300]}')
        finally:
            await b.stop()
    passed = sum(1 for _, ok in RESULTS if ok)
    print(f'\n{passed}/{len(RESULTS)} passed')
    return passed == len(RESULTS)


if __name__ == '__main__':
    sys.exit(0 if asyncio.run(main(sys.argv[1:])) else 1)
