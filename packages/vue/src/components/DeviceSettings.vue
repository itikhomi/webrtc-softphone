<script setup>
import { computed, onBeforeUnmount, onMounted, ref, useId } from 'vue'
import { LEVEL_DEFAULT, LEVEL_RANGE } from 'webrtc-softphone'

/**
 * Microphone and speaker selection, speaker volume (0–200%) and microphone sensitivity (25–200%). The device list
 * comes from enumerateDevices: browsers show device names only after the microphone permission was granted (turning
 * the softphone on asks for it). Changes apply immediately, also during a call. The speaker can be chosen when the
 * browser supports setSinkId (Chrome, Edge).
 */
const props = defineProps({
  phone: { type: Object, required: true },
  messages: { type: Object, required: true },
  preferences: { type: Object, required: true },
})
const emit = defineEmits(['error'])
const id = useId()
const inputs = ref([])
const outputs = ref([])
const canPickOutput = typeof HTMLMediaElement !== 'undefined' && 'setSinkId' in HTMLMediaElement.prototype
const S = computed(() => props.messages)

async function load() {
  try {
    const list = (await navigator.mediaDevices?.enumerateDevices?.()) ?? []
    const named = (kind) =>
      list
        .filter((device) => device.kind === kind && device.deviceId && device.deviceId !== 'default' && device.deviceId !== 'communications')
        .map((device, index) => ({ value: device.deviceId, label: device.label || S.value.devices.unnamed(index + 1) }))
    inputs.value = named('audioinput')
    outputs.value = named('audiooutput')
  } catch {
    inputs.value = []
    outputs.value = []
  }
}

/**
 * The selected device is unplugged — it is not in the list. The choice is kept (when the headset comes back audio uses
 * it again: constraints are `ideal`), and shown as "unplugged — using default", so it is visible that audio goes
 * elsewhere and "Default" can be picked explicitly.
 */
function withMissing(list, selected) {
  if (!selected || !list.length || list.some((item) => item.value === selected)) return list
  return [{ value: selected, label: S.value.devices.missing }, ...list]
}
const devices = computed(() => props.preferences.devices)
const levels = computed(() => props.preferences.levels)
const inputOptions = computed(() => withMissing(inputs.value, devices.value.inputId))
const outputOptions = computed(() => withMissing(outputs.value, devices.value.outputId))
const inputValue = computed(() => (inputOptions.value.some((item) => item.value === devices.value.inputId) ? devices.value.inputId : ''))
const outputValue = computed(() => (outputOptions.value.some((item) => item.value === devices.value.outputId) ? devices.value.outputId : ''))

function pick(kind, value) {
  const result = kind === 'input' ? props.phone.setInputDevice(value) : props.phone.setOutputDevice(value)
  result.catch((error) => emit('error', error))
}

const LEVELS = computed(() => [
  { kind: 'speaker', label: S.value.levels.speaker },
  { kind: 'mic', label: S.value.levels.mic },
])
const changedLevels = computed(() => levels.value.speaker !== LEVEL_DEFAULT || levels.value.mic !== LEVEL_DEFAULT)

function setLevel(kind, value) {
  props.phone.setLevels({ [kind]: value }).catch(() => {})
}

function resetLevels() {
  props.phone.setLevels({ speaker: LEVEL_DEFAULT, mic: LEVEL_DEFAULT }).catch(() => {})
}

onMounted(() => {
  load()
  navigator.mediaDevices?.addEventListener?.('devicechange', load)
})
onBeforeUnmount(() => navigator.mediaDevices?.removeEventListener?.('devicechange', load))
</script>

<template>
  <div class="sp-devices" role="group" :aria-label="S.devices.title">
    <label class="sp-field" :for="`${id}-in`">
      <span class="sp-field__label">{{ S.devices.input }}</span>
      <select :id="`${id}-in`" class="sp-input" :value="inputValue" @change="pick('input', $event.target.value)">
        <option value="">{{ S.devices.byDefault }}</option>
        <option v-for="item in inputOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
      </select>
    </label>
    <label class="sp-field" :for="`${id}-out`">
      <span class="sp-field__label">{{ S.devices.output }}</span>
      <select :id="`${id}-out`" class="sp-input" :value="outputValue" :disabled="!canPickOutput" @change="pick('output', $event.target.value)">
        <option value="">{{ canPickOutput ? S.devices.byDefault : S.devices.outputUnsupported }}</option>
        <option v-for="item in outputOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
      </select>
    </label>
    <div v-for="item in LEVELS" :key="item.kind" class="sp-field">
      <span class="sp-field__head">
        <label class="sp-field__label" :for="`${id}-${item.kind}`">{{ item.label }}</label>
        <span class="sp-field__value" aria-hidden="true">{{ S.levels.value(levels[item.kind]) }}</span>
      </span>
      <input
        :id="`${id}-${item.kind}`"
        class="sp-range"
        type="range"
        :min="LEVEL_RANGE[item.kind].min"
        :max="LEVEL_RANGE[item.kind].max"
        :step="LEVEL_RANGE[item.kind].step"
        :value="levels[item.kind]"
        :aria-valuetext="S.levels.value(levels[item.kind])"
        :data-sp-level="item.kind"
        @input="setLevel(item.kind, $event.target.valueAsNumber)"
      />
    </div>
    <p class="sp-hint">
      {{ S.levels.hint }}
      <button v-if="changedLevels" type="button" class="sp-link" data-sp-levels-reset @click="resetLevels">{{ S.levels.reset }}</button>
    </p>
  </div>
</template>
