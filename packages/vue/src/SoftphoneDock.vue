<script setup>
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { formatDuration, isHiddenNumber } from 'webrtc-softphone'
import { useSoftphone } from './useSoftphone.js'
import DialPad from './components/DialPad.vue'
import DeviceSettings from './components/DeviceSettings.vue'
import CallQuality from './components/CallQuality.vue'
import ErrorHelp from './components/ErrorHelp.vue'

/**
 * Softphone dock: a small panel that stays on screen while the user works elsewhere on the page. Mount it outside your
 * router view: navigation must not re-create it (a call lives in the page).
 *
 * Shows whether the softphone is on and online; the incoming call (number, Answer, Decline); the call with a timer,
 * hold, mute, keypad, transfer (blind or with a consultation) and Hang up; dialing; devices, levels and call quality;
 * error banners with what to do (microphone, certificate, local network, password); "open in another tab" with
 * "Move here".
 *
 * An incoming call does not steal focus: the ring tone, a system notification and the tab title signal it, and Alt+A
 * answers from anywhere (also from inputs). Alt+H hangs up or declines, Alt+P holds, Alt+M mutes.
 */
const props = defineProps({
  phone: { type: Object, required: true },
  /** Fixed in the bottom-right corner; false — rendered in place. */
  floating: { type: Boolean, default: true },
  /** Start expanded (collapsed otherwise; a call always starts collapsed with its main actions in the header). */
  expanded: { type: Boolean, default: false },
  /** Alt+A / Alt+H / Alt+P / Alt+M. */
  shortcuts: { type: Boolean, default: true },
  /** Tab title while ringing. */
  flashTitle: { type: Boolean, default: true },
  /** Turn the softphone back on when it was on in this tab before a reload. */
  restore: { type: Boolean, default: true },
  /** Number → display text. */
  formatNumber: { type: Function, default: (value) => value },
  /** Ask before turning off during a call: () => Promise<boolean> | boolean. */
  confirmStop: { type: Function, default: (text) => (typeof window === 'undefined' ? true : window.confirm(text)) },
})
const emit = defineEmits(['notice'])

const { state, messages: S, preferences } = useSoftphone(props.phone)
const phone = props.phone

const open = ref(props.expanded)
const settingsOpen = ref(false)
const keypadOpen = ref(false)
const transferOpen = ref(false)
const transferNumber = ref('')
const transferring = ref(false)
const number = ref('')
const dialError = ref('')
const dialing = ref(false)
const answering = ref(false)
const checkingMic = ref(false)
const busy = ref(false)
const notice = ref(null) // { tone, text }
let noticeTimer = null

// --- what to show -------------------------------------------------------------------------------------------------

const status = computed(() => state.value.status)
const call = computed(() => state.value.current)
const consultation = computed(() => state.value.consultation)
const answered = computed(() => Boolean(call.value?.answeredAt))
// The leg that has the user's attention: mute, its badge and announcements follow the consultation while there is one
const activeLeg = computed(() => consultation.value ?? call.value)
const ringing = computed(() => status.value === 'ringing' && Boolean(state.value.incoming))
const isSim = computed(() => state.value.mode === 'sim')

function peerText(item) {
  if (!item) return ''
  return isHiddenNumber(item.peer) ? S.value.incoming.hidden : props.formatNumber(item.peer)
}

const view = computed(() => {
  if (ringing.value) return 'ringing'
  if (call.value) return 'call'
  if (status.value === 'otherTab') return 'otherTab'
  if (status.value === 'error' || (status.value === 'off' && state.value.error)) return 'error'
  if (status.value === 'starting' || status.value === 'registering') return 'connecting'
  if (status.value === 'ready') return 'ready'
  return 'off'
})

// A new call starts collapsed: the header has its main actions, the page layout does not jump
watch([() => state.value.incoming?.id, () => call.value?.id], ([incomingId, callId]) => {
  if (incomingId || callId) open.value = false
  transferOpen.value = false
  transferNumber.value = ''
})

const headTitle = computed(() => {
  const s = S.value
  switch (status.value) {
    case 'starting':
      return s.head.starting
    case 'registering':
      return state.value.error?.code === 'network' ? s.head.reconnecting : s.head.registering
    case 'ready':
      return s.head.ready
    case 'ringing':
      return s.head.ringing(peerText(state.value.incoming))
    case 'talking':
      return answered.value ? s.head.talking(peerText(call.value)) : s.head.calling(peerText(call.value))
    case 'held':
      return s.head.held(peerText(call.value))
    case 'error':
      return s.head.error
    case 'otherTab':
      return s.head.otherTab
    default:
      return s.head.off
  }
})

