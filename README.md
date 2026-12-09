# FOOTBALL TEAM

Arabic-first football match center built with HTML/CSS/JS, Express and Capacitor Android.

## Features in this build
- Responsive Arabic RTL football home screen.
- Match date picker and filters (live, scheduled, finished, favorites).
- API-Football server proxy for real fixtures; no fabricated match data.
- Capacitor Android build workflow.

## Real match data setup
1. Create an API-Football account and choose a plan with the required league/fixture coverage.
2. Set the provider key as the server environment variable `API_FOOTBALL_KEY` (never commit it).
3. Deploy the Node server and set the Android/web app API base URL in the `football-api-base` meta tag in `public/index.html` if the app is hosted separately.
4. Confirm coverage and rate limits in the provider dashboard.

The provider API subscription is separate from broadcast rights. This project does not include unauthorized TV streams. Watch links must be added only for services and territories where the rights holder permits them.

## Run
Node.js 20+: `npm install && npm start`. Open `http://localhost:3000`.

## Android
GitHub Actions builds a debug APK artifact on pushes to main affecting the web app or Android configuration.
