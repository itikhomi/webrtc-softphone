# Troubleshooting

Each problem the softphone can detect has its own error state (`state.error.code` / `reason`) and a banner in the Vue
dock. The simulator can show all of them without a PBX (`phone.simulator.fail('cert')` and so on).

| Symptom | Error | Cause and fix |
|---|---|---|
| "The softphone cannot reach the PBX" right after turning on, with a link | `network` / `cert` | The WSS connection never opened. Usually the PBX certificate is self-signed or issued for another name, and this browser has not accepted it. Open the link (`https://<pbx>:<port>/httpstatus`), accept the certificate, come back. For production use a trusted certificate — [asterisk.md §2](asterisk.md#2-websocket-server-and-certificate-httpconf). Also check the URI, the port and that the PBX is reachable at all. |
| "The browser blocked access to the local network" | `lna` | Chrome/Edge 147+ ask for the "Local network" permission when a page from the internet opens a WebSocket to a LAN address; the user clicked Block, or a policy suppresses the prompt. Site settings → Local network → Allow, or the `LocalNetworkAccessAllowedForUrls` / `LocalNetworkAllowedForUrls` policies with your app's origin. |
| "No access to the microphone" | `mic` | Permission denied, or the page is not a secure context (`http://` other than `localhost`). Site settings → Microphone → Allow. |
| "No microphone found" | `mic` / `micMissing` | No input device, or the selected one is unplugged. Selected devices are applied as `ideal`, so an unplugged headset falls back to the default device. |
| "The microphone is busy" | `mic` / `micBusy` | Another application holds the device exclusively (often a desktop softphone). |
| "The PBX rejected the softphone password" | `auth` | 401/403/407 on REGISTER. The softphone does **not** retry and forgets that it was on, so a reload does not retry either: repeated wrong passwords get the PC banned by fail2ban. Fix the password, then turn the softphone off and on. |
| "Softphone is open in another tab" | status `otherTab` | One tab owns the softphone (Web Locks). Close the other tab or press "Move here" (refused while that tab has a call). |
| "A new version is available" | `pbx` / `newVersion` | The JsSIP chunk failed to load: the app was redeployed while the tab was open. Reload — there is no call yet. |
| Registered, but incoming calls never ring and the contact turns *Unreachable* in Asterisk | — | JsSIP silently drops requests whose `From` host is not a valid host name — for example a Docker container ID such as `4a1b2c3d4e5f`, which Asterisk uses as its host name. Set `from_domain` on the endpoint or give the host a proper name. With `localStorage.debug = 'JsSIP:*'` the browser console shows `error parsing "From" header field`. |
| Over WSS, incoming calls do not arrive and a remote hangup does not end the call (Asterisk 16) | — | JsSIP writes `transport=ws` in Contact even over WSS; Asterisk 16 then looks for a WS connection to send requests to the browser and does not find it. The softphone already sets `transport=wss` in Contact over WSS; if you use JsSIP directly, do the same. Asterisk 22 is not affected. |
| The call connects but there is no audio | — | ICE/RTP: the RTP range is blocked between the PC and the PBX, or the PBX advertises an address the browser cannot reach. Check `chrome://webrtc-internals` (selected candidate pair) and the "Call quality" panel (packets in/out). Asterisk hosts with many interfaces may need `ice_host_candidates` in `rtp.conf`. |
| DTMF does not reach an IVR | — | DTMF mode mismatch. The softphone sends RFC 2833/4733 (`dtmf_mode=rfc4733` on the endpoint); set `config.dtmfTransport: 'info'` if your PBX expects SIP INFO. |
| The ring tone is silent after a browser restart | — | Autoplay: sound needs a user gesture on the page first. Turning the softphone on is such a gesture; the `AutoplayAllowlist` policy removes the need. |
| Calls stop arriving after the tab has been in the background for a long time | — | Background tabs: Edge puts them to sleep, Chrome's Memory Saver may discard them, timers are throttled. Exclude the app (`TabDiscardingExceptions`, `SleepingTabsBlockedForUrls`) and keep `registerExpires` comfortably above a minute. |
| Reloading the page drops the call | — | Expected: the media connection lives in the page. The phone asks before unload during a call (`guardUnload`); mount the dock outside your router view and do not auto-reload on new deployments while `state.inCall`. |

## Getting a log

- JsSIP: `localStorage.debug = 'JsSIP:*'`, reload, reproduce.
- Asterisk: `pjsip set logger on`, `core set verbose 5`.
- Call quality (no numbers or addresses) is sampled every 10 s during a call; the first noticeable loss or jitter is
  logged to the console once per call, and the last snapshot at the end of every call.