const TONES = { off: 'neutral', starting: 'warning', registering: 'warning', ready: 'success', ringing: 'accent', talking: 'success', held: 'warning', error: 'danger', otherTab: 'neutral' }
const tone = computed(() => (status.value === 'talking' && !answered.value ? 'accent' : TONES[status.value] ?? 'neutral'))
const compactCall = computed(() => !open.value && (view.value === 'ringing' || view.value === 'call'))

// Error banner: blocking (the softphone does not work) in the 'error' view; with a working softphone — a warning on top
const errorInfo = computed(() => {
  const error = state.value.error
  if (!error) return null
  const texts = S.value.errors[error.reason] ?? S.value.errors[error.code] ?? { title: error.message, text: '' }
  const link = error.link ? { href: error.link, label: texts.link || error.link, host: hostOf(error.link) } : null
  const steps = texts.steps?.length ? texts.steps : null
  return { title: texts.title || error.message, text: texts.text || '', steps, link, note: link ? texts.noPage || '' : '' }
})
function hostOf(href) {
  try {
    return new URL(href).host
  } catch {
    return href
  }
}
const warning = computed(() => (view.value !== 'error' && errorInfo.value ? errorInfo.value : null))
// Wrong password — no "Retry": every attempt with a wrong password is a step towards a fail2ban ban
const canRetry = computed(() => state.value.error?.code !== 'auth')
const canCheckMic = computed(() => state.value.error?.code === 'mic' && status.value !== 'off' && status.value !== 'error')

// Call timer: from the answer; an outgoing call before the answer — from dialing
const nowMs = ref(Date.now())
let clock = null
watch(
  () => Boolean(call.value),
  (active) => {
    clearInterval(clock)
    clock = null
    if (!active) return
    nowMs.value = Date.now()
    clock = setInterval(() => (nowMs.value = Date.now()), 1_000)
  },
  { immediate: true },
)
const timer = computed(() => {
  const since = Date.parse(call.value?.answeredAt || call.value?.startedAt || '')
  return Number.isFinite(since) ? formatDuration(nowMs.value - since) : ''
})
const callLabel = computed(() => {
  if (!answered.value) return S.value.call.calling
  return call.value?.held ? S.value.call.held : S.value.call.talking
})

// --- actions ------------------------------------------------------------------------------------------------------

function say(text, kind = 'info') {
  clearTimeout(noticeTimer)
  notice.value = text ? { tone: kind, text } : null
  if (text) {
    emit('notice', { tone: kind, text })
    noticeTimer = setTimeout(() => (notice.value = null), 6_000)
  }
}
const failure = (error) => (error?.code === 'ended' ? S.value.ended.alreadyEnded : error?.message || S.value.ended.error)

async function run(task, { flag, kind = 'warning' } = {}) {
  if (flag?.value) return
  if (flag) flag.value = true
  try {
    await task()
  } catch (error) {
    say(failure(error), error?.code === 'ended' ? 'info' : kind)
  } finally {
    if (flag) flag.value = false
  }
}

const start = () => run(() => phone.register(), { flag: busy })
async function stop() {
  if (state.value.inCall && !(await props.confirmStop(S.value.ready.stopConfirm))) return
  await phone.unregister()
}
const answer = () => (ringing.value ? run(() => phone.answer(), { flag: answering, kind: 'danger' }) : undefined)
const hangup = () => run(() => phone.hangup())
const toggleHold = () => (answered.value && !consultation.value ? run(() => (call.value.held ? phone.unhold() : phone.hold())) : undefined)
const toggleMute = () => {
  const leg = activeLeg.value
  if (leg) return run(() => (leg.muted ? phone.unmute() : phone.mute()))
}
const sendDtmf = (digit) => run(() => phone.sendDtmf(digit))
const checkMic = () =>
  run(
    async () => {
      await phone.checkMicrophone()
      say(S.value.errors.micOk, 'success')
    },
    { flag: checkingMic },
  )

