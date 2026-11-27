# webrtc-softphone

Framework-free browser softphone engine for Asterisk and other SIP-over-WebSocket PBXs: a JsSIP 3.13.9 adapter with a
library-agnostic interface, an in-browser simulator, single-tab ownership, speaker and microphone levels, call
quality, transfers and diagnostics for the usual browser and PBX pitfalls.

```js
import { createPhone } from 'webrtc-softphone'

const phone = createPhone({ config: { mode: 'sim' } })
phone.on('incoming', (call) => console.log('incoming', call.peer))
const off = phone.on('status', ({ status }) => {
  if (status !== 'ready') return // registration takes a moment
  off()
  phone.simulator.ring({ from: '+15550100' })
})
phone.on('incoming', () => phone.answer())
await phone.register()
```

Live demo: https://itikhomi.github.io/webrtc-softphone/ · Documentation: [repository README](https://github.com/itikhomi/webrtc-softphone#readme) · License: 0BSD
