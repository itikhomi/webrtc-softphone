# Contributing

Thanks for helping! Bug reports, PBX recipes (FreePBX, FreeSWITCH, Kamailio), browser findings and fixes are all
welcome.

## Setup

```sh
npm install
npm run dev     # demo on the simulator
npm test        # unit tests
npm run lint
npm run build
```

Node.js 22.13+ or 24 (`.nvmrc`).

## Guidelines

- **Keep the core framework-free and library-agnostic.** UI code talks to `createPhone()`; only `engine.jssip.js`
  imports JsSIP. A new engine implements the same interface (see the header of `engine.jssip.js` and `phone.js`).
- **Every behavior change comes with a test.** Engines are tested against the fakes in `packages/core/test/fakes.js`;
  the simulator engine must keep emitting the same events and activity reports as the JsSIP engine.
- **Messages go into both catalogs** (`i18n/en.js` and `i18n/ru.js`); `i18n.test.js` checks that the keys match.
- **Comments explain why**, especially for browser and PBX quirks — they are the most valuable part of this code.
- **Test data**: phone numbers from the 555-01xx range, IP addresses from 127.0.0.1 or RFC 5737
  (192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24), domains under `example.com`, no real names.
- **JsSIP is pinned** (`3.13.9`). Upgrade it in a separate pull request after running the Asterisk end-to-end tests
  (hold, transfers, DTMF regressions have happened in JsSIP minor releases).

## End-to-end tests

```sh
npx playwright install chromium
npm run e2e                                                          # demo on the simulator
docker compose -f e2e/asterisk/docker-compose.yml up -d --build --wait
E2E_ASTERISK=1 npm run e2e                                           # against Asterisk 22
```

`PW_CHANNEL=chrome` or `PW_CHANNEL=msedge` uses an installed browser instead of the bundled Chromium.

## Pull requests

Small, focused pull requests with a clear description of the problem are easiest to review. Update `CHANGELOG.md`
under "Unreleased".
