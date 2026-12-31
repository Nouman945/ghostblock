# Ghostblock research notes

How the ad SDKs on two streaming sites actually work, and what each finding changed in the extension. This is the reasoning behind the rules in `src/content.js` and `src/main-world.js`.

Analysed July 2026. Sites change; treat specifics as a snapshot.

## What 123movies9.pro actually does

Analyzed 2026-07-24. The frame chain is `123movies9.pro` → `123movies9.bar/embed/...` → `cloudorchestranova.com/rcp/...` → player. The top page is almost clean: 2 iframes, no overlays. Everything hostile is one or two frames down, which is why `all_frames: true` matters.

**Popunder via form submit, not `window.open`.** `ub.fizzledesire.com/.../120183` is the ad SDK on the top page. It wraps `window.open` itself, but the actual popunder builds a `<form>`, sets `target="_blank"`, appends it, submits, and removes it. A `window.open` patch alone does nothing here. Handled by the `HTMLFormElement.prototype.submit` / `requestSubmit` patch.

**Click catcher in the rcp frame.** `<div id="pop_asdf" style="position:absolute; width:100%; height:100%; z-index:2147483650; pointer-events:none">`. It ships inert and `cloudnestra.com/asdf.js` flips `pointer-events` on to eat the first click on the player. Caught by the `z >= 1000000` rule, which fires before the flip. The SDK also builds its own fixed full-viewport layer at `z-index: 2147483640`.

**Link hijacking.** The SDK runs `document.querySelectorAll('a').forEach(...)`, calls `preventDefault` + `stopPropagation` on each, and reroutes through its own tracker with `step1=` / `step2=` params. It also intercepts video `play` / `pause` clicks.

**Anti-analysis.** `unpkg.com/disable-devtool@0.3.9`, plus `sbx.js`, a sandbox detector that redirects if the frame carries a `sandbox` attribute. The embed page also self-closes when opened as a top-level tab.

`cloudnestra.com` is blocked at `/asdf.js` only, not domain-wide, because the same host serves the player. `cloudorchestranova.com` is not blocked at all for the same reason.

### Revisited 2026-09-15

The site is now `123movies9.beer`, having passed through `.baby` in between, and `.pro` redirects there through a bot check. The embed host is still `123movies9.bar`. Both ad SDK hosts rotated as predicted, and the zone ids stayed put:

| July | September |
|---|---|
| `ub.fizzledesire.com/<random>/120183` | `rr.mayhemsrewind.com/rYgM2t83UpbSiV7/120183` |
| (absent) | `ty.bookersclar.com/sNDyVIRTVyVUVAAd/153422` |

The `120183` script is the popunder SDK described above (`@@other-clicks-click-c` / `-n` relay, same code). The `153422` script is the creative-layer variant first seen on gokutv (`lb.acoupfoughty.com`): three `position: fixed` tiers at the top of the z-index range and a 28px round close button. Every existing hook covers both.

Two changes came out of this:

- **Rule 10** blocks scripts by the SDK URL shape instead of the host: a two-letter subdomain, a 10-24 char random path segment, a 5-7 digit zone id, nothing after. That matched all four hosts seen so far and none of the site's own scripts, jsDelivr, or Cloudflare Insights.
- **Site rules.** Per-tab protection had to be re-flipped on every visit, and the tab id was also lost on each domain hop. The popup's *Always protect this site* rule keys on the label before the TLD (`123movies9`), so it survives the hops.

The embed page now ships `disable-devtool.js` from its own `/assets/` path rather than unpkg. Rule 8 is a substring match, so it still catches it.

**The player chain was rebuilt** and no longer goes through `cloudnestra.com/rcp`. It is now `123movies9.bar/embed/movie/<imdb>` → `vs_src.php` (JSON with a signed `vs=` token) → `cloudorchestranova.com/embed/movie/<imdb>?vs=` → a nested `/embed/player/movie/<imdb>?vs=` frame running hls.js 1.5.17. Stream sources come from `data.vidsrcme.ru/api.php?...&stream_urls` in an encrypted envelope decoded by `vsdec.js`. The playlist itself is a plain HLS fetch over XHR from the player frame, which is what the download feature watches for; nothing in the chain needs decoding on our side.

