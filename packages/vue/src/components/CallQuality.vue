<script setup>
import { computed, onBeforeUnmount, ref } from 'vue'

/**
 * "Call quality" — a collapsible panel for "I can't hear well" complaints: codec, loss, jitter, levels in both
 * directions and the ICE path type (no numbers or addresses). Refreshes every REFRESH_MS while open; closed — no
 * statistics are requested.
 */
const REFRESH_MS = 2_000
const props = defineProps({
  phone: { type: Object, required: true },
  messages: { type: Object, required: true },
})
const open = ref(false)
const snapshot = ref(null)
let timer = null

async function refresh() {
  try {
    snapshot.value = await props.phone.getStats()
  } catch {
    snapshot.value = null
  }
}

function stopRefresh() {
  clearInterval(timer)
  timer = null
}

function toggle(event) {
  open.value = event.target.open
  stopRefresh()
  if (!open.value) return
  refresh()
  timer = setInterval(refresh, REFRESH_MS)
}

onBeforeUnmount(stopRefresh)

const Q = computed(() => props.messages.quality)
const show = (value, format = String) => (value === null || value === undefined ? Q.value.none : format(value))
const pathText = (side) => (side ? [side.type, side.protocol, side.network].filter(Boolean).join('/') : Q.value.none)

const rows = computed(() => {
  const value = snapshot.value
  const q = Q.value
  if (!value) return []
  const inbound = value.in ?? {}
  const out = value.out ?? {}
  return [
    { label: q.codec, text: [...new Set([inbound.codec, out.codec].filter(Boolean))].join(' / ') || q.none },
    {
      label: q.incoming,
      text: [
        `${q.loss} ${show(inbound.lossPercent, q.percent)}`,
        `${q.jitter} ${show(inbound.jitterMs, q.ms)}`,
        `${q.buffer} ${show(inbound.bufferMs, q.ms)}`,
        `${q.concealed} ${show(inbound.concealedPercent, q.percent)}`,
        `${q.level} ${show(inbound.level)}`,
      ].join(' · '),
    },
    {
      label: q.outgoing,
      text: [
        `${q.loss} ${show(out.remoteLossPercent, q.percent)}`,
        `${q.jitter} ${show(out.remoteJitterMs, q.ms)}`,
        `${q.rtt} ${show(out.rttMs, q.ms)}`,
        `${q.level} ${show(out.level)}`,
      ].join(' · '),
    },
    { label: q.path, text: value.path ? `${pathText(value.path.local)} ↔ ${pathText(value.path.remote)}` : q.none },
  ]
})
</script>

<template>
  <details class="sp-quality" data-sp-quality @toggle="toggle">
    <summary class="sp-quality__summary">{{ Q.title }}</summary>
    <dl v-if="rows.length" class="sp-quality__list">
      <template v-for="row in rows" :key="row.label">
        <dt>{{ row.label }}</dt>
        <dd>{{ row.text }}</dd>
      </template>
    </dl>
    <p v-else-if="open" class="sp-hint">{{ Q.empty }}</p>
  </details>
</template>
