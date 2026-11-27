# Security

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button on the Security tab of this
repository (private vulnerability reporting). Do not open a public issue for security problems. Include the affected
version or commit, steps to reproduce and the impact you see. You should get a first answer within a week.

## What to know when deploying a browser softphone

- **The SIP password is in the browser.** It is in the page's memory (and in the response your backend sends with the
  config), so anyone with access to the user's browser can extract it and register another SIP client. The softphone
  keeps it only in the engine's closure — not in the state, logs or storage — but that does not make it secret.
  Mitigate on the PBX:
  - one WebRTC endpoint per person, a random password of 20+ characters, rotated when someone leaves;
  - a dialplan context of its own that allows only the destinations users need, with exact-length patterns and a
    logged deny rule (see [docs/asterisk.md](docs/asterisk.md#5-dialplan));
  - at most one concurrent outbound call per endpoint (`GROUP_COUNT`);
  - ACLs restricting the endpoints to the users' subnet; WSS and RTP ports reachable only from there;
  - fail2ban on the Asterisk security log.
- **Headers from the browser are user input.** Filter them (`FILTER()`) before they reach file names, `System()`,
  `SHELL()`, AGI or MixMonitor post-commands.
- **Serve your app over HTTPS** with a restrictive Content Security Policy: allow `connect-src` only to your PBX's
  WSS URL. Consider `Permissions-Policy: microphone=(self)`.
- **Personal data.** Call quality snapshots contain no numbers or IP addresses. Incoming call notifications do not show
  the number (OS notification history keeps them). What you send through `onActivity` is up to you.