The playlist host (`quixoticrookery.site` today) wants an IP-bound JWT from its `/generate.php`, appended as `?token=` to the master URL; the master then returns variant URLs with the token already stamped in, and segment URLs are plain paths under `/content/`. The webRequest observer sees the tokened master URL, so the downloader inherits the token for free. The host answers `Access-Control-Allow-Origin: *`, which is why the downloader fetches without credentials: Chrome refuses a credentialed response under a wildcard origin, and the first live run failed on exactly that. The test movie was 1345 plain TS segments, unencrypted, 112 minutes, 1920x1028 top variant at 5.5 Mbps.

Throughput, measured with curl from the same machine: one segment on a fresh connection runs about 1 MB/s (slow start), a warmed connection about 4 MB/s sequential, and one HTTP/2 connection tops out near 6 MB/s whether 16 or 32 streams share it. Thirty-two separate connections reached 22 MB/s, so the cap is per connection. Chrome opens one HTTP/2 connection per origin from a frame, and the obvious way around that, fetching from an extension page too, is blocked: a request carrying `Origin: chrome-extension://…` gets a 403 from this CDN. So the downloader stays in the player frame with 16 streams in flight, which is the most that connection will give.

The first full run parked at 99%: a handful of tail segments were in flight and never completed or errored. A stalled HTTP/2 stream is silent, so a fetch with no timeout waits forever. Each segment attempt is now read chunk by chunk and abandoned after 20 s without data, with five attempts and growing backoff, and the popup shows the segment count and retries so a stall reads as one.

The second run parked at 99% too, with the watchdog in place, which ruled out a hung fetch. Two defects were in the tail path instead. The background handler for progress messages read state and then wrote it, and sixteen workers report within milliseconds of the terminal "saving" message at the end, so a late 99% could land last and hide whatever came after. And the file was built as one in-memory blob: Chrome's blob storage has a quota derived from RAM and disk, a blob that exceeds it goes silently broken, and the save then fails with nothing to show. State updates are now serialised per tab with progress ignored after a terminal state, segments stream into a file in the frame origin's private file system (disk-backed, outside the blob quota, cleaned up after the copy), a download-manager refusal is shown with its reason, and opening the popup pings the frame so a frame that navigated or crashed mid-download reads as an error.

### Hardening pass, 2026-12-31

No site changed here. The extension was run in headless Chromium against local fixtures (a ten-frame always-on page, planted decoys, a two-variant HLS stream), first as it stood and then after each fix. Thirteen of the checks failed on the old code.

**Rule 9 took every network rule down with it.** `^https?://[^/]+/[0-9a-f]{32}/invoke\.js` compiles past Chrome's 2KB regex limit, and `updateSessionRules` rejects the whole batch when one rule is bad. So no network rule was ever installed, and the rejection also escaped `setProtected`: the popup's switch never got its answer, which is why its reload sometimes did not fire, and a frame saying hello on an always-on site got no answer and stayed dormant. The regex is now `/[0-9a-f]{32}/invoke\.js`, which compiles. Rules are also checked with `isRegexSupported` before use, and a failed rule update no longer blocks the tab from turning on.

**Frames raced each other on always-on sites.** Ten frames say hello within a few ms, each read the protected list before the first write landed, and each tried to install the same rule ids. The losers threw and never answered. With rule 9 fixed and nothing else, tabs on the fixture still came up with anywhere from zero to eight of ten frames protected. Every read-change-write in the background now runs through one queue per key.

**The worker forgot things when it slept.** Block counts lived in a `Map`, so the badge and the popup dropped to zero after 30 idle seconds. The download id lived in another, so a save that finished after a nap stayed on "Saving" and its part file was never released. Both are in session storage now. The stream observer also waits for the protected-tab list to load before deciding a request is not interesting.

**`onbeforeunload` was dead on every tab.** The popunder guard replaced it at `document_start` and the stand-down never put it back, so "unsaved changes" prompts were broken on sites the user never protected.

