const $ = (id) => document.getElementById(id);

let tab, host;
let active = false;

async function init() {
  [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  host = tab && tab.url && /^https?:/.test(tab.url) ? new URL(tab.url).hostname.replace(/^www\./, '') : '';
  $('site').textContent = host || 'not a web page';
  $('site').title = host;

  const s = await chrome.storage.local.get({ debug: false, button: true });
  $('debug').checked = s.debug;
  $('button').checked = s.button;

  if (!host) {
    $('enabledRow').classList.add('disabled');
    $('alwaysRow').classList.add('disabled');
    $('rescan').disabled = true;
    return;
  }

  const info = await chrome.runtime.sendMessage({ type: 'getTab', tabId: tab.id, url: tab.url });
  active = info.active;
  $('enabled').checked = info.active;
  $('always').checked = info.always;
  if (info.site) $('siteName').textContent = info.site + '.*';
  render(info);
  lastMedia = info.media || [];
  lastDl = info.dl || null;
  renderStreams(lastMedia, lastDl);

  const keys = await chrome.commands.getAll();
  const key = (keys.find((c) => c.name === 'toggle-tab') || {}).shortcut;
  if (key) $('enabledHint').textContent = 'Off everywhere else. ' + key + ' toggles it';
}

// The page title is the only name we have. Site suffixes after a separator go.
function fileName() {
  const t = (tab.title || 'video').split(/\s+[-|\u2013\u2014]\s+/)[0];
  return t.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100) || 'video';
}

const mins = (sec) => (sec >= 60 ? Math.round(sec / 60) + ' min' : Math.round(sec) + ' s');
const mb = (n) => (n >= 1e9 ? (n / 1e9).toFixed(1) + ' GB' : Math.round(n / 1e6) + ' MB');

function describe(m) {
  if (m.kind === 'file') return ['Video file' + (m.size ? ', ' + mb(m.size) : ''), m.host];
  if (m.master) {
    const qs = m.variants.map((v) => v.q || '').filter(Boolean);
    return ['HLS' + (qs.length ? ', ' + qs.join(' / ') : ''), m.host];
  }
  if (m.segments) return ['HLS, ' + (m.live ? 'live' : mins(m.duration)) + (m.encrypted ? ', encrypted' : ''), m.host];
  return ['HLS playlist', m.host];
}

// Survives the re-render every progress tick triggers.
const picked = new Map();

function renderStreams(media, dl) {
  const list = media || [];
  const box = $('streamList');
  box.textContent = '';
  $('streams').classList.toggle('show', list.length > 0 || !!dl);
  const busy = dl && (dl.status === 'running' || dl.status === 'saving');
  for (const m of list) {
    const row = document.createElement('div');
    row.className = 'stream';
    const txt = document.createElement('div');
    txt.className = 'txt';
    const [head, sub] = describe(m);
    const b = document.createElement('b');
    b.textContent = head;
    const sp = document.createElement('span');
    sp.textContent = sub;
    sp.title = m.url;
    txt.append(b, sp);
    row.append(txt);
    // Variants arrive best first. Unlabelled ones cannot be told apart, so
    // the picker only shows when every variant has a name.
    let pick = null;
    const named = (m.variants || []).filter((v) => v.q);
    if (m.master && named.length > 1 && named.length === m.variants.length) {
      pick = document.createElement('select');
      pick.title = 'Quality';
      m.variants.forEach((v, i) => pick.add(new Option(v.q, i)));
      pick.value = String(Math.min(picked.get(m.url) || 0, m.variants.length - 1));
      pick.disabled = !!busy;
      pick.onchange = () => picked.set(m.url, Number(pick.value));
      row.append(pick);
    }
    const btn = document.createElement('button');
    btn.textContent = 'Download';
    btn.disabled = !!busy;
    btn.onclick = async () => {
      btn.disabled = true;
      const variant = pick ? Number(pick.value) : 0;
      await chrome.runtime.sendMessage({ type: 'download', tabId: tab.id, url: m.url, name: fileName(), variant });
    };
    row.append(btn);
    box.append(row);
  }
  renderDl(dl);
}

function renderDl(dl) {
  const box = $('dl');
  box.classList.toggle('show', !!dl);
  if (!dl) return;
  const running = dl.status === 'running' || dl.status === 'saving';
  box.classList.toggle('err', dl.status === 'error');
  $('dlName').textContent = dl.name || '';
  $('dlBar').style.width = (dl.pct || 0) + '%';
  $('dlCancel').style.display = running ? '' : 'none';
  const segs = dl.total ? ' (' + (dl.done || 0) + ' of ' + dl.total + ' segments' + (dl.retries ? ', ' + dl.retries + ' retried' : '') + ')' : '';
  const msg = {
    running: 'Downloading, ' + (dl.pct || 0) + '%' + segs,
    saving: 'Saving to your downloads folder',
    done: 'Saved to your downloads folder',
    cancelled: 'Cancelled',
    error: dl.error || 'Failed'
  }[dl.status] || dl.status;
  $('dlStatus').textContent = msg + (dl.note ? '. ' + dl.note : '');
}

// Painted from the change itself. A round trip per write would resolve out
// of order and paint stale values over fresh ones.
let lastMedia = null;
let lastDl = null;
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'session' || !tab) return;
  const h = changes['hits:' + tab.id];
  if (h) render(h.newValue || { count: 0, items: [] });
  const m = changes['media:' + tab.id];
  const d = changes['dl:' + tab.id];
  if (!m && !d) return;
  if (m) lastMedia = m.newValue || [];
  if (d) lastDl = d.newValue || null;
  renderStreams(lastMedia, lastDl);
});

$('dlCancel').onclick = () => chrome.runtime.sendMessage({ type: 'cancelDownload', tabId: tab.id });

function render({ count, items }) {
  $('n').textContent = count;
  $('n').classList.toggle('hot', count > 0);
  const box = $('list');
  box.textContent = '';
  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.textContent = 'Nothing blocked yet.';
    box.append(empty);
    return;
  }
  for (const it of items) {
    const d = document.createElement('div');
    d.className = 'item';
    const b = document.createElement('b');
    b.textContent = it.reason;
    const i = document.createElement('i');
    i.textContent = it.tag + (it.id ? '#' + it.id : '') + (it.cls ? ' ' + it.cls : '');
    d.append(b, i);
    box.append(d);
  }
}

// These two only show on protected tabs, so only those need the reload.
const persist = async (patch) => {
  await chrome.storage.local.set(patch);
  if (active) chrome.tabs.reload(tab.id);
};

// The background reloads the tab: this popup can close before a reload sent
// from here would go out.
$('enabled').onchange = (e) => {
  active = e.target.checked;
  if (!active) $('always').checked = false;
  chrome.runtime.sendMessage({ type: 'setActive', tabId: tab.id, url: tab.url, active, reload: true });
};

// Follows the site across TLD hops (123movies9.pro -> .baby -> .beer), and
// covers links it opens in new tabs, which per-tab protection misses.
$('always').onchange = (e) => {
  active = e.target.checked;
  $('enabled').checked = active;
  chrome.runtime.sendMessage({ type: 'setSite', tabId: tab.id, url: tab.url, always: active, reload: true });
};

$('debug').onchange = (e) => persist({ debug: e.target.checked });
$('button').onchange = (e) => persist({ button: e.target.checked });

$('rescan').onclick = () => chrome.tabs.sendMessage(tab.id, { type: 'rescan' }).catch(() => {});

init();
