<p align="center">
  <img src="icons/icon128.png" width="96" height="96" alt="Ghostblock">
</p>

<h1 align="center">Ghostblock</h1>

<p align="center">
  <b>Blocks the ads you can't see.</b><br>
  A Chrome extension for the invisible ad layer: click catchers over the play button,
  hidden frames, link hijacks, and popunders.
</p>

<p align="center">
  <img alt="Manifest V3" src="https://img.shields.io/badge/Manifest-V3-4c8bf5">
  <img alt="License MIT" src="https://img.shields.io/badge/License-MIT-97ca00">
  <img alt="No dependencies" src="https://img.shields.io/badge/dependencies-none-success">
  <a href="https://github.com/Nouman945/ghostblock/actions/workflows/test.yml"><img alt="Tests" src="https://github.com/Nouman945/ghostblock/actions/workflows/test.yml/badge.svg"></a>
</p>

<p align="center">
  <img src="docs/demo.gif" width="760" alt="The same click on a player page: an ad tab opens without Ghostblock, the video plays with it">
</p>

---

You click play. A tab opens behind your window selling something. You never saw an ad, because there wasn't one to see: there was a transparent `<div>` sitting on top of the video, and your click landed on that instead.

Regular blockers hide banners. Ghostblock goes after the layer you can't see.

## What it blocks

- **Click catchers** — transparent full-page overlays parked on top of the player
- **Popunders** — including the ones that skip `window.open` and submit a hidden `target="_blank"` form instead
- **Hidden frames** — 1x1 tracker pixels, `opacity:0` frames, frames parked off-screen
- **Link hijacking** — invisible cross-site `<a>` elements stretched over the page
- **Cross-frame click relays** — a click in a nested player frame that fires a popunder on the top page
- **Fake-captcha interstitials**: the "confirm you are not a robot" box an ad script writes into its own frame and pins over the page
- **Tab redirects**: a script sending the tab you are on to another site. You get a notice with a **Go anyway** button, so a redirect you wanted is one click away
- **Ad networks** — ~80 domains, plus pattern rules that survive domain rotation

