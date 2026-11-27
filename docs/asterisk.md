# Asterisk recipe: PJSIP WebRTC for a browser softphone

This is the PBX side of webrtc-softphone: a working configuration for Asterisk with `chan_pjsip`, the reasons behind
each setting, and the places where things usually break. A complete, tested configuration lives in
[`e2e/asterisk/config`](../e2e/asterisk/config) — the end-to-end tests register three browsers against it, call between
them, transfer calls and check that RTP flows.

Tested with Asterisk 22.11 (LTS). WebRTC needs Asterisk 15.5+ with `chan_pjsip`; prefer a supported LTS release
(see the [Asterisk versions page](https://docs.asterisk.org/About-the-Project/Asterisk-Versions/)).

## 1. Modules

`chan_pjsip`, `res_pjsip_transport_websocket`, `res_http_websocket`, `res_crypto`, `res_srtp` (DTLS-SRTP),
`res_pjsip_refer` (transfers), `app_echo` (echo test). Check with:

```
asterisk -rx "module show like websocket"
asterisk -rx "http show status"        # HTTPS on 8089, URI /ws enabled
```

## 2. WebSocket server and certificate (`http.conf`)

```ini
[general]
enabled = yes
bindaddr = 127.0.0.1        ; plain WS only for local tests
bindport = 8088
tlsenable = yes
tlsbindaddr = 0.0.0.0:8089  ; WSS for browsers
tlscertfile = /etc/asterisk/keys/pbx.crt
tlsprivatekey = /etc/asterisk/keys/pbx.key
```

A page served over `https://` may only open `wss://`. **The certificate must be trusted by the browser without
questions.** A WebSocket has no "proceed anyway" screen: with a self-signed or wrong-name certificate the connection
just fails (close code 1006, no details). The softphone detects "WSS never connected" and shows the steps to accept the
certificate on `https://<pbx>:<port>/httpstatus` — fine for a lab, not for production. Options that work:

- **Public certificate on an internal name** — ACME DNS-01 (acme.sh, certbot, lego) for `pbx.int.example.com`;
  the public zone only needs the `_acme-challenge` TXT record (it can be delegated with a CNAME to a zone with an
  API), the A record pointing to the private IP lives only in the internal DNS (split horizon). Automate renewal:
  certificate lifetimes are getting shorter, and an expired certificate takes every softphone offline at once.
  A deploy hook copies the files to `/etc/asterisk/keys` and runs `asterisk -rx "module reload http"`.
- **Your own CA** distributed to the PCs (group policy, MDM).
- Do not use an IP address in the URL: public CAs do not issue certificates for private IPs.

The DTLS certificate for media can be self-signed (`dtls_auto_generate_cert=yes`): the browser checks it by the
fingerprint in the SDP, not by the chain of trust.

## 3. Transports and endpoints (`pjsip.conf`)

```ini
[transport-wss]
type = transport
protocol = wss
bind = 0.0.0.0          ; the HTTP server (http.conf) actually serves WS/WSS

[webrtc-endpoint](!)
type = endpoint
context = webrtc-agents ; a context of its own — see section 5
webrtc = yes            ; AVPF, DTLS-SRTP, ICE, rtcp-mux
dtls_auto_generate_cert = yes
disallow = all
allow = ulaw,alaw       ; the trunk's codec: no transcoding, no Opus DTX artifacts in recordings
dtmf_mode = rfc4733     ; the softphone sends RFC 2833/4733 by default
direct_media = no
allow_transfer = yes
rtp_timeout = 30        ; closes the channel if the tab is closed mid-call
rtp_timeout_hold = 300
from_domain = pbx.int.example.com   ; see "From host" in troubleshooting

[webrtc-aor](!)
type = aor
max_contacts = 1        ; one registration per extension...
remove_existing = yes   ; ...a new one replaces the old one
remove_unavailable = yes
qualify_frequency = 30

[1001](webrtc-endpoint)
auth = 1001
aors = 1001
callerid = "Agent 1001" <1001>
[1001]
type = auth
auth_type = userpass
username = 1001
password = <a random password, 20+ characters>
[1001](webrtc-aor)
```

- **One endpoint per person, WebRTC only.** A WebRTC endpoint and a desk phone cannot share an endpoint (different
  media settings; the desk phone gets 488). Give the desk phone its own endpoint and ring both from the dialplan if
  needed.
- `max_contacts=1` + `remove_existing=yes` together with the softphone's single-tab lock prevent two tabs from
  kicking each other out.
- `Dial(PJSIP/1001)`, queue members `PJSIP/1001` and Originate call only the first contact; use
  `${PJSIP_DIAL_CONTACTS(1001)}` if an endpoint can have several.

## 4. RTP (`rtp.conf`)

```ini
[general]
rtpstart = 10000
rtpend = 20000
icesupport = yes
strictrtp = yes
```

No STUN or TURN is needed when the browsers and the PBX are on the same LAN (`iceServers: []` in the softphone
config). Open TCP 8089 and the RTP range from the users' subnet only.

## 5. Dialplan

### A context of its own

The SIP password of a WebRTC endpoint ends up in the browser (see [SECURITY.md](../SECURITY.md)). Give WebRTC
endpoints a context that allows only what users need, not your full outbound context:

```ini
[webrtc-agents]
exten => *43,1,Answer()
 same => n,Echo()                                   ; echo test
exten => _1XXX,1,Goto(internal,${EXTEN},1)          ; extensions
exten => _+1NXXNXXXXXX,1,Goto(outbound,${EXTEN},1)  ; your allowed destinations, exact lengths only
; Everything else: refuse and log a cleaned-up, truncated copy of what was dialed
exten => _X.,1,Goto(webrtc-deny,s,1)
exten => _+.,1,Goto(webrtc-deny,s,1)
exten => _*.,1,Goto(webrtc-deny,s,1)
exten => _#.,1,Goto(webrtc-deny,s,1)

[webrtc-deny]
exten => s,1,Log(WARNING,webrtc: denied ${FILTER(0-9*#+,${CALLERID(dnid):0:32})} from ${CHANNEL(endpoint)})
 same => n,Hangup(21)
```

Use exact-length patterns: the Request-URI comes from the client, PJSIP decodes `%`-escapes into `EXTEN`, and
characters like `&`, `,` or `/` must never reach `Dial()`.

### Headers to the browser: pre-dial handler

Headers on the INVITE to the browser are added on the **callee's** channel before the call goes out — a pre-dial
handler (`b()` option of `Dial` and `Queue`). The softphone copies the headers listed in `config.incomingHeaders` into
`call.headers`:

```ini
[internal]
exten => _1XXX,1,ExecIf($["${CALL_KEY}" = ""]?Set(__CALL_KEY=${UNIQUEID}))   ; stable key, inherited (__)
 same => n,Dial(PJSIP/${EXTEN},30,b(webrtc-predial^s^1))

[webrtc-predial]
exten => s,1,Set(PJSIP_HEADER(add,X-Call-Key)=${CALL_KEY})
 same => n,Return()
```

For a queue use the `b()` option: `Queue(support,b(webrtc-predial^s^1))` runs the handler on each member channel
before it is called (the separate `gosub` argument of `Queue` runs after the member answers — too late for INVITE
headers). With `Local/…` members, put `Dial(…,b(…))` inside the `Local` context instead. FreePBX: set
`HASH(__SIPHEADERS,X-Call-Key)` — its `func-apply-sipheaders` pre-dial handler adds them. Prefer your own stable key
over `linkedid`: `linkedid` can change on bridges and transfers.

### Headers from the browser

`phone.call('1002', { headers: { 'X-Session': 'abc123' } })` sends the header with the INVITE. Read it with
`PJSIP_HEADER(read,…)` and **filter it** before it goes anywhere near a file name or a command line:

```ini
same => n,Set(__SESSION=${FILTER(0-9A-Za-z,${PJSIP_HEADER(read,X-Session)})})
```

### Auto-answer

There is no auto-answer in SIP libraries — it is application logic: `createPhone({ autoAnswer: (call) =>
call.headers['X-Auto-Answer'] === 'yes' })` with the header added in the pre-dial handler (and listed in
`incomingHeaders`). Prefer your own header over `Call-Info: answer-after=0` / `Alert-Info`: desk phones auto-answer
those too if the call forks to several devices.

## 6. Transfers

- **Blind** (`phone.blindTransfer('1003')`): REFER to `sip:1003@<domain>`; Asterisk looks the target up in the
  endpoint's context (or `TRANSFER_CONTEXT`). With `refer_blind_progress=yes` (the default) Asterisk reports the
  progress in NOTIFYs and sends 200 only when the target answers; the softphone treats "target is ringing" (180/183)
  as done and hangs up its leg.
- **Attended** (`attendedTransfer` → `completeTransfer`): REFER with `Replaces`; Asterisk bridges the caller with the
  consultation party and hangs up both legs of the transferring user.
- To restrict transfers to internal numbers, set `TRANSFER_CONTEXT` to a context with only those.

## 7. fail2ban

Password guessing against SIP is common, and fail2ban bans the source address after a few failures. **The softphone
never retries a registration rejected with 401/403/407** — not by itself, not with a button, not after a reload — so a
user is banned only by someone else's attempts from their PC, or by turning the softphone off and on many times with a
wrong password.

```ini
; logger.conf
[logfiles]
security => security

; /etc/fail2ban/jail.d/asterisk.local
[asterisk]
enabled  = true
filter   = asterisk
logpath  = /var/log/asterisk/security
port     = 5060,5061,8088,8089,10000:20000
protocol = all
maxretry = 5
findtime = 600
bantime  = 3600
ignoreip = 127.0.0.1/8 <PBX_IP> <ADMIN_IPS>
```

If all PCs reach the PBX through one NAT address, a ban takes everyone offline: raise `maxretry`, shorten `bantime`, or
whitelist that address together with an ACL on the endpoints.

## 8. Browsers

Chromium (Chrome, Edge) is the tested target. Policies that make life easier on managed PCs:

| Policy | Why |
|---|---|
| `LocalNetworkAccessAllowedForUrls`, `LocalNetworkAllowedForUrls` = your app's origin | Chrome/Edge 147+ ask for "Local network" permission before a public page opens a WebSocket to a LAN address |
| `AudioCaptureAllowedUrls` | microphone without a prompt |
| `AutoplayAllowlist` | ring tone without a prior click after a browser restart |
| `TabDiscardingExceptions` (Chrome), `SleepingTabsBlockedForUrls` (Edge) | a sleeping tab loses its registration |

The patterns match the origin of **your web app**, not the PBX address.

## 9. FreePBX notes

- Create the WebRTC device as an extension with its own context (`extensions_custom.conf`); do not leave it in
  `from-internal`, which opens every outbound route.
- Check the generated endpoint with `pjsip show endpoint <ext>`: webrtc settings (AVPF, ICE, rtcp-mux, DTLS-SRTP)
  must be there. There have been reports of the "Enable WebRTC defaults" switch generating `bundle=yes` instead of
  `webrtc=yes` ([FreePBX/core#182](https://github.com/FreePBX/core/issues/182)); edit only `*_custom.conf` files.

## Checklist

- [ ] `http show status`: HTTPS on 8089, `/ws` enabled; the certificate is trusted on the users' PCs.
- [ ] `pjsip show endpoint <ext>`: `webrtc`, `dtls_auto_generate_cert`, `dtmf_mode=rfc4733`, own context.
- [ ] `pjsip show contacts` after the softphone registers: one contact `…;transport=ws` or `wss`.
- [ ] `*43` from the softphone: you hear yourself.
- [ ] Denied numbers (digits, `+`, `*`, `#`) end with the `webrtc: denied` log line; other strings get 404.
- [ ] fail2ban sees failures of this endpoint (`fail2ban-regex /var/log/asterisk/security /etc/fail2ban/filter.d/asterisk.conf`).
