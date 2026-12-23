# Deploying Daiboju to Google Cloud Run

Daiboju runs as **one Cloud Run service** that serves the pages, the API and the live earthquake listener. It runs in Tokyo (`asia-northeast1`) and is paid for with the event's Google Cloud credits.

## 1. Account and project (event guide)

1. Claim the event credits with a personal Gmail account, and check them under **Billing → Credits**.
2. **IAM & Admin → Create a Project**, note the **Project ID**, and link the credit billing account.
3. Open **Cloud Shell** and run:
   ```bash
   gcloud config set project <YOUR_PROJECT_ID>
   ```
   If you get an auth error: `gcloud auth login` (and `gcloud auth application-default login`).

## 2. Get a Gemini API key

Google AI Studio → **Get API key** → create it in the same project. Gemini 4 Argon is not on the free tier, so the project needs billing (the credits).

## 3. Deploy

```bash
git clone https://github.com/sunveda/daiboju && cd daiboju
./scripts/deploy-cloudrun.sh
```

The script:
- enables Cloud Run, Cloud Build, Artifact Registry and Secret Manager;
- creates the secrets once (data key, drill secret, ingest secret) and asks for your Gemini key;
- builds the container from `Dockerfile` and deploys **one always-on instance** (`--min-instances 1 --max-instances 1 --no-cpu-throttling`), so the earthquake WebSocket stays connected;
- sets `BASE_URL`, `PUBLIC_URL` and `LISTENER=1`, and prints the service URL.

Messages are **simulated** by default (`CHANNELS_DRY_RUN=1`): the drill console shows exactly what each language would receive, without sending anything.

Sign-up is **closed** by default (`SIGNUP_OPEN=0`): `/api/subscribe` accepts only drill opt-ins, so contacts are not collected before the privacy policy covers them. Open it once with `SIGNUP_OPEN=1 ./scripts/deploy-cloudrun.sh`; later runs keep the deployed value (and `CHANNELS_DRY_RUN`) unless you set it again.

## 4. Check it

```bash
URL=$(gcloud run services describe daiboju --region asia-northeast1 --format='value(status.url)')
curl $URL/health          # {"ok":true,"listener":{"connected":true,...}}
gcloud secrets versions access latest --secret=daiboju-drill-secret   # for /demo
```

Then open `$URL/?drill=1` on your phone, sign up, open `$URL/demo` on the laptop and run a drill.

### Listener status

The service returns HTTP 200 at `/health` while the process is running. When the listener is disabled, `listener` is `"off"`. Otherwise inspect these fields under `listener`. The standalone worker returns the same fields at the top level.

- `connected` describes the WebSocket. A quiet feed can still be connected.
- `lastMessageAt` is the time of the last socket frame in Unix milliseconds, or zero before the first frame.
- `historyReady` means this process has established an initial history baseline. It can be false even while live messages arrive. A true value does not guarantee complete coverage or a recent poll.
- `disconnectedForMs` starts at process startup or socket closure and continues across failed reconnects. A successful connection resets it to zero. Restarting the process resets the clock.
- `disconnectedOverTwoMinutes` becomes true after more than 120,000 milliseconds offline, even if history polling succeeds. A monitor should also check for a disabled listener or an unreachable service separately.

These fields provide a monitoring signal only. They do not send notifications or confirm alert delivery.

## 5. Connect real delivery (optional)

Add keys, then redeploy with `CHANNELS_DRY_RUN=0 ./scripts/deploy-cloudrun.sh`:

| Channel | What to add |
|---|---|
| Web push | `npm run keys` → `gcloud run services update daiboju --region asia-northeast1 --update-env-vars VAPID_PUBLIC_KEY=…,VAPID_SUBJECT=mailto:you@example.com` and a `VAPID_PRIVATE_KEY` secret |
| Email | `RESEND_API_KEY` secret, `EMAIL_FROM` env |
| LINE | `LINE_CHANNEL_SECRET`, `LINE_CHANNEL_ACCESS_TOKEN` secrets, `LINE_ADD_URL` env; webhook `$URL/api/line-webhook` |
| SMS / WhatsApp | `TWILIO_ACCOUNT_SID`, `TWILIO_AUTH_TOKEN` secrets, `TWILIO_SMS_FROM` / `TWILIO_WHATSAPP_FROM` env |

