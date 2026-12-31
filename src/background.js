const DEFAULTS = { debug: false, button: true, sites: [] };
const NET_RULE_BASE = 1000;

// Sites like 123movies9 hop TLDs (.pro, .baby, .beer within weeks), so a site
// rule is keyed on the label before the TLD, not the full host.
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'gov', 'edu', 'ac']);

function siteKey(url) {
  try {
    const u = new URL(url);
    if (!/^https?:$/.test(u.protocol)) return '';
    const labels = u.hostname.replace(/^www\./, '').split('.');
    if (labels.length < 2) return '';
    let i = labels.length - 2;
    if (labels.length >= 3 && SECOND_LEVEL.has(labels[i])) i--;
    return labels[i];
  } catch {
    return '';
  }
}

// Every piece of state here is read, changed, then written back, and frames
// report in bursts. Work on one key runs one at a time, in arrival order.
const chains = new Map();

function serial(key, fn) {
  const run = (chains.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  chains.set(key, tail);
  tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

async function siteList() {
  const { sites = [] } = await chrome.storage.local.get({ sites: [] });
  return sites;
}

async function isAlwaysOn(url) {
  const key = siteKey(url);
  return !!key && (await siteList()).includes(key);
}

function setSite(url, on) {
  const key = siteKey(url);
  if (!key) return Promise.resolve();
  return serial('sites', async () => {
    const list = await siteList();
    const next = on ? [...new Set([...list, key])] : list.filter((k) => k !== key);
    await chrome.storage.local.set({ sites: next });
  });
}

chrome.runtime.onInstalled.addListener(async () => {
  const s = await chrome.storage.local.get(DEFAULTS);
  await chrome.storage.local.set({ ...DEFAULTS, ...s });
});

// Protection is opt-in per tab. The set lives in session storage so it survives
// worker sleep but resets with the browser, same as the session net rules.
async function protectedTabs() {
  const { protectedTabs = [] } = await chrome.storage.session.get({ protectedTabs: [] });
  return protectedTabs;
}

// Mirror of the session set for the webRequest listener. The worker can wake
// on a request before the mirror is loaded, so readers wait on `ready`.
let protectedCache = new Set();
const ready = protectedTabs().then((list) => {
  protectedCache = new Set(list);
});

// One regex over Chrome's 2KB compiled limit rejects the whole update, so a
// rule this browser cannot compile is left out instead.
let netRules = null;

async function loadNetRules() {
  if (netRules) return netRules;
  const raw = await (await fetch(chrome.runtime.getURL('rules/network.json'))).json();
  const usable = [];
  for (const r of raw) {
    const regex = r.condition.regexFilter;
    if (regex && !(await chrome.declarativeNetRequest.isRegexSupported({ regex })).isSupported) {
      console.warn('Ghostblock: skipping network rule ' + r.id + ', regex not supported');
      continue;
    }
    usable.push(r);
  }
  netRules = usable;
  return usable;
}

// The static ruleset would block on every tab, so the blocklist ships as
// session rules pinned to the protected tabs instead.
async function syncNetRules(tabIds) {
  const old = await chrome.declarativeNetRequest.getSessionRules();
  const removeRuleIds = old.map((r) => r.id);
  let addRules = [];
  if (tabIds.length) {
    const rules = await loadNetRules();
    addRules = rules.map((r, i) => ({ ...r, id: NET_RULE_BASE + i, condition: { ...r.condition, tabIds } }));
  }
  await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds, addRules });
}

const hitsKey = (tabId) => 'hits:' + tabId;
const mediaKey = (tabId) => 'media:' + tabId;
const dlKey = (tabId) => 'dl:' + tabId;

