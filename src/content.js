(() => {
  // Dormant until the background says this tab is protected.
  const cfg = { enabled: false, debug: false, button: true };
  const hits = [];
  let blockedCount = 0;
  let pending = 0;

  // Private channel to main-world.js, named before any page script runs.
  // Either script can load first. Offering twice would leak the name.
  const channel = '__gb_' + Array.from(crypto.getRandomValues(new Uint32Array(3)), (n) => n.toString(36)).join('');
  let linked = false;
  const offer = () => {
    if (!linked) dispatchEvent(new CustomEvent('__gb_link', { detail: channel }));
  };
  addEventListener('__gb_linked', () => (linked = true), { once: true });
  addEventListener('__gb_ready', offer, { once: true });
  offer();

  const SKIP_TAGS = new Set(['HTML', 'BODY', 'HEAD', 'SCRIPT', 'STYLE', 'LINK', 'META', 'TITLE', 'NOSCRIPT']);

  // Third parties that legitimately load invisible or zero-size frames, as a
  // host with an optional path prefix.
  const SAFE_HOSTS = [
    'google.com/recaptcha',
    'gstatic.com/recaptcha',
    'hcaptcha.com',
    'challenges.cloudflare.com',
    'js.stripe.com',
    'paypal.com',
    'paypalobjects.com',
    'accounts.google.com',
    'apis.google.com',
    'youtube.com/embed',
    'youtube-nocookie.com',
    'player.vimeo.com',
    'disqus.com'
  ];

  const FRAME_TAGS = new Set(['IFRAME', 'EMBED', 'OBJECT']);

  // Above the common ad rectangles (300x250, 336x280, 728x90) so a banner
  // wrapper is never read as a player.
  const PLAYER_MIN_W = 400;
  const PLAYER_MIN_H = 225;

  // foo.co.uk and bar.co.uk are different sites: keep three labels when the
  // second to last is a registry label under a country code.
  const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac']);
  const baseDomain = (host) => {
    const p = host.split('.');
    const n = p.length >= 3 && p[p.length - 1].length === 2 && SECOND_LEVEL.has(p[p.length - 2]) ? 3 : 2;
    return p.slice(-n).join('.');
  };

  const isThirdParty = (url) => {
    try {
      const u = new URL(url, location.href);
      if (!/^https?:$/.test(u.protocol)) return false;
      return baseDomain(u.hostname) !== baseDomain(location.hostname);
    } catch {
      return false;
    }
  };

  // Matched on the parsed host, never the raw string: an ad frame can put
  // "hcaptcha.com" in its own query.
  const SAFE = SAFE_HOSTS.map((h) => {
    const i = h.indexOf('/');
    return i < 0 ? { host: h, path: '/' } : { host: h.slice(0, i), path: h.slice(i) };
  });

  const isSafeHost = (url) => {
    try {
      const u = new URL(url, location.href);
      return SAFE.some((s) => (u.hostname === s.host || u.hostname.endsWith('.' + s.host)) && u.pathname.startsWith(s.path));
    } catch {
      return false;
    }
  };

  const transparentBg = (color) => {
    if (!color || color === 'transparent') return true;
    const m = color.match(/rgba?\(([^)]+)\)/);
    if (!m) return false;
    const parts = m[1].split(',').map((v) => parseFloat(v));
    return parts.length === 4 && parts[3] < 0.05;
  };

  const frameSrc = (el) => el.src || el.getAttribute('src') || el.getAttribute('data-src') || el.getAttribute('data') || '';

  const everLarge = new WeakSet();

  // A wrapper holds nothing but an iframe, so a "no text or image" test reads it
  // as a click catcher. Paint state is ignored: closed modals still lay out.
  function wrapsPlayer(el) {
    const f = FRAME_TAGS.has(el.tagName) || el.tagName === 'VIDEO' ? el : el.querySelector('iframe, embed, object, video');
    if (!f) return false;
    const r = f.getBoundingClientRect();
    if (r.width < PLAYER_MIN_W || r.height < PLAYER_MIN_H) return false;
    everLarge.add(f);
    return true;
  }

  // An interstitial is a frame the ad script writes itself, so it has no src,
  // pinned over the page at the top of the z range. Chat widgets look alike.
  const OVERLAY_FRAME = 'injected overlay frame';
  const WIDGET = /intercom|zendesk|tawk|crisp|drift|hubspot|livechat|freshchat|olark|tidio/i;

  function isOverlayFrame(el, cs, r) {
    const src = el.getAttribute('src');
    if (src && src !== 'about:blank' && !src.startsWith('javascript:')) return false;
    if ((parseInt(cs.zIndex, 10) || 0) < 1000000 || r.width * r.height < 10000) return false;
    if (cs.display === 'none' || cs.visibility === 'hidden') return false;
    return !WIDGET.test([el.id, el.name, el.getAttribute('class'), el.title].join(' '));
  }

  // Its close button is a sibling pinned at the same z-index.
  function besideOverlayFrame(el, cs) {
    const p = el.parentElement;
    const f = p && p.querySelector(':scope > iframe[data-gb="' + OVERLAY_FRAME + '"]');
    return !!f && getComputedStyle(f).zIndex === cs.zIndex;
  }

  const VISIBLE_CONTENT = 'img, svg, video, canvas, picture, iframe, embed, object';

  // A full-bleed backdrop <img> has no descendants and no text, so the element
  // itself has to count.
  const hasVisibleContent = (el) =>
    el.matches(VISIBLE_CONTENT) || el.querySelector(VISIBLE_CONTENT) || el.textContent.trim().length > 0;

  function classify(el, mature) {
    const tag = el.tagName;
    if (SKIP_TAGS.has(tag)) return null;
    if (el.hasAttribute('data-gb') || el.closest('[data-gb-ui]')) return null;
    if (tag === 'VIDEO' || tag === 'CANVAS') return null;
    // Ad injectors use plain div/a/iframe/ins, so a hyphenated tag is another
    // extension's UI. Grammarly parks a card at 2147483646.
    if (tag.includes('-')) return null;

    const cs = getComputedStyle(el);
    const pos = cs.position;
    // Every rule past the frame rules needs an out-of-flow box. Checked before
    // anything that measures, since most candidates stop here.
    if (!FRAME_TAGS.has(tag) && pos !== 'fixed' && pos !== 'absolute') return null;

    const r = el.getBoundingClientRect();
    if (pos === 'fixed') {
      if (tag === 'IFRAME' && isOverlayFrame(el, cs, r)) return OVERLAY_FRAME;
      if (!FRAME_TAGS.has(tag) && besideOverlayFrame(el, cs)) return 'overlay control';
    }
    if (wrapsPlayer(el)) return null;

    const vw = innerWidth || 1;
    const vh = innerHeight || 1;

    if (FRAME_TAGS.has(tag)) {
      const src = frameSrc(el);
      if (!src || !isThirdParty(src) || isSafeHost(src)) return null;
      // Before layout a frame measures 0x0 and computes as hidden. Judging a
      // player in that window kills it on every load.
      if (!mature) return null;
      if (everLarge.has(el)) return null;
      if (r.width <= 3 || r.height <= 3) return 'zero-size third-party frame';
      if (cs.display === 'none' || cs.visibility === 'hidden') return 'display:none third-party frame';
      if (parseFloat(cs.opacity) < 0.1) return 'transparent third-party frame';
      if (r.bottom < -100 || r.right < -100 || r.top > vh + 2000 || r.left > vw + 500) return 'off-screen third-party frame';
      return null;
    }

    // Cannot receive a click, so cannot be catching one. This is the closed-modal
    // pattern. opacity:0 alone still takes clicks and stays a threat.
    if (cs.visibility === 'hidden' || cs.display === 'none') return null;

    const area = r.width * r.height;
    if (area < 10000) return null;
    const coversViewport = r.width >= vw * 0.7 && r.height >= vh * 0.5;
    const z = parseInt(cs.zIndex, 10) || 0;

    // Ad layers sit at the top of the int32 range, shipping pointer-events:none
    // and flipping it on the first click, so this has to fire before the flip.
    if (coversViewport && z >= 1000000 && !hasVisibleContent(el)) return 'max z-index ad layer';

    if (cs.pointerEvents === 'none') return null;

    const invisible = parseFloat(cs.opacity) < 0.15 || (transparentBg(cs.backgroundColor) && !hasVisibleContent(el));
    if (coversViewport && invisible) return 'transparent full-page click catcher';

    const link = el.matches('a[href]') ? el : el.querySelector('a[href]');
    if (coversViewport && z > 999 && link && isThirdParty(link.href)) return 'full-page third-party overlay';

    if (tag === 'A' && el.href && isThirdParty(el.href) && !hasVisibleContent(el)) return 'invisible link overlay';

    return null;
  }

  function neutralize(el, reason) {
    el.setAttribute('data-gb', reason);

    if (cfg.debug) {
      el.style.setProperty('outline', '3px solid #ff2d55', 'important');
      el.style.setProperty('outline-offset', '-3px', 'important');
      el.style.setProperty('background', 'rgba(255,45,85,.15)', 'important');
      el.title = 'Ghostblock: ' + reason;
    } else {
      el.style.setProperty('display', 'none', 'important');
      el.style.setProperty('pointer-events', 'none', 'important');
      // Blanking src needs a reload to undo, so only tracker pixels get it.
      if (FRAME_TAGS.has(el.tagName) && reason.startsWith('zero-size')) {
        try {
          el.src = 'about:blank';
        } catch {}
      }
    }

    blockedCount++;
    hits.push({ reason, tag: el.tagName.toLowerCase(), id: el.id || '', cls: (el.getAttribute('class') || '').slice(0, 80) });
    paintButton();
    report();
  }

  let reportTimer = null;
  function report() {
    if (reportTimer) return;
    reportTimer = setTimeout(() => {
      reportTimer = null;
      const batch = hits.splice(0, hits.length);
      if (!batch.length) return;
      try {
        const p = chrome.runtime.sendMessage({ type: 'blocked', items: batch });
        if (p && p.catch) p.catch(() => {});
      } catch {}
    }, 250);
  }

  // Overlays are body children or carry inline positioning. Scanning every div
  // would force a layout pass per element per tick.
  const CANDIDATES = [
    'iframe',
    'embed',
    'object',
    'ins',
    'body > div',
    'body > section',
    'body > aside',
    'body > a',
    '[style*="position"]',
    '[style*="z-index"]',
    'a[target="_blank"]'
  ].join(',');

  const checks = new WeakMap();

  function inspect(el) {
    const seen = checks.get(el) || 0;
    if (seen > 5) return;
    checks.set(el, seen + 1);
    const mature = seen >= 1 && document.readyState !== 'loading';
    let reason = null;
    try {
      reason = classify(el, mature);
    } catch {}
    if (!reason) return;
    neutralize(el, reason);
    // Siblings were judged before the frame was known, so they go again.
    if (reason === OVERLAY_FRAME && el.parentElement) {
      for (const sib of el.parentElement.children) {
        checks.delete(sib);
        inspect(sib);
      }
    }
  }

  function sweep(root) {
    if (!cfg.enabled) return;
    const nodes = root.querySelectorAll ? root.querySelectorAll(CANDIDATES) : [];
    for (const el of nodes) inspect(el);
    if (root instanceof Element && root.matches(CANDIDATES)) inspect(root);
  }

  // A mutation re-checks only the subtree it touched. A progress bar restyled
  // every frame would otherwise re-scan the document sixty times a second.
  const DIRTY_MAX = 64;
  const dirty = new Set();
  let settleTimer = 0;

  function schedule(root) {
    dirty.add(root);
    if (!pending) {
      pending = requestAnimationFrame(() => {
        pending = 0;
        const roots = dirty.size > DIRTY_MAX ? [document] : [...dirty];
        dirty.clear();
        for (const r of roots) if (r === document || r.isConnected) sweep(r);
      });
    }
    // Frame rules need a second look once layout has settled, and a class
    // flip can restyle elements outside the subtree, so one full pass follows.
    if (!settleTimer) {
      settleTimer = setTimeout(() => {
        settleTimer = 0;
        sweep(document);
      }, 300);
    }
  }

  const observer = new MutationObserver((records) => {
    if (!cfg.enabled) return;
    for (const rec of records) {
      if (rec.type === 'attributes') {
        if (!(rec.target instanceof Element)) continue;
        // A restyled element is a new decision, so it gets its check budget back.
        checks.delete(rec.target);
        schedule(rec.target);
      } else {
        for (const n of rec.addedNodes) if (n instanceof Element) schedule(n);
      }
    }
  });

  // Peel ad layers from under the pointer so the click lands on what is beneath.
  function shieldAt(x, y) {
    if (!document.elementsFromPoint) return false;
    let peeled = false;
    for (const el of document.elementsFromPoint(x, y)) {
      if (!(el instanceof Element) || SKIP_TAGS.has(el.tagName)) break;
      if (el.hasAttribute('data-gb')) continue;
      let reason = null;
      try {
        reason = classify(el, true);
      } catch {}
      if (!reason) break;
      neutralize(el, reason);
      peeled = true;
    }
    return peeled;
  }

  // The overlay swallowed the mousedown, so the player never got keyboard
  // focus and arrow-key seeking is dead until the user clicks it again. Hand
  // focus to what the peel revealed instead. No synthetic click here: the
  // user's own click still lands, and a fake one pairs with it into a
  // double-click, which players treat as a fullscreen toggle.
  function refocus(x, y) {
    const el = document.elementFromPoint(x, y);
    if (!(el instanceof Element) || el.closest('[data-gb-ui]')) return;
    const target = el.closest('video, iframe, embed, object, [tabindex]') || el.querySelector('video, iframe') || el;
    try {
      target.focus({ preventScroll: true });
      if (document.activeElement !== target && !target.hasAttribute('tabindex')) {
        target.setAttribute('tabindex', '-1');
        target.focus({ preventScroll: true });
      }
    } catch {}
  }

  addEventListener(
    'pointerdown',
    (e) => {
      if (!cfg.enabled || cfg.debug || !e.isTrusted) return;
      if (shieldAt(e.clientX, e.clientY)) {
        const x = e.clientX;
        const y = e.clientY;
        // After the browser's own mousedown focus pass, which still saw the
        // old, now hidden target.
        setTimeout(() => refocus(x, y), 0);
      }
    },
    true
  );

  // Overlay anchors that survive the sweep still lose their click.
  addEventListener(
    'click',
    (e) => {
      if (!cfg.enabled || cfg.debug || !e.isTrusted) return;
      const t = e.target;
      if (t && t.closest && t.closest('[data-gb-ui]')) return;
      const a = t && t.closest ? t.closest('a[href]') : null;
      if (!a || !isThirdParty(a.href)) return;
      if (wrapsPlayer(a)) return;
      const r = a.getBoundingClientRect();
      const covers = r.width >= innerWidth * 0.7 && r.height >= innerHeight * 0.5;
      if (covers || !hasVisibleContent(a)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        neutralize(a, 'blocked overlay click');
        refocus(e.clientX, e.clientY);
      }
    },
    true
  );

  // main-world.js blocks from document_start, before the tab check answers.
  // What it caught in that gap is held, then counted or dropped.
  let early = [];

  const HIT_NAMES = { popup: 'popup blocked', redirect: 'redirect blocked' };

  function onHit(d) {
    // Not a block: main-world.js saw a playlist the network observer missed.
    if (d.kind === 'playlist') {
      try {
        const p = chrome.runtime.sendMessage({ type: 'playlist', url: String(d.detail) });
        if (p && p.catch) p.catch(() => {});
      } catch {}
      return;
    }
    blockedCount++;
    hits.push({ reason: HIT_NAMES[d.kind] || String(d.kind), tag: 'window', id: '', cls: String(d.detail).slice(0, 120) });
    paintButton();
    report();
    if (d.kind === 'redirect') showNotice(String(d.detail));
  }

  // A stopped redirect might be one the user wanted, so it is never silent.
  let notice = null;

  function showNotice(url) {
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {}
    if (!notice) {
      const el = document.createElement('div');
      el.setAttribute('data-gb-ui', '1');
      el.style.cssText = 'all:initial;position:fixed;left:50%;bottom:20px;transform:translateX(-50%);z-index:2147483647;';
      const root = el.attachShadow({ mode: 'closed' });
      root.innerHTML =
        '<style>' +
        'div{font:500 13px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;' +
        'display:flex;align-items:center;gap:12px;padding:9px 10px 9px 14px;max-width:min(520px,90vw);' +
        'border-radius:11px;border:1px solid rgba(255,255,255,.13);color:#f6f8fc;' +
        'background:linear-gradient(180deg,#242c3d,#0e121b);box-shadow:0 6px 24px rgba(0,0,0,.45)}' +
        'span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}' +
        'button{font:inherit;font-weight:600;flex:0 0 auto;padding:5px 10px;border-radius:7px;cursor:pointer;' +
        'color:#f6f8fc;background:rgba(255,255,255,.08);border:1px solid rgba(255,255,255,.18)}' +
        'button:hover{background:rgba(255,71,87,.25);border-color:#ff4757}' +
        '</style><div><span></span><button>Go anyway</button></div>';
      notice = { el, text: root.querySelector('span'), url: '', timer: 0 };
      root.querySelector('button').addEventListener('click', () => {
        dispatchEvent(new CustomEvent(channel + ':allow', { detail: notice.url }));
        location.href = notice.url;
      });
    }
    notice.url = url;
    notice.text.textContent = 'Ghostblock stopped a redirect to ' + host;
    document.documentElement.appendChild(notice.el);
    clearTimeout(notice.timer);
    notice.timer = setTimeout(() => notice.el.remove(), 9000);
  }

  addEventListener(channel + ':hit', (e) => {
    const d = e.detail || {};
    if (early) early.push(d);
    else if (cfg.enabled) onHit(d);
  });

  let btn = null;
  let label = null;

  function buildButton() {
    if (btn || window.top !== window || !document.body || !cfg.button) return;
    const host = document.createElement('div');
    host.setAttribute('data-gb-ui', '1');
    host.style.cssText = 'all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML =
      '<style>' +
      'button{font:600 12px/1 -apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;' +
      'display:flex;align-items:center;gap:7px;padding:0 12px 0 9px;height:32px;' +
      'border-radius:999px;border:1px solid rgba(255,255,255,.13);cursor:pointer;color:#f6f8fc;' +
      'background:linear-gradient(180deg,#242c3d,#0e121b);' +
      'box-shadow:0 3px 14px rgba(0,0,0,.4);opacity:.42;transition:opacity .16s,transform .16s}' +
      'button:hover{opacity:1;transform:translateY(-1px)}' +
      'svg{width:15px;height:15px;flex:0 0 auto}' +
      '.n{font-variant-numeric:tabular-nums;letter-spacing:-.01em}' +
      '</style>' +
      '<button>' +
      '<svg viewBox="0 0 24 24" fill="none">' +
      '<path d="M6 20.5V10a6 6 0 0 1 12 0v10.5l-2-1.7-2 1.7-2-1.7-2 1.7-2-1.7Z" fill="#f6f8fc"/>' +
      '<path class="slash" d="M4 20.5 20 3.5" stroke="#ff4757" stroke-width="2.6" stroke-linecap="round"/>' +
      '</svg><span class="n"></span></button>';
    btn = root.querySelector('button');
    label = root.querySelector('.n');
    btn.addEventListener('click', toggleTab);
    document.documentElement.appendChild(host);
    paintButton();
  }

  function paintButton() {
    if (!btn) return;
    label.textContent = String(blockedCount);
    btn.title = 'Ghostblock on, ' + blockedCount + ' blocked. Click to turn off for this tab.';
  }

  async function toggleTab() {
    try {
      await chrome.runtime.sendMessage({ type: 'setActive', active: false });
    } catch {}
    location.reload();
  }

  function start() {
    observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['style', 'class', 'src'] });
    sweep(document);

    // These SDKs re-inject on a forever interval, so the sweep cannot stop. Fast
    // while the page settles, then a cheap backstop.
    let n = 0;
    let tick = setInterval(() => {
      sweep(document);
      if (++n === 30) {
        clearInterval(tick);
        tick = setInterval(() => sweep(document), 5000);
      }
    }, 1000);

    addEventListener('load', () => sweep(document));
    addEventListener('visibilitychange', () => {
      if (!document.hidden) sweep(document);
    });
  }

  function mountUi() {
    if (document.body) buildButton();
    else addEventListener('DOMContentLoaded', buildButton, { once: true });
  }

  // Protection is opt-in per tab. Everything above stays dormant until the
  // background confirms the user turned this tab on.
  (async () => {
    let active = false;
    try {
      active = (await chrome.runtime.sendMessage({ type: 'hello' })) === true;
    } catch {}
    const s = await chrome.storage.local.get({ debug: false, button: true });
    cfg.enabled = active;
    cfg.debug = s.debug;
    cfg.button = s.button;
    dispatchEvent(new CustomEvent(channel + ':cfg', { detail: { enabled: cfg.enabled } }));
    const held = early;
    early = null;
    if (cfg.enabled) {
      held.forEach(onHit);
      start();
      mountUi();
    }
  })();

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg && msg.type === 'rescan' && cfg.enabled) sweep(document);
  });
})();
