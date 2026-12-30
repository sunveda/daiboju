# Daiboju: product and technical spec

> Handover document. Written so that a coding agent (Gemini 4 Argon in Google AI Studio / Antigravity, or any other) or a human can continue the build without the original conversation. Read `AGENTS.md` for the working rules, then this file.

**Status (v0.1):** working end to end in drill mode. Backend, three pages, listener worker and 10 tests are in place. What remains is listed in [§12 Work remaining](#12-work-remaining), in priority order.

---

## 1. What Daiboju is

When a disaster hits Japan (earthquake, tsunami, typhoon, heavy rain, landslide, volcano), Daiboju messages people **in the language they chose**, through the channel they chose, in two steps:

1. **First alert, within seconds.** A fixed, human-written, pre-translated "protect yourself now" message. No AI, no waiting.
2. **Next steps, once the official severity is known.** Fixed safety rules decide the action (stay, check building, go to high ground, evacuate…). Gemini 4 Argon writes that action as clear, tailored steps in the user's language. The message links to a page that finds the **nearest designated evacuation site on the user's own phone** and opens a **Google Maps walking route**.

The name: daijōbu (大丈夫, "it's okay"), the way a two-year-old says it.

### Who it is for
Foreign residents, tourists, students and workers in Japan who cannot read Japanese alerts, and anyone who doesn't know what to do in a disaster ("zero knowledge"). Existing apps (e.g. the Japan Tourism Agency's *Safety tips*) already push multilingual warnings; Daiboju's difference is **telling people what to do next**, with **no app to install** and **no account**.

### Principles (do not break these)
| Principle | What it means in code |
|---|---|
| **Minimal data** | A subscriber is `{channel, encrypted contact, language, prefecture, drill flag}`. No name, no account, no stored location. |
| **Location never leaves the phone** | `/go` computes the nearest site in the browser. The server never receives coordinates. To do that, the phone downloads the public GSI map tiles around it, so GSI can infer the approximate area (about 40 km); the pages say so. |
| **AI never sees a person** | Argon is called once per *(event, prefecture, language)*, with official data only. |
| **Rules decide, AI explains** | `decideAction()` in `api/_lib/hazards.js` is the only place that decides what people should do. Argon is told the action and may not change it. |
| **Never block on AI** | First alert = templates. Second alert falls back to templates if Argon is missing, slow (25 s timeout) or returns invalid JSON. |
| **Easy delete** | Every message carries an unsubscribe link that opens a confirmation page (a GET never deletes, so link scanners cannot unsubscribe people); one button press deletes all data for that registration. A link for an inactive registration explains how to use the latest signup confirmation. LINE users can send `STOP` or block the account. |
| **Drills never reach real users** | Drills go only to subscribers who opted into drills, and every drill message is labelled. |

"Zero knowledge" in the pitch should be phrased as **"no account, no tracking, minimal data"**. A phone number or email is personal data, and "zero-knowledge" has a specific cryptographic meaning that a technical audience may challenge.

---

## 2. Architecture

```
 JMA (Japan Meteorological Agency)
   │  official earthquake / tsunami / EEW data
   ▼
 P2P地震情報 (api.p2pquake.net)  ──WebSocket──►  worker/p2p.mjs   (Google Cloud Run, always on)
                                 ◄─poll /history while socket is down      │
                                                                           │ direct ingest (same process)
 JMA XML weather feed (TODO §12.1) ──► adapter ──────────────────────────► │
                                                                           ▼
 ┌──────────────────────────── Cloud Run (this repo) ────────────────────────────┐
 │ /api/ingest → fromP2P() → events → pipeline.handleEvents()                     │
 │      stage 1: templates.stage1Text()            ──► channels.send() ─┐         │
 │      stage 2: decideAction() → argon.argonGuidance() (per pref×lang) │         │
 │               → store guidance → link /go?e&p&l ──► channels.send() ─┤         │
 │                                                                      ▼         │
 │                     Web Push · Email (Resend) · LINE · SMS / WhatsApp (Twilio) │
 │ /api/subscribe  /api/unsubscribe  /api/line-webhook  /api/guidance             │
 │ /api/drill  /api/config                                                        │
 │ public/: index.html (sign up) · go.html (next steps + route) · demo.html       │
 └────────────────────────────────────────────────────────────────────────────────┘
        │ Upstash Redis (REST)                       ▲
        ▼                                            │ browser only:
   sub:*, area:*, lookup:*, evt:*, guide:*…    GSI evacuation-site tiles + Google Maps directions link
```

On **Cloud Run** (the primary deployment) the listener runs inside the same always-on service as the API (`server.mjs`, `LISTENER=1`, min/max instances 1, CPU always allocated) and calls the ingest code directly. A standalone listener can instead POST to `/api/ingest` when the in-process listener is disabled.

