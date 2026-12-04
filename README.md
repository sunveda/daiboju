# Daiboju 大丈夫

**When disaster hits Japan, know what to do. In your language.**

Daiboju sends two messages when an earthquake, tsunami, typhoon or flood hits:

1. **Within seconds:** a fixed, pre-translated "protect yourself now" alert.
2. **Once the official severity is known:** clear next steps written by **Gemini 4 Argon** in your language, with a link to the nearest designated evacuation site and a **Google Maps** walking route.

Sign up from the web without an account. We keep only where to send the alert (encrypted), your language and your prefecture. Your exact location never leaves your phone (it downloads public map data for its area to find shelters), and the AI never sees anything about you.

The name is how a two-year-old says *daijōbu*, "it's okay".

## Deploy (Google Cloud Run)

```bash
gcloud config set project <YOUR_PROJECT_ID>
git clone https://github.com/sunveda/daiboju && cd daiboju
./scripts/deploy-cloudrun.sh
```

One always-on service in Tokyo serves the pages, the API and the live earthquake listener. See **[DEPLOY.md](DEPLOY.md)**.

## Quick start

```bash
npm ci
npm test
npm run dev        # http://localhost:3000
```

- Sign up: http://localhost:3000/?drill=1
- Drill console: http://localhost:3000/demo (drill secret: `drill`)

## Browser alerts on iPhone and iPad

On iOS or iPadOS 16.4 or later, open the sign-up page in Safari and use Share to add Daiboju to your Home Screen. Enable **Open as Web App** if Safari offers it. Launch the icon, choose **Browser**, tap **Turn on alerts** and grant permission. Installing from the drill page creates a **Daiboju Drill** icon that reopens drill sign-up. [Apple’s installation guide](https://support.apple.com/guide/iphone/iphea86e5236/ios) · [WebKit’s push requirements](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)

GitHub Actions runs the Node suite and discovers Python script tests on pull requests and pushes to `main`. The job also starts the production container with external networking disabled and checks that `/health` reports the listener off. It loads the confirmation module served by the signup page and checks sample LINE receipts. The container and CI install the versions in `package-lock.json`.

## How it works

```
JMA data → P2P地震情報 → Daiboju on Cloud Run (listener + API in one service)
   → stage 1: template alert  → push · LINE · email · SMS · WhatsApp
   → stage 2: rules pick the action → Gemini 4 Argon writes it per language → link to /go
/go → nearest evacuation site computed on the phone → Google Maps walking route
```

Full spec, deployment steps and the remaining work: **[SPEC.md](SPEC.md)**. Rules for contributors and coding agents: **[AGENTS.md](AGENTS.md)**.

## Important

Daiboju is not an official warning service. Always follow instructions from your city, the police and the fire services. Alert texts need native-speaker and expert review before public launch.

Built by [SunVeda](https://sunveda.tech) for the Gemini 4 Argon Tokyo Meetup. Someone collapsed? Find an AED with [AEDoko](https://sunveda.tech/app/aedoko/).
