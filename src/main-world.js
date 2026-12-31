(() => {
  let enabled = true;

  // Taken before any page script runs, so a page that patches these later
  // cannot watch or fake the traffic between the two worlds.
  const apply = Reflect.apply;
  const dispatch = EventTarget.prototype.dispatchEvent;
  const Custom = CustomEvent;
  const send = (type, detail) => apply(dispatch, window, [new Custom(type, { detail })]);

  // content.js hands over a random channel name before any page script runs,
  // so the page cannot switch the hooks off or forge hits. First offer wins.
  let channel = '';
  addEventListener('__gb_link', function link(e) {
    removeEventListener('__gb_link', link);
    if (channel || typeof e.detail !== 'string') return;
    channel = e.detail;
    // The tab check is async, so block first and stand down if this tab is
    // not one the user turned protection on for.
    addEventListener(channel + ':cfg', (ev) => {
      enabled = !!(ev.detail && ev.detail.enabled);
      if (!enabled) restore();
    });
    addEventListener(channel + ':allow', (ev) => allowed.add(String(ev.detail)));
    send('__gb_linked');
  });
  send('__gb_ready');

  // The SDK checks open.toString() for [native code] and routes around anything
  // patched, so every hook below has to keep reading as native.
  const nativeToString = Function.prototype.toString;
  const spoofed = new WeakSet();

  const looksNative = (fn, name) => {
    spoofed.add(fn);
    try {
      Object.defineProperty(fn, 'name', { value: name, configurable: true });
    } catch {}
    return fn;
  };

  Function.prototype.toString = function () {
    if (spoofed.has(this)) return 'function ' + (this.name || '') + '() { [native code] }';
    return nativeToString.apply(this, arguments);
  };
  spoofed.add(Function.prototype.toString);

  const report = (kind, detail) => {
    if (channel) send(channel + ':hit', { kind, detail: String(detail || '') });
  };

  const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac']);
  const baseDomain = (host) => {
    const p = host.split('.');
    const n = p.length >= 3 && p[p.length - 1].length === 2 && SECOND_LEVEL.has(p[p.length - 2]) ? 3 : 2;
    return p.slice(-n).join('.');
  };

  // An empty URL is a blank window the opener fills in afterwards, which is
  // how a popunder dodges a check on the URL.
  const sameSite = (url) => {
    if (url == null || url === '') return false;
    try {
      return baseDomain(new URL(url, location.href).hostname) === baseDomain(location.hostname);
    } catch {
      return true;
    }
  };

  // A real link opens the href the user pressed. Popunders fire from a click
  // anywhere else on the page.
  const lastClick = { at: 0, href: null };

  const isUserIntent = (url) => {
    if (!url) return false;
    if (Date.now() - lastClick.at > 1000) return false;
    if (!lastClick.href) return false;
    try {
      return new URL(lastClick.href, location.href).href === new URL(url, location.href).href;
    } catch {
      return false;
    }
  };

  addEventListener(
    'click',
    (e) => {
      const t = e.target;
      const a = t && t.closest ? t.closest('a[href]') : null;
      if (e.isTrusted) {
        lastClick.at = Date.now();
        lastClick.href = a ? a.href : null;
        return;
      }
      // dispatchEvent(new MouseEvent('click')) on a link navigates like
      // a.click() does, without going through the patched method.
      if (enabled && a && a.target === '_blank' && !sameSite(a.href) && !isUserIntent(a.href)) {
        e.preventDefault();
        e.stopImmediatePropagation();
        report('popup', a.href);
      }
    },
    true
  );

  // A popunder that loses its new tab sends this tab to the ad instead. Only
  // script-driven cross-site moves stop here: a pressed link is userInitiated.
  const allowed = new Set();
  const siteName = (host) => baseDomain(host).split('.')[0];

  const onNavigate = (e) => {
    if (!enabled || !e.cancelable || e.userInitiated || e.hashChange || e.downloadRequest != null) return;
    if (e.navigationType !== 'push' && e.navigationType !== 'replace') return;
    const url = e.destination.url;
    if (!/^https?:/i.test(url) || sameSite(url) || isUserIntent(url) || allowed.has(url)) return;
    // Same name on another TLD is the site hopping domains, not an ad.
    try {
      if (siteName(new URL(url).hostname) === siteName(location.hostname)) return;
    } catch {
      return;
    }
    e.preventDefault();
    report('redirect', url);
  };

  const guarded = self === top && window.navigation;
  if (guarded) navigation.addEventListener('navigate', onNavigate);

  // The SDK polls closed to see if the popunder landed. Reporting closed right
  // away tells it we blocked, and it retries by another route.
  const stubWindow = () => {
    const noop = () => {};
    const born = Date.now();
    const doc = {
      write: noop,
      writeln: noop,
      open: () => doc,
      close: noop,
      body: null,
      head: null,
      cookie: '',
      createElement: () => ({ style: {}, setAttribute: noop, appendChild: noop, click: noop }),
      appendChild: noop,
      getElementById: () => null,
      querySelector: () => null,
      addEventListener: noop
    };
    return {
      get closed() {
        return Date.now() - born > 4000;
      },
      opener: null,
      document: doc,
      location: { href: 'about:blank', assign: noop, replace: noop, reload: noop, toString: () => 'about:blank' },
      focus: noop,
      blur: noop,
      close: noop,
      moveTo: noop,
      moveBy: noop,
      resizeTo: noop,
      resizeBy: noop,
      print: noop,
      alert: noop,
      postMessage: noop,
      addEventListener: noop,
      removeEventListener: noop
    };
  };

  // Their own cap is one impression per hour, so refreshing the stamp suppresses
  // the next attempt. Only touched when the key exists, never created.
  const markServed = () => {
    try {
      if (localStorage.getItem('shown_at') !== null) localStorage.setItem('shown_at', String(Date.now()));
    } catch {}
  };

  const nativeOpen = window.open;
  const nativeAnchorClick = HTMLAnchorElement.prototype.click;

  window.open = function (url, name, features) {
    if (!enabled) return nativeOpen.apply(window, arguments);
    if (sameSite(url) || isUserIntent(url)) return nativeOpen.apply(window, arguments);
    report('popup', url || '(blank)');
    markServed();
    return stubWindow();
  };
  looksNative(window.open, 'open');

  HTMLAnchorElement.prototype.click = function () {
    if (enabled && this.target === '_blank' && this.href && !sameSite(this.href) && !isUserIntent(this.href)) {
      report('popup', this.href);
      return;
    }
    return nativeAnchorClick.apply(this, arguments);
  };

  // The popunder path skips window.open: hidden form, target _blank, submit,
  // remove. Nothing legitimate submits a cross-site _blank form.
  const nativeSubmit = HTMLFormElement.prototype.submit;
  const nativeRequestSubmit = HTMLFormElement.prototype.requestSubmit;

  const blockedForm = (form) => {
    if (!enabled) return false;
    if (form.target !== '_blank') return false;
    const action = form.action || form.getAttribute('action') || '';
    if (sameSite(action) || isUserIntent(action)) return false;
    report('popup', action || '(form)');
    markServed();
    return true;
  };

  HTMLFormElement.prototype.submit = function () {
    if (blockedForm(this)) return;
    return nativeSubmit.apply(this, arguments);
  };

  HTMLFormElement.prototype.requestSubmit = function () {
    if (blockedForm(this)) return;
    return nativeRequestSubmit.apply(this, arguments);
  };

  looksNative(HTMLAnchorElement.prototype.click, 'click');
  looksNative(HTMLFormElement.prototype.submit, 'submit');
  looksNative(HTMLFormElement.prototype.requestSubmit, 'requestSubmit');

  // A fresh about:blank iframe has an untouched open, so patch each child realm
  // as the page reaches for it.
  const windowDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
  const documentDesc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument');
  const patchedRealms = new WeakSet();

  const patchRealm = (w) => {
    if (!enabled || !w || patchedRealms.has(w)) return;
    patchedRealms.add(w);
    try {
      // Throws for cross-origin realms, which are unreachable anyway.
      const childOpen = w.open;
      w.open = function (url) {
        if (sameSite(url) || isUserIntent(url)) return childOpen.apply(w, arguments);
        report('popup', (url || '(blank)') + ' [iframe realm]');
        markServed();
        return stubWindow();
      };
      looksNative(w.open, 'open');
    } catch {}
  };

  if (windowDesc && windowDesc.get) {
    Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
      configurable: true,
      enumerable: windowDesc.enumerable,
      get() {
        const w = windowDesc.get.call(this);
        patchRealm(w);
        return w;
      }
    });
    looksNative(Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow').get, 'get contentWindow');

    // contentDocument.defaultView is the same window by another door.
    if (documentDesc && documentDesc.get) {
      Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', {
        configurable: true,
        enumerable: documentDesc.enumerable,
        get() {
          patchRealm(windowDesc.get.call(this));
          return documentDesc.get.call(this);
        }
      });
      looksNative(Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentDocument').get, 'get contentDocument');
    }
  }

  // Players hide the playlist behind a text/plain URL with no .m3u8 in it, so
  // the network observer cannot pick it out. The body always says what it is.
  const seenLists = new Set();
  const sawText = (url, text) => {
    if (!enabled || !url || seenLists.has(url) || typeof text !== 'string' || !text.startsWith('#EXTM3U')) return;
    seenLists.add(url);
    report('playlist', url);
  };

  const nativeSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function () {
    if (enabled) {
      this.addEventListener('load', () => {
        try {
          if (this.responseType === '' || this.responseType === 'text') sawText(this.responseURL, this.responseText);
        } catch {}
      });
    }
    return nativeSend.apply(this, arguments);
  };
  looksNative(XMLHttpRequest.prototype.send, 'send');

  const nativeText = Response.prototype.text;
  Response.prototype.text = function () {
    const p = nativeText.apply(this, arguments);
    if (enabled) p.then((t) => sawText(this.url, t)).catch(() => {});
    return p;
  };
  looksNative(Response.prototype.text, 'text');

  // The frame chain relays postMessage with no origin check, so a click in a
  // nested player frame reaches the SDK up here. Registered first, so it wins.
  addEventListener(
    'message',
    (e) => {
      if (!enabled) return;
      let cmd;
      try {
        const d = typeof e.data === 'string' ? JSON.parse(e.data) : e.data;
        cmd = d && d.command;
      } catch {
        return;
      }
      if (typeof cmd === 'string' && cmd.indexOf('@@other-clicks-click') === 0) {
        e.stopImmediatePropagation();
        report('click-relay', cmd);
      }
    },
    true
  );

  // Popunders re-arm this on every navigation attempt. A handler set before
  // the stand-down is kept and handed back, so unprotected tabs lose nothing.
  const unloadDesc = Object.getOwnPropertyDescriptor(window, 'onbeforeunload');
  let heldUnload = null;
  try {
    Object.defineProperty(window, 'onbeforeunload', {
      get: () => null,
      set: (v) => {
        heldUnload = v;
      },
      configurable: true
    });
  } catch {}

  function restore() {
    if (guarded) navigation.removeEventListener('navigate', onNavigate);
    window.open = nativeOpen;
    HTMLAnchorElement.prototype.click = nativeAnchorClick;
    HTMLFormElement.prototype.submit = nativeSubmit;
    HTMLFormElement.prototype.requestSubmit = nativeRequestSubmit;
    XMLHttpRequest.prototype.send = nativeSend;
    Response.prototype.text = nativeText;
    Function.prototype.toString = nativeToString;
    if (windowDesc && windowDesc.get) Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', windowDesc);
    if (documentDesc && documentDesc.get) Object.defineProperty(HTMLIFrameElement.prototype, 'contentDocument', documentDesc);
    try {
      if (unloadDesc) Object.defineProperty(window, 'onbeforeunload', unloadDesc);
      else delete window.onbeforeunload;
      if (typeof heldUnload === 'function') window.onbeforeunload = heldUnload;
    } catch {}
  }
})();
