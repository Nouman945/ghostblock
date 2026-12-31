// Runs in every frame. The background sends it the playlist URL it saw this
// frame request, so the fetches below carry the same origin, referer and
// cookies the player's own did. Nothing here touches DRM: an EXT-X-KEY other
// than NONE or plain AES-128 is refused.
(() => {
  let current = null;
  const parts = new Map();

  const release = (url) => {
    try {
      URL.revokeObjectURL(url);
    } catch {}
    const sink = parts.get(url);
    parts.delete(url);
    if (sink) sink.discard();
  };

  const abs = (u, base) => new URL(u, base).href;

  // Cropped encodes report odd heights (1920x1028), so the label comes from
  // the width when it is a standard one.
  const BY_WIDTH = { 3840: '2160p', 2560: '1440p', 1920: '1080p', 1280: '720p', 854: '480p', 640: '360p' };
  const qualityLabel = (res) => {
    const [w, h] = String(res).split('x').map((n) => parseInt(n, 10));
    if (!w || !h) return '';
    return BY_WIDTH[w] || h + 'p';
  };

  const attrs = (s) => {
    const o = {};
    s.replace(/([A-Z0-9-]+)=("([^"]*)"|[^,]*)/g, (m, k, v, q) => {
      o[k] = q !== undefined ? q : v;
      return '';
    });
    return o;
  };

  function parse(text, base) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!lines[0] || !lines[0].startsWith('#EXTM3U')) throw new Error('Not an HLS playlist');

    if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
      const variants = [];
      const audio = {};
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i];
        if (l.startsWith('#EXT-X-MEDIA:')) {
          const a = attrs(l.slice(13));
          if (a.TYPE === 'AUDIO' && a.URI) (audio[a['GROUP-ID']] = audio[a['GROUP-ID']] || []).push(abs(a.URI, base));
        }
        if (l.startsWith('#EXT-X-STREAM-INF:')) {
          const a = attrs(l.slice(18));
          let j = i + 1;
          while (j < lines.length && lines[j].startsWith('#')) j++;
          if (j < lines.length) {
            variants.push({
              uri: abs(lines[j], base),
              bw: parseInt(a['AVERAGE-BANDWIDTH'] || a.BANDWIDTH, 10) || 0,
              res: a.RESOLUTION || '',
              audio: a.AUDIO || ''
            });
          }
        }
      }
      variants.sort((x, y) => y.bw - x.bw);
      return { master: true, variants, audio };
    }

    const segments = [];
    let key = null;
    let map = null;
    let seq = 0;
    let duration = 0;
    let encrypted = false;
    let live = true;
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      if (l.startsWith('#EXT-X-ENDLIST')) live = false;
      else if (l.startsWith('#EXT-X-MEDIA-SEQUENCE:')) seq = parseInt(l.slice(22), 10) || 0;
      else if (l.startsWith('#EXT-X-BYTERANGE')) throw new Error('Byte-range playlists are not supported');
      else if (l.startsWith('#EXT-X-MAP:')) map = abs(attrs(l.slice(11)).URI, base);
      else if (l.startsWith('#EXT-X-KEY:')) {
        const a = attrs(l.slice(11));
        if (a.METHOD === 'NONE') key = null;
        else if (a.METHOD === 'AES-128' && a.URI) {
          key = { uri: abs(a.URI, base), iv: a.IV || '' };
          encrypted = true;
        } else throw new Error('Protected stream (' + a.METHOD + ')');
      } else if (l.startsWith('#EXTINF:')) {
        duration += parseFloat(l.slice(8)) || 0;
        let j = i + 1;
        while (j < lines.length && lines[j].startsWith('#')) j++;
        if (j < lines.length) segments.push({ uri: abs(lines[j], base), key, seq: seq + segments.length });
      }
    }
    return { master: false, segments, map, duration, encrypted, live };
  }

  // Same credentials mode as hls.js: a CDN answering ACAO:* refuses a
  // credentialed request, and cookies still ride along when same-origin.
  const fetchOk = async (url, signal) => {
    let r;
    try {
      r = await fetch(url, { signal, credentials: 'same-origin' });
    } catch (e) {
      if (signal.aborted) throw new Error('Cancelled');
      throw new Error('Failed to fetch from ' + new URL(url).hostname + ' (blocked by CORS or network)');
    }
    if (!r.ok) {
      const e = new Error('HTTP ' + r.status + ' from ' + new URL(url).hostname);
      e.status = r.status;
      throw e;
    }
    return r;
  };

  // Some hosts sign the master URL and want the same query on everything it
  // links to, without writing it into the playlist. Tried only after a refusal.
  const denied = (e) => !!e && (e.status === 401 || e.status === 403);
  const signedLike = (url, parent) => {
    const q = new URL(parent).search;
    return q && !new URL(url).search ? url + q : '';
  };

  // A stream that stalls never errors, so hls.js-style retries alone leave a
  // download parked at 99%. Each attempt is read chunk by chunk and dropped
  // when nothing arrives for STALL_MS, then tried again.
  const STALL_MS = 20000;
  const ATTEMPTS = 5;
  let retries = 0;

  async function fetchBuf(url, signal) {
    let last;
    for (let i = 0; i < ATTEMPTS; i++) {
      if (signal.aborted) throw new Error('Cancelled');
      const ctl = new AbortController();
      const onAbort = () => ctl.abort();
      signal.addEventListener('abort', onAbort, { once: true });
      let timer = null;
      const arm = () => {
        clearTimeout(timer);
        timer = setTimeout(() => ctl.abort(), STALL_MS);
      };
      try {
        arm();
        const r = await fetchOk(url, ctl.signal);
        const reader = r.body.getReader();
        const chunks = [];
        let n = 0;
        for (;;) {
          arm();
          const { value, done } = await reader.read();
          if (done) break;
          chunks.push(value);
          n += value.length;
        }
        const out = new Uint8Array(n);
        let o = 0;
        for (const c of chunks) {
          out.set(c, o);
          o += c.length;
        }
        return out.buffer;
      } catch (e) {
        if (signal.aborted) throw new Error('Cancelled');
        // The server answered and said no. Asking again gets the same answer.
        if (e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429) throw e;
        last = ctl.signal.aborted ? new Error('Stalled fetching from ' + new URL(url).hostname) : e;
        retries++;
        await new Promise((r) => setTimeout(r, 1000 * (i + 1)));
      } finally {
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
      }
    }
    throw last;
  }

  const ivFor = (k, seq) => {
    const iv = new Uint8Array(16);
    if (k.iv) {
      const hex = k.iv.replace(/^0x/i, '').padStart(32, '0');
      for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
    } else {
      new DataView(iv.buffer).setUint32(12, seq >>> 0);
    }
    return iv;
  };

  async function probe(url) {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 15000);
    try {
      const pl = parse(await (await fetchOk(url, ctl.signal)).text(), url);
      if (pl.master) {
        return {
          master: true,
          variants: pl.variants.map((v) => ({ res: v.res, bw: v.bw, q: qualityLabel(v.res) })),
          children: pl.variants.map((v) => v.uri).concat(...Object.values(pl.audio))
        };
      }
      return { master: false, duration: pl.duration, segments: pl.segments.length, encrypted: pl.encrypted, fmp4: !!pl.map, live: pl.live };
    } finally {
      clearTimeout(t);
    }
  }

  // Segments go to a file in the origin's private file system, which lives on
  // disk and stays outside Chrome's blob quota. A multi-GB in-memory blob goes
  // silently broken past that quota and the save fails with no message.
  const PART_PREFIX = 'gb-';

  // Held while this frame uses the part, dropped if the frame dies. Tabs on
  // the same player host share this storage, so the sweep skips held parts.
  const holdPart = (name) =>
    new Promise((held) => {
      let unlock;
      const until = new Promise((r) => (unlock = r));
      navigator.locks
        .request(name, () => {
          held(unlock);
          return until;
        })
        .catch(() => held(unlock));
    });

  async function openSink() {
    try {
      const root = await navigator.storage.getDirectory();
      const name = PART_PREFIX + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.part';
      const unlock = await holdPart(name);
      const fh = await root.getFileHandle(name, { create: true });
      const w = await fh.createWritable();
      let chain = Promise.resolve();
      return {
        kind: 'disk',
        unlock,
        write(buf) {
          chain = chain.then(() => w.write(buf));
          return chain;
        },
        async finish() {
          await chain;
          await w.close();
          return fh.getFile();
        },
        async discard() {
          try {
            await w.abort();
          } catch {}
          try {
            await root.removeEntry(name);
          } catch {}
          unlock();
        }
      };
    } catch {
      let blob = new Blob([]);
      return {
        kind: 'memory',
        unlock() {},
        write(buf) {
          blob = new Blob([blob, buf]);
          return Promise.resolve();
        },
        finish: async () => blob,
        discard: async () => {}
      };
    }
  }

  // Parts left by a download whose frame went away. Run before a new one
  // starts rather than on every page load, so idle frames never touch storage.
  async function sweepParts() {
    try {
      const root = await navigator.storage.getDirectory();
      for await (const name of root.keys()) {
        if (!name.startsWith(PART_PREFIX)) continue;
        await navigator.locks.request(name, { ifAvailable: true }, async (lock) => {
          if (lock) await root.removeEntry(name).catch(() => {});
        });
      }
    } catch {}
  }

  // Some CDNs glue a decoy image on the front of every TS segment so it passes
  // as a .jpg. The video starts at the first run of 188-byte packets.
  const TS_PACKET = 188;

  function tsStart(buf) {
    const b = new Uint8Array(buf);
    const packetsAt = (i) => {
      for (let k = 0; k < 5; k++) if (b[i + k * TS_PACKET] !== 0x47) return false;
      return true;
    };
    if (b.length < TS_PACKET * 5 || packetsAt(0)) return 0;
    for (let i = 1; i + TS_PACKET * 5 <= b.length; i++) {
      if (b[i] === 0x47 && (b.length - i) % TS_PACKET === 0 && packetsAt(i)) return i;
    }
    return 0;
  }

  // All streams share the frame's one HTTP/2 connection, and the CDNs seen so
  // far cap a connection at a few MB/s no matter how many streams ride it.
  // 16 saturates that; more only adds memory. Segments are appended to the
  // blob as they land, in order, so memory holds only the in-flight window,
  // and Chrome spills big blobs to disk on its own.
  const PARALLEL = 16;

  // `variant` indexes the master's streams, best first, the same order the
  // probe reported them to the popup in.
  async function downloadHls(url, name, variant, signal, sink, report) {
    let pl = parse(await (await fetchOk(url, signal)).text(), url);
    let suffix = '';
    let note = '';
    if (pl.master) {
      if (!pl.variants.length) throw new Error('Playlist has no streams');
      const v = pl.variants[variant] || pl.variants[0];
      if (qualityLabel(v.res)) suffix = ' (' + qualityLabel(v.res) + ')';
      if (v.audio && pl.audio[v.audio]) note = 'Audio is a separate track on this stream and is not included';
      let res;
      try {
        res = await fetchOk(v.uri, signal);
        url = v.uri;
      } catch (e) {
        const signed = signedLike(v.uri, url);
        if (!denied(e) || !signed) throw e;
        res = await fetchOk(signed, signal);
        url = signed;
      }
      pl = parse(await res.text(), url);
    }
    const total = pl.segments.length;
    if (!total) throw new Error('Playlist has no segments');
    if (pl.live) note = 'Live stream, saved up to this moment' + (note ? '. ' + note : '');
    const ext = pl.map || /\.(m4s|mp4)(\?|$)/i.test(pl.segments[0].uri) ? '.mp4' : '.ts';

    let signing = false;
    const fetchPart = async (uri) => {
      const signed = signedLike(uri, url);
      if (signing && signed) return fetchBuf(signed, signal);
      try {
        return await fetchBuf(uri, signal);
      } catch (e) {
        if (!denied(e) || !signed) throw e;
        signing = true;
        return fetchBuf(signed, signal);
      }
    };

    if (pl.map) await sink.write(await fetchPart(pl.map));

    const keys = new Map();
    const keyFor = (k) => {
      if (!keys.has(k.uri)) {
        keys.set(k.uri, fetchPart(k.uri).then((raw) => crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['decrypt'])));
      }
      return keys.get(k.uri);
    };

    const buf = new Array(total);
    let next = 0;
    let done = 0;
    let flushed = 0;
    let lastPct = -1;

    let lastWrite = Promise.resolve();
    const flush = () => {
      while (flushed < total && buf[flushed]) {
        lastWrite = sink.write(buf[flushed]);
        buf[flushed] = null;
        flushed++;
      }
    };

    const worker = async () => {
      while (next < total) {
        const i = next++;
        const s = pl.segments[i];
        let data = await fetchPart(s.uri);
        if (s.key) data = await crypto.subtle.decrypt({ name: 'AES-CBC', iv: ivFor(s.key, s.seq) }, await keyFor(s.key), data);
        if (ext === '.ts') {
          const cut = tsStart(data);
          if (cut) data = data.slice(cut);
        }
        buf[i] = data;
        done++;
        flush();
        const pct = Math.floor((done / total) * 100);
        if (pct !== lastPct || done === total) {
          lastPct = pct;
          report({ status: 'running', pct, name, note, done, total, retries });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PARALLEL, total) }, worker));
    flush();
    await lastWrite;
    return { blob: await sink.finish(), name: name + suffix + ext, note };
  }

  async function downloadFile(url, name, signal, sink, report) {
    const r = await fetchOk(url, signal);
    const total = parseInt(r.headers.get('content-length'), 10) || 0;
    const ext = (url.match(/\.(mp4|webm|mkv|m4v|mov)(\?|$)/i) || [, 'mp4'])[1];
    const reader = r.body.getReader();
    let got = 0;
    let lastPct = -1;
    let lastWrite = Promise.resolve();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      lastWrite = sink.write(value);
      got += value.length;
      const pct = total ? Math.floor((got / total) * 100) : 0;
      if (pct !== lastPct) {
        lastPct = pct;
        report({ status: 'running', pct, name });
      }
    }
    await lastWrite;
    return { blob: await sink.finish(), name: name + '.' + ext, note: '' };
  }

  async function start(msg) {
    if (current) current.abort();
    const ctl = new AbortController();
    const myRun = msg.run || '';
    current = ctl;
    retries = 0;
    // Reports from this run keep its id even after a newer run replaces it.
    const say = (m) => {
      try {
        const p = chrome.runtime.sendMessage({ type: 'dl', ...m, run: myRun });
        if (p && p.catch) p.catch(() => {});
      } catch {}
    };
    say({ status: 'running', pct: 0, name: msg.name });
    await sweepParts();
    const sink = await openSink();
    try {
      const out =
        msg.kind === 'file'
          ? await downloadFile(msg.url, msg.name, ctl.signal, sink, say)
          : await downloadHls(msg.url, msg.name, msg.variant | 0, ctl.signal, sink, say);
      if (ctl.signal.aborted) throw new Error('Cancelled');
      const blobUrl = URL.createObjectURL(out.blob);
      parts.set(blobUrl, sink);
      say({ status: 'saving', pct: 100, name: out.name, url: blobUrl, note: out.note, size: out.blob.size, sink: sink.kind });
    } catch (e) {
      await sink.discard();
      say({ status: ctl.signal.aborted ? 'cancelled' : 'error', name: msg.name, error: String((e && e.message) || e) });
    } finally {
      if (current === ctl) current = null;
    }
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || sender.id !== chrome.runtime.id) return;
    if (msg.type === 'probe') {
      probe(msg.url).then(sendResponse, (e) => sendResponse({ error: String((e && e.message) || e) }));
      return true;
    }
    if (msg.type === 'download') {
      start(msg);
      sendResponse(true);
      return;
    }
    if (msg.type === 'cancel') {
      if (current) current.abort();
      sendResponse(true);
      return;
    }
    if (msg.type === 'saveFallback') {
      const a = document.createElement('a');
      a.href = msg.url;
      a.download = msg.name;
      a.style.display = 'none';
      (document.body || document.documentElement).appendChild(a);
      a.click();
      // The copy may still be running, so only the URL goes; the part file
      // waits for the next sweep.
      setTimeout(() => {
        a.remove();
        try {
          URL.revokeObjectURL(msg.url);
        } catch {}
        const sink = parts.get(msg.url);
        parts.delete(msg.url);
        if (sink) sink.unlock();
      }, 120000);
      return;
    }
    if (msg.type === 'revoke') {
      release(msg.url);
      return;
    }
    if (msg.type === 'ping') {
      sendResponse({ alive: true, busy: !!current });
      return;
    }
  });
})();