Add a secret with `printf '%s' "<value>" | gcloud secrets create <name> --data-file=-` and attach it with `gcloud run services update daiboju --region asia-northeast1 --update-secrets ENV_NAME=<name>:latest`.

## 6. Use it from sunveda.tech

The same pages are hosted at `https://sunveda.tech/app/daiboju/`. Point them at this service in the site repo's `app/daiboju/config.js`:

```js
window.DAIBOJU_API = '<URL from step 4>';
```

and set `PUBLIC_URL=https://sunveda.tech/app/daiboju` on the service, so message links open the site. CORS already allows `https://sunveda.tech` (`ALLOWED_ORIGINS`).

## Storage

With no Upstash variables set, subscribers are kept **in memory** in the single instance. That is fine for the demo, and it means nothing persists: a redeploy forgets everyone. For real use, add Upstash Redis (`UPSTASH_REDIS_REST_URL` env + `UPSTASH_REDIS_REST_TOKEN` secret). A Firestore store is a natural next step on Google Cloud (implement the small interface in `api/_lib/store.js`).

## Contact data key

The server checks `DATA_KEY` before listening. The Cloud Run script uses the existing `daiboju-data-key` secret or creates one for a new installation. If startup fails, check that the correct secret version is mounted and contains a base64-encoded 32-byte key. Preserve the original key for existing records. Changing it requires a data migration.

Only `npm run dev` with dry-run channels and in-memory storage can generate a temporary key. It lasts for that process. Set `DATA_KEY` explicitly for persistent storage, listener mode or live delivery.

## Alert stage metrics

Filter application logs for JSON records whose `metric` is `alert_stage`. The server emits one when a stage completes or throws an error, for both authenticated ingest and the drill console. Match stages using `eventKey` when they have the same source event ID. It is the SHA-256 of that ID. Early warnings and later bulletins with different IDs have different keys.

- `drill`, `hazard`, `stage` and `areas` identify the exercise or live stage and the number of areas processed after filtering and deduplication.
- `durationMs` measures elapsed pipeline time for this stage, including storage, guidance and channel work. It excludes time before the server began processing the event.
- `outcome` is `completed` on success, including deduplication. An `interrupted` stage has `areas: null` and reports only the delivery and guidance results recorded before the error. Some deliveries can already have taken place. Historical records omit `outcome` and `durationMs` and were emitted only on completion.
- `deliveries` counts channel sends accepted by a provider, simulated sends, expired destinations (`gone`) and errors. Provider acceptance does not confirm that a person received the alert.
- `argon` counts successful and failed model attempts and language/prefecture pairs served directly by a fixed template. A failed attempt includes time spent waiting before fallback. `totalMs` is the sum of attempt durations, including parallel attempts. `maxMs` is the longest single attempt and is null when none ran.

Metrics are best effort. A failed log write does not stop the next stage. Provider error text is excluded from the stage record, cached guidance and drill previews. A failed model request uses fixed guidance with the code `guidance_unavailable`.

An area with zero subscribers can produce zero sends. A repeated, deduplicated stage can also log zero areas. A message discarded before the pipeline produces no stage record.

## Monitor the listener connection

Run `npm run monitor` on an always-on host independent of the listener. Set `MONITOR_HEALTH_URL` to the Cloud Run or standalone listener health URL. Leave `MONITOR_WEBHOOK_URL` unset for local structured logs, or set it via secret configuration to the team's HTTPS receiver. One running monitor per listener avoids duplicate observations.

The monitor checks every ten seconds after each completed poll. It opens an incident once observations have failed to confirm a connection for more than two minutes. The notice reports whether the latest probe found a disconnected socket, a disabled listener or an unavailable health endpoint. A quiet but connected socket stays healthy. If the listener already reports more than two minutes of continuous downtime, the first probe opens an incident immediately. Each valid duration replaces the previous estimate. A shorter duration can mean the socket reconnected between probes. Older responses and inconsistent timing fields continue timing locally from the last estimate or the first failed probe. The next connected observation closes the incident even when history is still loading.

The receiver gets a JSON POST containing `text`, `incident`, `event` and `state`. A 2xx acknowledges delivery. Failed or ambiguous deliveries stay in order and retry with the same `Idempotency-Key` (incident ID plus event name). Deduplicate on that key if a response is lost. Pending notices and incident IDs live in monitor memory. After a restart, the same ongoing outage may produce a new incident ID. No team receiver or monitor host has been provisioned by this change.