async function dial() {
  if (dialing.value) return
  // The phone validates the number (createPhone({ normalizeNumber }) may allow other formats); only empty is caught here
  if (!number.value.trim()) {
    dialError.value = S.value.dial.invalid
    return
  }
  dialError.value = ''
  dialing.value = true
  try {
    await phone.call(number.value)
    number.value = ''
  } catch (error) {
    if (error?.code === 'number') dialError.value = error.message
    else say(failure(error), 'danger')
  } finally {
    dialing.value = false
  }
}

function transfer(kind) {
  const id = call.value?.id
  return run(
    async () => {
      if (kind === 'blind') await phone.blindTransfer(transferNumber.value)
      else await phone.attendedTransfer(transferNumber.value)
      if (call.value?.id === id) {
        transferOpen.value = false
        transferNumber.value = ''
      }
    },
    { flag: transferring },
  )
}
const completeTransfer = () => run(() => phone.completeTransfer(), { flag: transferring })
const cancelTransfer = () => run(() => phone.cancelTransfer())

function reloadPage() {
  if (!state.value.inCall) window.location.reload()
}

// --- keyboard shortcuts (work from inputs and over dialogs) ------------------------------------------------------

function onKeydown(event) {
  if (!props.shortcuts || !event.altKey || event.ctrlKey || event.metaKey || event.repeat) return
  const key = event.code?.startsWith('Key') ? event.code.slice(3).toLowerCase() : String(event.key).toLowerCase()
  const actions = {
    a: () => ringing.value && answer(),
    h: () => (state.value.incoming || call.value) && hangup(),
    p: () => answered.value && toggleHold(),
    m: () => activeLeg.value && toggleMute(),
  }
  const action = actions[key]
  if (!action) return
  if (action()) event.preventDefault()
}

// --- incoming: tab title; focus stays where it is ----------------------------------------------------------------

let savedTitle = null
watch(
  ringing,
  (on) => {
    if (!props.flashTitle || typeof document === 'undefined') return
    if (on && savedTitle === null) {
      savedTitle = document.title
      document.title = S.value.notification.pageTitle
    } else if (!on && savedTitle !== null) {
      document.title = savedTitle
      savedTitle = null
    }
  },
  { immediate: true },
)

// Mute and hold also change with shortcuts from anywhere — announce the change to screen readers
const callNotice = ref('')
watch(
  () => [call.value?.id, Boolean(activeLeg.value?.muted), Boolean(call.value?.held)],
  ([id, muted, held], [prevId, prevMuted, prevHeld] = []) => {
    if (!id || id !== prevId) callNotice.value = ''
    else if (muted !== prevMuted) callNotice.value = muted ? S.value.call.mutedOn : S.value.call.mutedOff
    else if (held !== prevHeld) callNotice.value = held ? S.value.call.heldOn : S.value.call.heldOff
  },
)
watch(
  () => Boolean(state.value.incoming || call.value),
  (busyLine, wasBusy) => {
    if (!busyLine && wasBusy) keypadOpen.value = false
  },
)

// The view changed while focus was on one of its elements that is gone: move focus to a safe place, not to <body>
const root = ref(null)
const body = ref(null)
watch(
  view,
  () => {
    const active = typeof document === 'undefined' ? null : document.activeElement
    if (!root.value || !active || active === document.body || !root.value.contains(active)) return
    nextTick(() => {
      const now = document.activeElement
      if (now && now !== document.body && root.value?.contains(now)) return
      const target = open.value ? body.value : root.value?.querySelector('.sp-dock__head')
      target?.focus({ preventScroll: true })
    })
  },
  { flush: 'pre' },
)

const offs = [
  phone.on('failed', (item) => {
    if (item?.direction !== 'out' || item.outcome === 'canceled') return
    say(S.value.ended[item.outcome] ?? S.value.ended.error, item.outcome === 'error' ? 'danger' : 'info')
  }),
  phone.on('ended', (item) => {
    if (item?.reason === 'transferred' && !item.consultation) say(S.value.ended.transferred, 'success')
  }),
  phone.on('takeoverRefused', () => say(S.value.otherTab.takeoverBusy, 'warning')),
]

onMounted(() => {
  if (typeof window !== 'undefined') window.addEventListener('keydown', onKeydown, true)
  if (props.restore && phone.wasActive() && state.value.status === 'off') phone.register().catch(() => {})
})
onBeforeUnmount(() => {
  if (typeof window !== 'undefined') window.removeEventListener('keydown', onKeydown, true)
  clearInterval(clock)
  clearTimeout(noticeTimer)
  offs.forEach((off) => off())
  if (savedTitle !== null) document.title = savedTitle
})
</script>