**The page could switch the blocker off.** `dispatchEvent(new CustomEvent('__gb_cfg', {detail: {enabled: false}}))` from any page script restored every hook, and `__gb_hit` could forge the count. The two scripts now agree on a random event name before page scripts run. The main-world side keeps its own references to `dispatchEvent`, `CustomEvent` and `Reflect.apply`, so patching those later shows the page nothing.

**Three popunder routes were open.** `window.open()` and `window.open('')` passed the same-site test because an empty URL resolves to the page itself, and the caller then sets `location` on the blank window. `a.dispatchEvent(new MouseEvent('click'))` navigates like `a.click()` without touching the patched method. And `iframe.contentDocument.defaultView.open` reached a clean realm past the `contentWindow` hook. All three are closed.

**Safe hosts matched on the raw string.** An ad frame with `?ref=hcaptcha.com` in its URL read as safe. The list is matched against the parsed host and path now.

**The sweep ran on every animation frame.** One inline style change anywhere re-scanned the whole document, so a player restyling its progress bar cost a full pass sixty times a second. A mutation now re-checks only the subtree it touched, with one full pass 300 ms later for frames that needed layout first. On a 3000-row fixture with one animated bar, script time over four seconds went from about 170 ms to about 40 ms.

Smaller ones: a reload did not reset the count or the stream list (Chrome leaves `url` out of `onUpdated` on a reload, so the reset now keys on the top frame's hello); the badge never showed `on`; two tabs on the same player host could delete each other's part file (parts are held with a Web Lock now); and toggling debug mode reloaded tabs that were not protected.

**Left alone: the first click after a peel.** In the fixture, a click that peels an overlay moves focus to the button underneath but does not click it. Chrome sends `mousedown` to the overlay it already hit-tested and `mouseup` to the button, and `click` goes to their nearest common parent. A player whose wrapper holds the click handler still gets it, which matches what the September run saw. Replaying the click is what caused the double-click fullscreen toggle before, so nothing changed here.

## lunastream.click

Tested live on 2027-01-01 in headless Chromium, same ten clicks with protection off and on. Frame chain on a watch page: `lunastream.click` → `vidbox.top/player.php` → `vidsrc.sh/embed` → `stellarconductornexus.com/embed` (the vidsrc player again, under a new host).

Off, ten clicks opened seven ad tabs (a betting site, `s8ey.com`, `bulkbay.org`) and once sent the tab itself to `m1rs.com`. Six clicks on Play opened five more and the video never started. With the extension as it stood, the watch page was already clean but the homepage was not, and three things came out of it.

**One ad network, a new host every load.** Loader scripts came from `aarems.org`, `bancadeltempoidea.org`, `mamshirt.com`, `boroka.org`, then on the next load `tagivi.com`, `tatem.org`, `createlouisville.org`. These read like parked or borrowed domains and none repeats for long. The path does: `/<one or two digits>/<32 hex>`, for the scripts and for their XHRs. **Rule 11** blocks that shape for third-party scripts and XHR. With it the homepage loads with no interstitial, no banner and nothing to click. The `^https?://[^/]+` anchor would not compile here either; `//[^/]+/` does. Rule 12 covers the second SDK's loader, `todsquia.com/1clkn/129919`, the same popunder code as zone `120183` with a new path.

**A fake captcha in a frame the script writes itself.** The interstitial is an `<iframe>` with no `src`, appended to `<html>` rather than `<body>`, `position: fixed`, `z-index: 2147482647`, filled by `document.write` with a "confirm you are not a robot" box. It is same-origin and 500x520, so the old code read it as a player and left it alone. A frame with no source, pinned at the top of the z range, is now `injected overlay frame`, and a fixed sibling at the same z-index (its close button) goes with it. Chat widgets are built the same way, so the common ones are exempted by id, name, class or title. Checked live with rules 11 and 12 removed: the frame is hidden on its own.

**When the popup is blocked, the tab goes instead.** With the frame's link click blocked, the ad script fell back to `top.location = <ad>`. That cannot be patched, `location` is unforgeable. The Navigation API can see it though: the `navigate` event fired on the top window with `userInitiated: false` and `cancelable: true`, and `preventDefault()` stops it. The guard cancels a push or replace navigation of the top page that is not user initiated, goes cross-site, and is not the link the user just pressed. The same site name on another TLD passes, since that is these sites hopping domains. A notice names the host and offers **Go anyway**. The event only fires when the source of the navigation is same-origin with the page, so a cross-origin frame can still send the tab away.

With all three, the same ten clicks open nothing, and the first click on Play starts the video.

**The downloader saw nothing on this player**, for three reasons.

- The playlist is `learncodingfromscratch.online/plp/<token>?token=<jwt>`, served as `text/plain`. No `.m3u8`, no `mpegurl`, so the `webRequest` observer had nothing to match. The page hooks now look at the body of text XHRs and `Response.text()` results, and report any that start with `#EXTM3U`.
- The master's three variants are listed as bare paths, and the player adds the master's `?token=` when it fetches them. Fetched as written they return 401. The downloader now retries a 401 or 403 with the parent's query, for variants, keys and segments, and no longer burns five attempts on an answer that will not change.
- Segments are named `.jpg` and are a real 139 KB JPEG followed by 866 clean TS packets. The stream starts at the first offset where 188-byte packets run to the end of the file, and everything before it is dropped.

After that the popup lists one stream with 1080p / 720p / 360p. A live run pulled 68 of 1699 segments in a few seconds with no retries before it was cancelled. A full file from this host has not been played back yet.

## How the ads keep coming back

Five separate persistence mechanisms, which is why a one-shot cleanup never holds.

**1. A forever re-injection interval.** The SDK schedules its injector at `[0, 1000, 2500]` ms, then `setInterval(injector, 2500)` with no stop condition. It rebuilds its layer every 2.5s for as long as the tab is open. The first version of this extension swept for 20s and then stopped, so the ads simply won after that. The sweep is now permanent: 1s ticks for the first 30s, then a 5s backstop, with the MutationObserver catching injections in real time between ticks.

**2. No MutationObserver on their side.** The SDK never watches for removal of its own nodes, so hiding an element does not trigger an immediate rebuild. Only the interval brings it back, which the permanent sweep covers.

**3. Popup-success probing.** After opening a popunder it polls `popup.closed` every 100ms and reports how long it stayed open. A stub window that reports `closed: true` right away tells the SDK the block happened, and it retries by another route. The stub now reports open for 4s before closing, which reads as a served impression.

**4. Frequency capping in cookies and localStorage.** The rcp frame's `#pop_asdf` handler eats up to 3 clicks, re-arming itself 59s after each, then writes a `pop_asdf` cookie with a 3-hour expiry and stops. The SDK keeps its own counters under `fs_`, `fso_`, `st_prfrr_` and `edt`. That handler is commented out in the current build but the code path is intact, so the rules for it stay in.

Worth knowing: pre-seeding the `pop_asdf` cookie on that origin would make the layer disable itself, which is more durable than fighting the DOM. Not implemented, since the handler is currently inactive.

**5. A blind cross-frame relay.** The rcp frame forwards every `postMessage` in both directions with `'*'` and no origin check. The SDK rides it with `@@other-clicks-click-n` / `@@other-clicks-click-c` commands, so a click in the deepest player frame triggers the popunder up on the top page. The main-world script registers a `message` listener at `document_start`, before the SDK loads, and cuts those two commands out of the relay. Player telemetry (`play`, `pause`, `timeupdate`) rides the same channel and is deliberately left alone.

Also running: a `setInterval` that removes and recreates `<link rel="preconnect">` elements to keep the ad hosts warm. Dead once the domains are blocked at the network layer.

## The two escapes the SDK uses when it detects you

**Native-code detection.** The SDK runs `open.toString().includes('[native code]')` before every call. If `window.open` looks patched it does not use it at all: it creates an `about:blank` iframe styled `0x0, position:fixed, z-index:2147483640` with `!important`, calls **that realm's** clean `open`, and removes the iframe 1s later. It does the same to `Date.now` so its own frequency capping cannot be tampered with either.

Two counters: `Function.prototype.toString` is patched so every hooked function still reports `[native code]`, which keeps the SDK on the patched path. And `HTMLIFrameElement.prototype.contentWindow` is wrapped to patch each child realm's `open` the moment the page reaches for it. Cross-origin realms throw on access and are skipped, which is fine since they are unreachable anyway.

**Rotating domains.** The ad host is generated, not fixed: SHA-256 of `seed|YYYYMMDDHH` bucketed to 3 hours, base32-encoded into `subdomain.label`, with a random 10-24 char path segment. It builds a primary and a fallback host per bucket and injects a `<script>` with `onerror` falling through to the second.

So `rules/network.json` is a convenience, not the defense. `fizzledesire.com` is today's host and it will not be next week's. The durable layers are the API patches and the DOM classifier, which are domain-independent.

## Not breaking the player

The frame chain is nested and cross-origin at every hop, so by the `baseDomain` test the real player is "third-party" at every level. That makes it a candidate for the same rules that catch ad frames, and getting this wrong kills playback. Four structural guards:

1. **Nothing that is or wraps a large painted frame is ever touched.** `wrapsPlayer()` runs first in `classify()`. Player wrappers contain only an iframe, so `hasVisibleContent()` counts `iframe` / `embed` / `object` as content. Without that, a transparent wrapper holding just the player reads as an empty click catcher.
2. **Every frame rule waits for layout** (`mature`). Before layout a frame measures 0x0 and computes as hidden. Judging a player in that window kills it on every single load.
3. **`everLarge`**: a frame seen at player size once is exempt permanently. Players get hidden and reshown for loading states and quality switches, and must not become eligible during the hidden moment.
4. **`src` is only blanked for zero-size tracker frames.** Blanking cannot be undone without a reload, so everything else is merely hidden.

Verified on the live episode page: the classifier flags 0 elements there and identifies the player iframe as content. That only covers the top frame. The nested frames could not be checked live, since the embed page self-closes when opened as a top-level tab.

If the player still dies, open the popup: the block list names the exact element and rule that fired.

## Live observation, and what it changes

Watched the episode page for ~10s with a MutationObserver on everything, plus hooks on `window.open`, `form.submit`, `location.assign/replace/reload` and `message`.

**Nothing was injected. No overlays, no frames, no forms, no navigation.** The SDK script (`ub.fizzledesire.com/...`) was confirmed loaded the whole time.

So on this site the ad layer is **armed and click-triggered, not timer-painted**. A scanner that only looks at the DOM on a quiet page finds nothing to remove. The defenses that actually matter here are the click-time ones: the form-submit and `window.open` patches, the `@@other-clicks-click` message filter, and the pointerdown shield. The DOM sweep is the backstop for the layers that do get painted (`#pop_asdf`, `#ad720`), not the main event.

The 2.5s re-injection interval is real in the SDK source but produced no DOM nodes in this window, so it is gated behind config, geo/timezone, or the frequency cap. The permanent sweep stays, since it costs almost nothing and covers the case where the gate opens.

**Negative results worth recording** (checked, genuinely absent):

- No `serviceWorker.register`, `Notification.requestPermission`, or `PushManager` anywhere in the chain. Push-notification ad spam is not a vector on this site.
- No ad markup on the top page. The `ad`/`banner` class matches there are navigation elements (`head-main-nav`, `advc-menu`), all statically positioned, so the classifier ignores them.
- No in-place `href` rewriting on the page's 200 links.

**Dormant slot**: the embed page still ships the `#ad720` handler with no matching markup. Its close button sets a cookie at `expires: 0.001` days, so closing that banner buys about 86 seconds. Added to `hide.css` for when it comes back.

**Other extensions**: Grammarly parks a custom element at `z-index: 2147483646`, right in the range the max-z rule targets. Elements with a hyphen in the tag name are now skipped, since ad injectors use plain `div` / `a` / `iframe` / `ins` and a custom element is somebody else's UI.

**Source switching is the real player-breaking risk.** `sources.js` handles server/source clicks by emptying `#the_frame` and appending a brand new `cloudnestra.com/rcp/<hash>` iframe. That frame is third-party, dynamically created, and unmeasured at insertion, which is exactly the shape the old zero-size rule would have blanked. This is the most likely cause of the player dying mid-session. The `mature` gate and `everLarge` exemption both cover it.

## gokutv.net

Same SDK vendor as 123movies, plus a second network.

- **`lb.acoupfoughty.com/<random>/<zone>`** is the same codebase as `ub.fizzledesire.com`, a newer and larger build (136 KB vs 55 KB). Same `@@other-clicks-click` relay, same hidden-form popunder (`createElement('form')`, `target=_blank`, `display:none`, submit, remove), same native-code check with the `about:blank` iframe-realm fallback. Every patch written for 123movies applies unchanged. It returns `{closed: false}` from its own fake window, which confirms the stub's 4s open window is the right shape.
- It carries a creative layer with three z-index tiers (`2147483648` / `2147483647` / `2147483646`, all `position: fixed`) and a 28px round close button. All above the `z >= 1000000` threshold.
- Seven `getTimezoneOffset` calls: the ad is geo/timezone gated, which is why a passive page can sit quiet.
- **`pubinstancesglorious.com/<32-hex>/invoke.js`** is Adsterra's native banner loader, string-array obfuscated so plaintext greps find nothing. The `/<32-hex>/invoke.js` path shape is stable across their rotating domains, so rule 9 matches it with a `regexFilter` instead of a hostname.

Live: homepage and a movie page both stayed quiet for 10s. No injected nodes, no popup attempts, no frames on the homepage. Click-triggered, same as 123movies.

## Two false positives this site exposed

Both found by running the classifier against a real movie page, and both would have looked like "the extension broke the site".

**1. The closed-modal pattern.** gokutv's trailer modal is:

```css
.Modal-Box { position: fixed; width: 100%; height: 100%; visibility: hidden; opacity: 0 }
.Modal-Box.on { visibility: visible; opacity: 1 }
```

A closed modal is still laid out at full viewport size with `opacity: 0`, which is exactly the transparent-full-page-click-catcher signature. Worse, the fix is `display: none !important` set inline, so adding `.on` can never reveal it again — the trailer was permanently dead. This is a stock CSS modal pattern, so it would have broken modals and lightboxes on many sites.

Fixed on principle: **`visibility: hidden` and `display: none` elements cannot receive a click, so they cannot be catching one.** They are now skipped by the overlay rules. `opacity: 0` alone stays a threat, since those do take clicks.

**2. A full-bleed backdrop `<img>`.** `img.TPostBg` (1455x596, absolutely positioned) was flagged as a click catcher. `hasVisibleContent()` only looked for visible content *inside* an element, and an `<img>` has no descendants and no text. An element that **is** an image is now visible content.

Also raised `PLAYER_MIN` to 400x225, above the common ad rectangles (300x250, 336x280, 728x90), so a banner wrapper is not mistaken for a player. And `wrapsPlayer()` no longer requires the frame to be currently painted, since a closed trailer modal lays its player out at full size.

After both fixes the classifier flags **0** elements on that movie page, and the modal and backdrop both pass.

## Verification

Tested by planting ad-shaped decoys on a live page and checking both that they get caught and that real site UI does not.

On **gokutv.net/movies/con-city/**, all four decoys were neutralized and both previously-broken elements survived:

| Decoy | Result |
|---|---|
| `position:fixed; inset:0; z-index:2147483650` transparent layer | `max z-index ad layer` |
| 1x1 third-party iframe | `zero-size third-party frame` |
| Off-screen third-party iframe | `zero-size third-party frame` |
| Full-viewport empty cross-site `<a>` | `transparent full-page click catcher` |
| **`.Modal-Box` trailer modal** | **untouched, inline style clean** |
| **`img.TPostBg` backdrop** | **untouched** |

Nothing else on the page was marked, so zero false positives.

**123movies9 was verified on 2026-09-15** at the classifier level only: the movie page top frame carries one player iframe (`123movies9.bar/embed/movie/<imdb>`, 939x529) and no overlays. The ShareThis sidebar (`#st-2`, `position: fixed`, z 94034) is the only high-z element and it has visible content, so nothing is flagged. The site's TLD hopping is why per-tab protection was replaced with a site rule for it.

Note the coordinate trap when driving the on-page button with automation: the click space and the page's CSS pixel space differ by the device pixel ratio.