The P2P listener seeds its recent IDs from the first valid history response containing a supported report. Empty pages and pages containing only unrelated codes leave startup recovery pending. Reports are ordered by provider receipt time, with position relative to a matching ID and time used only to break ties. If history is unavailable at startup, the WebSocket still receives live reports and the listener retries history every ten seconds, including while connected. When history contains the most recently observed live ID, the listener forwards newer entries in chronological order. When the ID is outside the returned window, the listener compares provider receipt times and forwards only strictly later records. With no live report to establish that boundary, it seeds its IDs from the snapshot and resumes normal fallback polling on disconnect. A gap before the first usable baseline can therefore remain unknown. The configured history window contains up to 20 reports. Both deployment modes use this procedure. [P2P JSON and WebSocket API](https://www.p2pquake.net/develop/json_api_v2/)

---

## 3. Repository layout

```
api/
  config.js         GET  public config (channels live, languages, prefectures, VAPID key)
  subscribe.js      POST create subscriber (or a LINE linking code)
  unsubscribe.js    GET confirmation page, POST delete subscriber (id + HMAC token)
  ingest.js         POST official messages from the listener / adapters
  drill.js          GET scenarios, POST run a drill (DRILL_SECRET)
  guidance.js       GET guidance for /go (no personal data, cacheable)
  line-webhook.js   POST LINE Messaging API webhook (signature-verified)
  _lib/             not exposed as functions (underscore prefix)
    store.js        Upstash REST client + in-memory fallback
    crypto.js       AES-256-GCM contact encryption, keyed hashes, tokens
    areas.js        47 prefectures, JMA name matching, tsunami region → prefecture map
    hazards.js      P2P → internal events, isAlertable(), decideAction(), shelter layers
    templates.js    languages, stage-1 texts, stage-2 fallbacks, UI strings
    argon.js        Gemini 4 Argon call, prompt, schema, validation, fallback
    channels.js     webpush / email / line / sms / whatsapp senders, contact validation
    subscribers.js  create / find / delete / list by prefecture
    pipeline.js     the two-stage flow, dedupe, fan-out, report
    drills.js       drill scenarios built from real P2P message shapes
public/
  index.html        sign-up
  go.html           next steps + nearest evacuation sites + Google Maps route
  demo.html         stage drill console
  sw.js, app.css, icon.svg, manifest.webmanifest
worker/
  listener.mjs      P2P WebSocket → /api/ingest, with polling fallback and /healthz (standalone worker only; the Cloud Run service uses /health)
  Dockerfile        for Cloud Run
scripts/
  dev.mjs           local entry point for server.mjs
  keys.mjs          generates DATA_KEY, secrets and a VAPID key pair
test/
  pipeline.test.js  node:test suite (no network)
```

Runtime: Node 22, ES modules, **one dependency** (`web-push`, loaded lazily only when sending push). Everything else uses built-in `fetch` and `node:crypto`. Keep it that way unless there is a strong reason.

---

## 4. Data model (Upstash Redis keys)

| Key | Value | TTL | Purpose |
|---|---|---|---|
| `sub:{id}` | JSON `{id, ch, c, lk, lang, pref, drill, t}` | none | Subscriber. `c` = AES-GCM encrypted contact. |
| `area:{prefCode}` | set of subscriber ids | none | Fan-out index. |
| `lookup:{ch}:{hmac}` | subscriber id | none | Find by contact without storing it in clear (re-subscribe replaces, LINE STOP). |
| `renew:{lookup key}` | JSON `{lang, pref, drill}` | 30 days | Single-use preferences after Web Push delivery reports an expired address. An explicit deletion leaves no note. |
| `pending:{6-digit code}` | JSON `{lang, pref, drill}` | 15 min | LINE linking. Signup reserves an unused code before returning it. |
| `evt:{eventId}` | internal event JSON | 3 days | For `/go`. |
| `guide:{eventId}:{pref}:{lang}` | guidance JSON | 3 days | What Argon (or the fallback) wrote. |
| `s1:{hazard}:{pref}` | event id | 10 min | One first alert per hazard per prefecture (EEW + intensity report = one quake). |
| `s1:drill:{eventId}:{pref}` | event id | 10 min | Same, for drills. |
| `s2:{eventId}:{pref}` | `1` | 1 day | One next-steps message per event per prefecture. |
| `seen:{p2pId}` | `1` | 1 day | P2P messages can repeat. |
| `rl:sub:{ip}` | counter | 1 h | 30 sign-ups per IP per hour. |

Signup, deletion and push renewal check the current lookup and update the subscriber, area membership and renewal note together. The Redis store uses one conditional script per attempted change. The local store applies the same checks in memory. A push renewal returns HTTP 410 when its source is gone and HTTP 409 if a different registration owns the destination. A conflict leaves both registrations unchanged.

Contact formats include an email address, `+E.164` for SMS/WhatsApp, a LINE `userId` (opaque, LINE never gives the phone number) or Web Push `PushSubscription` JSON.

---

## 5. Internal event shape

Every source (P2P now, JMA weather later) is converted to:

```js
{
  id: 'eq-20261112175800',          // stable per real-world event
  source: 'p2p:551',
  hazard: 'earthquake' | 'tsunami' | 'rain' | 'typhoon' | 'landslide' | 'volcano' | 'other',
  stage: 1 | 2,                     // 1 = act now, 2 = details known
  drill: false,
  issuedAt: '2026/11/12 18:00:00',
  areas: [{ prefCode: '13', scale: 55, intensity: '6-', tsunamiRisk?: 'Warning' }  // earthquake
          { prefCode: '12', grade: 'Warning', region, arrival, height }            // tsunami
          { prefCode: '47', level: 4 }],                                           // weather: 警戒レベル 1–5
  facts: { epicenter, magnitude, depthKm, maxIntensity, tsunami, comment, … }      // passed to Argon verbatim
}
```

### P2P地震情報 mapping (`fromP2P`)
| P2P code | Meaning | Daiboju |
|---|---|---|
| 556 | 緊急地震速報（警報） EEW | stage 1, areas from `areas[].pref`, scale = `scaleFrom` |
| 551 `ScalePrompt` | 震度速報 | stage 1 |
| 551 `ScaleAndDestination` / `DetailScale` | 震源・震度 / 各地の震度 | stage 2, per-prefecture max intensity |
| 551 `Destination`, `Foreign`, `Other` | | ignored |
| 552 | 津波予報 | stage 1 (Warning / MajorWarning only) **and** stage 2 |
| any `test: true` / `cancelled: true` | | ignored (TODO: send a "cancelled" notice, §12) |

Intensity scale: 10=1, 20=2, 30=3, 40=4, 45=5-, 50=5+, 55=6-, 60=6+, 70=7. Alerts start at `MIN_QUAKE_SCALE` (default 40 = intensity 4).

---

## 6. Safety rules (`decideAction`)

| Hazard | Condition | Action | Route link |
|---|---|---|---|
| tsunami | Warning / MajorWarning | `high_ground_now` | yes (tsunami sites) |
| tsunami | Watch (advisory) | `leave_coast` | yes (tsunami sites) |
| earthquake | tsunami Warning / Watch / Checking | `coast_high_ground` | yes (tsunami sites) |
| earthquake | intensity ≥ 6- | `check_building` | yes |
| earthquake | intensity 4 – 5+ | `stay_alert` | no |
| rain / landslide | level 5 | `safest_place_now` | no |
| rain / landslide | level 4 | `evacuate_now` | yes |
| rain / landslide | level 3 | `prepare` | yes |
| typhoon | level ≥ 4 / 5 | `evacuate_now` / `safest_place_now` | yes / no |
| typhoon | below 4 | `shelter_indoors` | no |
| volcano | level ≥ 4 | `evacuate_now` | yes |

Two deliberate choices:
- **Evacuating is not always right.** After an earthquake, an undamaged building is often safer than the street; at level 5 rain, going outside can kill. The rules say so.
- **Tsunami beats everything.** A coastal user must never receive "stay where you are". Tsunami first alerts are worded "if you are near the coast or a river", because warnings are issued per coastal region, not per address.

Changing this table is a **safety decision**: get it reviewed by someone with disaster-management expertise, and add a test.

---

## 7. Gemini 4 Argon contract (`api/_lib/argon.js`)

- Endpoint: `POST https://generativelanguage.googleapis.com/v1beta/models/gemini-4-argon:generateContent`, header `x-goog-api-key`.
- `generationConfig`: `responseMimeType: application/json`, `responseSchema` (below), `maxOutputTokens: 32768` (Google recommends ≥ 32K for Argon because thinking uses the budget), `thinkingConfig.thinkingLevel: "low"` (speed matters; default is medium).
- Input (the only thing Argon sees):
  ```json
  { "LANGUAGE": "Tiếng Việt (vi)", "HAZARD": "tsunami", "ACTION": "high_ground_now",
    "AREA": { "prefecture": "Chiba", "prefectureJa": "千葉県" },
    "OFFICIAL_DATA": { "kind": "Tsunami forecast", "area": { "grade": "Warning", "region": "千葉県九十九里・外房", "height": "3m" } },
    "DRILL": false }
  ```
- Output schema: `{ title, summary, steps[2–8], avoid[], sms (≤ 400 chars, prompt asks ≤ 280) }`. Validated by `validGuidance()`; anything else → template fallback.
- System prompt rules: explain the ACTION, never change it; use only OFFICIAL_DATA; plain short sentences; never tell people to wait or watch the sea; no mention of AI.
- Parts with `thought: true` are skipped when reading the answer.
- Calls run in parallel per language. Pricing at launch: $2 / $10 per 1M input / output tokens (introductory, through 30 Nov 2026), so each call costs a fraction of a yen.

**Verify on the day** (not testable from the build environment): the REST spelling of the thinking level (`"low"` vs `"LOW"`), and that `responseSchema` is accepted alongside thinking on Argon. If either errors, the code falls back to templates and logs `[argon] fallback …`, so nothing breaks, but the demo should show Argon.

---

## 8. Channels

| Channel | Provider | Stored contact | Setup | Notes |
|---|---|---|---|---|
| Web Push | browser + `web-push` | PushSubscription | `npm run keys` → VAPID keys | Most private. iOS needs the site added to Home Screen. |
| LINE | Messaging API | LINE userId | official account; webhook `/api/line-webhook`; channel secret + access token; `LINE_ADD_URL` | Sign-up shows a 6-digit code and its deadline. When the code expires, the page removes it and explains how to request another. Free plan has a monthly push limit: check before launch. |
| Email | Resend | email | API key + verified sending domain | |
| SMS | Twilio | +E.164 | account SID, token, Japanese-capable sender | Most reliable when data networks are congested; costs per message. |
| WhatsApp | Twilio | +E.164 | WhatsApp sender | **Business-initiated messages need pre-approved templates.** Plain text works only within 24 h of the user's last message. Needs template work before launch (§12). |

`CHANNELS_DRY_RUN=1` (or a channel without credentials) logs instead of sending; the report status is `simulated`. A channel that reports the address is gone (push 404/410, LINE blocked) deletes the subscriber.

---

## 9. The `/go` page

`/go?e={eventId}&p={prefCode}&l={lang}` → `GET /api/guidance` → shows title, steps, things to avoid, official facts, 119 / 110 buttons and an AEDoko link. If the action involves moving:

1. Browser geolocation (auto if already permitted, otherwise one tap).
2. Fetch GSI 指定緊急避難場所 GeoJSON tiles at zoom 10 for the 3×3 tiles around the user: `https://cyberjapandata.gsi.go.jp/xyz/{layer}/10/{x}/{y}.geojson`. Layers: `skhb01` flood, `skhb02` landslide, `skhb03` storm surge, `skhb04` earthquake, `skhb05` tsunami, `skhb06` large fire, `skhb07` inland flooding, `skhb08` volcano.
3. Rank by straight-line distance, show the top 3 with a **Google Maps walking-directions link** (`https://www.google.com/maps/dir/?api=1&destination=lat,lng&travelmode=walking`; no API key needed).
4. Fallback: Google Maps search for 避難場所.

**Checked 2026-11-29.** A Chromium page at `https://sunveda.tech/app/daiboju/` fetched the fixed [Tokyo earthquake tile](https://cyberjapandata.gsi.go.jp/xyz/skhb04/10/909/403.geojson) as a CORS response with HTTP 200. All 1,233 points in that response had `name` and `address` properties. The [GSI catalogue](https://maps.gsi.go.jp/development/ichiran.html#skhb) documents zoom 10 and the hazard-specific layers. This check covers client access and property names for that tile. Current availability of a particular site depends on local conditions.

---

## 10. Running it

```bash
npm ci                 # install the locked dependencies
npm test               # offline suite
npm run keys           # prints secrets + VAPID pair → .env.local
npm run dev            # http://localhost:3000   (drill secret defaults to "drill")
```

Local check: open `/?drill=1`, sign up any email, open `/demo`, enter the drill secret, run a scenario. With `CHANNELS_DRY_RUN=1` nothing is sent; the console shows both messages per language.

### Deploy
**Primary: Google Cloud Run** — one always-on service (`server.mjs`) serves the pages and API and runs the P2P listener in-process (`LISTENER=1`). From Cloud Shell: `./scripts/deploy-cloudrun.sh`. Full steps, secrets and channel setup: **[DEPLOY.md](DEPLOY.md)**.

### Hosting the pages on sunveda.tech
The pages in `public/` are path-relative and read the API origin from `public/config.js`.
The same files are served at **https://sunveda.tech/app/daiboju/** (GitHub Pages, repo `sunveda/sunveda.tech`, folder `app/daiboju/`) with a `config.js` that points at the Cloud Run service.
- Cloud Run env: `BASE_URL` = the Cloud Run service URL (unsubscribe links), `PUBLIC_URL=https://sunveda.tech/app/daiboju` (links in messages).
- `server.mjs` allows CORS from `https://sunveda.tech` for the browser-facing endpoints (`config`, `subscribe`, `unsubscribe`, `guidance`, `drill`). `ingest` and `line-webhook` stay server-to-server.
- **Launch gate:** `window.DAIBOJU_SIGNUP_OPEN` in `config.js`. The sunveda.tech copy sets it to `false` until that site's privacy policy covers Daiboju; the page then shows "Sign-up opens soon" and sends nothing.
- **Sync:** after changing `public/`, copy every file except `config.js` into `sunveda.tech/app/daiboju/` and open a PR there (assigned to `sunveda`, footer version updated).

---

## 11. Demo script (Gemini 4 Argon Tokyo Meetup, 90 minutes, teams of 2)

| Time | Person A | Person B |
|---|---|---|
| 0–15 | Deploy to Cloud Run, add Upstash, set env | Get Gemini key, run `npm test`, check §7 "verify" items with one drill |
| 15–45 | §12.3 web push end to end on both phones | §12.1 JMA weather adapter OR polish Argon prompt across 5 languages |
| 45–70 | Cloud Run listener live | Translate sign-up page UI (§12.5) |
| 70–90 | Rehearse the 60-second demo | |

**On stage (60 s):** one phone signed up in Vietnamese for Tokyo (with drill ticked). Open `/demo`, tap *Boso offshore earthquake with tsunami warning*. Phone buzzes: first alert instantly. Seconds later: Argon's next steps in Vietnamese. Tap the link → nearest tsunami evacuation site → Google Maps walking route. Close on the privacy slide: *"We never know who you are or where you are."*

---

## 12. Work remaining

In priority order. Each item lists where to work and how to know it's done.

1. **JMA adapter for typhoon, heavy rain, landslide and volcano bulletins.** Poll the [随時 feed](https://www.data.jma.go.jp/developer/xml/feed/extra.xml) for weather warnings and the [地震火山 feed](https://www.data.jma.go.jp/developer/xml/feed/eqvol.xml) for volcanic warnings. The [four-product collector](#collect-all-four-hazard-products-in-one-archive) tracks new entries across polls and reuses each saved report by URL. Select the supported report version and verify the area, warning level and issue/update/cancellation semantics against its JMA documentation before converting it to an internal event (§5). The [archived municipal rain replay](#replay-an-archived-municipal-heavy-rain-warning) exercises both stages with an issued warning. The [archived rain history](#replay-an-archived-municipal-rain-warning-through-cancellation) follows an escalation, downgrade and cancellation. The [municipal archive monitor](#follow-a-municipality-while-the-collector-runs) picks up newly saved bulletins during a drill. Automatic live delivery still needs update and cancellation handling.
2. **Verify the external assumptions** in §7 and §9 (thinking level spelling still open, GSI CORS and property names checked in §9). Verified 2026-11-12 on Cloud Run: the P2P WebSocket `wss://api.p2pquake.net/v2/ws` connects.
3. **Web push on real phones**, including iOS (requires "Add to Home Screen"). The sign-up form now explains Home Screen installation on iPhone and iPad when browser delivery is configured. Installing from a drill invitation opens drill sign-up. The installed app requests notification permission from the submit tap. A stalled permission prompt, worker or browser subscription offers a retry. Receipt on a physical device still needs verification. [WebKit](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/) · [Apple’s installation steps](https://support.apple.com/guide/iphone/open-as-web-app-iphea86e5236/ios)
4. **Cancellation and updates.** When P2P sends `cancelled: true` (EEW or tsunami), send a short "cancelled / 解除" message to the same prefectures. When a tsunami warning is downgraded, send the new action.
5. **Translate the sign-up page** (`index.html`) into the 7 template languages. The local page now follows the supported browser language, including when registration is closed or unavailable. Switching language after submission translates the receipt without changing the submitted area, alert language, drill preference or LINE expiry time. Only verified responses can show a saved registration or pending LINE code. The service still controls availability and delivery. Native review of all seven catalogs is pending.
6. **Native-speaker review** of every stage-1 text and the `/go` UI strings, then add Nepali, Indonesian, Thai, Tagalog and Burmese (common resident languages). A language is offered only when it has both first-alert templates and `/go` labels (see `LANGUAGES` in `templates.js`).
7. **Tsunami region map — implemented.** P2P code 552 resolves all 66 exact [JMA coastal forecast region names](https://www.jma.go.jp/jma/kishou/know/jishin/joho/tsunami-yohoku.html) to their subscriber prefectures. Tokyo Bay, Ise/Mikawa Bay and the Ariake/Yatsushiro seas span multiple prefectures. Each prefecture retains its strongest reported grade. An unrecognized region selects no prefectures. Offline tests check every mapping against [JMA’s municipal crosswalk](https://www.jma.go.jp/jma/kishou/know/jishin/joho/tsunami-yohoku/tsunami_shichouson.pdf).
   The adapter skips malformed entries and unrecognized grades before comparing grades for a prefecture. A later unranked entry cannot erase another coast’s warning. The explicit `Unknown` grade keeps its existing non-alerting rank.
8. **Ward-level areas** (市区町村). P2P `points[].addr` gives municipality names; add an optional ward on sign-up and filter by it, so Tokyo users aren't alerted for Okutama.
9. **Scale the fan-out.** Sending is done inside one function call; fine for thousands. Beyond that, enqueue per-chunk jobs (Upstash QStash or Cloud Tasks) and keep stage 1 first.
10. **WhatsApp templates** (see §8) and SMS cost controls.
11. **Legal:** privacy policy page (APPI), terms, a clear "not an official warning service" statement, and contact.
12. **Observability.** Each processed stage logs delivery counts and Argon timings, including partial outcomes on interruption. The independent listener monitor reports outages and recovery. A monitor host and team destination still need to be configured. See [listener status](DEPLOY.md#listener-status), [stage metrics](DEPLOY.md#alert-stage-metrics) and [monitoring](DEPLOY.md#monitor-the-listener-connection).

---

### Inspect weather bulletins locally

Save a copy of the official [随時 Atom feed](https://www.data.jma.go.jp/developer/xml/feed/extra.xml) and inspect it with `python3 scripts/inspect_jma.py extra.xml`. The output lists exact titles and counts. For a linked report, run the same command with the saved report XML to see its publication status, information type, schema version and warning groups. The tool reads files or stdin and needs only Python 3. If the XML declares an unknown encoding, the inspector exits with an input error. In municipal-history mode the error identifies the source file or stdin. Run its offline fixtures with `python3 -m unittest discover -s scripts -p 'test_inspect_jma.py'`.

On 2026-11-29 the feed contained H27, R06 and other warning formats at the same time. A [Niigata H27 bulletin](https://www.data.jma.go.jp/developer/xml/data/20261129014820_0_VPWW54_150000.xml) reported information-kind version `1.2_2` and separate warning groups for prefectural, subdivision and municipal areas. The listener still needs a supported-format and geographic matching policy, update/cancellation handling and deduplication before live delivery. JMA publishes volcanic bulletins in the earthquake/volcano feed. [JMA feed guide](https://xml.kishou.go.jp/xmlpull.html)

### Collect all four hazard products in one archive

Run this from the repository root to collect R06 heavy rain, R06 landslide, typhoon wind probabilities and volcanic warnings or forecasts.

```sh
mkdir -p .jma-replay
python3 scripts/archive_jma.py capture-hazards .jma-replay/bulletins.sqlite --watch --backfill --limit 2 --reserve-retry
```

The weather feed shares two download slots across the first three products. The earthquake and volcano feed gets two separate slots for volcanic reports. With `--reserve-retry`, each feed reserves a slot for its oldest failed download when it has one. The option requires a limit of at least two. Reports with the same URL share a single saved copy. The collector keeps the existing queue order and resumes pending work when restarted on the same archive.

The collector polls the feeds in turn, at most once per minute per feed. Each has its own hourly backfill schedule. A slow download can delay the other feed. Each JSON line includes the feed name, saved URLs, pending count and errors. A busy archive can leave the counts unknown. Without `--watch`, the command attempts one cycle and exits with an error if either feed reported a problem. Use `inventory` to inspect the saved products. Collection alone never sends alerts or infers a warning from an archived report.

For the actual queue after each feed poll, add `--show-backlog` to `capture-hazards`. Each JSON line includes a `backlog` with `pending`, `retryPending` and `oldestRetryAttemptJst` for that feed and each of its products. The timestamp is null when no retry time is available. A shared URL counts once in the feed total and once under each matching title. Read each line as a snapshot at that feed’s turn. A later volcanic download can clear a shared weather URL before the next poll. If the archive is busy, `backlog` can be null. A failed summary read preserves the capture result and adds an error.

For a targeted batch, add `--show-backlog` to `capture`, `download` or `retry`. Each selected title appears once in command order, including titles with no work left. The counts cover the entire outstanding queue for those titles, including new reports and retries still waiting for `--min-retry-age`. An empty `saved` list can therefore coexist with a nonzero backlog. The summary reads the local archive without another network request.

To inspect the four products together without polling JMA, use the same per-feed limit and retry reservation on an existing archive.

```sh
python3 scripts/archive_jma.py pending-hazards .jma-replay/bulletins.sqlite \
  --limit 2 --reserve-retry --show-products --retry-times --show-backlog
```

The JSON array contains a `weather` batch followed by a `volcano` batch, including empty batches. Both use the same read-only snapshot. The preview assumes each weather download succeeds. When both feeds reference a selected weather report, the volcano batch uses the freed slot for its next eligible URL. Each feed applies its own retry reservation. A new feed entry, failed download or concurrent archive update can change the actual batch. This command makes no network requests and never sends alerts.

With `--show-backlog`, each feed includes a `backlog` summary and counts for every supported product, including those with no pending work. `pending` counts distinct unsaved URLs before either batch. `remainingIfSaved` projects how many would remain after **both** batches succeeded. For example, if a queued rain report and a volcanic report share a URL, either batch can clear it for both feeds. A URL shared by two products counts once in each product and once in the feed total. Do not add product or feed counts together to estimate distinct downloads. Omitting the flag preserves the original output.

Add `--show-total` to count distinct downloads across all four supported products. The command returns an object with the original two batches in `feeds` and a `total` summary. It works with or without `--show-backlog` on the same read-only snapshot.

- `pending` counts each unsaved URL once across both feeds, including retries outside this batch.
- `sharedAcrossFeeds` counts pending URLs found in both feeds. Repeated titles within one feed do not increase it.
- `selected` counts the distinct URLs in both displayed batches. `remainingIfSaved` subtracts that number from `pending`.

For example, if weather lists A and C, and volcano lists A, B and C, there are three pending downloads. With one slot per feed, weather selects A, volcano selects B and only C remains if both downloads succeed.

To plan several passes through a backlog, add `--rounds` with a number from 1 to 10.

```sh
python3 scripts/archive_jma.py pending-hazards .jma-replay/bulletins.sqlite \
  --limit 2 --reserve-retry --rounds 3 --show-backlog --show-total
```

The result wraps successive single-round previews in a `rounds` array. Each round gives weather and volcano a fresh per-feed limit and applies the retry reservation again. Its counts start after all previous projected downloads have succeeded. A shared URL occupies only one slot across the entire plan. Planning stops when no URLs remain. An initially empty archive returns one empty round. Omitting `--rounds` keeps the single-round output unchanged.

The projection uses one read-only snapshot and assumes no new discoveries, failed downloads or other changes between rounds. It does not poll feeds, save files, schedule work or send alerts.

For a standalone offline view, redirect `--html` to a separate file. The shell overwrites the destination before the command runs, so keep it distinct from the archive.

```sh
python3 scripts/archive_jma.py pending-hazards .jma-replay/bulletins.sqlite \
  --limit 2 --reserve-retry --rounds 10 --html > .jma-replay/download-plan.html
```

Open the file locally and expand a round to compare new downloads and retries by feed, then check the pending count for each product before and after that round. The total counts shared URLs once. The page includes totals and backlog counts automatically and defaults to one round. It contains no report URLs, archive paths, scripts or external assets. Use JSON for individual products or retry timestamps. The command rejects `--show-products` and `--retry-times` with `--html`.

To see what changes when each feed reserves one retry slot, compare both policies against the same read-only snapshot.

```sh
python3 scripts/archive_jma.py pending-hazards .jma-replay/bulletins.sqlite \
  --limit 2 --rounds 10 --html --compare-retries > .jma-replay/retry-comparison.html
```

The summary counts each pending URL once across both feeds. If both plans select it, the summary shows which selects it earlier or whether they select it in the same round. The other counts cover URLs reached by just one plan or neither within the projected rounds. For example, a report selected in round one by Reserve and round two by New first counts as **Reserve only** in a one-round preview and **Earlier with Reserve** in a two-round preview. Expand **Selection rounds by product** to check the same breakdown for each product. A report counts for every product it covers, even when another feed downloads it.

Each round compares new downloads, retries and remaining distinct reports. The product counts can overlap. A round is marked different when either feed selects a different set of URLs, even if the counts match. A plan that finishes early shows zeros for subsequent rounds. The comparison requires a limit of at least two. Omit `--reserve-retry` because both policies are already included. This preview does not change collector settings.

Open **Selection rounds by product** to compare the first round that would empty each product queue under each plan, assuming every selected download succeeds and no new reports arrive. A shared download can empty several queues together. In JSON, `clearsByProduct` maps each product title to `newFirst` and `reserve`. A positive number is the first such round, zero means empty at the start and `null` means still pending after the projection. These are round numbers only. They give no estimate of elapsed time or live feed status.

Open **Selection rounds by download history** to see how many previously attempted reports each plan reaches sooner and which new downloads move later. The JSON field `timingByAttempt` partitions the starting backlog into `unattempted` and `attempted`. An attempt recorded under any of the four supported products in its matching feed counts, even if the other feed would select that URL as a new download. In each round, New downloads and Retries use the selecting feed’s history. Each plan’s `remainingByAttempt` splits the distinct reports still pending after projected saves by their original history across both feeds. The two counts add up to `remainingIfSaved`, including reports beyond the requested rounds. A finished plan shows zeros. Saved reports are excluded. Neither group exposes URLs or attempt times.

Open **Selection rounds by feed coverage** to separate weather-only reports, volcano-only reports and reports listed in both feeds. A report covering several weather products still counts once. A shared report stays in the same group when the plans pick it from different feeds. The three groups add up to each overall timing count, including reports outside the displayed rounds. The JSON field `timingByCoverage` uses `weatherOnly`, `volcanoOnly` and `bothFeeds` for these groups.

For a machine-readable comparison, omit `--html`.

```sh
python3 scripts/archive_jma.py pending-hazards .jma-replay/bulletins.sqlite \
  --limit 2 --rounds 10 --compare-retries
```

The JSON report includes `limitPerFeed`, the distinct starting `pending` count, `selectionTiming` across both feeds and `timingByProduct` keyed by the four JMA product titles. Each timing group partitions the initial backlog into `newEarlier`, `reserveEarlier`, `same`, `newOnly`, `reserveOnly` and `neither`. Each item in `rounds` includes its number, `sameSelections` and the `newFirst` and `reserve` counts. Each policy reports new downloads, retries, remaining distinct reports and remaining reports per product. An empty queue has no comparison rounds and all four product totals are zero. Both formats omit URLs, paths and timestamps. Omit both comparison and HTML flags for individual downloads, `--show-products` or `--retry-times`.

### Capture a report for replay

Run the collector once with an exact Atom title and a private local archive path. The capture reports how many selected links remain pending. It defaults to one report per invocation. A later invocation can continue that queue even after the feed rotates. The collector uses the official weather or earthquake/volcano feed, sends the stored `Last-Modified` validator when available, and reuses reports by their full official XML URL. A changed title selection has its own feed validator. JMA describes the update cadence and download limits in its [feed guide](https://xml.kishou.go.jp/xmlpull.html).

```sh
mkdir -p .jma-replay
archive=.jma-replay/bulletins.sqlite
title='気象警報・注意報（Ｒ０６）（大雨）'
python3 scripts/archive_jma.py capture "$archive" weather "$title" --limit 1
report=$(python3 scripts/archive_jma.py list "$archive" weather "$title" | head -n 1)
python3 scripts/archive_jma.py read "$archive" "$report" | python3 scripts/inspect_jma.py
```

To track multiple bulletin types in the same feed, pass each exact title as a separate argument. This example follows R06 heavy-rain and landslide reports together.

```sh
python3 scripts/archive_jma.py capture "$archive" weather \
  '気象警報・注意報（Ｒ０６）（大雨）' '気象警報・注意報（Ｒ０６）（土砂）' --watch --backfill --limit 5
```

Each poll requests the fast feed once and checks the long-term feed when backfill is due. An unreadable XML encoding is reported against its feed URL. The collector keeps the last successful validator and continues with the other feed and queued reports. The download limit and pending count cover unique report URLs across the selection. A report listed under two selected titles is downloaded once and can be found with either title using `list`. Adding a new title or combining titles last seen at different feed revisions triggers an unconditional refresh of that feed. Single-title commands and existing archives continue to work.

An entry needs one plain Atom title. If an entry lists more than one title, the collector skips it and clears the stored Last-Modified for every selected title it names, even when the names repeat. A missing, blank or nested title could belong to any product, so the collector clears the revision for all selected titles on that feed. Other feeds keep their own revisions.

If a selected entry lacks exactly one official XML link, the collector clears the stored Last-Modified for that title on the affected feed. The next poll including an affected title fetches this feed unconditionally, so a repaired title or link can be discovered even at the same revision. The collector reports errors against the feed URL and continues processing valid entries and previously queued work. Saved reports still download only once.

To inspect the archive between runs, list its local products and download counts:

```sh
python3 scripts/archive_jma.py inventory "$archive"
```

Each product is identified by its feed and exact Atom title. `saved` counts downloaded report URLs. `pending` counts discovered URLs without a saved report, including the `retryPending` subset with a recorded failed download for that product. The totals count each URL once even when multiple products reference it. A successfully polled selection with no discovered entries appears with zero counts. This command opens the database read-only and works offline. These counts describe the local archive only.

Inventory checks every unsaved entry before returning counts. A negative, nonnumeric or infinite attempt time stops the report, even when another product has a valid time for the same URL. Zero means the entry has never been tried. A finite positive time outside the calendar range still counts as a retry. Only the optional date display requires that time to fit the calendar.

Run `inventory "$archive" --retry-times` to inspect download delays offline. For each product and for the archive as a whole, `oldestRetryAttemptJst` and `latestRetryAttemptJst` show the earliest and latest of the last attempts on unsaved reports. Each time includes the date and the Japan time offset. The fields are null when no retries remain. Saved reports and untried downloads do not enter this calculation. When several products reference a URL, the totals use its most recent attempt across those products. Combine this option with `--feed-versions` to compare local attempts with the stored feed revisions. Neither timestamp establishes when a warning was issued.

Run `inventory "$archive" --feed-versions` to see which feed revisions the collector observed for each title. The optional `feedLastModified` object contains the stored HTTP Last-Modified values for the current feed (`current`) and the long-term feed (`backfill`). A null value means the feed had no Last-Modified header or the title had an incomplete entry and needs a fresh read. An absent key means the archive has no recorded version for that feed and title. Bulletin issue times come from the saved reports.

To copy an active collector, choose a new local filename and run SQLite’s online backup through the archive CLI. The snapshot includes committed reports, pending entries, retry times and feed validators. It works while a capture transaction is open, including in write-ahead logging mode. The destination filesystem must support hard links. A completed snapshot appears at the destination in one step. An existing destination is preserved.

```sh
snapshot=.jma-replay/snapshot.sqlite
python3 scripts/archive_jma.py backup "$archive" "$snapshot" --verify
```

With `--verify`, the collector checks the saved report URLs and XML in the staged copy and prints a JSON checksum manifest. A valid snapshot appears at the destination with `published: true`. If a saved report fails validation, the command lists the affected URLs, returns status 1 with `published: false`, and leaves the destination available for a later retry. Pending downloads remain in the snapshot. Plain `backup` remains available to preserve a damaged archive for investigation.

For a backup that must resume collection, include the feed versions and pending work as well as the report bytes. Use the same version of the tool for both commands. Keep the receipt separately from the archive.

```sh
snapshot=.jma-replay/collector-backup.sqlite
python3 scripts/archive_jma.py backup "$archive" "$snapshot" --collector-state &&
  python3 scripts/archive_jma.py verify "$snapshot" --collector-state --write-manifest snapshot-receipt.json
python3 scripts/archive_jma.py verify "$snapshot" --collector-state --against snapshot-receipt.json
```

The receipt adds row counts and SHA-256 digests for `feeds` and `entries`. It covers the current and historical feed validators, title and URL assignments, retry times and the discovery order used to break ties. The collector can append while previously saved XML is being checked. Verification uses the queue and saved URL list from the same snapshot.

Full verification checks the queue before writing a receipt or publishing a backup. Each entry needs a known feed, a nonblank title, an official report URL and either zero or a nonnegative timestamp that can be shown in Japan time. Long-term feed URLs are valid only as validator keys. A missing validator is allowed for a feed that needs a fresh read. An invalid row stops the check and identifies its table without printing its contents. Report-only verification remains available to recover previously saved XML.

Both `verify --against` and `backup --against` automatically check collector state when present. Specify `--collector-state` to require this evidence and reject a report-only baseline. A difference in either group appears under `comparison.collectorChanged` and prevents publication of a new backup or checksum manifest. A later poll may legitimately change the queue even when all saved XML still matches. Compare a restored copy before restarting collection. Older report-only checks remain available for archives that intentionally omit collector history.

After copying or restoring an archive, check its saved reports before replaying them.

```sh
python3 scripts/archive_jma.py verify "$archive"
```

Verification checks that the feeds, entries and reports tables have the columns used to track feed versions, queue and retry downloads, and store report bytes. This includes empty archives. A missing column prevents publication of a manifest or verified backup. Plain backup can preserve an incomplete database containing the three tables for investigation. This read-only command takes a snapshot of saved URLs and checks each report locally against the collector’s official URL pattern, byte limit and JMA XML structure. It prints the number checked and an error for each invalid entry, and exits with status 1 if any fail. If a restored database contains multiple saved rows for one URL, the verifier identifies that URL and omits its checksum. A manifest or verified backup requires one saved report per URL. Pending downloads are outside the snapshot. A passing structural check cannot establish that the bytes match JMA’s original publication.

To check a restored archive against a trusted copy, keep the JSON manifest from a successful `verify --sha256` or `backup --verify`. Run the comparison against the restored file. The command lists added, missing and changed saved report URLs in sorted order. A damaged saved report appears in `errors`. Differences or validation errors give exit status 1. Pending downloads do not enter the comparison. An ordinary `verify --sha256` still prints the digest of each valid report’s original bytes.

```sh
python3 scripts/archive_jma.py verify "$archive" --write-manifest source-manifest.json &&
  python3 scripts/archive_jma.py verify "$restored_archive" --against source-manifest.json
```

Choose a new filename for `--write-manifest`. The command writes the same JSON it prints, including every verified report’s SHA-256. It publishes the completed file in one step on a filesystem that supports hard links. Existing files are preserved. A failed XML check or a mismatch with `--against` leaves the new filename available for a retry.

To publish a backup only when its saved reports match a trusted manifest, run `python3 scripts/archive_jma.py backup "$archive" "$new_snapshot" --against source-manifest.json`. The collector verifies the staged copy before publishing it. A difference or invalid report leaves the destination absent and exits with status 1.

Use `pending` to see which URLs the next capture would try from the current archive. Pass the same feed, exact titles and download limit as the capture command.

```sh
python3 scripts/archive_jma.py pending "$archive" weather "$title" --limit 5
```

Both `pending` and `pending-hazards` check the retry timestamps of all unsaved entries for the selected products in the same read-only snapshot used for planning. Zero means untried. A negative, nonnumeric or unrepresentable time stops the preview with `Invalid retry timestamp in the local archive` before any JSON or HTML is printed. This includes entries beyond the limit and individual product records for a shared URL. Saved reports and unrelated products do not block the preview. The check does not repair the archive or change the collector.

The read-only preview lists each URL once. `lastAttemptUnix` is null for an untried download or the most recent failure time in Unix seconds across the selected products. Untried URLs come first, followed by retries in oldest-attempt order. A feed refresh or another collector can change the queue before a download starts.

To fetch a batch from the existing queue without refreshing either Atom feed, run the same selection with `download`. The batch gives unattempted reports priority over previous failures. Before each request the collector checks whether the report was saved or a newer failure was recorded for the selected feed and titles. Either change skips that entry in the current batch. A later batch can retry a failed URL. The command prints the saved URLs, the remaining count for the selection and any download errors.

```sh
python3 scripts/archive_jma.py download "$archive" weather "$title" --limit 5
```

When new reports keep arriving, use `--reserve-retry` with `pending`, `download`, or `capture` (including `--watch`). Set `--limit` to at least two. In a batch of five, up to four new URLs go first and the oldest failed URL gets the next attempt. Any remaining slots go to other failures in order of last attempt. If there are no failures, all five slots can serve new URLs. Each URL counts once across the selected titles. The limit and polling interval stay the same.

```sh
python3 scripts/archive_jma.py pending "$archive" weather "$title" --limit 5 --reserve-retry --retry-times
python3 scripts/archive_jma.py download "$archive" weather "$title" --limit 5 --reserve-retry
```

The optional `--retry-times` flag on `pending` adds `lastAttemptJst` alongside `lastAttemptUnix` for each selected URL. Both are null for an untried download. The Japan time includes milliseconds and the UTC offset. This read-only preview uses the same batch size and order with or without the flag.

To see why a shared report is in the retry queue, select multiple titles and add `--show-products`.

```sh
python3 scripts/archive_jma.py pending "$archive" weather \
  '気象警報・注意報（Ｒ０６）（大雨）' '気象警報・注意報（Ｒ０６）（土砂）' \
  --show-products --retry-times --limit 5
```

Each URL gains a `products` list with one entry per matching selected title in discovery order. Each entry shows its own last attempt or null if untried. The latest attempt across those titles determines the URL’s retry age. Other titles and feeds are excluded. The preview reads one snapshot and keeps the same download order, URL limit and retry counts.

For a batch limited to failed URLs, omit `--reserve-retry`. After a download failure, preview the retry queue and retry a batch from the existing archive. These commands use the same selection and order. The retry requests only previously failed report URLs, oldest attempt first, and leaves the feed validators and untried backlog in place.

```sh
python3 scripts/archive_jma.py pending "$archive" weather "$title" --retries-only --limit 5
python3 scripts/archive_jma.py retry "$archive" weather "$title" --limit 5
```

To skip recent failures during manual recovery, add `--min-retry-age` with a positive whole number of seconds. This example selects failures at least five minutes old.

```sh
python3 scripts/archive_jma.py pending "$archive" weather "$title" --retries-only --min-retry-age 300 --limit 5 --retry-summary
python3 scripts/archive_jma.py retry "$archive" weather "$title" --min-retry-age 300 --limit 5
```

Each command checks the clock once when selecting the batch. The latest attempt for a shared URL across the selected titles determines its age. More URLs can become eligible between preview and retry. Recent failures and untried downloads still count toward the pending total. An empty batch returns immediately. Omitting the option keeps the original retry order without a minimum age. Automatic collection is unchanged.

To see what would remain after the selected downloads succeed, add `--show-backlog` to a single-feed preview.

```sh
python3 scripts/archive_jma.py pending "$archive" weather "$title" --limit 5 --show-backlog
```

The result wraps the existing list in `batch` and adds `backlog`. The `pending` count includes all distinct unsaved URLs for these titles, even when a retry filter excludes them. The `remainingIfSaved` count subtracts only the displayed batch. A shared URL counts once for the feed and once for each matching product. Repeated titles appear once in first-requested order, including titles with zero pending URLs. The preview uses a single read-only snapshot and can also include `--retry-summary`, `--show-products` and `--retry-times`.

The optional `--retry-summary` on a minimum-age preview wraps the usual list in `batch`. The counts cover all distinct pending URLs for the selected products before applying the limit. `ready` counts eligible failures, `waiting` counts failures still inside the minimum age, and `untried` counts new downloads. `nextReadyInSeconds` gives the wait for the first of the waiting URLs to become eligible, rounded up to whole seconds. It is null when none are waiting. An empty batch with a positive wait means a later check can find work. The preview never sleeps, writes to the archive or requests a feed.

The receipt lists newly saved URLs and errors. Its pending count includes untried URLs. A repeated failure moves that URL behind older retries. A subsequent successful download makes the same URL available under all titles that reference it.

To follow one bulletin type, use the same archive and title.

```sh
python3 scripts/archive_jma.py capture "$archive" weather "$title" --watch --limit 5
```

The first poll starts immediately. Subsequent polls start at least 60 seconds apart. Each prints one JSON line with the saved URLs, pending count and download errors. The limit applies to each poll. If another writer holds the archive lock past the SQLite timeout, the collector logs the error with null saved and pending fields and retries on the next poll. Stop with Ctrl-C and restart with the same database to resume the saved queue. Reports that leave the feed while the collector is offline can be missed. JMA updates its high-frequency feed every minute and retains at least ten minutes of entries. [JMA feed guide](https://xml.kishou.go.jp/xmlpull.html)

#### Backfill missed reports

After downtime, add `--backfill` to discover entries retained in JMA’s long-term feed for the selected category and exact title. JMA refreshes this feed hourly and retains several days of entries. With `--watch --backfill`, the collector also checks the long-term feed on startup and schedules another check each hour. The fast feed continues on its normal schedule. Outages longer than the retained history can still leave gaps. [JMA feed guide](https://xml.kishou.go.jp/xmlpull.html)

```sh
python3 scripts/archive_jma.py capture "$archive" weather "$title" --backfill --limit 5
```

Both feeds share the download queue and the per-poll report limit. A regular capture can finish downloading older entries after the backfill run exits. Each feed keeps its own validator, and overlapping report URLs are saved once. Backfill writes to the local replay archive.

On 2026-11-29 this procedure saved an [R06 heavy-rain report](https://www.data.jma.go.jp/developer/xml/data/20261129010554_0_VPWW55_260000.xml) with information-kind version `1.5_0`. The four groups contained 1, 2, 7 and 26 items. The saved bytes had SHA-256 `244d2caca088ff95a9e155befa4a1109ce6104021cc23efa69d24a52ffc5bf74`. These are properties of that specific report. The collector runs locally, independently of the listener. The Kanagawa exercises below cover one version of the heavy-rain format. Broader version-specific mapping and live routing remain open.

#### Compare rain and landslide reports for one municipality

Run the following read-only command against the [four-product archive](#collect-all-four-hazard-products-in-one-archive). Omit the end date for one JST day.

~~~sh
python3 scripts/archive_jma.py drill-timeline .jma-replay/bulletins.sqlite 4720900 2026-11-27 2026-11-28
~~~

To inspect the same snapshot in a browser, start the loopback-only console with the following command and open [the local drill page](http://127.0.0.1:3000/demo.html).

~~~sh
npm run dev -- --archive-timeline .jma-replay/bulletins.sqlite 4720900 2026-11-27 2026-11-28
~~~

**DRILL · Rain and landslide archive** shows eight issue times per page. Filter for times with two listed bulletins, reported changes or cancellations, or reports omitting the area. The numbers refer to positions in each product’s own list. An omission can share an issue time with a listed bulletin. The snapshot is fixed at startup, with no browser-selected database, replay or delivery. Restart the console to read newer reports.

Select **Match reports from** to restrict the comparison to rain or landslide reports. **Reported escalations**, **Reported downgrades** and **Cancellations** use the change recorded for that product. A simultaneous report from the other product cannot supply the match. It stays visible as context. Select **Either product** to trace either history. **Both list the area** still requires two listed bulletins. **All saved times** includes reports that omitted the area, but excludes times without a saved report for the selected product. This filter does not change the archive download counts or determine current warning status.

Choose **Both report changes** to see issue times where each product explicitly recorded an escalation, downgrade or cancellation. **Changes differ** narrows those times to pairs of different categories, such as a rain cancellation and a landslide downgrade. Two cancellations appear only in the broader comparison. Neither comparison infers a change from neighboring reports or fills in a missing product. Selecting one product still requires both reports, but only the selected product contributes to the totals.

With **Either product** selected, choose **Trace both changes** when both reports record a change and each has a verified issuance. If either report has no recorded change, choose **Trace both reports** to compare the two verified histories at that earlier or later time. The trace shows each product from its own saved issuance through the selected report, even across dates. A shared timestamp appears once. Only reports belonging to those two sequences appear, and neither continues past the selected time. For the Nago example at 13:47 JST the rain history starts at 02:54 and the landslide history starts at 03:42. Use **Back to issue times** to return to the exact row and filters. If either link is missing, use the individual trace controls to inspect the available evidence.

In a combined trace, each product’s counts cover its own saved reports from issuance through the selected report, across all pages. **Issue times with both reports** counts times shared by those sequences. **With both changes** counts the subset when both products reported a change. In the 13:47 Nago example, nine rain reports and five landslide reports share three of the eleven issue times. Both reported a change at only one of those times.

Use **Show only shared times** to see the three times with reports from both selected sequences. The counts above the list still cover the full trace. An omission or a report from a different issuance does not qualify. **Show all trace times** restores the full list. Each switch focuses the first row, and only jumps to visible sequences within the current selection are available. When all times are shared, the shared times filter is hidden.

Choose **Show only changes and cancellations** to see issue times when either selected sequence records an escalation, downgrade or cancellation. A simultaneous continuation stays beside the changed report for context. A change in another issuance cannot add a time. Nago’s 13:47 trace has four such times, including the two changes at 13:47 on one row. This option appears only when it would show a nonempty subset. Switch directly between shared times and changes when both filters give different, nonempty subsets of the full trace. Each switch starts on the first matching row. Choose **Show all trace times** to clear either filter. Totals, downloads and file checks still cover the full trace.

Choose **Show times with one selected report** for the other eight issue times in the Nago example. Each has a saved report from exactly one selected sequence. The counts cover all pages of this view, six rain-only times and two landslide-only times. Use **First rain-only time** or **First landslide-only time** to focus the earliest matching row. If it is also the issuance, one shortcut serves both purposes. A product with zero matches has no shortcut. An omission or a report from another issuance does not count as a second selected report. This view says nothing about current warning status. The full trace totals and download stay the same.

In any narrowed view, choose **Show in full trace** beside an issue time to see the surrounding reports. This opens the page containing that time and focuses its row. After inspecting other pages, choose **Return to shared times**, **Return to times with one selected report** or **Return to changes and cancellations** with that timestamp to focus the same row on its original filtered page. Choosing a new view clears the return point. The original pair, cutoff and return to the filtered archive stay the same.

Use **Open a saved paired trace (JSON)** in the issue list to find an unedited download on any matching page. Select **Either product** and keep the desired date and category filters. The browser reads a short header to locate a possible time, then compares the complete file with a fresh export of that pair. Only an exact byte match opens the full trace. No values from the local file are displayed. A different archive window, a hidden time or an edited file can prevent a match. Returning to the issue list focuses the matching pair. Choosing another file or changing the view cancels any pending result. This local comparison cannot verify current warning status.

While tracing a pair, use **Earlier pair** or **Later pair** to open the nearest exportable pair in the filtered issue list, including on a different page. The button gives the target time in JST. Changing pairs opens the full trace for the new time and clears the previous file check. The original date and category still limit the choices. **Back to issue times** returns to the page and button for the last pair you opened.

Choose **Download full paired trace (JSON)** to save both histories locally. The file covers all pages from each product’s own issuance through the selected pair, even while viewing only shared times. For Nago at 13:47 JST the file contains eleven issue times. No data is sent. **Back to issue times** closes the download control.

The version 1 `municipal-drill-paired-trace` file marks `drill` true and `currentWarningStatus` unknown. It includes the area code, the original JST archive dates (`start` and `end`), the selected timestamp (`through`) and a chronological `timeline`. Each time contains only the selected sequences’ reports, with the original bulletin positions, IDs, issuance links, reported levels, status, changes and counts of reports omitting the area. An absent product at a time means no report from that sequence is included there. The file cannot establish a current warning.

For example, select **Both list the area** in Nago. At 05:51 JST neither selected report records a change. At 10:19 JST only rain records a downgrade. In each trace, **Jump to selected reports** focuses the pair at that time. **No reported change** describes the selected report alone. It says nothing about the current warning.

Use **Check a paired trace (JSON)** in the paired drill to compare a saved file byte for byte with the full download for the selected pair, even when only shared times are visible. If the file instead matches another pair in the original filtered issue list byte for byte, **Open matching pair** gives its JST time. Before switching, compare the issue times in both full exports, the times only in the selected pair and the times only in the saved file. Each timestamp counts once. The reports at a shared time can differ because each product starts at its own issuance. Expand **Compare saved reports by product** to check how many rain and landslide reports appear in both exports or only in one. For each product, the first report unique to each side is listed by its original bulletin position and issue time in JST. A side with no unique reports has no entry. For example, a new landslide issuance can leave earlier rain reports in both files while their landslide histories have no reports in common. Choose **Jump to selected** for the report in the current pair, or **Open file at** to switch to the verified pair and focus the corresponding report. Both buttons open the full trace at that issue time, even from a narrower view. Immediately after a jump, **Return to comparison** restores the previous pair, page and view and focuses the same button without reading the file again. Choosing another file or changing the view clears the shortcut. **Open matching pair** still starts at the beginning of the saved trace. **Back to issue times** returns to the trace button for the last pair you opened. Edited files and pairs outside the filters offer no shortcut. The browser keeps the file local and clears the result on a view change. An exact match confirms only the saved reports through that issue time. Current warning status remains unknown.

Choose **Either product** and **Exportable pairs** to find issue times when each report links to its own saved issuance. You can narrow the list by JST date. **Full export** beside each trace button counts the distinct issue times in the download through that pair. A time with both selected reports counts once. Earlier times from the same histories still count when a date or category filter hides them. Trace both reports or changes to download the pair, including earlier evidence from the selected window. Switching to a single product resets this filter to **All saved times**.

To find the available export times in an archive, run this read-only command.

```sh
python3 scripts/archive_jma.py drill-timeline .jma-replay/bulletins.sqlite 4720900 2026-11-27 2026-11-28 --list-pairs
```

The `pairs` array lists exact JST issue times (`through`) in chronological order with each product's one-based position in the selected window (`rainPosition` and `landslidePosition`). Both reports must occur at the same time and each must link to its own issuance. The `issueTimes` field previews the number of distinct times in that export. It includes earlier times with just one of the selected issuances and counts shared times once. Use the same archive, area, dates and `through` for export or verification. An empty array means there are no exportable pairs in this window. This drill cannot establish current warning status.

To save the same full trace offline without opening the console, use **--export-pair** with the exact JST timestamp and a new file name.

~~~sh
python3 scripts/archive_jma.py drill-timeline .jma-replay/bulletins.sqlite 4720900 2026-11-27 2026-11-28 --export-pair 2026-11-27T13:47:00+09:00 daiboju-drill-pair-4720900-r13-l8.json
~~~

Both selected reports must link to saved issuances. The command creates a private file in an existing directory and prints a short JSON receipt with the issue count. It refuses existing files and SQLite sidecar names. The archive stays read-only. Choose either export or verification per invocation. The file records a drill with current warning status unknown.

To check an unedited download offline, supply the same archive, municipality and JST dates. Choose the exact saved issue time independently. For example, for the 13:47 Nago pair run the following command.

~~~sh
python3 scripts/archive_jma.py drill-timeline .jma-replay/bulletins.sqlite 4720900 2026-11-27 2026-11-28 --check-pair 2026-11-27T13:47:00+09:00 daiboju-drill-pair-4720900-r13-l8.json
~~~

The read-only command rebuilds both sequences from their respective issuances through that time. It compares the complete UTF-8 file, including indentation and the final newline. A match returns a short drill receipt with the area, cutoff and issue time count. A missing issuance, a different window or any byte difference fails the check. Changed archive evidence or reformatting can cause a mismatch. A match only confirms agreement with this local archive. Current warning status remains unknown.

In a combined trace use **Jump to rain issuance**, **Jump to landslide issuance** or, when both changes are recorded, **Jump to both changes**. In an individual sequence or gap with multiple times, jump to the first or last time. **Selected report** also appears when you opened the trace from a report between those endpoints. The controls move focus to the saved issue time on its own page, leaving the original archive page and filters available on return.

**Matching reports across all pages** counts the reports that match the product, category and JST date. One issue time can include a rain cancellation and a landslide downgrade. Under **Changes or cancellations** those count separately, while **Cancellations** counts only the rain report in that example. **All saved times** separates reports listing the area from reports omitting it, including multiple omissions at the same time. **Area omitted** counts only those omissions. Context reports are excluded. Opening a sequence or tracing a gap hides the totals until you return.

For a multi-day archive, **Issue date (JST)** lists each saved date with the number of times matching **Show issue times**. A simultaneous rain and landslide report counts once. Dates with zero matches stay selectable. Changing either filter starts at the first page. Both filters pause for linked sequences and gap traces so a report across midnight stays visible. Returning restores the date and issue-time filter.

Choose **Updates with a saved issuance** to see the original bulletin number and JST time for each linked update or cancellation. **Updates without a linked issuance** finds missing links, including an omitted area, an unknown previous level or a level mismatch. Either product can match, so a time can appear in both filters. The console verifies each product’s links over the whole window before paging. A cancellation can point back to its issuance and then closes that sequence. Widen the dates to check for earlier reports.

For an unresolved update, check the reported reason and the first bulletin number and JST timestamp that explain the missing link. **Reports behind gaps** finds those reports, including a cancellation or an explicit no-warning report when a later update lacks an issuance. Each product retains its own first break until a new issuance or another explicit boundary. An omission identifies the affected update, not the exact time the area stopped appearing. These are archive gaps only.

Choose **Trace rain gap** or **Trace landslide gap** on an unresolved update to see every report with that same missing link for this product. If an earlier cancellation or explicit no-warning report explains the gap, the console shows it as context and excludes it from the unresolved count. A cancellation can end one gap and explain a later one. **Back to issue times** restores the filter, page and selected button.

From **Reports behind gaps**, use **Trace rain gap after** or **Trace landslide gap after** on a cancellation or explicit no-warning report to inspect later updates that refer back to it. The button appears only if the archive contains such an update for that product. The earlier report appears as context. If a cancellation also belongs to an earlier sequence or gap, its separate button still opens that history. Returning restores focus to the button you used.

Choose **Show rain sequence** or **Show landslide sequence** on a linked report or issuance. This opens the selected product’s saved issuance and all its linked updates across the date window, including a cancellation if present. The issue-time filter pauses while you inspect this sequence. The last saved row cannot establish the current warning status. **Back to issue times** returns to the previous filter, page and button.

The sequence summary covers all pages for that product and issuance. Check the first and last saved times in JST and the reported escalation, downgrade and cancellation counts against the same date window in `drill-history --sequence-summary`. A single saved report has one timestamp. Zero cancellations means none was recorded in the linked reports. It gives no information about current conditions.

The command reads both product indexes in one SQLite snapshot. It groups the saved evidence by issue instant in Japan time. An entry with both products has no implied order. Within each product, `bulletin.position` refers to its own one-based `drill-history` list over the same dates. The bulletin ID, reported change, issuance link and levels come only from that product. A rain cancellation cannot close a landslide sequence.

A missing product key means this archive has no evidence for that product at that instant. A null bulletin with a positive `unlistedReports` count means the area was omitted. A listed bulletin and omissions can share a timestamp. The command never carries a level forward, infers an all-clear or sends a message. Check each product’s pending and retry counts separately. They cover all dates. The combined view fails if either history fails validation or the selected code has conflicting municipality names.

#### Replay a collector archive in the drill console

To browse all municipalities present in a saved rain or landslide product, start the local console with the following command. The optional second date extends the window through the end of that JST day.

```sh
npm run dev -- --archive-areas .jma-replay/bulletins.sqlite rain 2026-11-27
```

Open `/demo`, find **Replay archived rain reports**, choose a municipal forecast area by name or code, then select its bulletin and run the replay. Switching municipalities shows only the reports that explicitly list that area. Two municipalities in the same XML can have different statuses. Only an eligible issuance generates drill previews. A cancellation remains inspectable. The catalog shows the pending download count for the whole product. An unsupported in-range correction or a conflict at the same issue time for one municipality stops the all-area load.

Open a local archive for one municipal forecast area and one or more inclusive JST dates. Use the seven-digit JMA area code. The end date defaults to the start date.

```sh
npm run dev -- --archive-history .jma-replay/bulletins.sqlite rain 4720900 2026-11-27
npm run dev -- --archive-history .jma-replay/bulletins.sqlite landslide 4720900 2026-11-27 2026-11-28
```

Run one command, open `/demo`, and select the locally loaded history. The date filter uses the report’s issue time. The console shows the number of pending downloads for the entire product because their issue dates and municipal coverage are unknown until downloaded. The startup log counts saved in-range reports that omit the selected municipality. Only explicit municipal entries appear in the timeline. The drill response includes the source URL and SHA-256 for each selection. An empty selection or conflicting reports at the same instant stops startup with an error. An unsupported correction also stops replay if it could apply to the selected prefecture. The importer can exclude a correction when its prefectural and municipal groups both place it elsewhere.

The local server reads a snapshot of saved report URLs at startup. Restart it to include reports captured later. The collector can continue writing to the same archive during replay.

### Replay an archived municipal heavy-rain warning

The drill console includes the [Okinawa Meteorological Observatory’s 27 November 2026 heavy-rain bulletin](https://www.data.jma.go.jp/developer/xml/data/20261126170037_0_VPWW55_471000.xml). At 02:00 JST it issued a new level 3 warning for Nago City (名護市, 4720900). The button labelled **Replay archived JMA rain warning** exercises both alert stages and the guidance link for that municipality. The existing municipal preview policy excludes prefecture subscribers from delivery.

To inspect another saved R06 VPWW55 report, run `npm run dev -- --rain-report /path/to/report.xml` and open `/demo`. To use the collector’s SQLite archive, first run `python3 scripts/archive_jma.py read DATABASE REPORT_URL > /tmp/rain-report.xml`. Python 3 is needed for importing an additional XML file. The bundled Nago replay uses Node alone.

The converter accepts normal R06 heavy-rain publications with information-kind version `1.5_0`, the exact municipal group and an explicit newly issued (`発表`) level 3, 4 or 5 warning. Continuing warnings, cancellations, advisories and municipalities with no warning generate zero new replays. Each replay keeps the original issue time, municipality code and SHA-256 of the source XML. Automatic live delivery and handling of updates remain open in §12.

## 13. Sources

- P2P地震情報 API v2 (JSON + WebSocket): https://mill.gitbook.io/p2pq_ts/
- Gemini 4 Argon model page: https://ai.google.dev/gemini-api/docs/models/gemini-4-argon
- What's new in Gemini 4 Argon: https://ai.google.dev/gemini-api/docs/latest-model
- GSI 指定緊急避難場所データ: https://www.gsi.go.jp/bousaichiri/hinanbasho.html
- Google Maps URLs (directions): https://developers.google.com/maps/documentation/urls/get-started
- LINE Messaging API: https://developers.line.biz/en/docs/messaging-api/
- Safety tips (JTA) for comparison: https://apps.apple.com/us/app/safety-tips/id858357174

Use `--warning-details` when checking the original area and status fields of a saved meteorological report. Each warning group retains its geographic scope. Each item lists its areas and all reported kinds with their names, codes, statuses and previous kinds. Missing names and codes appear as JSON null. Codes retain leading zeroes. The inspector copies labels from the XML for offline comparison.

```sh
python3 scripts/archive_jma.py read "$archive" "$report" |
  python3 scripts/inspect_jma.py --warning-details
```

The saved Kyoto bulletin above has report-level `InfoType` of `発表`. Its 36 items contain five `解除` and 31 `発表警報・注意報はなし` kind statuses across four geographic scopes. A report-level publication label alone therefore cannot establish which areas have an active warning. These counts describe that archived bulletin. [Original JMA report](https://www.data.jma.go.jp/developer/xml/data/20261129010554_0_VPWW55_260000.xml)

### Replay the Kanagawa heavy-rain exercise in the drill console

Open the drill console and choose **Replay JMA’s Kanagawa level 3 heavy-rain exercise**. The button runs the archived example through the existing first-alert template and follow-up guidance, with the drill label and Kanagawa drill subscribers at both stages. With dry-run channels, the operator can inspect both previews locally.

The source is the 09:25 bulletin in JMA's published Yokohama exercise sequence. Its issue time is 2026-02-17 09:25 JST. The R06 `1.5_0` prefectural group reports area `140000` (神奈川県), coverage `全域`, kind `03` (レベル３大雨警報) and status `発表`. JMA labels this a sample sequence even though its XML control status is `通常`. [JMA technical guide and exercise sequence](https://www.jma.go.jp/jma/kishou/know/bosai/keiho-update2026/tech-info/index.html) · [Official heavy-rain sample ZIP](https://www.jma.go.jp/jma/kishou/know/bosai/keiho-update2026/tech-info/zip/20260323_sample_timeline_heavyrain.zip)

To reproduce the bundled source record from the downloaded ZIP, run:

```sh
unzip -p 20260323_sample_timeline_heavyrain.zip oame_yokohama/VPWW55_JPTF_170925.xml > /tmp/VPWW55_JPTF_170925.xml
python3 scripts/build_jma_rain_drill.py /tmp/VPWW55_JPTF_170925.xml | diff - api/_lib/jma-rain-sample.json
```

The generator verifies the original XML's SHA-256 before projecting its fields. The drill decoder accepts the documented whole-prefecture issuance. Partial-area warnings, different versions, updates and cancellations still require their own geographic and lifecycle mappings before a live weather adapter can use them. The normalized live ingest path drops exercise events.

Choose **Preview JMA’s Kanagawa municipal heavy-rain exercise** to inspect any of the 35 municipal forecast areas across eight VPWW55 bulletins. At 09:28 JST, northern Yokohama rises to level 4 while Miura and Manazuru continue at level 3. All areas reach level 5 at 09:30 and return to their respective earlier levels at 09:32. The original Japanese warning and status accompany each preview. Levels 3 through 5 produce English and Japanese previews of both drill stages. Level 2 and the 09:38 cancellation produce zero stages. Municipal previews deliver zero messages, including to subscribers enrolled in prefecture-wide drills.

The municipal generator verifies each source XML against its pinned SHA-256. To reproduce all 280 area and bulletin combinations from the same official ZIP, run

```sh
python3 scripts/build_jma_rain_drill.py --municipal-timelines 20260323_sample_timeline_heavyrain.zip | diff - api/_lib/jma-rain-timelines.json
```

### Replay municipal warning history

To inspect one municipal forecast area across saved reports, pass its seven-digit JMA area code and the XML files to the inspector. This example uses northern Yokohama (横浜市北部, `1410011`) in the [JMA landslide exercise sequence](https://www.jma.go.jp/jma/kishou/know/bosai/keiho-update2026/tech-info/zip/20260323_sample_timeline_landslide.zip).

```sh
unzip 20260323_sample_timeline_landslide.zip 'dosha_yokohama/VPWW56_*.xml'
python3 scripts/inspect_jma.py --municipal-history 1410011 dosha_yokohama/VPWW56_*.xml
```

The seven reports show northern Yokohama progressing from level 2 to level 5, then back through levels 4 and 2 to an explicit cancellation at 09:38 JST. The output preserves each report’s original time, source, publication type, and municipal warning kinds, including the reported status and previous kind. It sorts by the instant of publication and uses the source name to order simultaneous reports for display. A municipal code matches only within the municipal warning group.

The same lookup works on weather reports saved by the collector. The archive output includes the number of known reports still pending download for the selected title.

```sh
python3 scripts/archive_jma.py municipal-history "$archive" '気象警報・注意報（Ｒ０６）（土砂）' 1410011
```

Both commands accept `--issued-from YYYY-MM-DD` and `--issued-through YYYY-MM-DD`. These inclusive bounds use the report's publication time in Japan. Supply the same date twice for a single day, or omit one bound for an open range. The output preserves the original timestamps. The optional `issueWindowJst` counts saved reports before and after that range, including reports without an entry for the area. A missing or ambiguous issue time stops the lookup. The archive's pending download count still covers the entire weather title because those reports have no verified issue time yet.

Each supplied or archived report in the selected range gets an entry. `listed` means it explicitly names the selected area. `area-unlisted` means it contains municipal warnings for other areas or an empty municipal group. `municipal-group-absent` means that group is missing. Both absence states leave the area's warning status unknown. The output describes the available reports and does not send alerts.

### Inspect archived volcanic reports by issue date

To find the three-digit codes available in a saved archive, run `python3 scripts/archive_jma.py volcano-codes .jma-replay/bulletins.sqlite 2020-05-22 2020-07-31`. Omit the second date for a single JST issue day. This read-only index uses the same report selection as `volcano-history`. Each code lists its first and last saved issue times, report count, names found in supported details and number of distinct municipal codes. The `sourceOnly` count includes records such as corrections and cancellations without projected details. A code with only these records still appears with an empty name list. The counts describe saved reports only. They cannot establish current conditions or complete coverage.

If you know the municipality instead, run `python3 scripts/archive_jma.py volcano-town .jma-replay/bulletins.sqlite 1042100 2020-07-30 2020-07-31`. This read-only lookup checks the exact seven-digit code across all saved volcanoes in the JST issue window. Omit the end date for one day. Each matching report shows the named town and only its recorded warning and response groups. A missing group stays empty. Use the volcano code and original source checksum to inspect the corresponding full report.

The separate `unverifiedScope` list includes all source-only records in the window, even for volcanoes with no matching detail. Their relevance to the municipality is unknown. The `otherReports` count covers supported reports that omit the code. Neither omission nor a missing group implies cancellation. Compare the product-wide pending and retry counts before interpreting the archive. This command makes no live status determination and sends no alerts.

For a sequence of saved bulletins, add `--compare-previous` to `volcano-town`. Each matching town entry gains a `previousCheck`. The comparison uses only the immediately preceding saved report for the same volcano within your JST date range. The report reference includes its original source, issue time and checksum. The volcano, warning and response groups each compare the earlier code with the later report’s previous code as text. Leading zeros matter. A missing group gives a null match.

The first entry for a volcano has no baseline. Tied issue times on either side prevent comparison. A preceding record with unknown scope or an omitted town also interrupts comparison, even if an older saved record lists the town. The result describes adjacent saved records only. A difference cannot establish a change in conditions or prove a bulletin is missing.

Use the [four-product archive](#collect-all-four-hazard-products-in-one-archive) to look up a three-digit volcano code. These examples select the dates of the two bundled fixtures. The command reads only your existing archive. It does not automatically load the fixtures.

```sh
python3 scripts/archive_jma.py volcano-history .jma-replay/bulletins.sqlite 315 2020-05-22
python3 scripts/archive_jma.py volcano-history .jma-replay/bulletins.sqlite 350 2020-07-30 2020-07-31
```

The date range uses Japan time and includes both endpoints. With one date, the result covers just that day. Each normal report retains the source URL, digest, issuance time, publication time and revision type. The list orders reports by the issue instant and breaks ties by source URL. Corrections, cancellations and unrecognized versions remain source records. The command never infers an effective warning or delivers an alert.

For supported VFVO50 issuances, the result pairs municipal warning and response changes by code. A municipality can appear in just one group. Missing details stay empty. Inconsistent municipal details leave a source record with an explanation. Ambiguous report identity, time or status stops the lookup and identifies the source. Pending downloads, retries and the oldest retry attempt refer to the entire volcanic product, including reports whose location and date are still unknown. If the retry timestamp is out of range, history still shows the saved reports and retry count. The console marks the time unavailable.

Before displaying a saved volcanic report, the console checks its XML checksum against the startup list. The municipal warning and response groups must match the groups recorded for the selected town. A group absent from the original report is allowed. A missing or incomplete group in a response that should include it clears the preview. A source-only record must include an explanation and cannot supply a municipal or volcano table.

To inspect one fixture without an archive, run `python3 scripts/build_jma_volcano_drill.py --municipal-bulletin test/fixtures/jma/45_03_01_200731_VFVO50.xml`. This prints the reported municipal changes. The existing Hakone exercise still requires the exact published fixture.

### Inspect a volcanic archive in the local drill console

Run `npm run dev -- --volcano-history .jma-replay/bulletins.sqlite 350 2020-07-30 2020-07-31` with a saved archive. The end date defaults to the start date. Open `/demo`, enter the local drill secret, choose a report and select a municipality where available. **Inspect saved report** shows the recorded previous and current descriptions and change for each group in Japanese. A missing group stays explicitly unlisted. A source-only revision has no municipality selector or change table.

The console follows the selected municipality code across reports in the same snapshot, even when the list order changes. If the code is missing from a report with municipalities, the console names the missing selection and requires an explicit replacement before inspection. An omission says nothing about a change in warning status. Source-only records remain available without sending a municipality code. Returning to a report that covers the last selected municipality restores that choice. Selecting a report or town clears the old result without requesting another one.

In the volcanic archive, **Filter by municipality code or any recorded name** searches locally across all saved reports. A partial code works with full-width digits. A later name also finds the original code and shows its first recorded name. The count groups entries by code and keeps namesakes separate. Editing the search clears pending jump choices but leaves the active report and its comparison intact. No search selects a municipality or requests an inspection.

Use **Saved reports listing the municipality** to find codes listed in **Two or more reports** for comparison, or in **One report only**. The count includes every report listing the code in the loaded snapshot, even when only one name matches the search. Source-only revisions do not add a match. Changing the count filter resets pending jumps and keeps the active report and comparison. Clear the search and select **Any number** to restore the complete list. These counts describe archive coverage only.

**Groups in at least one saved report for this municipality** limits the municipality index to codes with a matching entry. **Both groups** requires a warning group and a response group in the same report for that code. Two separate single-group entries do not qualify. The name and report count filters apply across the code’s full saved history. Choosing a matching code still offers every saved report for it. Changing the filter clears the pending municipality choice and leaves the inspected report in place. Group presence describes archive contents only.

For a municipality listed in several reports, **Select group match** chooses the report with the requested groups in the pending menu. When several qualify, **Select next group match** cycles through them in archive order and wraps to the first. The preview shows the position among qualifying reports. You can still choose any report for the code manually. The inspected report and comparison stay in place until you choose **Go to selected match**. Browsing sends no request.

To find a town that appears only in later bulletins, use **Find a municipality across saved reports** and **Go to first matching report**. The index lists each municipality code once with its first recorded name and the number of matching reports. The selector shows the matching issue times in JST. If several reports list the code, **Go to last matching report** selects the final match in the saved order. First and last refer only to the loaded snapshot. Reports may be missing, and later reports may omit the code. Neither button starts an inspection. Check the report time and source before inspection. The index is hidden for a single report or an archive without municipal entries.

When at least two saved reports list the chosen code, **Matching reports for this municipality (JST)** lists just those reports. Each option includes its position in the full archive, issue time, report type, source filename and recorded groups. Before moving, check **Pending selection** below the menu. This shows the full report label, the municipality name recorded in that report, its code and groups. The recorded name may differ from the alias that matched the search. The active inspection remains unchanged. Choose **Go to selected match** to return to that report with the municipality selected. Changing the town clears the pending choice. Navigation sends no request. Use **Inspect saved report** separately.

The municipality menu and the full report list identify the saved groups for each matching entry. The town index counts reports with a warning group only, a response group only, or both. Each report counts once for that municipality code. These labels describe the structure of the historical record. They do not indicate a current warning or a cancellation. Changing the index selection sends no request.

Use **Previous report for this town** and **Next report for this town** to move between saved reports that list the same municipality code. The counter describes matching archive entries in report order. It does not imply continuous coverage. The full report list labels each item for the selected code and counts three groups. Reports can list the town, list other municipalities only, or contain only a source record. Before choosing a town, the summary counts reports with municipalities and source records separately. Labels follow the municipality selected in the report, even when you visit an entry that omits it. An omission has no warning interpretation. Moving never inspects a report automatically.

Choose **Set first and last matches for comparison** in the municipality index to select the outermost saved pair for the same code. The button shows both report numbers and needs at least two matches. This selects the last matching report and uses the first match as the earlier endpoint, even when a closer entry exists. It clears the displayed inspection without requesting either report. Check both endpoints and select the comparison button to verify them. The interval covers the loaded snapshot only.

**Pending comparison (JST)** shows both full report labels, the municipality name and group coverage recorded at each endpoint, and the number of saved records between them. It matches by municipality code so the two names can differ. This preview uses the loaded index only. Run the comparison to verify the saved reports.

**Compare with previous report for this town** is available when the selected report lists a municipality that appears earlier in the snapshot. It defaults to the nearest preceding match for that code. If at least two earlier reports list the same municipality, **Earlier report for this town (JST)** lets you choose another one, newest first. Changing this choice clears the result without fetching a report. Changing the selected report or municipality restores the nearest match. The comparison counts intervening reports that list this town separately from reports about other municipalities and source-only records. Both must match the loaded archive, their source checksums and their recorded groups before either result is shown. The comparison lists the two reported descriptions and codes for each group. A missing group is unavailable for comparison. It never represents a cancellation. The number of intervening saved records excludes both endpoints. Even zero intervening records cannot establish complete coverage. This drill describes archived records only.

When the two reports are separated by saved records, expand **Browse intervening saved records**. The list follows archive order and excludes the two reports being compared. The full label shows whether the record lists the selected municipality, covers other municipalities or contains only source information. For the same code, the label includes the name recorded in that report. **Same code, different name from selected report** appears when an intervening entry for the code has a different name from the later endpoint. These entries also count under **Lists**. A different spelling alone cannot establish a legal name change or a change in warning status. When a record lists the selected municipality, **Use as earlier report** selects it as the comparison start and focuses the earlier report menu. The end report and town stay selected. **Use as later report** moves the end of the interval to the chosen record and keeps the original start, even when a closer match exists. Focus returns to the report selector. Run the comparison again to fetch both reports. **Go to this saved report** returns focus to the report selector and clears the comparison. The console keeps the municipality code and its missing-entry safeguards. Browsing sends no request. Choose **Inspect saved report** separately to load the details.

When another report for the same municipality code lists a different combination of warning and response groups, **Same code, different groups from selected report** isolates those entries. Compare the recorded group label with **Groups in selected report** in the full detail. This filter compares the presence of groups with the later endpoint, regardless of the recorded name or the text inside each group. Entries with neither group, other municipalities and source-only reports do not qualify. This describes archive coverage only. An omitted group does not imply cancellation.

**Intervening records to show** counts all records strictly between the two reports, those listing the selected municipality code, those listing only other municipalities and those containing only source information. Changing this filter keeps the current record if it still matches. Otherwise the first match in archive order is selected. An empty category disables navigation and hides both endpoint actions. A new comparison starts with all intervening records. Filtering does not request or inspect a report.

**Save matching records (JSON)** saves the two compared endpoints separately and every intervening record matching the active filter, in archive order. The file includes the filter, total interval size, original report positions, source references and SHA-256 values, issue times and the selected municipality’s recorded name and group flags where present. It distinguishes other municipalities from source-only records. Check the source references before sharing the file. Only the endpoints were inspected. The middle entries use the loaded archive index and can have gaps. They cannot establish changes in warning status. Saving makes no network request. Empty results disable saving.

**Check a saved interval file** compares a file with a fresh export for the current comparison and filter in the browser. The check reads no file contents if sizes differ. It compares bytes, so changes in formatting or a different filter can produce a difference even if the same town appears. A match describes the loaded snapshot only. It cannot verify the source XML or archive completeness. Choosing a file leaves the report selection unchanged. Changing the filter or either endpoint clears the result and cancels any pending comparison.

After opening an intervening record or moving either endpoint, **Restore reports** identifies the original report numbers and municipality code. It keeps the outer pair even through several shorter comparisons. Restoring returns focus to the report selector and clears the displayed details. Run the comparison again to verify both reports. Choosing a report or municipality manually, changing the earlier report menu or reloading the page clears this shortcut.

**Previous codes in the selected report** compares the earlier recorded code with the selected report’s previous code for each group, keeping leading zeros. Missing groups are marked unavailable. A difference does not establish the cause or timing of a change. The console counts intervening records that have no municipal details separately from reports listing other municipalities. The earlier source has its own XML link when it passes the same JMA URL check as the selected source. Changing the selection or failing either inspection removes the comparison and both source links.

This reads one snapshot at startup. The pending and retry totals cover the whole product. Restart to load new data and reload the console after restarting. A choice from an earlier session cannot select a report from a new archive. This inspection never runs the alert pipeline or sends messages.

### Replay the Hakone volcanic warning exercise

In the drill console, select **Preview JMA’s Hakone Town level 5 volcano exercise**. Both stages run in English and Japanese. The scenario uses JMA’s published VFVO50 example. The original report time is 13:26 JST on May 22, 2020. Its volcanic alert level rose from 1 to 5 for Hakoneyama (volcano code 315). The municipal warning and the municipal response both name Hakone Town (1438200). The sample calls for evacuation in at-risk residential areas. [JMA sample archive](https://xml.kishou.go.jp/jmaxml_20261118_Samples.zip) · [JMA volcanic alert levels](https://www.jma.go.jp/jma/kishou/know/kazan/English/level.html)

Subscriber records identify a prefecture. Municipal exercises therefore produce console previews and a drill guidance link with zero deliveries. Operational municipal routing and the handling of updated or lifted volcanic warnings remain open.

The fixture in `test/fixtures/jma` is the original JMA XML. To check the bundled scenario from the repository root, run:

```sh
python3 scripts/build_jma_volcano_drill.py test/fixtures/jma/45_02_01_200522_VFVO50.xml | diff - api/_lib/jma-hakone-sample.json
```

### Replay the Kanagawa landslide exercise

On the drill console, choose one of the 35 municipal forecast areas and a bulletin dated 17 February 2026, then select **Preview JMA’s Kanagawa landslide exercise**. Changing areas retains the selected issuance time. The default is northern Yokohama (`1410011`). At 09:30 the exercise puts northern Yokohama and Kawasaki at level 5 while Samukawa (`1432100`) and Kaisei (`1436600`) continue at level 2. It shows the source time in JST, the new level and the previous level. The result includes the original Japanese warning and status. [JMA exercise sequence](https://www.jma.go.jp/jma/kishou/know/bosai/keiho-update2026/tech-info/index.html)

Levels 3, 4 and 5 produce both drill stages for the selected bulletin. Northern Yokohama’s 09:32 downgrade uses level 4. Level 2 and the 09:38 cancellation display the bulletin with zero alert stages. All seven selections are municipal previews with zero deliveries. Live updates and cancellation notifications remain open.

Rebuild the bundled timeline from the [official landslide exercise ZIP](https://www.jma.go.jp/jma/kishou/know/bosai/keiho-update2026/tech-info/zip/20260323_sample_timeline_landslide.zip). The generator verifies the names and SHA-256 digests of all seven source XML files and reads the municipal forecast group using the archive inspector’s warning parser.

```sh
python3 scripts/build_jma_landslide_drill.py --all-areas 20260323_sample_timeline_landslide.zip | diff - api/_lib/jma-landslide-sample.json
```

### Replay a regional typhoon wind forecast

In the drill console, select a six-digit JMA forecast area and choose **Preview JMA’s typhoon wind probabilities**. The archived DAMREY sample covers 375 areas. For 種子島地方 (Tanegashima, `460031`), it reports 0% within 24 hours and 93% within 48 hours. Expand **Three-hour forecast periods (JST)** to see all 40 individual windows. The forecast timeline begins at the sample’s observation time, 30 September 2020 at 15:00 JST. The publication time is recorded separately.

VPTA50 supplies the probability that a region or part of it enters the typhoon’s storm zone. Each cumulative period starts at the observation time. Each three-hour value applies to its own window. The console displays the source percentages and issues zero alerts. Replaying an actionable typhoon warning through both delivery stages still requires a source with the applicable severity and area. [JMA distribution specification 11903](https://www.data.jma.go.jp/suishin/shiyou/pdf/no11903)

The ZIP fixture contains the unchanged `76_01_01_200630_VPTA50.xml` member from JMA’s sample archive. The builder checks its SHA-256 and joins time-series values by their XML reference IDs. To verify the entire projection or inspect an archived named-storm issuance with the same 120-hour format, run the relevant command below. The archive collector’s weather feed lists this product under `台風の暴風域に入る確率`. [JMA technical materials](https://xml.kishou.go.jp/tec_material.html) · [JMA feed catalogue](https://xml.kishou.go.jp/xmllist.pdf)

```sh
python3 scripts/build_jma_typhoon_drill.py test/fixtures/jma/typhoon-vpta50.zip | diff - api/_lib/jma-typhoon-sample.json
python3 scripts/build_jma_typhoon_drill.py --area 460031 archived-vpta50.xml
```

### Inspect archived typhoon wind forecasts by area

Capture the exact product title in the weather archive. Open the local drill console for a six-digit forecast area and an inclusive JST issue-date range. For example, `460031` selects the Tanegashima forecast area. Choose dates covered by your archive.

```sh
python3 scripts/archive_jma.py capture "$archive" weather '台風の暴風域に入る確率' --backfill --limit 5
python3 scripts/archive_jma.py typhoon-areas "$archive" 2026-11-01 2026-11-07
npm run dev -- --typhoon-history "$archive" 460031 2026-11-01 2026-11-07
```

To find the available three-hour windows for one area, list them by the issue dates of the saved reports.

```sh
python3 scripts/archive_jma.py typhoon-history "$archive" 460031 2021-03-19 --list-periods
```

Each row in `periodsJst` gives the exact start and end in Japan time and the number of saved reports containing that window for the area. A published zero counts. Times can fall outside the issue dates. The count can span several storms or publication groups. Check the event IDs and notices in the history before comparing reports. `unavailableReports` counts entries with no validated table for the selected area, including cancellations. Copy a listed start into a separate query with `--period-start`.

To locate windows that changed, combine `--list-periods` with `--compare-previous`. Use the issue dates for your archive.

```sh
python3 scripts/archive_jma.py typhoon-history "$archive" 460031 2021-03-19 --list-periods --compare-previous --by-event
```

Each window now includes `comparisons` with counts of higher, lower, unchanged and uncompared values. Together these equal the number of reports containing that exact window. Uncompared means there was no comparable previous value for that report, including at the start of the selected history. A notice contributes no value. It can still prevent a comparison, even after grouping. Choose a start with higher or lower values and use `--period-start` with `--compare-previous` to inspect the original reports. This historical index does not evaluate current risk.

Each compared window also lists `largestChanges`. Follow `previousArchivePosition` and `archivePosition` in the original, ungrouped history for the same area and issue dates. A `changePoints` of −10 means the published probability fell by ten percentage points. The list keeps all ties by absolute size in archive order. It is empty when every comparison is flat or none is possible. With `--by-event`, each group has its own largest changes and keeps the original positions.

To narrow a long list, append `--min-change-points 10` to `--list-periods --compare-previous`. This example keeps windows with at least one increase or decrease of ten percentage points or more. Choose a whole number from 1 to 100. Each index includes the selected `minChangePoints` and the number of `omittedPeriods`, including flat and uncompared windows. Event groups with no matches remain visible. The filter leaves report positions, notices and pending downloads intact. It has no effect on live alerts.

Add `--by-event` to separate storms and publication statuses before counting windows. Use it with the full history, the period list or an exact period.

```sh
python3 scripts/archive_jma.py typhoon-history "$archive" 460031 2021-03-19 --list-periods --by-event
python3 scripts/archive_jma.py typhoon-history "$archive" 460031 2021-03-19 --period-start 2020-09-30T15:00:00+09:00 --by-event
```

The `eventGroups` array follows first appearance in the selected history. Each group retains the exact `eventId`, publication `status` and one-based `archivePositions` in the ungrouped history. A report missing either identifier stays on its own. A cancellation or correction with matching identifiers stays in its group as a notice. Unavailable reports remain in the group totals. Download and retry counts still cover the whole product. Group membership alone does not establish a continuous forecast or resolve notices.

To follow a single three-hour forecast period across the saved bulletins, add `--period-start` to `typhoon-history`. For example, the bundled sample has an issue date in March 2021 and a forecast start in September 2020. After loading that sample into a local archive, run the following.

```sh
python3 scripts/archive_jma.py typhoon-history "$archive" 460031 2021-03-19 --period-start 2020-09-30T15:00:00+09:00
```

The issue dates select reports. The separate timestamp selects a forecast period by exact start, with a required UTC offset or Z. The output gives both endpoints in Japan time and keeps every selected report in order. Only a `reported` row has `probabilityPercent`, including a published zero. A validated table with no exact period has `no_exact_window`. A notice or missing area has `unavailable` and retains its explanation. Check event, storm and area identity before comparing any two saved values. This historical lookup makes no assessment of current conditions.

Add `--compare-previous` to `--period-start` to compare the same three-hour window in successive saved routine issuances. For example:

```sh
python3 scripts/archive_jma.py typhoon-history "$archive" 460031 2021-03-19 --period-start 2020-09-30T06:00Z --compare-previous --by-event
```

Each `comparison` gives the one-based `previousArchivePosition` in the ungrouped selection and signed `changePoints` (current minus earlier in percentage points), or a `reason` alone. A published zero and an unchanged value are valid. The comparison skips other identified events and exercises. Missing event IDs reset all baselines. Unknown status resets that event. Notices, missing windows, different storm or area identity, repeated sources and tied issue times prevent comparison with the immediately preceding routine entry for that event. Grouping happens afterwards. The archive may have gaps. This is an offline comparison of saved reports only.

Read `comparisonSummary` to find the largest changes for the selected window. It counts higher, lower and unchanged comparisons and lists skipped rows by reason. `largestChanges` keeps all ties by absolute size, with signed changes and both original archive positions. It is empty when there is no nonzero change. Use `--by-event` for a separate summary per group. Otherwise the summary covers the whole selection, but every individual comparison stays within its own event.

Use the offline `typhoon-areas` results to choose a code for the console or `typhoon-history`. Omit the end date for a single JST issue day. Each row counts validated reports containing that code, area name and district. A name or district change produces a separate row. The history lookup by code includes both names.

`validatedReports` counts complete tables once each. `metadataOnlyReports` counts notices such as corrections, cancellations and unsupported tables separately. Neither count establishes current conditions. A later cancellation does not remove a historical table. Check the report history for notices. `pendingDownloads` covers all dates for this product.

After restarting the local server, reload the console before choosing a bulletin. Each archive load has a new `archiveId`, even for the same issue range and area. The console sends it with the bulletin ID and drill secret. A missing or stale archive ID returns HTTP 409. The console checks the returned archive, bulletin metadata and forecast area before displaying the result. This keeps an older tab from showing a different area for the same report URL.

When the period contains several event or publication groups, use **Filter by event ID and publication status** to narrow the bulletin list. Counts include notices such as corrections and cancellations. Entries without either identifier have a separate option. Changing filters clears the selection and displayed results without sending a request. The original archive numbers stay visible. Comparison eligibility always uses the full archive, so filtering cannot remove an intervening notice from the checks.

In `/demo`, select an archived bulletin, enter the local drill secret and choose **Inspect archived typhoon forecasts**. A supported normal issuance shows five cumulative probabilities and forty three-hour periods for the selected area. The source link opens the original report. The selector also includes product-wide corrections, cancellations and unsupported reports with their publication status. Each entry has a position in this loaded archive so two corrections with the same issue time and serial are distinguishable. The full selected label wraps below the selector, including **Metadata only** for notices. The archive entry number can change after a reload. The separate event position counts only matching bulletins. Those entries have unknown area coverage until their content is evaluated. Every preview shows a historical bulletin. A later bulletin may have revised it.

**Previous for this event** and **Next for this event** step through saved bulletins with the same event ID and publication status in the selected period. The order follows issue time with ties sorted by source URL. Corrections and cancellations can share a serial with an earlier report. The position counts only matching entries in the loaded archive, which may have gaps. Use the full list to check notices with missing identifiers. Moving clears the old preview. Choose **Inspect archived typhoon forecasts** to load the selection.

Expand **Three-hour forecast periods (JST)** and choose **Period start date (JST)** to see the periods that begin on a particular day in Japan. A period ending at midnight belongs to its starting day. **All dates** restores all forty periods. Changing the date only filters this table on the device. The cumulative values and bulletin comparison stay unchanged. Each new inspection starts with all dates.

Choose **Compare with previous saved forecast** on a later normal issuance to inspect two historical tables. The console checks the selected bulletin and then the preceding saved one for that event, storm and publication status. Both must belong to this archive and describe the same area and district. The comparison stops at a correction, cancellation or unidentified intervening notice. Use the individual inspection to read those entries.

When multiple earlier forecasts qualify, **Earlier saved forecast for this event (JST)** lists them newest first. The full selection appears below the menu. Select one to compare two reports farther apart. Only consecutive normal issuances with increasing issue times for the same event and storm qualify. A correction, cancellation, metadata-only entry for this event or an unidentified intervening notice ends the available range. Choosing another baseline clears the displayed comparison without sending a request. Changing the selected bulletin restores the nearest eligible forecast. Only the two selected documents are loaded when you compare them.

Use **Open selected JMA bulletin (XML)** and **Open earlier JMA bulletin (XML)** to inspect the original reports in separate tabs. Links appear only for the HTTPS report addresses accepted by the archive collector. A metadata-only notice can show its own source. Changing the selection or failing a comparison clears the previous links. The console reads the saved values locally and opens a source only when you choose its link.

Only three-hour windows with the same start and end instants count. For example, a three-hour shift leaves 39 shared periods. By default, the comparison lists each changed period in JST with its two published values, including zero. Open **Periods covered by only one bulletin** to see the remaining windows in chronological order across all dates, independent of the comparison filters. Each shows the bulletin that covers it and its published probability. These periods are excluded from the change count. The section disappears when the windows match exactly. The cumulative table still covers the selected bulletin alone. No overlap or incompatible boundaries produce an error. The count covers the loaded archive, which may be incomplete. This local comparison sends no alerts.

Use **Change direction** to isolate periods with a higher or lower probability in the selected bulletin. Unchanged pairs stay hidden while one direction is selected. The largest-change filter ranks only that direction, including ties. The summary and day overview still describe both directions. One-sided JSON exports add `filters.direction` with the value `higher` or `lower`. Choosing **Both directions** preserves the earlier v1 file layout and byte comparison.

Enter an optional **Crossing a probability (%)** from 1 through 100 to inspect periods that moved across a boundary between bulletins. For a value of 30, a change from 29% to 30% or from 30% to 29% qualifies. A change from 30% to 35% does not. Apply the direction and crossing filters before ranking the largest changes. **Minimum change** still measures the difference in percentage points. The export includes `filters.crossingPercent` only while the field is set. This is a local historical comparison with no effect on alerts.

Choose **Show only the largest changes** to find every shared period tied for the greatest absolute difference in percentage points on the selected date or across all dates. The summary counts higher and lower values in the selected bulletin relative to the earlier one. Periods covered by just one bulletin stay excluded. If all shared values match, this view shows no rows. Turning off all change filters restores the previous **Include unchanged periods** setting.

Enter a **Minimum change** from 1 to 100 whole percentage points to see increases and decreases of at least that size. The counts and largest difference describe all shared periods for the chosen dates. **Showing** counts only the rows that pass all filters. A minimum above the largest difference shows no rows. Clear the field to remove the minimum. Choosing a new bulletin resets it.

Open **Changes by day (JST)** to compare all dates before applying filters. Each row counts only shared windows that start on that date, including unchanged windows and those ending at midnight. Higher and lower describe the selected bulletin relative to the earlier bulletin. The largest difference uses absolute percentage points. First and last days can be partial. Choose a date to focus the comparison date menu and inspect that day with the current change filters. This clears the prior file check and updates the download. The overview stays unfiltered.

Choose **Comparison start date (JST)** to compare only the shared three-hour periods starting on a particular day. Dates without any overlap are omitted. A period ending at midnight counts toward the preceding day. The count includes unchanged pairs in its denominator. Select **Include unchanged periods** to see both values even on days with no changes. These controls work locally and independently of the selected bulletin’s **Period start date (JST)** filter. Each new comparison starts with all dates and only changed pairs.

Choose **Save visible comparison (JSON)** to keep just the visible shared periods on this device. The drill file includes the area code, both XML checksums and forecast start times, active filters, counts before change filters for the selected dates, and the two probabilities and signed difference for each displayed window. Timestamps use UTC and the optional start date uses Japan time. A positive difference means the selected bulletin reports a higher value. The download omits single-coverage periods, local paths, the secret and subscriber details. It is unavailable with no matching rows, invalid input or an outdated selection. Downloading does not replay either report.

Use **Check a saved comparison (JSON)** to compare an existing file with the current export on this device. Select the same two bulletins and filters first. The check compares bytes, including whitespace and the final newline. A match indicates that the exports are identical, without authenticating the original bulletins. The page never parses, restores or uploads the chosen file. Changing the selection or any comparison filter clears the result.

The console shows the SHA-256 of the saved XML for each forecast or metadata-only notice, including the earlier report in a comparison. It checks the returned checksum and report type against the startup list before displaying results. Before displaying either table, the console checks the forecast start and time zone, area labels, five daily horizons and forty three-hour periods. It rejects missing or non-integer percentages and values outside 0–100. This checks consistency within the snapshot. It cannot authenticate the publisher or detect edits made before loading. A metadata-only report cannot be compared as a forecast, even when it names the same storm.

The console snapshots the archive at startup. The pending count covers all dates because an outstanding download has no verified issue time. Both typhoon commands report the subset of pending downloads already attempted in `retryPending`. The console shows that count and the earliest last attempt among these downloads in Japan time, even when there are no saved reports in the chosen period. The field `oldestRetryAttemptJst` is null when no retry is pending or the timestamp is unavailable. Rerun the command after collection to see changes. An empty date range shows zero saved reports. For JSON output, run `python3 scripts/archive_jma.py typhoon-history "$archive" 460031 START_DATE END_DATE`. JMA lists this product in the irregular weather feed. [JMA published XML feed catalog](https://xml.kishou.go.jp/open_trial/xmllist.pdf)

### Find a municipal drill by reported change

Use a saved collector archive to find municipalities with a particular drill scenario. For example, list level increases or cancellations in the archived report windows below.

```sh
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite rain 2026-11-27 --find-change escalation
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite landslide 2026-11-27 2026-11-28 --find-change cancellation
```

Choose `escalation`, `downgrade`, `cancellation` or `any`. A level change requires both numeric levels in one report. Only an explicit `解除` counts as a cancellation. A gap, a report without a prior level or an area left out of a bulletin cannot establish a change. The date range uses inclusive Japan issue dates.

`scannedMunicipalities` and `matchingMunicipalities` count areas individually. Each entry in `matchingTimelines` contains the areas sharing a saved history and the matching bulletins in issue order with their original evidence. Select an area code and use `drill-history` for the full sequence. A valid timeline can have no matches. Pending and retry totals cover the whole product. This command reads a local archive and sends no alerts. Omitting the option preserves the full `drill-areas` response used by the console.

Add `--trace-updates` to a change search to see which matches can be traced to a saved issuance.

```sh
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite rain 2026-11-27 2026-11-28 --find-change cancellation --trace-updates
```

Each match gains an `updateTrace` entry with the same fields as the corresponding row from `drill-history --trace-updates`. The scan considers all selected reports before filtering, including unchanged entries and reports that list only other municipalities. Distinct reports tied at either endpoint also break a link. One report shared by multiple municipalities counts once. A null issuance ID leaves the relationship unknown. Combine with `--with-previous` to inspect the preceding record. This offline search makes no delivery decisions.

Use `--with-issuance` to see the starting bulletin alongside each change, including the level for the same municipality.

```sh
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite landslide 2026-11-27 2026-11-28 --find-change cancellation --match-from 2026-11-28 --with-issuance --with-previous
```

This option includes the update trace. For a linked change, `issuanceEvidence` shows the saved municipal bulletin, its one-based position in the full timeline, the elapsed seconds between the two issue times and the number of municipal bulletins strictly between them. A change on the issuance itself has zero elapsed seconds and zero intervening bulletins. A broken link returns `null` and an `issuanceGap` explaining the boundary. An earlier date can supply the issuance even if only later changes are displayed. The interval measures time between archived reports. It cannot establish the duration of a hazard or a current alert.

To follow a single issuance across municipalities, copy the full `updateTrace.issuanceId` from a linked match. For example, with the archived Okinawa landslide fixtures:

```sh
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite landslide 2026-11-27 2026-11-28 --find-change any --issuance-id faaaa37f91f37fa23c2a060c8c9b3f22e00aabff17a3f0a6701bccd759504f9e --with-issuance
```

The response repeats the requested `issuanceId`. A report can start a sequence for one municipality and continue a different sequence elsewhere. Only changes linked to the selected issuance in that municipality match. The trace still checks the entire evidence window, including intervening omissions. Use one full lowercase ID. An unknown ID yields no matches. This option cannot be combined with `--issuance unresolved`.

To review changes on 28 November while retaining reports from the previous day, use the two dates for the evidence window and set the first matching date separately.

```sh
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite landslide 2026-11-27 2026-11-28 --find-change any --match-from 2026-11-28 --trace-updates --with-previous
```

The optional `--match-from` date must lie inside the full evidence window. It includes midnight in Japan and reports through the end of the window. The response records the cutoff as `matchFromJst`. Only the returned matches and matching municipalities narrow. Positions, preceding bulletins, earlier gaps, issuance links, groups and scanned municipality counts still refer to the full window. Earlier omissions still break links. A date with no changes yields zero matches even when earlier reports had changes.

To find a drill cancellation with a saved issuance, use `--issuance traced`. Choose `--issuance unresolved` to inspect changes with no traceable issuance in the selected window. Both options include the update trace.

```sh
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite rain 2026-11-27 2026-11-28 --find-change cancellation --issuance traced --with-previous
```

The output includes `issuanceFilter`. A traced change has a non-null `issuanceId`, including when the change is itself an issuance. The search traces all selected reports before filtering. Positions and predecessors refer to the original timelines. A municipality can have changes in both groups, so do not add the two municipality counts. Unresolved evidence can reflect the date window or an incomplete archive. Neither result determines a live warning state.

With `--issuance unresolved`, use `issuanceGap.position` and `issuanceGap.bulletinId` to locate the evidence in the full municipal history, even when the row itself did not match the change filter. The reason identifies where the trace stopped. It does not establish why a report was absent.

| Reason | Record to inspect |
| --- | --- |
| `no_initial_issuance` | The first saved row in the selected window when there is no starting issuance |
| `no_warning` or `after_cancellation` | The no-warning bulletin or preceding cancellation that ended the earlier sequence |
| `area_omitted` | The first municipal row whose link crosses another report omitting this area, including a tied endpoint |
| `unknown_previous_level` or `previous_level_mismatch` | The row where adjacent levels could not be compared or disagreed |

Start with `--gap-summary` to compare all six reasons in one scan.

```sh
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite rain 2026-11-27 2026-11-28 --find-change any --gap-summary
```

This selects unresolved changes and adds `gapSummary` alongside the matching timelines. Each reason counts distinct `municipalities` and individual `escalation`, `downgrade` and `cancellation` changes after the change and date filters. Two escalations shared by three municipalities count as six escalations and three municipalities. A municipality may have several reasons. Use `matchingMunicipalities` for the overall distinct count. All six reasons appear, including zero counts. Omit `--gap-reason`, `--issuance-id` and `--issuance traced` for this overview.

To isolate one kind of interruption, add `--gap-reason` with one reason from the table. The filter implies `--issuance unresolved` and returns `gapReason` alongside `issuanceFilter`. A change can inherit an earlier break even when that bulletin did not change level or predates `--match-from`. The command still scans the full evidence window. It rejects an issuance ID or a traced-only filter with this option. Supply `--issuance` at most once.

```sh
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite rain 2026-11-27 2026-11-28 --find-change cancellation --gap-reason area_omitted --with-previous
```

A cancellation keeps its own trace. Only subsequent changes use that cancellation as a boundary. A new issuance starts a new trace.

Add `--with-previous` to a change search to inspect the source evidence for each match.

```sh
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite rain 2026-11-27 2026-11-28 --find-change downgrade --with-previous
```

Each match includes its one-based `position` in the full timeline for that group and the immediately preceding saved `precedingBulletin` within the selected dates, even if that bulletin did not match the filter. The first position has no predecessor (`null`). Both records keep their source URLs and checksums. `previousLevelMismatch` is `true` when the preceding saved level differs from the current report’s stated previous level, `false` when they agree, and `null` when either numeric level is unavailable. This comparison leaves the reported change classification intact. A disagreement alone cannot establish why the records differ or whether a bulletin is missing.

To check for disagreements across all saved municipalities before selecting a drill, run the following offline scan.

```sh
python3 scripts/archive_jma.py drill-areas .jma-replay/bulletins.sqlite rain 2026-11-27 2026-11-28 --find-previous-mismatch
```

Use `rain` or `landslide`. This search runs separately from `--find-change`. For each area the scan compares the reported previous level with the level of the immediately preceding saved bulletin in the selected Japan date range. Both values must be numeric. The first bulletin and pairs with missing levels cannot establish a disagreement. The scan includes continuing reports and explicit cancellations.

`comparableMunicipalities` counts areas with at least one comparable pair. `matchingMunicipalities` counts each area with a disagreement once. Each match includes the later bulletin’s one-based `position` in that area’s full timeline, the `precedingBulletin` and the later `bulletin`, with the original evidence for both. A discrepancy can indicate incomplete history. It does not establish a level change or a missing report. Check the source documents and pending downloads before interpreting the result. The scan never changes the archive or sends alerts.

For grouped municipal rain and landslide drills, **Reported change** filters both area and issue menus. The counts show municipalities with at least one matching bulletin. A rise or fall needs two different numeric levels in the same report. Only an explicit cancellation qualifies as cancelled. The current area and bulletin stay selected where possible. Otherwise the first match is shown. Check the area, full issue time and level below the menus before replaying. Filtering clears old results and sends no request. **All bulletins** restores the full history.

In the fixed Nago rain and landslide histories, **Reported change** counts matching bulletins for the one municipality. There is no area selector. Switching back to **All bulletins** keeps the selected issue. Filtering alone never runs a replay.

If the saved history contains a previous-level disagreement, the menu is labelled **Review**. Choose **Level mismatch** to list the later report in each pair. The number counts areas in a grouped drill and bulletins in a fixed history. Use **Select preceding bulletin** and **Return to bulletin** to compare the two entries without losing this filter. A continuing report can appear here without appearing in **Reported change**. An explicit cancellation can appear in both.

**Any change** combines rises, falls and explicit cancellations in issue order. The position below the menu always refers to the complete history for the selected municipality. The preceding bulletin comes from that history even when the filter hides it. A note flags a disagreement only when both the preceding level and the selected report’s previous level are numeric. A missing level stays unknown. Neither the filter nor the note changes replay eligibility.

Open **Source XML checksums** to compare the selected bulletin with the immediately preceding saved bulletin for that area. Match the full SHA-256 values and issue times against the saved XML records. Filtering does not change which earlier report is shown. When only one checksum is available, the other report is labelled **unavailable**. The section stays hidden if neither checksum is available. Opening it sends no request. After replay, the drill result repeats the selected checksum when supplied. These identifiers help locate the source documents. They cannot establish that every report was captured.

Choose **Select preceding bulletin** to inspect the immediately preceding entry for this municipality under **All bulletins**. Use **Return to bulletin** to restore the selected report and change filter. Manually changing the area, filter or bulletin ends that round trip. Both shortcuts clear earlier replay output. Neither runs a drill. There is no preceding shortcut at the first entry unless a return is available.

When replaying from a fixed or grouped municipal selector, the console includes `expectedIssue` with the selected municipality code and name, bulletin ID, issue time, status, current and previous levels, warning label, warning code and source checksum where supplied. If the same ID now has different evidence, the server returns 412 before building a drill. Only the server's bulletin can be replayed. The console also checks the returned bulletin before showing results. Reload and review the selection if it changed. Older API clients that omit `expectedIssue` still select by ID and, for grouped histories, area. Fixed histories reject an area override.

### Trace municipal updates through a saved cancellation

Run the offline inspector for one municipality and inclusive JST issue dates. Replace `rain` with `landslide` for the other product.

```sh
python3 scripts/archive_jma.py drill-history --trace-updates "$archive" rain 4720900 2026-11-27
```

To find saved runs of updates without reading every trace row, add `--sequence-summary` to `drill-history`. For example, use a two-day range to inspect a cancellation across midnight.

```sh
python3 scripts/archive_jma.py drill-history --sequence-summary "$archive" rain 4720900 2026-11-27 2026-11-28
```

`updateSequences` covers every saved bulletin once, in issue order. Each group shares a saved `issuanceId` or an unresolved `issuanceGap`. A cancellation belongs to its current group. Later unlinked rows begin a separate group. Use the inclusive one-based first and last positions and bulletin IDs to inspect the underlying `bulletins` and `updateTrace`. The gap can point back to a cancellation outside the group.

`bulletinCount` includes unchanged rows. `reportedChanges` counts only explicit escalations, downgrades and cancellations, including any change reported by the first row. `observedSpanSeconds` measures the time between the first and last saved rows. A single row spans zero seconds. These local records cannot establish warning duration, complete coverage or present conditions. The option includes omission times and works with `--with-issuance` and `--allow-empty`.

For the starting bulletin alongside every row, including unchanged updates, run the same command with `--with-issuance`. This includes the trace and omission times automatically.

```sh
python3 scripts/archive_jma.py drill-history --with-issuance "$archive" rain 4720900 2026-11-27 2026-11-28
```

Each trace row gains `issuanceEvidence` with the starting bulletin for this municipality, its one-based position, elapsed seconds and the number of saved municipal bulletins strictly between them. An issuance references itself with zero elapsed seconds. When no link survives, evidence is null and `issuanceGap` points to the first break or boundary. These intervals describe the saved reports only.

The optional `updateTrace` has one row per saved bulletin in issue order. Match `bulletinId` and `issuanceId` to the original entries in `bulletins`. Each 発表 starts a new trace, including an escalation. Later reports can refer to that issuance only when each stated previous level matches the immediately preceding saved numeric level. An omission between or tied with those issue times breaks the link. Check `omissionTimes` for the affected intervals. A missing level or mismatch also ends the chain. An explicit 解除 can carry the last linked ID, then closes the trace. A no-warning entry clears it without implying cancellation.

A null issuance ID leaves the relationship unknown. `reportedChange` still describes the bulletin's own evidence. An archive can be incomplete even with no pending downloads. This comparison of saved records does not establish current warning status, actual recipients or delivery. It never triggers either stage.

### Replay an archived municipal rain warning through cancellation

In the drill console, choose **Replay archived JMA rain history · 名護市 (4720900)**. The 13 Okinawa Meteorological Observatory reports cover 27 November 2026 from 02:00 to 13:47 JST. Select the 02:00 issuance (level 3), the 02:54 escalation (level 4), the 10:19 downgrade (level 2 advisory), or the 13:47 cancellation. Each entry retains JMA’s exact status, previous level when supplied, issue time and report digest. Only new warnings at levels 3–5 produce stage previews. Continuing reports, downgrades and cancellations display the reported change with zero deliveries. [Initial bulletin](https://www.data.jma.go.jp/developer/xml/data/20261126170037_0_VPWW55_471000.xml) · [Escalation](https://www.data.jma.go.jp/developer/xml/data/20261126175439_0_VPWW55_471000.xml) · [Downgrade](https://www.data.jma.go.jp/developer/xml/data/20261127011929_0_VPWW55_471000.xml) · [Cancellation](https://www.data.jma.go.jp/developer/xml/data/20261127044733_0_VPWW55_471000.xml)

To replay another municipality from saved normal R06 heavy-rain bulletins, run `npm run dev -- --rain-history AREA_CODE REPORT.xml [REPORT.xml ...]` and choose the added history in the console. The importer sorts by issue time, collapses identical reports, and rejects conflicting versions at the same instant. Each input must explicitly list the selected area. The timeline covers the supplied files only. To inspect reports with missing coverage, use the municipal-history archive command in §12.

### Replay an archived municipal landslide warning

Choose **Replay archived JMA landslide history · 名護市 (4720900)** in the drill console. The 11 Okinawa Meteorological Observatory reports cover 27–28 November 2026. On the 27th at 03:42 JST, Nago went directly from a level 2 advisory to a level 4 landslide warning. Selecting this issuance previews both alert stages. The 13:47 downgrade and the following day’s 16:02 cancellation show the source status with zero stages. All selections produce zero deliveries. [JMA issuance](https://www.data.jma.go.jp/developer/xml/data/20261126184245_0_VPWW56_471000.xml) · [Downgrade](https://www.data.jma.go.jp/developer/xml/data/20261127044733_0_VPWW56_471000.xml) · [Cancellation](https://www.data.jma.go.jp/developer/xml/data/20261128070213_0_VPWW56_471000.xml)

For another area, run `npm run dev -- --landslide-history AREA_CODE REPORT.xml [REPORT.xml ...]` with saved VPWW56 reports, then select the locally loaded history in the console. Each file must explicitly list the municipality. The November fixture contains the original XML files, with each filename matching its JMA distribution URL. [JMA XML feed guide](https://xml.kishou.go.jp/xmlpull.html)

### Inspect prefectural weather flashes and record rainfall

Capture the two weather feed titles below, then query the archive by Japan Standard Time issue date. The optional second date includes reports through the end of that day. Each result keeps its original XML URL, publication type, headline, area codes, and observations. Pending counts cover all dates for each product because a pending XML file has no verified issue date.

```sh
python3 scripts/archive_jma.py capture "$archive" weather 府県気象防災速報 記録的短時間大雨情報 --backfill --limit 10
python3 scripts/archive_jma.py weather-flashes "$archive" 2026-11-27
```

The 27 November 2026 Okinawa reports show why the headline tag matters. At 03:48 JST, JMA reported a rainband forecast for northern Okinawa Main Island (471020). At 04:08 it reported rainband formation in that area. Both appear under the same feed title. The archive displays each report in issue order and preserves the event time from its body. [Forecast XML](https://www.data.jma.go.jp/developer/xml/data/20261126184841_0_VPBS50_471000.xml) · [Formation XML](https://www.data.jma.go.jp/developer/xml/data/20261126190843_0_VPBS50_471000.xml)

For record rain, the Bihoro sample includes an estimated one-hour total near the municipality (about 100 mm) and a station measurement (93 mm). Each retains its source, time, unit and qualifier. Older VPOA50 bulletins carry the amounts in Japanese headline text. The command also displays snowfall measurements and keeps the original headline for products without a recognized observation field. This is a read-only view of archived bulletins. Live weather alert delivery remains open in §12.1. [JMA sample archive](https://xml.kishou.go.jp/jmaxml_20261118_Samples.zip)

### Follow a municipality while the collector runs

Start the local drill console and the JMA collector together. This example collects the R06 heavy-rain product and follows Nago City.

```sh
mkdir -p .jma-replay
npm run dev -- --collect-and-follow .jma-replay/bulletins.sqlite rain 4720900
```

When new reports keep arriving, add `--reserve-retry` immediately after `--collect-and-follow` to keep an older failure moving through the queue.

```sh
npm run dev -- --collect-and-follow --reserve-retry .jma-replay/bulletins.sqlite rain 4720900
```

The default gives new downloads priority. With the option enabled, the oldest outstanding failure takes one of the five slots when five or more new downloads are waiting. If fewer new reports are waiting, the remaining slots can still retry failures. With no failures all five slots remain available for new reports. Both **collect and follow** and **follow archive** show how many pending downloads are awaiting a retry. The retry count is included in the pending total. Both counts cover the whole product across dates and areas. A pending download has no known municipal coverage until the report is saved. The read-only console never starts a collector.

The command creates or reopens the SQLite archive and starts the console as soon as the database is ready. It checks the fast weather feed at most once per minute, checks the long-term feed on startup and hourly, and downloads up to five queued reports per poll. The terminal shows saved URLs, pending counts and feed errors. Collection continues while the browser is closed. Ctrl-C stops both processes. If a separate collector already writes the archive, use `--follow-archive` to open just the console.

Open `/demo`. The console rereads yesterday’s and today’s JST bulletins every minute while the page is open. Use **Pause automatic refresh** to inspect the list without starting more scheduled checks in this tab. A check already underway can finish. The collector keeps saving reports and **Refresh saved bulletins** still checks on demand. **Resume automatic refresh** checks immediately unless a check is underway. Reloading the page restores automatic checks. Neither control replays a bulletin.

The municipal panel shows when this tab last read the local archive successfully. During a check the previous success stays visible. On failure the panel shows the failure time and counts consecutive failed checks. A successful read, even of an empty archive, clears that count. Times use the browser clock in JST. They describe local reads only and give no indication of bulletin issue time, collector activity or live coverage. A pause leaves the history in place. An expired reader clears it.

Select **Pause automatic checks in hidden tabs** to skip scheduled archive reads when this tab is in the background. Returning to the tab starts one check unless a read is already underway, the reader has expired or you paused automatic refresh manually. This setting applies to the current page only, is off after reload and leaves the separate collector running. A check that started before the tab was hidden can still finish. The console never replays a bulletin on return.

The count of pending downloads covers the entire selected product. For reports awaiting retry, the console shows the earliest last attempt in Japan time. This is the time the collector tried to download a report. It tells you neither when a warning was issued nor when a download first failed. The time disappears once the retry queue clears. The archive shows a separate count of saved reports in the date range that omit the selected municipality. These add no bulletin and do not indicate cancellation. Use `landslide` in the same command to collect and follow the R06 landslide product.

Expand **Show reports that omitted this area** to see the issue times in JST of saved reports that leave out the municipality. The list groups reports at the same instant. **Only times with a matching saved bulletin** shows when another saved report includes the municipality at the exact same instant. **Only times without a matching saved bulletin** isolates gaps. Choose **All issue times** to see both groups. Use **Omission issue date (JST)** when omissions span multiple dates, even when no saved bulletin lists the municipality. This date works together with the matching filter and independently of the saved bulletin date. The counts compare visible issue times and reports with the entire breakdown. The date resets to all dates if it disappears or only one date remains. The matching filter follows valid refreshes and resets if the breakdown is unavailable or inconsistent. Filtering leaves selection, replay and comparison unchanged. A note identifies an issue time when another saved bulletin in the current list includes the municipality. Choose **Select matching bulletin** to focus that entry in the saved list. For an unmatched issue time, **Select earlier bulletin** and **Select later bulletin** lead to the closest saved entries that include the municipality on either side within the displayed archive range. A direction is available only if the archive has such a record. These entries are for inspection. A gap can span other reports. Switching entries clears an earlier preview. Choosing the already selected entry keeps its preview. Neither action sends a replay request. Refreshing recalculates matches and keeps keyboard focus on an unchanged shortcut. It remains available when the selector has no bulletins. An omitted area supplies no evidence of cancellation or a level change. These shortcuts leave the comparison below unchanged. A failed archive read clears it.

To choose a drill date without printing a full timeline, run the following command against a local archive.

~~~sh
python3 scripts/archive_jma.py drill-history --daily-summary --allow-empty .jma-replay/bulletins.sqlite rain 4720900 2026-11-27 2026-11-28
~~~

Use `rain` or `landslide`. The compact `days` list includes only JST issue dates represented by saved bulletins or omissions. Each row counts distinct municipal bulletins and explicit escalations, downgrades and cancellations. The first and last positions are one-based in the full history for the same window. Dates with only omissions have null positions. Use `--allow-empty` to include a window without any listed bulletin.

Within each day, `unlistedReports` counts saved reports omitting the selected area, `omissionTimes` counts their distinct issue times and `omissionTimesWithBulletin` counts those times that also have a municipal bulletin. A coincidence in time establishes no order. Pending and retry counts cover the whole product and stay outside the daily rows. An empty day does not establish local conditions. Run trace or file comparison options separately.

For the same grouped counts in JSON, pass `--omission-times` to `drill-history`. Pair it with `--allow-empty` when the area might be absent from every saved report. Each entry in `omissionTimes` contains only `issuedAt` and `count`. Pending downloads are counted separately.

Expand **Show added and revised entries** after the archive refreshes to see how many changed bulletins would produce both drill stages. Each current entry shows its preview. For a revision at the same issue time, an arrow marks a change from the original preview to the current one when both plans are available. Missing rows are excluded. An incomplete current plan hides the stage comparison. Selecting a row still requires a separate action to replay it.

Open **Check drill stages before replay** to count saved bulletins that would produce both stages and those that would produce none. The local server builds this plan from the same archived events used by individual replays. It skips the delivery pipeline. **Next two-stage bulletin** and **Next bulletin without stages** cycle through their respective lists in issue order. Selection shows the drill outcome and clears an earlier preview when you change reports. Refreshing updates the counts. An incomplete or reordered plan hides these shortcuts. Missing reports and pending downloads are outside the counts. These results describe the exercise only. They say nothing about live conditions.

When the archive has saved bulletins and spans multiple issue dates, **Saved issue date (JST)** lists each date with its count of saved bulletins and any reports omitting this area. The summary separates omitted reports, distinct issue times and times that also have a saved bulletin. An omission alone establishes neither a level change nor a cancellation. If the breakdown is incomplete, counts are unavailable and dates based only on omissions disappear. A date with omissions alone offers no bulletin shortcuts. **Show all omissions on date** opens that day’s omission list, selects **All issue times** and focuses the list from its first time. The list includes times with a matching saved bulletin. **Return to saved issue date** focuses the date selector. Both actions leave the selected bulletin and preview alone. Choosing a date without using the shortcut keeps the two date filters independent. Choose a date to see the saved issue times at its boundaries, positions in the full list and counts of reported increases, decreases and cancellations. **Select first bulletin on date** and **Select last bulletin on date** inspect the saved endpoints. A single entry has only the first shortcut. **Next reported change on date** cycles through that day’s explicitly reported changes, including cancellations. If the day includes several kinds of change, separate shortcuts cycle through reported increases, decreases or cancellations. Only kinds present on that date have a shortcut. They use the bulletin’s own reported change and never infer a change from neighboring entries. With a complete drill plan, the date also shows counts of saved bulletins with both stages and without stages. **Next two-stage bulletin on date** and **Next bulletin without stages on date** cycle within the chosen JST date. A shortcut appears only when another matching bulletin is available. The counts follow the validated replay plan on refresh and disappear for incomplete plans or dates with only omissions. The day summary uses the full archive regardless of the issuance link filter. These shortcuts follow late additions on refresh. The date clears if it disappears. A date with no saved entry tells you nothing about conditions that day. Choosing a date alone keeps the current selection and preview. Jumping to a different entry clears the preview and never starts a replay.

The selector shows the latest saved issue time before you choose a bulletin. After selection, the text below the selector repeats the full saved label, including the issue time in JST, the original status and any reported level or level change. This keeps the details readable on narrow screens. The next line shows your position and how many newer saved bulletins are available. Use **Previous bulletin** and **Next bulletin** to step through adjacent saved issues for this area in chronological order. **Select latest saved bulletin** jumps to the last issue before your first selection or when two or more newer bulletins are available. With just one newer issue, **Next bulletin** takes you there. Each move clears the previous preview and returns focus to the selector. Only **Replay selected bulletin** starts a drill. The most recent saved entry may be a cancellation. The archive can lag behind live conditions.

The first successful read provides a comparison list for this tab. The reader and console preserve fractional seconds across time zones both within one timeline and when comparing refreshes. A pair of reports one microsecond apart can appear together. Repeating the same instant with a different offset or trailing zeros still blocks replay. Distinct instants in the same millisecond count separately across reads. Labels show seconds and any supplied fraction for entries between whole minutes. On refresh, **Added** counts issue times that were absent from that list, including earlier reports saved late. **Revised** counts entries at the same instant whose source ID, timestamp text, status, level or previous level changed. The selection shows the earlier label and the old and new values of each changed field. Timestamp text can change at the same instant, such as when a UTC time is rewritten with a Japan offset. The previous level field belongs to that bulletin. Changes to it do not by themselves establish a level change between two issues. The console distinguishes an omitted field (“not supplied”) from an explicit null (“none”). A document replacement is identified without displaying source IDs. **No longer listed** counts times missing from the current list. Expand **Show earlier entries no longer listed** to inspect the earlier issue times in JST, recorded statuses and any levels in chronological order. Those rows cannot be selected or replayed. The list shrinks as entries return and closes when none are missing. Only an explicit cancellation in the bulletin is a cancellation.

Expand **Show added and revised entries** to compare all current changes in issue order without changing the selected bulletin or clearing a drill preview. Each entry shows its current label and the same explanation available in the selector. Use **Select saved bulletin** to focus that entry in the selector. Selecting a different entry clears the previous drill preview. Selecting the same entry keeps its preview. Replay always requires a separate action. The list stays open across refreshes while changes remain. Entries that disappear move out of this view. Only missing entries from the original comparison list appear under **Show earlier entries no longer listed**. Resetting the comparison clears both lists.

**Select next added or revised entry** moves through the current differences in issue order and wraps to the first. It clears any prior preview without replaying. **Compare from current list** takes the displayed list as the new reference without making a request. A failed read, rejected replay requiring reselection, changed date range or new reader clears the comparison. Differences describe the two saved lists only. A report that appears and disappears between checks may go unseen.

The follow console counts adjacent pairs in the selected period. It compares the preceding saved level to the next report’s stated previous level. **Next pair with missing level data** cycles through pairs missing either number. The first report has no earlier neighbor in this period and contributes no pair. A missing number can occur after a cancellation and does not establish a missing report. Selecting a pair never starts a replay.

When a report explicitly states a previous level and the preceding saved bulletin for that municipality has a different numeric level, **Select previous-level mismatch** jumps to the report. With multiple matches, **Next previous-level mismatch** cycles through them in issue order. The note shows the report’s stated previous level alongside the preceding saved level and its issue time. The archive can have gaps. The comparison neither establishes a level change nor fills in a missing value. A refresh checks the whole current sequence again, including late arrivals. Moving to another report clears the preview. Replay requires a separate action.

Open **Find a reported change or cancellation** to jump directly to an increase, decrease or cancellation in the saved period. Each shortcut cycles in issue order and wraps to the first match. Only two different numeric levels in the same report establish a change. An explicit 解除 counts as a cancellation alone. A missing bulletin or level supplies no transition. Refreshing rebuilds the counts, and a failed read or replacement reader clears the shortcuts. A selection never starts a replay.

Use **Filter increase, decrease and cancellation shortcuts** to inspect only changes linked to a saved issuance or only those without a verified link. The three counts and shortcuts follow that choice. Selecting a filtered match opens the evidence panel. When no change matches, switch back to **All reported changes** to see every shortcut. The selected bulletin, timeline, other shortcuts and both versions of the changes file remain independent of this filter. A refresh recomputes links from the new snapshot. A failed read, an empty set of changes or replacement of the reader resets the filter. These links describe saved reports only and do not establish live warning status.

Use **Download reported changes (JSON)** in that panel to save the current snapshot’s escalation, downgrade and cancellation entries in issue order. The version 1 `municipal-drill-changes` file includes the hazard, municipality code, total saved entries and counts by type. Positions are one-based in the full list. Each `previousLevelMismatch` compares against the immediately preceding saved bulletin, including unchanged reports, and is null when the comparison lacks either number. This local drill file excludes credentials and paths. It cannot establish current conditions or complete coverage and is separate from the two-bulletin comparison format.

Select **Include issuance links in the changes file** to download version 2 with the suffix `-v2.json`. A traced change adds `issuanceId` and the one-based `issuancePosition`. An unlinked change adds a null `issuanceId` and an `issuanceGap` with the position, bulletin ID and reason from the archive inspector table above. A cancellation keeps its own link. A later update can point back to that cancellation. The console also reports `incomplete_omission_evidence` when it cannot verify the omission breakdown. This file describes only the saved drill snapshot.

To check a download offline, select the same archive, hazard, municipality and JST window used by the console. Use `--with-issuance` for version 2 only.

```sh
python3 scripts/archive_jma.py drill-history .jma-replay/bulletins.sqlite rain 4720900 2026-11-27 2026-11-28 --check-changes daiboju-drill-changes-rain-4720900.json
python3 scripts/archive_jma.py drill-history .jma-replay/bulletins.sqlite rain 4720900 2026-11-27 2026-11-28 --check-changes daiboju-drill-changes-rain-4720900-v2.json --with-issuance
```

On an exact byte match the command prints `match`, `version` and the number of changes. It exits nonzero if the file differs, the archive cannot be read or there are no changes to export. Reformatting the JSON also breaks the match. If every byte matches the other export version for this archive selection, the command still exits nonzero and suggests adding or removing `--with-issuance`. Rerun with the indicated option to confirm a match. Both files stay local and unchanged. A match covers only the exported fields. Different windows can produce identical files. The check cannot establish complete archive coverage or current conditions.

Choose the same version to check a saved file. When the file matches the other version byte for byte, the console reports a difference and identifies which issuance option to change. It leaves that option and the selected bulletin untouched. Change the option and check again to confirm an exact match. Neither the filename nor the size alone identifies a match. Switching versions clears any check in progress. A revised link also clears a version 2 result even when the municipality’s bulletins stayed the same. Leave the option off for the original version 1 file.

Use **Check a downloaded changes file** to compare that file byte for byte with a fresh export of the displayed changes. A different file size ends the check before any file content is read. Formatting differences count. The result covers only the exported fields. It cannot establish the source of a file or the completeness of the archive. Revising the timeline or losing the reader clears the result. The browser leaves the selection unchanged and sends no file or replay request.

After choosing a bulletin, use **Previous level change or cancellation** or **Next level change or cancellation** to skip repeated entries. Each button appears only when a saved report in that direction states two different levels or explicitly records a cancellation (`解除`). To work backwards, choose **Select latest saved bulletin** first. Changing the selection clears the old preview. Choose **Replay selected bulletin** to run a drill. A label such as **Level 4 → 2** uses the previous and current levels from that single report. A gap in the archive cannot establish a transition. A report with no prior level is still reachable through **Next bulletin**. The console checks the previous level along with the current level before displaying a replay.

**Next change without a verified issuance** cycles through reported increases, decreases and cancellations whose link to an issuance could not be verified. The comparison opens at the selected change and explains the first interruption. A 発表 that reports a change counts as its own issuance. Reports without a change still matter when checking the sequence. The counts use the current window and omission evidence. The changes file still records the reported changes alone.

Choose a reason under **Find a reported change or cancellation** to cycle through changes with that first interruption. For example, **Area omitted** includes a missing municipality between two bulletins or at a tied time. A later cancellation can inherit the same interruption. The buttons count changes for the displayed municipality. **Incomplete omission evidence** means the reader cannot place every omitted report, so it cannot assign the more specific reason. The controls open the comparison without starting a drill. Refresh replaces the counts and removes reasons that no longer apply.

**Next interrupted sequence** visits the first unverified update once per sequence with at least one unlinked change or cancellation. This update can have unchanged levels. The button counts sequences. The comparison counts the reported changes and cancellations sharing that first interruption, including that update if it reports a change. A sequence without a reported change or cancellation is skipped. This shortcut only selects saved evidence.

Open **Saved sequences** to compare every group in issue order, including groups without reported changes. Each entry gives the start evidence, inclusive bulletin range and reported increases, decreases and cancellations. The first and last saved bulletins show their exact issue times in JST, recorded statuses and levels when present. Select either to inspect its evidence without replaying. For groups with at least three saved bulletins, expand **Between endpoints** to inspect every intervening row in issue order. Each shortcut lists the exact JST issue time, status, recorded level and reported previous level when supplied. Increase and decrease labels come from the individual report. A plain update does not establish a change. Expanding the list keeps the current selection. Selecting a row opens the same evidence view as an endpoint and does not start a drill. A one-bulletin group has one button. “Last” describes the end of the saved group and does not establish that an alert ended. A new omission can split a group even if no municipal rows changed. The list follows the entire displayed period regardless of shortcut filters. These boundaries describe the archive only.

**Compare saved bulletins** shows the inclusive range and total from the selected saved sequence, including unchanged rows. The three counts use only changes reported in the bulletins. **Last saved bulletin in this sequence** jumps to its final saved row and offers a return to the selection. It cannot establish when a warning ended. The groups follow the offline `--sequence-summary` boundaries above. They are rebuilt on every successful read and cleared on failure.

In **Compare saved bulletins**, choose **Next change in this sequence** to cycle through increases, decreases and cancellations that share the selected issuance or first unverified update. The button shows the destination bulletin number and disappears when there is no other change to visit. It never crosses from verified to interrupted evidence, past a cancellation or into a new issuance. **Return to bulletin** goes back one selection. No replay starts.

In **Compare saved bulletins**, use **Select saved issuance** to inspect the 発表 linked to a selected continuation, downgrade or cancellation. The console checks adjacent saved levels and the complete omission breakdown within the displayed dates, including ties at either end. An incomplete breakdown, missing level, disagreement or omission prevents the link. The console explains the first unverified update in this sequence. If that update is earlier, use **Select first unverified update** to inspect its comparison. A cancellation or a bulletin listing no warnings or advisories ends the sequence. A fresh issuance starts a new sequence. After either shortcut, **Return to bulletin** selects the starting bulletin again and shows the latest comparison. A different selection, a change to the bulletin list, an unavailable archive or an expired session clears the return link. These shortcuts never trigger replay or modify the two-report comparison file format. These links describe the saved archive only.

Select a saved report and expand **Compare saved bulletins** to see both issue times in JST, recorded statuses, levels and bulletin IDs. When the omission breakdown is complete, this view also counts saved reports that omitted the municipality strictly between the two issue times. It shows the first and last such times in JST. Reports at either endpoint stay in the omission list. These counts describe the current archive only. They do not establish a change or cancellation and do not enter the download or replay request. **Download comparison (JSON)** saves the selected record, its preceding record within the current period, the one-based position, hazard and municipality code. The version 1 file preserves original timestamps. A missing earlier row gives `precedingBulletin: null`. The `previousLevelMismatch` field is null unless both compared levels are numeric. This is a snapshot of the displayed drill evidence. Saving it never requests a replay. Refreshing updates the pair, and a failed read or changed reader clears the link.

To check a downloaded pair offline, select the local archive, hazard, municipality and JST window.

```sh
python3 scripts/archive_jma.py drill-history .jma-replay/bulletins.sqlite rain 4720900 2026-11-27 2026-11-28 --check-comparison daiboju-drill-rain-4720900-2.json
```

The command locates the selected bulletin by its ID and checks both records, their order and the previous-level comparison against the read-only archive. It accepts version 1 JSON up to 64 KiB with the original fields and types. Whitespace and field order can change. Duplicate keys and extra fields fail the check. On success, `position` is the one-based position in this window and `positionChanged` tells you whether the file recorded a different position. A missing or changed neighbor exits nonzero. The file supplies no replay data. This comparison cannot establish origin, coverage or current conditions.

Open **Reopen a downloaded comparison** and choose a version 1 JSON file up to 64 KiB. A repeated field in one JSON object, including a name repeated with a Unicode escape, leaves the selection unchanged. The same field name in two separate reports is valid. By default, a match reports whether extra fields were ignored. For the version 1 field set, select **Reject extra fields in the comparison and both reports** before choosing a file. This checks the comparison, the selected report and its predecessor. It accepts reordered fields and a matching pair at a new position. Changing the setting clears the result and cancels a pending file check without moving the selection. Use the offline command above for additional checks on the original JSON types, such as integer notation. This local check compares the hazard, municipality, selected report, immediate predecessor and mismatch result with the displayed archive. A matching pair can move to a new position. A revised or missing neighbor prevents selection. If the check fails, the console distinguishes a missing report, differences in the selected or preceding report, and a conflicting comparison result. It names the fields that differ without displaying values from the file. The check compares field values only and cannot prove the file’s origin. Changing the selection or the archive clears the result. A successful check opens the current archive’s comparison without a replay. The file never supplies event fields or leaves the browser.

When replaying a followed municipality, the console sends the selected report and its immediately preceding saved bulletin as `expectedIssue` and `expectedPrevious`. A first report sends `null` for the predecessor. The local server reads the archive again and compares each ID, issue time, status and both levels. An inserted, removed or revised predecessor returns HTTP 412 before the drill starts. Older callers can omit `expectedPrevious`. A refresh that changes only the predecessor keeps the selection for review and clears any pending or displayed replay. Changes outside the pair leave the replay intact. Only the selected report supplies the event data.

To replay a fixed period as reports arrive, append `2026-11-27 2026-11-28` to the dev command. Choose an issue time and select **Replay selected bulletin** to rehearse it. A refresh preserves the selection only when the same reader returns the same bulletin ID, issue time, status, level and previous level. If a read fails, the console clears replay details and hides the selector. The console treats a repeated ID, an issue time without a time zone, or times that repeat or go backwards as a failed read. It remembers the selected row in this tab until the next successful read. **Forget previous selection** discards that choice immediately, even during a refresh. It leaves the saved archive unchanged. An exact match restores the selection, even at a different position. A changed or missing record clears it. Recovery never replays a bulletin or displays the old preview. A single source file can cover multiple municipalities. When the dev server restarts or the reader changes, reload the console and choose the bulletin again. The console sends the reader ID with each replay. A missing or stale ID returns HTTP 409 before the drill starts. The ID is public and the drill secret is still required.

The local reader checks every status and level against the [municipal archive builder](scripts/build_jma_rain_drill.py) before browsing or replay. Unknown statuses, contradictory downgrade levels and a cancellation with an active level make the entire snapshot unavailable. A missing previous level stays unknown. The reader never infers it from a neighboring entry. The console applies the same timeline checks before showing any choices, including after a refresh. A contradictory entry anywhere in the list suspends replay. A later valid read can restore the exact previous selection without sending a drill.

For the local `jma-follow-municipality` scenario, send the selected row from `GET /api/drill?follow=municipal` as `expectedIssue` alongside `bulletinId`, `followId` and the drill secret. Older clients sending only the IDs must refresh and include the row. The server compares its ID, issue time, status, current level and previous level to the reader's current snapshot before building events. The server checks the entire timeline on every archive read. A blank or repeated ID, an invalid date, a missing time zone or issue times that fail to increase in chronological order returns HTTP 503 with no rows or drill writes. This also applies if a different row becomes ambiguous after selection. Browsing tabs can reuse a snapshot for five seconds. A replay always checks the local archive again, even when the browsing snapshot is still fresh or a browsing read is pending. Overlapping replays can share an in-progress verification. Each request must match its own selection. The verification result replaces the browsing snapshot, including when the archive is unavailable. A browsing request still pending when verification starts returns the newer result, including HTTP 503 on failure. If the local reader changes mid-read, the server returns HTTP 409 without bulletin data. The console clears the selection and stops refreshing until reload. This check reads only the local archive and does not poll JMA. The server uses only archived data for the drill. A missing or mismatched row for an existing ID returns HTTP 412. An ID that has disappeared returns HTTP 400. The console clears the choices after either error, an unavailable archive or a mismatched result. A new successful read and explicit reselection are required. A read already in progress cannot restore those choices.

Before displaying the result, the console checks the bulletin ID, municipality code, issue time, status and level against the selection. A mismatch hides the result and asks the operator to refresh. The response check happens after the request and cannot establish whether delivery occurred. An interrupted request, unreadable response, unexpected delivery or partial stage pair clears the selection and tells the operator to check the dev server log. Each stage covers one area. All previews must agree on the prefecture. Both languages must show the same action as the underlying guidance. Each preview must match its own provider and timing. The English and Japanese links must share a destination and identify the drill run, language, hazard and prefecture exactly once. It does not display transport or server error details for this replay. A rejected drill secret keeps the selection for correction. The console never retries the drill automatically. Issuances use the existing two-stage municipal preview. Cancellations display their original status with zero deliveries. Archive conflicts and read errors suspend the preview until the archive can be read again.
