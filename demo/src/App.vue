<script setup>
import { onBeforeUnmount, reactive, ref, shallowRef } from 'vue'
import { createPhone } from 'webrtc-softphone'
import { SimulatorPanel, SoftphoneDock } from 'webrtc-softphone-vue'

/**
 * Demo: the softphone on the built-in simulator (no PBX), or on your own PBX over WebSocket. The PBX password stays in
 * this page's memory only: it is not stored and not sent anywhere except to the PBX in the SIP REGISTER.
 */
const locale = ref(navigator.language?.toLowerCase().startsWith('ru') ? 'ru' : 'en')
const mode = ref('sim')
const pbx = reactive({ wsUri: 'wss://pbx.example.com:8089/ws', sipUri: 'sip:1001@pbx.example.com', authUser: '', password: '', displayName: '' })
const log = ref([])
const phone = shallowRef(null)
const generation = ref(0)

const T = {
  en: {
    language: 'Language',
    mode: 'Engine',
    sim: 'Simulator',
    sip: 'My PBX',
    pbxTitle: 'Connect to your PBX',
    pbxHint: 'The password stays in this page’s memory. Use a test extension; see docs/asterisk.md for the PBX side.',
    apply: 'Use this PBX',
    events: 'Events and activity',
    clear: 'Clear',
    empty: 'Turn the softphone on in the dock (bottom right) and make a call.',
    steps: ['Turn the softphone on in the dock.', 'Press “Ring me” — answer in the dock (or Alt+A).', 'Dial *43 for an echo test, or any number to try the outcomes.'],
  },
  ru: {
    language: 'Язык',
    mode: 'Движок',
    sim: 'Симулятор',
    sip: 'Моя АТС',
    pbxTitle: 'Подключение к своей АТС',
    pbxHint: 'Пароль хранится только в памяти этой страницы. Берите тестовый внутренний номер; настройка АТС — docs/asterisk.md.',
    apply: 'Подключить',
    events: 'События и активность',
    clear: 'Очистить',
    empty: 'Включите софтфон в доке (справа внизу) и позвоните.',
    steps: ['Включите софтфон в доке.', 'Нажмите «Позвонить мне» и ответьте в доке (или Alt+A).', 'Наберите *43 — эхо-тест, или любой номер, чтобы проверить исходы.'],
  },
}

function record(kind, detail) {
  const time = new Date().toLocaleTimeString()
  log.value = [{ id: `${Date.now()}-${Math.random()}`, time, kind, detail }, ...log.value].slice(0, 40)
}

const summary = (call) => (call ? [call.direction, call.peer, call.reason ?? call.outcome ?? ''].filter(Boolean).join(' ') : '')

function build() {
  const config = mode.value === 'sim' ? { mode: 'sim' } : { mode: 'sip', ...pbx, iceServers: [], incomingHeaders: ['X-Call-Key'] }
  const next = createPhone({
    config,
    locale: locale.value,
    lockName: 'webrtc-softphone-demo',
    onActivity: (kind, fields) => record(`activity:${kind}`, fields.peer ? `${fields.direction} ${fields.peer}` : fields.error ?? ''),
  })
  for (const event of ['incoming', 'answered', 'ended', 'failed']) next.on(event, (call) => record(event, summary(call)))
  next.on('status', ({ status }) => record('status', status))
  // ?debug — the phone is available in the console as window.softphone (used by the end-to-end tests)
  if (new URLSearchParams(location.search).has('debug')) window.softphone = next
  return next
}

async function rebuild() {
  const previous = phone.value
  phone.value = null
  await previous?.destroy()
  phone.value = build()
  generation.value += 1
}

function setLocale(next) {
  locale.value = next
  phone.value?.setLocale(next)
  document.documentElement.lang = next
}

function switchMode(next) {
  if (mode.value === next) return
  mode.value = next
  if (next === 'sim') rebuild()
  else phone.value?.unregister()
}

phone.value = build()
document.documentElement.lang = locale.value
onBeforeUnmount(() => phone.value?.destroy())
</script>

<template>
  <main class="demo">
    <header class="demo__header">
      <div class="demo__switches">
        <div class="demo__switch" role="radiogroup" :aria-label="T[locale].language">
          <button v-for="item in ['en', 'ru']" :key="item" type="button" :aria-pressed="locale === item ? 'true' : 'false'" :data-demo-locale="item" @click="setLocale(item)">
            {{ item.toUpperCase() }}
          </button>
        </div>
        <div class="demo__switch" role="radiogroup" :aria-label="T[locale].mode">
          <button type="button" :aria-pressed="mode === 'sim' ? 'true' : 'false'" data-demo-mode="sim" @click="switchMode('sim')">{{ T[locale].sim }}</button>
          <button type="button" :aria-pressed="mode === 'sip' ? 'true' : 'false'" data-demo-mode="sip" @click="switchMode('sip')">{{ T[locale].sip }}</button>
        </div>
      </div>
    </header>

    <div class="demo__grid">
      <section v-if="mode === 'sim'" class="demo__card">
        <ol class="demo__steps">
          <li v-for="step in T[locale].steps" :key="step">{{ step }}</li>
        </ol>
        <SimulatorPanel v-if="phone" :key="generation" :phone="phone" />
      </section>

      <section v-else class="demo__card">
        <h2>{{ T[locale].pbxTitle }}</h2>
        <p class="demo__hint">{{ T[locale].pbxHint }}</p>
        <form class="demo__form" autocomplete="off" @submit.prevent="rebuild">
          <label>WebSocket URI <input v-model="pbx.wsUri" required data-demo-ws /></label>
          <label>SIP URI <input v-model="pbx.sipUri" required data-demo-uri /></label>
          <label>Auth user <input v-model="pbx.authUser" data-demo-user /></label>
          <label>Password <input v-model="pbx.password" type="password" data-demo-password /></label>
          <label>Display name <input v-model="pbx.displayName" /></label>
          <button type="submit" data-demo-apply>{{ T[locale].apply }}</button>
        </form>
      </section>

      <section class="demo__card">
        <div class="demo__log-head">
          <h2>{{ T[locale].events }}</h2>
          <button type="button" @click="log = []">{{ T[locale].clear }}</button>
        </div>
        <p v-if="!log.length" class="demo__hint">{{ T[locale].empty }}</p>
        <ol class="demo__log" data-demo-log>
          <li v-for="entry in log" :key="entry.id">
            <time>{{ entry.time }}</time> <code>{{ entry.kind }}</code> {{ entry.detail }}
          </li>
        </ol>
      </section>
    </div>

    <SoftphoneDock v-if="phone" :key="generation" :phone="phone" />
  </main>
</template>