<template>
  <aside
    ref="root"
    class="sp-dock"
    :class="[`sp-dock--${view}`, { 'is-floating': floating, 'is-open': open, 'is-compact-call': compactCall }]"
    :aria-label="S.title"
    data-sp-dock
  >
    <p class="sp-visually-hidden" role="alert">{{ ringing ? S.incoming.announce(peerText(state.incoming)) : '' }}</p>
    <p class="sp-visually-hidden" role="status">{{ callNotice }}</p>

    <div class="sp-dock__bar">
      <button type="button" class="sp-dock__head" :aria-expanded="open ? 'true' : 'false'" aria-controls="sp-dock-body" :title="S.head.toggle" @click="open = !open">
        <span class="sp-dot" :class="[`sp-tone-${tone}`, { 'is-ringing': ringing }]" aria-hidden="true" />
        <span v-if="compactCall" class="sp-dock__title" :title="headTitle">
          <span class="sp-visually-hidden">{{ ringing ? S.head.prefix.ringing : call?.held ? S.head.prefix.held : answered ? S.head.prefix.talking : S.head.prefix.calling }}</span>
          {{ peerText(ringing ? state.incoming : call) }}
        </span>
        <span v-else class="sp-dock__title" :title="headTitle">{{ headTitle }}</span>
        <span v-if="compactCall && call?.held" class="sp-flag sp-tone-warning">{{ S.call.heldBadge }}</span>
        <span v-if="activeLeg?.muted" class="sp-flag sp-tone-danger" data-sp-muted>{{ S.call.mutedBadge }}</span>
        <span v-if="call && !open" class="sp-dock__timer">{{ timer }}</span>
        <span v-if="isSim && status !== 'off' && !compactCall" class="sp-flag sp-tone-accent" :title="S.simBadgeHint">{{ S.simBadge }}</span>
        <span class="sp-dock__chevron" aria-hidden="true">{{ open ? '▾' : '▴' }}</span>
      </button>
      <template v-if="!open && ringing">
        <button type="button" class="sp-btn sp-btn--primary sp-btn--sm" :disabled="answering" data-sp-quick-answer @click="answer">{{ S.incoming.answer }}</button>
        <button type="button" class="sp-btn sp-btn--danger-ghost sp-btn--sm" data-sp-quick-decline @click="hangup">{{ S.incoming.decline }}</button>
      </template>
      <template v-else-if="!open && call">
        <button type="button" class="sp-btn sp-btn--ghost sp-btn--sm" :aria-pressed="activeLeg?.muted ? 'true' : 'false'" :title="`${S.call.mute} · Alt+M`" data-sp-quick-mute @click="toggleMute">{{ S.call.mute }}</button>
        <button type="button" class="sp-btn sp-btn--danger sp-btn--sm" :title="`${S.call.hangup} · Alt+H`" data-sp-quick-hangup @click="hangup">{{ S.call.hangup }}</button>
      </template>
    </div>

    <div v-show="open" id="sp-dock-body" ref="body" class="sp-dock__body" tabindex="-1">
      <p v-if="notice" class="sp-notice" :class="`sp-tone-${notice.tone}`" role="status" data-sp-notice>{{ notice.text }}</p>

      <template v-if="warning">
        <div class="sp-banner sp-tone-warning" data-sp-warning>
          <p class="sp-banner__title">{{ warning.title }}</p>
          <ErrorHelp :info="warning" />
        </div>
        <div v-if="canCheckMic" class="sp-row">
          <button type="button" class="sp-btn sp-btn--secondary sp-btn--sm" :disabled="checkingMic" data-sp-check-mic @click="checkMic">{{ S.errors.checkMic }}</button>
        </div>
      </template>

      <!-- Off -->
      <template v-if="view === 'off'">
        <p class="sp-text">{{ S.off.text }}</p>
        <button type="button" class="sp-btn sp-btn--primary" :disabled="busy" data-sp-start @click="start">{{ S.off.start }}</button>
      </template>

      <!-- Starting, registering -->
      <template v-else-if="view === 'connecting'">
        <p class="sp-text sp-text--progress"><span class="sp-spinner" aria-hidden="true" />{{ status === 'starting' ? S.starting : S.registering }}</p>
        <div class="sp-row">
          <button type="button" class="sp-btn sp-btn--ghost sp-btn--sm" @click="stop">{{ S.ready.stop }}</button>
        </div>
      </template>

      <!-- Error or unavailable -->
      <template v-else-if="view === 'error'">
        <div class="sp-banner" :class="state.error?.code === 'off' ? 'sp-tone-neutral' : 'sp-tone-danger'" data-sp-error>
          <p class="sp-banner__title">{{ errorInfo?.title }}</p>
          <ErrorHelp v-if="errorInfo" :info="errorInfo" />
        </div>
        <div class="sp-row">
          <button v-if="state.error?.reason === 'newVersion'" type="button" class="sp-btn sp-btn--primary sp-btn--sm" @click="reloadPage">{{ S.errors.reload }}</button>
          <button v-else-if="canRetry" type="button" class="sp-btn sp-btn--secondary sp-btn--sm" :disabled="busy" data-sp-retry @click="start">{{ S.errors.retry }}</button>
          <button v-if="status !== 'off'" type="button" class="sp-btn sp-btn--ghost sp-btn--sm" @click="stop">{{ S.ready.stop }}</button>
        </div>
      </template>

      <!-- Another tab -->
      <template v-else-if="view === 'otherTab'">
        <p class="sp-text">
          {{ S.otherTab.text }}<template v-if="state.otherTabInCall"> {{ S.otherTab.inCall }}</template>
        </p>
        <div class="sp-row">
          <button type="button" class="sp-btn sp-btn--secondary sp-btn--sm" :disabled="state.otherTabInCall" data-sp-takeover @click="phone.takeover()">{{ S.otherTab.takeover }}</button>
          <button type="button" class="sp-btn sp-btn--ghost sp-btn--sm" @click="stop">{{ S.ready.stop }}</button>
        </div>
      </template>

      <!-- Incoming -->
      <template v-else-if="view === 'ringing'">
        <div class="sp-call">
          <p class="sp-label">{{ S.incoming.title }}</p>
          <p class="sp-peer">{{ peerText(state.incoming) }}</p>
          <p v-if="state.incoming?.peerName" class="sp-text">{{ state.incoming.peerName }}</p>
        </div>
        <button type="button" class="sp-btn sp-btn--primary sp-btn--block" :disabled="answering" data-sp-answer @click="answer">
          {{ S.incoming.answer }} <kbd class="sp-kbd">Alt+A</kbd>
        </button>
        <button type="button" class="sp-btn sp-btn--danger-ghost sp-btn--block sp-btn--sm" data-sp-decline @click="hangup">
          {{ S.incoming.decline }} <kbd class="sp-kbd">Alt+H</kbd>
        </button>
      </template>

      <!-- Call (and an outgoing call before the answer) -->
      <template v-else-if="view === 'call'">
        <div class="sp-call">
          <div class="sp-call__top">
            <p class="sp-label">
              {{ callLabel }}<template v-if="activeLeg?.muted"> · {{ S.call.muted }}</template>
            </p>
            <span class="sp-row sp-row--tight">
              <button type="button" class="sp-btn sp-btn--ghost sp-btn--sm" :aria-pressed="keypadOpen ? 'true' : 'false'" :disabled="!answered" @click="keypadOpen = !keypadOpen">{{ S.call.keypad }}</button>
              <button type="button" class="sp-btn sp-btn--ghost sp-btn--sm" :aria-pressed="settingsOpen ? 'true' : 'false'" @click="settingsOpen = !settingsOpen">{{ S.devices.title }}</button>
            </span>
          </div>
          <p class="sp-peer">{{ peerText(call) }}</p>
          <p class="sp-timer" :aria-label="S.call.duration(timer)" data-sp-timer>{{ timer }}</p>
        </div>

        <!-- Consultation leg of an attended transfer -->
        <div v-if="consultation" class="sp-consult" data-sp-consultation>
          <p class="sp-label">{{ S.transfer.consulting(peerText(consultation)) }}</p>
          <p class="sp-text">{{ consultation.answeredAt ? S.call.talking : S.call.calling }}</p>
          <div class="sp-row">
            <button type="button" class="sp-btn sp-btn--primary sp-btn--sm" :disabled="!consultation.answeredAt || transferring" data-sp-complete-transfer @click="completeTransfer">{{ S.transfer.complete }}</button>
            <button type="button" class="sp-btn sp-btn--secondary sp-btn--sm" :disabled="transferring" data-sp-cancel-transfer @click="cancelTransfer">{{ S.transfer.cancel }}</button>
          </div>
        </div>

        <div class="sp-row sp-row--fill">
          <button type="button" class="sp-btn sp-btn--secondary sp-btn--sm" :aria-pressed="call.held ? 'true' : 'false'" :disabled="!answered || Boolean(consultation)" data-sp-hold @click="toggleHold">{{ S.call.hold }}</button>
          <button type="button" class="sp-btn sp-btn--secondary sp-btn--sm" :aria-pressed="activeLeg?.muted ? 'true' : 'false'" data-sp-mute @click="toggleMute">{{ S.call.mute }}</button>
        </div>
        <p class="sp-hint"><kbd class="sp-kbd">Alt+P</kbd> {{ S.shortcuts.holdShort }} · <kbd class="sp-kbd">Alt+M</kbd> {{ S.shortcuts.muteShort }}</p>

        <template v-if="answered && !consultation">
          <button type="button" class="sp-btn sp-btn--secondary sp-btn--sm" :aria-expanded="transferOpen ? 'true' : 'false'" data-sp-transfer @click="transferOpen = !transferOpen">{{ S.transfer.action }}</button>
          <div v-if="transferOpen" class="sp-transfer">
            <input v-model="transferNumber" class="sp-input" type="tel" inputmode="numeric" autocomplete="off" :aria-label="S.transfer.number" :placeholder="S.transfer.number" :disabled="transferring" data-sp-transfer-number />
            <div class="sp-row">
              <button type="button" class="sp-btn sp-btn--primary sp-btn--sm" :disabled="!transferNumber.trim() || transferring" data-sp-blind-transfer @click="transfer('blind')">{{ S.transfer.blind }}</button>
              <button type="button" class="sp-btn sp-btn--secondary sp-btn--sm" :disabled="!transferNumber.trim() || transferring" data-sp-attended-transfer @click="transfer('attended')">{{ S.transfer.attended }}</button>
            </div>
          </div>
        </template>

        <DialPad v-if="keypadOpen && answered" :messages="S" @press="sendDtmf" />
        <DeviceSettings v-if="settingsOpen" :phone="phone" :messages="S" :preferences="preferences" @error="(error) => say(error?.message, 'warning')" />
        <CallQuality v-if="settingsOpen && answered" :phone="phone" :messages="S" />
        <button type="button" class="sp-btn sp-btn--danger sp-btn--block" data-sp-hangup @click="hangup">
          {{ S.call.hangup }} <kbd class="sp-kbd">Alt+H</kbd>
        </button>
      </template>

      <!-- Online -->
      <template v-else-if="view === 'ready'">
        <form class="sp-dial" @submit.prevent="dial">
          <label class="sp-visually-hidden" for="sp-dock-number">{{ S.dial.label }}</label>
          <input
            id="sp-dock-number"
            v-model="number"
            class="sp-input"
            type="tel"
            inputmode="tel"
            autocomplete="off"
            :placeholder="S.dial.placeholder"
            :aria-invalid="dialError ? 'true' : undefined"
            :aria-describedby="dialError ? 'sp-dock-dial-error' : undefined"
            data-sp-number
            @input="dialError = ''"
          />
          <button type="submit" class="sp-btn sp-btn--primary sp-btn--sm" :disabled="dialing" data-sp-dial>{{ S.dial.call }}</button>
        </form>
        <p v-if="dialError" id="sp-dock-dial-error" class="sp-field-error">{{ dialError }}</p>
        <DeviceSettings v-if="settingsOpen" :phone="phone" :messages="S" :preferences="preferences" @error="(error) => say(error?.message, 'warning')" />
        <div class="sp-row">
          <button type="button" class="sp-btn sp-btn--ghost sp-btn--sm" :aria-pressed="settingsOpen ? 'true' : 'false'" data-sp-devices @click="settingsOpen = !settingsOpen">{{ S.devices.title }}</button>
          <button type="button" class="sp-btn sp-btn--ghost sp-btn--sm" data-sp-stop @click="stop">{{ S.ready.stop }}</button>
        </div>
      </template>
      <slot name="footer" :state="state" />
    </div>
  </aside>
</template>