function setProtected(tabId, on) {
  return serial('protect', async () => {
    await ready;
    const list = await protectedTabs();
    if (list.includes(tabId) === on) return;
    const next = on ? [...list, tabId] : list.filter((id) => id !== tabId);
    protectedCache = new Set(next);
    await chrome.storage.session.set({ protectedTabs: next });
    // The page hooks and the DOM sweep are the real defence, so a failed
    // rule update must not take the tab's protection down with it.
    try {
      await syncNetRules(next);
    } catch (e) {
      console.warn('Ghostblock: network rules not applied', e);
    }
    if (!on) {
      await chrome.storage.session.remove(hitsKey(tabId));
      chrome.action.setBadgeText({ tabId, text: '' }).catch(() => {});
    }
  });
}

function paintBadge(tabId, count) {
  const text = !count ? 'on' : count > 999 ? '999+' : String(count);
  chrome.action.setBadgeBackgroundColor({ tabId, color: count ? '#d92b2b' : '#3f7dd9' }).catch(() => {});
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
}

// Per-tab block log. Session storage, so the count and the popup's list
// survive the worker going to sleep.
async function getHits(tabId) {
  const k = hitsKey(tabId);
  return (await chrome.storage.session.get({ [k]: { count: 0, items: [] } }))[k];
}

function bump(tabId, items) {
  if (!items.length) return;
  serial(hitsKey(tabId), async () => {
    await ready;
    if (!protectedCache.has(tabId)) return;
    const entry = await getHits(tabId);
    entry.count += items.length;
    entry.items = items.concat(entry.items).slice(0, 40);
    await chrome.storage.session.set({ [hitsKey(tabId)]: entry });
    paintBadge(tabId, entry.count);
  }).catch(() => {});
}

// A new top-level document: the old page's count, streams and frames are gone.
function resetPage(tabId) {
  serial(hitsKey(tabId), () => chrome.storage.session.remove(hitsKey(tabId))).catch(() => {});
  serial(mediaKey(tabId), () => chrome.storage.session.remove(mediaKey(tabId))).catch(() => {});
  serial(dlKey(tabId), async () => {
    const dl = await getDl(tabId);
    if (!dl || dl.status === 'saving') return;
    if (dl.status === 'running') await setDl(tabId, { ...dl, status: 'error', error: 'The page navigated away' });
    else await chrome.storage.session.remove(dlKey(tabId));
  }).catch(() => {});
}

// --- Stream capture -------------------------------------------------------
// Playlists and direct video files requested by protected tabs are listed in
// the popup. Segments are skipped: xhr video/* is MSE traffic, and a real file
// arrives as a media request from a <video> element.

const MEDIA_MAX = 12;

const header = (list, name) => {
  const h = (list || []).find((x) => x.name.toLowerCase() === name);
  return h ? String(h.value || '').toLowerCase() : '';
};

