# webrtc-softphone

A browser softphone for Asterisk and other SIP-over-WebSocket PBXs: a framework-free engine on top of
[JsSIP](https://jssip.net/), an in-browser simulator for development without a PBX, an optional Vue 3 dock, and a
tested Asterisk recipe.

**[Live demo](https://itikhomi.github.io/webrtc-softphone/)** (simulator, no PBX) · [Русская версия](README.ru.md) · [Asterisk recipe](docs/asterisk.md) · [Troubleshooting](docs/troubleshooting.md)

[![CI](https://github.com/itikhomi/webrtc-softphone/actions/workflows/ci.yml/badge.svg)](https://github.com/itikhomi/webrtc-softphone/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/webrtc-softphone.svg)](https://www.npmjs.com/package/webrtc-softphone)
[![License: 0BSD](https://img.shields.io/badge/license-0BSD-blue.svg)](LICENSE)

![The dock during an echo-test call on the simulator: hold, mute, transfer, devices, levels and call quality](docs/images/demo.png)

## Why

JsSIP is a solid, maintained SIP stack, but it is low level: every project writes the same wrapper around it, and
the hard parts are not in SIP at all — they are in the browser and the network. This package is that wrapper:

- **No fail2ban bans**: a registration rejected with 401/403/407 is never retried — not automatically, not by a button,
  not after a reload.
- **Self-signed WSS certificate diagnosis**: "the WebSocket never connected" becomes a banner with the steps and a link
  to the PBX page where the certificate is accepted.
- **Chrome 147+ Local Network Access**: detects the denied "Local network" permission.
- **Microphone failures by cause**: no permission, no device, device busy; a headset unplugged mid-shift falls back to
  the default device instead of failing every call.
- **One tab owns the phone** (Web Locks + BroadcastChannel), with "move here" between tabs.
- **Speaker volume up to 200% and microphone sensitivity** through WebAudio, adjustable during a call, with a limiter.
- **Microphone and speaker switching during a call** (replaceTrack, setSinkId).
- **Call quality** from getStats — codec, loss, jitter, levels, ICE path — without numbers or IP addresses.
- **Blind and attended transfer**, hold, mute, DTMF (RFC 2833 or SIP INFO).
- **Custom SIP headers** both ways: headers from the dialplan (a call key for your CRM) and headers to the PBX.
- **Simulator engine**: the same interface and events with no PBX — ring yourself, choose outcomes, echo test,
  simulate faults. Great for demos, UI work and tests.
- **Library-agnostic interface**: the UI never touches JsSIP; replacing the SIP library means replacing one file.
- English and Russian messages, more via a catalog.

## Packages

| Package | What |
|---|---|
| [`webrtc-softphone`](packages/core) | The engine: `createPhone()`, JsSIP and simulator engines, audio, tab lock, preferences, event queue. No framework. Depends on `jssip@3.13.9` (pinned). |
| [`webrtc-softphone-vue`](packages/vue) | Optional Vue 3 components: `SoftphoneDock`, `SimulatorPanel`, `useSoftphone()`. |
| [`demo`](demo) | Vite app on the simulator, with a form to connect to your own PBX. |

```sh
npm install webrtc-softphone          # the engine
npm install webrtc-softphone-vue      # optional Vue 3 dock (needs vue 3.4+)
```

## Quick start

```sh
git clone https://github.com/itikhomi/webrtc-softphone.git
cd webrtc-softphone
npm install
npm run dev            # demo on http://localhost:5173 — simulator, no PBX needed
npm test               # unit tests
```

In the demo: turn the softphone on in the dock (bottom right), press **Ring me**, answer (or Alt+A); dial `*43` for an
echo test with your microphone; break things on purpose with **Simulate a problem**.

### Framework-free

```js
import { createPhone } from 'webrtc-softphone'

const phone = createPhone({
  // An object, or a function returning one (fetch it from your backend when the user turns the phone on)
  config: async () => ({
    mode: 'sip',                                  // or 'sim' for the simulator
    wsUri: 'wss://pbx.example.com:8089/ws',
    sipUri: 'sip:1001@pbx.example.com',
    authUser: '1001',
    password: await getSipPassword(),
    iceServers: [],                               // LAN: no STUN needed
    incomingHeaders: ['X-Call-Key'],              // copied into call.headers
  }),
  locale: 'en',
})

phone.subscribe((state) => {                      // status, incoming, current, error, canDial, …
  callButton.disabled = !state.canDial
  render(state)
})
phone.on('incoming', (call) => showCallerCard(call.peer, call.headers['X-Call-Key']))

onButton.onclick = () => phone.register()         // from a click: microphone permission, single tab, REGISTER
callButton.onclick = () =>
  phone.call('+15550100', { headers: { 'X-Correlation-Id': 'C-42' }, data: { correlationId: 42 } })
```

### Vue 3

```vue
<script setup>
import { createPhone } from 'webrtc-softphone'
import { SoftphoneDock } from 'webrtc-softphone-vue'
import 'webrtc-softphone-vue/style.css'

const phone = createPhone({ config: loadConfig, locale: 'en' })
</script>

<template>
  <RouterView />
  <!-- outside the router view: navigation must not re-create the dock (the call lives in the page) -->
  <SoftphoneDock :phone="phone" />
</template>
```

## API

### `createPhone(options)`

| Option | Default | |
|---|---|---|
| `config` | — | Object or (async) function returning the [config](#config). `null` or `enabled: false` → `status: 'off'` with `error.reason: 'disabled'`. |
| `locale` | `'en'` | `'en'`, `'ru'`; `messages` — partial catalog merged on top. |
| `preferences` | `createPreferences()` | Devices are saved in `localStorage`; levels are saved per person once you call `preferences.useProfile(userId)` (in memory only before that). |
| `singleTab` | `true` | Web Locks + BroadcastChannel; `lockName` to separate several apps on one origin. |
| `requestMicrophone` | `true` | Ask for the microphone inside the `register()` gesture (sip mode): ICE then uses real addresses and the ring tone may play. |
| `alerting` | `true` | Ring tone (Web Audio) and a system notification without the number; `false` or your own object. |
| `persistActive` | `true` | Remember in `sessionStorage` that the phone was on; `phone.wasActive()` after a reload. |
| `guardUnload` | `true` | "Leave page?" during a call; hang up on `pagehide`. |
| `autoAnswer` | — | `(call) => boolean`, e.g. by a header from your dialplan. |
| `normalizeNumber` | `dialTarget` | `(raw) => string \| null`: what can be dialed (default: E.164, digits with `*`/`#`, SIP URIs). |
| `isTransferTarget` | — | `(number) => boolean` for internal numbers longer than 6 digits. |
| `onActivity` | — | `(kind, fields)` — call log hook: `register`, `unregister`, `invite`, `answer`, `dial`, `hangup`, `fail`, `hold`, `unhold`. Pair it with `createEventQueue()` for reliable delivery to your backend. |
| `engines` | `{ sip, sim }` | Your own engine factories (see `engine.jssip.js` for the interface). |

### Config

| Field | |
|---|---|
| `mode` | `'sip'` (JsSIP) or `'sim'` (simulator). |
| `wsUri`, `sipUri`, `authUser`, `password`, `displayName` | Registration. The password stays in the engine's closure. |
| `registerExpires` | Seconds, default 300. |
| `iceServers` | Default `[]`. ICE gathering is cut after 1 s. |
| `incomingHeaders` | INVITE headers to copy into `call.headers`. |
| `extraHeaders` | Headers for every outgoing INVITE: `['X-Agent: 1001']` or `{ 'X-Agent': '1001' }`. |
| `dtmfTransport` | `'rfc2833'` (default) or `'info'`. |
| `userAgent`, `sessionTimers` | Defaults `'webrtc-softphone'`, `false`. |
| `sim` | Simulator settings: `registerMs`, `ringMs`, `incomingRingMs`, `transferMs`, `reconnectMs`, `outcome`, `remoteAudio` (`'tone' \| 'echo' \| 'none'`), `echoNumber` (`'*43'`). |

### Methods

| | |
|---|---|
| `register()` / `unregister({ keepActive, silent })` | Turn on (call from a click) / off. |
| `call(target, { headers, data })` | Number, extension or SIP URI → the `Call`. |
| `answer()`, `hangup()` | `hangup()` declines a ringing call (486 Busy Here) and, during a consultation, ends the consultation leg. |
| `hold()`, `unhold()`, `mute()`, `unmute()` | |
| `sendDtmf(tone)` | `0-9 * # A-D`. |
| `blindTransfer(extension)` | REFER; done when the PBX reports the target ringing or answering. |
| `attendedTransfer(extension)` → `completeTransfer()` / `cancelTransfer()` | Hold and consult, then REFER with Replaces — or back to the caller. |
| `setInputDevice(id)`, `setOutputDevice(id)` | Saved and applied during a call. |
| `setLevels({ speaker, mic })` | Percent: speaker 0–200, microphone 25–200. |
| `getStats()` | Quality snapshot of the active call or `null`. |
| `checkMicrophone()` | Re-check after a microphone error. |
| `takeover()` | Ask the tab that owns the phone to hand it over. |
| `getState()`, `subscribe(fn)`, `on(event, fn)` | State and events (each returns an unsubscribe function where applicable). |
| `setLocale(locale, overrides)`, `messages` | |
| `simulator` | In sim mode: `ring({ from, name, headers })`, `hangup()`, `configure(patch)`, `fail('network' \| 'cert' \| 'lna' \| 'auth' \| 'mic')`, `recover()`, `tones`. |
| `destroy()` | Turn off and remove all listeners. |

### State and events

`getState()` → `{ status, mode, error, incoming, current, consultation, otherTabInCall, inCall, canDial }`

- `status`: `off`, `starting`, `registering`, `ready`, `ringing`, `talking`, `held`, `error`, `otherTab`
  (an outgoing call before the answer is `talking` with `current.answeredAt === null`).
- `error`: `{ code, reason?, message, link? }` — codes `mic`, `network`, `auth`, `lna`, `pbx`, `off`; reasons
  `cert`, `config`, `disabled`, `micMissing`, `micBusy`, `newVersion`. An error can coexist with a working call (a
  WebSocket drop mid-call: JsSIP keeps the call and reconnects).

Events: `incoming(call)`, `answered(call)`, `ended(call)` with `reason` (`hangup`, `remote`, `canceled`, `declined`,
`transferred`), `failed(call)` with `outcome` (`busy`, `noAnswer`, `rejected`, `canceled`, `error`) and `cause`,
`status({ status, previous })`, `change(state)`, `takeoverRefused()`, `locale(messages)`.

A `Call` is frozen: `{ id, direction, peer, peerName, headers, sipCallId, startedAt, answeredAt, held, muted,
consultation, data }`.

Commands reject with a `PhoneError` (`code`, localized `message`): `state`, `busy`, `number`, `header`, `transfer`,
`dtmf`, `connecting`, `ended`, `failed`, `dial`, `mic`, `pbx`, `off`.

### Reliable activity log

```js
import { createEventQueue } from 'webrtc-softphone'

const queue = createEventQueue({
  send: (body) => api.post('/calls/events', body), // reject with { status } on HTTP errors
})
const phone = createPhone({ config, onActivity: queue.report })
```

Events go one by one, in order, each with its own `id`; temporary failures are retried with backoff, permanent ones
(400, 403, 404, 405, 410, 413, 415, 422) are dropped. Deduplicate by `id` on the server. Call `queue.clear({ close:
true })` on sign-out before `phone.unregister({ silent: true })`.

## Asterisk

The short version (details and reasons in [docs/asterisk.md](docs/asterisk.md)):

- WSS on the built-in HTTP server (`http.conf`, port 8089, `/ws`) with a certificate the browsers **trust**.
- PJSIP endpoint per person: `webrtc=yes`, `dtls_auto_generate_cert=yes`, `allow=ulaw,alaw`, `dtmf_mode=rfc4733`,
  `rtp_timeout=30`; AOR `max_contacts=1`, `remove_existing=yes`; a dialplan context of its own.
- Headers to the browser from a pre-dial handler: `Dial(PJSIP/1001,30,b(predial^s^1))` with
  `Set(PJSIP_HEADER(add,X-Call-Key)=…)`.
- fail2ban on the security log — the softphone never retries a rejected password.

A tested configuration and a Dockerfile are in [`e2e/asterisk`](e2e/asterisk).

## Testing

```sh
npm test                 # unit tests (vitest): engines, audio, tab lock, preferences, Vue components
npm run lint
npx playwright install chromium
npm run e2e              # the demo on the simulator in a real browser

# Against a real Asterisk 22 in Docker (built from source the first time, ~10 min)
docker compose -f e2e/asterisk/docker-compose.yml up -d --build --wait
E2E_ASTERISK=1 npm run e2e   # echo test, calls between browsers, blind and attended transfer, wrong password
```

## Browser support

Developed and tested on Chromium-based browsers (Chrome, Edge). Firefox and Safari are not tested yet — reports and
fixes are welcome.

## Security

The SIP password of a WebRTC endpoint is necessarily present in the browser. Use one endpoint per person, strong
unique passwords, a restricted dialplan context, ACLs and fail2ban. See [SECURITY.md](SECURITY.md).

## License

[0BSD](LICENSE) — use, copy, modify and distribute for any purpose, no conditions. JsSIP and its dependencies
are MIT-licensed.
