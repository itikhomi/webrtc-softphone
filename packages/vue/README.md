# webrtc-softphone-vue

Vue 3 components for [webrtc-softphone](../core): `SoftphoneDock` (incoming call, call controls, keypad, blind and
attended transfer, devices, levels, call quality, error banners with what to do), `SimulatorPanel` and the
`useSoftphone()` composable.

```vue
<script setup>
import { createPhone } from 'webrtc-softphone'
import { SoftphoneDock, SimulatorPanel } from 'webrtc-softphone-vue'
import 'webrtc-softphone-vue/style.css'

const phone = createPhone({ config: { mode: 'sim' } })
</script>

<template>
  <SimulatorPanel :phone="phone" />
  <SoftphoneDock :phone="phone" />
</template>
```

Theme with CSS custom properties (`--sp-accent`, `--sp-bg`, `--sp-radius`, …) on `.sp-dock`; light and dark follow
`prefers-color-scheme` or `[data-theme]` on an ancestor. Documentation: see the [repository README](https://github.com/itikhomi/webrtc-softphone#readme). Live demo: https://itikhomi.github.io/webrtc-softphone/ · License: 0BSD