function mediaKind(d) {
  const path = d.url.split(/[?#]/)[0].toLowerCase();
  const ct = header(d.responseHeaders, 'content-type');
  if (d.url.toLowerCase().includes('.m3u8') || ct.includes('mpegurl')) return 'playlist';
  if (d.type !== 'media') return '';
  if (/\.(mp4|webm|mkv|m4v|mov)$/.test(path)) return 'file';
  if (ct.startsWith('video/') && !ct.includes('mp2t') && !ct.includes('iso.segment')) return 'file';
  return '';
}

async function getMedia(tabId) {
  const k = mediaKey(tabId);
  return (await chrome.storage.session.get({ [k]: [] }))[k];
}

async function setMedia(tabId, list) {
  await chrome.storage.session.set({ [mediaKey(tabId)]: list.slice(0, MEDIA_MAX) });
}

const probing = new Set();

// A player may add a token to a variant's URL that the master lists bare.
const bare = (url) => url.split(/[?#]/)[0];
const isChild = (url, children) => children.some((c) => c === url || (c === bare(c) && c === bare(url)));

async function onMedia(d) {
  await ready;
  if (d.tabId < 0 || !protectedCache.has(d.tabId)) return;
  if (d.statusCode < 200 || d.statusCode >= 300) return;
  const kind = mediaKind(d);
  if (!kind) return;
  const entry = { url: d.url, kind, frameId: d.frameId };
  if (kind === 'file') entry.size = parseInt(header(d.responseHeaders, 'content-length'), 10) || 0;
  await addMedia(d.tabId, entry);
}

async function addMedia(tabId, entry) {
  await ready;
  if (!protectedCache.has(tabId)) return;
  entry.at = Date.now();
  try {
    entry.host = new URL(entry.url).hostname || 'this page';
  } catch {
    return;
  }
  const added = await serial(mediaKey(tabId), async () => {
    const list = await getMedia(tabId);
    // A variant its master already accounts for stays folded in.
    if (list.some((m) => m.url === entry.url || isChild(entry.url, m.children || []))) return false;
    list.unshift(entry);
    await setMedia(tabId, list);
    return true;
  });
  if (added && entry.kind === 'playlist') probe(tabId, entry);
}

// The frame that requested the playlist fetches it again and reports what it
// is. Variant playlists a master points at are dropped from the list.
async function probe(tabId, entry) {
  if (probing.has(entry.url)) return;
  probing.add(entry.url);
  let info = null;
  try {
    info = await chrome.tabs.sendMessage(tabId, { type: 'probe', url: entry.url }, { frameId: entry.frameId });
  } catch {}
  probing.delete(entry.url);
  if (!info || info.error) return;
  await serial(mediaKey(tabId), async () => {
    let list = await getMedia(tabId);
    const me = list.find((m) => m.url === entry.url);
    if (!me) return;
    Object.assign(me, info);
    const children = list.flatMap((m) => m.children || []);
    list = list.filter((m) => m.master || !isChild(m.url, children));
    await setMedia(tabId, list);
  });
}

chrome.webRequest.onHeadersReceived.addListener(
  (d) => {
    onMedia(d).catch(() => {});
  },
  { urls: ['<all_urls>'], types: ['media', 'xmlhttprequest', 'other'] },
  ['responseHeaders']
);

async function getDl(tabId) {
  const k = dlKey(tabId);
  return (await chrome.storage.session.get({ [k]: null }))[k];
}

const setDl = (tabId, state) => chrome.storage.session.set({ [dlKey(tabId)]: state });

async function startDownload(tabId, url, name, variant) {
  const entry = (await getMedia(tabId)).find((m) => m.url === url);
  if (!entry) return false;
  // A new run aborts the old one in the frame, whose late "cancelled" report
  // must not land on the new run, so every report carries the run id.
  const run = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await serial(dlKey(tabId), () => setDl(tabId, { status: 'running', pct: 0, name, url, kind: entry.kind, frameId: entry.frameId, run }));
  try {
    await chrome.tabs.sendMessage(tabId, { type: 'download', url, kind: entry.kind, name, run, variant }, { frameId: entry.frameId });
  } catch (e) {
    await serial(dlKey(tabId), () => setDl(tabId, { status: 'error', name, error: 'The player frame is gone. Reload the page.' }));
  }
  return true;
}

// Download id -> tab, so onChanged can queue behind the write that records
// the id. Lost when the worker sleeps; the id is in the stored state too.
const saving = new Map();

const TERMINAL = new Set(['saving', 'done', 'error', 'cancelled']);

// Sixteen workers report at once at the tail, so updates are serialised per
// tab and a late progress report cannot land on top of a terminal state.
function onDlMessage(tabId, frameId, msg) {
  return serial(dlKey(tabId), () => applyDl(tabId, frameId, msg));
}

async function applyDl(tabId, frameId, msg) {
  const prev = (await getDl(tabId)) || {};
  if (prev.run && msg.run !== prev.run) return;
  if (msg.status === 'running' && TERMINAL.has(prev.status)) return;
  const state = {
    ...prev,
    status: msg.status,
    pct: msg.pct ?? prev.pct,
    name: msg.name || prev.name,
    note: msg.note || '',
    error: msg.error || '',
    done: msg.done ?? prev.done,
    total: msg.total ?? prev.total,
    retries: msg.retries ?? prev.retries,
    frameId
  };
  if (msg.status === 'saving') {
    state.blobUrl = msg.url;
    try {
      const id = await chrome.downloads.download({ url: msg.url, filename: msg.name, conflictAction: 'uniquify' });
      saving.set(id, tabId);
      state.downloadId = id;
    } catch (e) {
      // The download manager would not take the frame's blob URL, so the
      // frame tries an anchor click. That can be blocked silently, so the
      // refusal stays visible.
      chrome.tabs.sendMessage(tabId, { type: 'saveFallback', url: msg.url, name: msg.name }, { frameId }).catch(() => {});
      state.status = 'saving';
      state.note = 'Download manager refused the file (' + String((e && e.message) || e) + '), trying through the page';
    }
  }
  await setDl(tabId, state);
}

async function savingTab(downloadId) {
  if (saving.has(downloadId)) return saving.get(downloadId);
  const all = await chrome.storage.session.get(null);
  for (const [k, v] of Object.entries(all)) {
    if (k.startsWith('dl:') && v && v.downloadId === downloadId) return Number(k.slice(3));
  }
  return null;
}

chrome.downloads.onChanged.addListener(async (delta) => {
  if (!delta.state) return;
  const st = delta.state.current;
  if (st !== 'complete' && st !== 'interrupted') return;
  const tabId = await savingTab(delta.id);
  if (tabId == null) return;
  saving.delete(delta.id);
  serial(dlKey(tabId), async () => {
    const prev = await getDl(tabId);
    if (!prev || prev.downloadId !== delta.id) return;
    // The blob URL lives in the frame, so it is revoked there.
    chrome.tabs.sendMessage(tabId, { type: 'revoke', url: prev.blobUrl }, { frameId: prev.frameId }).catch(() => {});
    const why = delta.error ? delta.error.current : '';
    let next = { ...prev, status: 'done', error: '' };
    if (st !== 'complete') {
      next = why === 'USER_CANCELED' ? { ...prev, status: 'cancelled' } : { ...prev, status: 'error', error: 'Download interrupted' + (why ? ' (' + why + ')' : '') };
    }
    await setDl(tabId, next);
  }).catch(() => {});
});

// A frame that navigated or crashed mid-download never reports again, so the
// popup asks whether it is still there.
async function checkFrame(tabId, dl) {
  if (!dl || dl.status !== 'running' || dl.frameId == null) return dl;
  let alive = false;
  try {
    const r = await chrome.tabs.sendMessage(tabId, { type: 'ping' }, { frameId: dl.frameId });
    alive = !!(r && r.alive && r.busy);
  } catch {}
  if (alive) return dl;
  return serial(dlKey(tabId), async () => {
    const now = await getDl(tabId);
    if (!now || now.run !== dl.run || now.status !== 'running') return now;
    const next = { ...now, status: 'error', error: 'The player frame went away mid-download. Reload the page and start again.' };
    await setDl(tabId, next);
    return next;
  });
}

// The reload is what applies a switch, and it runs here because the popup can
// close before its own call would.
async function switchTab(tabId, url, on, reload) {
  try {
    await setProtected(tabId, on);
    // Turning a tab off while its site is always-on would only last until
    // the next navigation, so the site rule goes with it.
    if (!on) await setSite(url, false);
  } finally {
    if (reload) chrome.tabs.reload(tabId).catch(() => {});
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'dl' && sender.tab) {
    onDlMessage(sender.tab.id, sender.frameId, msg).catch(() => {});
    return;
  }
  if (msg.type === 'download') {
    startDownload(msg.tabId, msg.url, msg.name, msg.variant).then(sendResponse, () => sendResponse(false));
    return true;
  }
  if (msg.type === 'cancelDownload') {
    (async () => {
      const st = await getDl(msg.tabId);
      if (st && st.frameId != null) chrome.tabs.sendMessage(msg.tabId, { type: 'cancel' }, { frameId: st.frameId }).catch(() => {});
      if (st && st.downloadId != null) chrome.downloads.cancel(st.downloadId).catch(() => {});
      sendResponse(true);
    })();
    return true;
  }
  // A playlist the frame recognised by its body, when the URL gave nothing away.
  if (msg.type === 'playlist' && sender.tab) {
    if (typeof msg.url === 'string' && msg.url.length < 4096) {
      addMedia(sender.tab.id, { url: msg.url, kind: 'playlist', frameId: sender.frameId }).catch(() => {});
    }
    return;
  }
  if (msg.type === 'blocked' && sender.tab) {
    bump(sender.tab.id, msg.items || []);
    return;
  }
  // Content scripts wake up dormant and ask whether their tab is protected.
  // The CSS rides along here so only protected frames ever get it.
  if (msg.type === 'hello' && sender.tab) {
    const tabId = sender.tab.id;
    const frameId = sender.frameId;
    const top = frameId === 0 && sender.documentLifecycle !== 'prerender';
    // Queued before anything is awaited: the new page can fetch its playlist
    // within a few ms, and a late reset would wipe it from the list.
    if (top) resetPage(tabId);
    (async () => {
      let on = false;
      try {
        on = (await protectedTabs()).includes(tabId);
        // onUpdated may not have run yet for a tab that just landed on an
        // always-on site, so the site check repeats here.
        if (!on && (await isAlwaysOn(sender.tab.url))) {
          await setProtected(tabId, true);
          on = true;
        }
        if (on) {
          if (top) paintBadge(tabId, 0);
          chrome.scripting
            .insertCSS({ target: { tabId, frameIds: [frameId] }, files: ['src/hide.css'] })
            .catch(() => {});
        }
      } finally {
        sendResponse(on);
      }
    })();
    return true;
  }
  if (msg.type === 'getTab') {
    (async () => {
      const entry = await getHits(msg.tabId);
      sendResponse({
        ...entry,
        active: (await protectedTabs()).includes(msg.tabId),
        site: siteKey(msg.url || ''),
        always: await isAlwaysOn(msg.url || ''),
        media: await getMedia(msg.tabId),
        dl: await checkFrame(msg.tabId, await getDl(msg.tabId))
      });
    })();
    return true;
  }
  if (msg.type === 'setActive') {
    const tabId = msg.tabId ?? (sender.tab && sender.tab.id);
    if (tabId == null) return;
    const url = msg.url || (sender.tab && sender.tab.url) || '';
    switchTab(tabId, url, !!msg.active, !!msg.reload).then(
      () => sendResponse(true),
      () => sendResponse(false)
    );
    return true;
  }
  if (msg.type === 'setSite') {
    (async () => {
      try {
        await setSite(msg.url || '', !!msg.always);
        if (msg.tabId != null) await setProtected(msg.tabId, !!msg.always);
      } finally {
        if (msg.reload && msg.tabId != null) chrome.tabs.reload(msg.tabId).catch(() => {});
        sendResponse(true);
      }
    })();
    return true;
  }
});

chrome.commands.onCommand.addListener(async (command) => {
  if (command !== 'toggle-tab') return;
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab || !/^https?:/.test(tab.url || '')) return;
  const on = (await protectedTabs()).includes(tab.id);
  await switchTab(tab.id, tab.url, !on, true);
});

// Always-on sites turn on here so the network rules beat the first request.
// Pages with no content script never say hello, so they reset here too.
chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== 'loading' || !info.url) return;
  if (!/^https?:/.test(info.url)) {
    resetPage(tabId);
    return;
  }
  if (await isAlwaysOn(info.url)) await setProtected(tabId, true);
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  await chrome.storage.session.remove([hitsKey(tabId), mediaKey(tabId), dlKey(tabId)]);
  await setProtected(tabId, false);
});
