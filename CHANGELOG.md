# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.0] — 2026-11-27

First public release, published to npm as `webrtc-softphone` and `webrtc-softphone-vue`.

### Added

- `webrtc-softphone`: framework-free `createPhone()` with a library-agnostic interface — register, call, answer,
  hangup, hold, mute, DTMF, blind and attended transfer, device selection, speaker and microphone levels, call
  quality, single-tab ownership, activity reporting.
- JsSIP 3.13.9 engine: no retries on rejected passwords (fail2ban), self-signed WSS certificate and Local Network
  Access diagnostics, microphone failure reasons, `transport=wss` in Contact over WSS, custom headers both ways,
  ICE gathering cut-off, RFC 2833 or SIP INFO DTMF.
- In-browser simulator engine with the same events: ring yourself, outcomes, tone or echo audio, simulated faults,
  synthetic call quality.
- Ordered, retrying event queue for call activity.
- English and Russian message catalogs.
- `webrtc-softphone-vue`: `SoftphoneDock`, `SimulatorPanel`, `useSoftphone()` and building blocks.
- Demo app on the simulator, with a form for your own PBX.
- Asterisk recipe, troubleshooting guide, end-to-end tests against Asterisk 22 in Docker.