And one thing it saves rather than blocks: the video. See [Downloading](#downloading).

## Install

No web store listing yet, so load it unpacked:

1. Download the zip from the [latest release](https://github.com/Nouman945/ghostblock/releases/latest) and unzip it
2. Open `chrome://extensions`
3. Turn on **Developer mode** (top right)
4. Click **Load unpacked** and pick the unzipped folder

Or clone the repo and pick the cloned folder:

```bash
git clone https://github.com/Nouman945/ghostblock.git
```

Chrome 111+. No build step, no dependencies.

## Using it

<img src="docs/popup.png" width="320" align="right" alt="Ghostblock popup">

Ghostblock is off by default everywhere. Open the popup on the tab you want protected and flip **Protect this tab** — it does nothing on any other tab. Protection sticks to that tab across reloads and navigation, and clears when the tab closes or the browser restarts.

For a site you keep coming back to, flip **Always protect this site** instead. Every tab that lands on it turns on by itself, including links it opens in new tabs. The rule is keyed on the site's name, not its domain, so it follows sites that hop TLDs (`123movies9.pro` became `.baby`, then `.beer`, in a few weeks).

The popup shows what got blocked on the tab, and which rule caught each item. The count and the list update live while it is open.

`Alt+Shift+G` flips protection on the current tab without opening the popup. Change the key at `chrome://extensions/shortcuts`.

- **Protect this tab** — the switch. Everything (overlay scanning, popunder hooks, network rules) is scoped to tabs where this is on.
- **Always protect this site** — turns the tab switch on automatically for any tab on that site. Turning the tab switch off drops the site rule too, otherwise the next navigation would flip it back on.
- **On-page button** — a floating pill, bottom right, showing the live count on protected tabs. Click it to turn the tab off. Lives in a closed shadow root so page CSS can't touch it.
- **Debug mode** — outlines suspects in red instead of hiding them

New site you care about? Turn on debug mode first and see what it would touch before trusting it. If something breaks, the popup names the exact element and rule that fired.

<br clear="right">

## Downloading

On a protected tab, the popup lists every HLS playlist and direct video file the page loaded, under **Streams on this page**. Start the video first so the player fetches its playlist, then open the popup and hit **Download**. When the stream comes in several qualities, a dropdown next to the button picks one, best first. Ghostblock fetches the segments from inside the same frame the player used (so the CDN sees the same referer and cookies), streams them in order into one `.ts` or `.mp4` on disk, and hands it to Chrome's download manager. Progress and cancel live in the popup. The file is named after the page title.

Players hide their streams, so three disguises are handled. A playlist served as plain text with no `.m3u8` in its URL is recognised by its content. A segment with a decoy JPEG glued on the front has the image cut off. And when the master URL carries a token that its quality playlists need but do not list, the token is carried over after the first refusal.

Plain HLS only. AES-128 segment encryption is handled, since that is just how HLS ships; anything else under `EXT-X-KEY` (SAMPLE-AES, Widevine, FairPlay) is refused. Streams that carry audio as a separate rendition download video-only and the popup says so. A live stream saves what the playlist holds at that moment.

## It shouldn't break your video

That's the hard part of this kind of blocker, so it's worth saying how it's handled. Player chains nest several cross-origin frames, which makes the real player look exactly like an ad frame. Four guards:

- Anything that is, or wraps, a large frame is treated as content, never an ad
- Frame rules wait for layout, because a frame measured too early reports `0x0` and reads as a tracker pixel
- A frame seen at player size once is exempt permanently, so hidden-then-reshown players survive
- Elements that are `visibility:hidden` or `display:none` are skipped — they can't receive a click, so they can't be catching one

That last rule is why closed modals and lightboxes survive. Trailer modals are typically full-viewport with `opacity: 0`, which otherwise looks identical to a click catcher.

## How it works

| File | Role |
|---|---|
| `src/main-world.js` | Runs in the page's JS world at `document_start`. Patches `window.open`, anchor `click`, form `submit`, and `contentWindow`, cancels script redirects of the tab, and spots playlists by their body. |
| `src/content.js` | Classifies elements on mutation and on a timer. Peels ad layers out from under the pointer before a click resolves, then hands focus to what was underneath so keyboard seeking keeps working. |
| `src/download.js` | Runs in every frame. Fetches and stitches the HLS playlist the background saw that frame request. |
| `src/background.js` | Per-tab protection state, session network rules, a `webRequest` observer that lists playlists and video files on protected tabs, and the download handoff. |
| `rules/network.json` | declarativeNetRequest blocklist and pattern rules, registered as session rules scoped to protected tabs. |

Two details worth knowing, because they're what these SDKs actually do:

**They check whether you patched them.** The SDK runs `open.toString().includes('[native code]')` before every call. If it sees a patch, it builds a throwaway `about:blank` iframe and calls *that* realm's clean `open`. So `Function.prototype.toString` is spoofed to keep hooks reading as native, and `contentWindow` is wrapped to patch child realms too.

**Their domains rotate.** The ad host is hash-generated per 3-hour bucket with a fallback domain and `onerror` failover. Domain blocklists rot by design, so the real defense is the behavioural layer. The network rules are a bonus.

And one about the extension itself:

**The page can't talk to the blocker.** The page hooks and the content script live in different JS worlds and can only reach each other through DOM events, which the page can also fire. So the two agree on a random event name at `document_start`, before any page script runs. A page that dispatches a fake "stand down" or a fake hit is talking to nobody.

## Tuning

- `SAFE_HOSTS` in `src/content.js` — third parties that legitimately load hidden frames (reCAPTCHA, Stripe, PayPal, YouTube/Vimeo embeds)
- `classify()` thresholds — viewport coverage and z-index cutoffs
- `rules/network.json` — add domains you see in DevTools Network
- `src/hide.css` — static rules, injected into protected tabs

## Limits

- Same-site checks use a short list of second-level labels (`co`, `com`, `net`, `org`, `gov`, `edu`, `ac`) under a country code, not the full public suffix list. `foo.co.uk` and `bar.co.uk` are different sites; rarer suffixes still read as one
- Handles the hidden layer only. Run it alongside uBlock Origin for visible banners
- On unprotected tabs, the page-world patches are active for a few ms before the stand-down message arrives. No clean fix in MV3. An `onbeforeunload` handler set in that window is handed back; a popup opened in it is lost
- On a protected tab a blank `window.open()` is blocked like a cross-site one, since that is how a popunder hides its URL. A site that opens an empty window and writes into it (some print views) needs the tab switched off
- The redirect guard only sees redirects started from the page itself or a same-origin frame. A cross-origin frame that sends the tab away, and a same-site URL that the server then redirects, both get through
- The overlay-frame rule hides any script-written frame pinned at the top of the z range. The common chat widgets are exempted by name; an unlisted one would be hidden
- A click that peels an overlay moves focus to what was underneath, but the click event itself goes to the nearest common parent. A button with its own click handler needs a second click
- Per-tab protection does not follow a link opened in a new tab. Use the site rule for that
- The site rule matches on one label (`123movies9`, `gokutv`), so it also matches unrelated hosts that share it. Harmless, since it only ever turns protection on
- Downloads are staged in the player frame's private storage on disk, then copied to your downloads folder, so a long stream briefly needs the space twice. Byte-range playlists are not supported

## Research

[`docs/research.md`](docs/research.md) has the full teardown of the ad SDKs on two streaming sites: the popunder mechanism, the five ways the ads re-inject themselves, the anti-analysis tricks, and the false positives that cost a working trailer modal. That's where the rules above come from.

## Tests

`test/run.py` loads the extension in headless Chromium and runs 54 checks against local fixture pages: popup and redirect blocking, the overlay classifier, always-on frames and stream downloads. It runs on every push.

```bash
pip install -r test/requirements.txt
playwright install chromium
python3 test/run.py            # everything
python3 test/run.py hls token  # only these groups
```

Set `CHROME_PATH` to test against another Chromium. `test/demo.py` records the GIF at the top of this page.

## Contributing

Issues and PRs welcome, especially new ad-layer patterns from sites in the wild. Include the element, its computed style, and the site if you can share it.

## License

MIT
