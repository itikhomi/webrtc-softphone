<script setup>
import { computed, ref, useId } from 'vue'
import { SIM_AUDIO, SIM_FAULTS, SIM_OUTCOMES } from 'webrtc-softphone'
import { useSoftphone } from './useSoftphone.js'

/**
 * Controls of the 'sim' engine: ring this softphone, hang up as the remote party, choose how outgoing calls end and
 * what the remote party sounds like, simulate faults (network drop, untrusted certificate, local network blocked,
 * wrong password, microphone denied). Works when the phone is in simulator mode.
 */
const props = defineProps({ phone: { type: Object, required: true } })
const { state, messages: S } = useSoftphone(props.phone)
const id = useId()
const from = ref('+15550100')
const name = ref('')
const settings = ref(null)

const simulator = computed(() => (state.value.mode === 'sim' ? props.phone.simulator : null))
const current = computed(() => settings.value ?? simulator.value?.settings ?? null)
const canRing = computed(() => Boolean(simulator.value) && state.value.status === 'ready')
const canHangup = computed(() => Boolean(simulator.value) && Boolean(state.value.incoming || state.value.current || state.value.consultation))

function ring() {
  simulator.value?.ring({ from: from.value || '+15550100', name: name.value || null, headers: { 'X-Simulated': 'yes' } })
}
function configure(patch) {
  settings.value = simulator.value?.configure(patch) ?? null
}
</script>

<template>
  <section class="sp-sim" data-sp-simulator>
    <h2 class="sp-sim__title">{{ S.sim.title }}</h2>
    <p class="sp-text">{{ S.sim.intro }}</p>
    <p v-if="state.status === 'off'" class="sp-banner sp-tone-neutral">{{ S.sim.off }}</p>
    <p v-else-if="state.mode === 'sip'" class="sp-banner sp-tone-neutral">{{ S.sim.notSim }}</p>

    <fieldset class="sp-sim__block" :disabled="!simulator">
      <legend>{{ S.sim.incomingTitle }}</legend>
      <div class="sp-row">
        <label class="sp-field" :for="`${id}-from`">
          <span class="sp-field__label">{{ S.sim.from }}</span>
          <input :id="`${id}-from`" v-model="from" class="sp-input" type="tel" autocomplete="off" data-sp-sim-from />
        </label>
        <label class="sp-field" :for="`${id}-name`">
          <span class="sp-field__label">{{ S.sim.fromName }}</span>
          <input :id="`${id}-name`" v-model="name" class="sp-input" type="text" autocomplete="off" />
        </label>
      </div>
      <div class="sp-row">
        <button type="button" class="sp-btn sp-btn--primary sp-btn--sm" :disabled="!canRing" data-sp-sim-ring @click="ring">{{ S.sim.ring }}</button>
        <button type="button" class="sp-btn sp-btn--secondary sp-btn--sm" :disabled="!canHangup" data-sp-sim-hangup @click="simulator.hangup()">{{ S.sim.remoteHangup }}</button>
      </div>
    </fieldset>

    <fieldset class="sp-sim__block" :disabled="!simulator">
      <legend>{{ S.sim.outcomeTitle }}</legend>
      <div class="sp-chips" role="radiogroup" :aria-label="S.sim.outcome.label">
        <label v-for="outcome in SIM_OUTCOMES" :key="outcome" class="sp-chip">
          <input type="radio" :name="`${id}-outcome`" :value="outcome" :checked="current?.outcome === outcome" :data-sp-sim-outcome="outcome" @change="configure({ outcome })" />
          {{ S.sim.outcome[outcome] }}
        </label>
      </div>
      <div class="sp-chips" role="radiogroup" :aria-label="S.sim.audio.label">
        <label v-for="audio in SIM_AUDIO" :key="audio" class="sp-chip">
          <input type="radio" :name="`${id}-audio`" :value="audio" :checked="current?.remoteAudio === audio" @change="configure({ remoteAudio: audio })" />
          {{ S.sim.audio[audio] }}
        </label>
      </div>
      <p class="sp-hint">{{ S.sim.echoHint }}</p>
    </fieldset>

    <fieldset class="sp-sim__block" :disabled="!simulator">
      <legend>{{ S.sim.faultsTitle }}</legend>
      <div class="sp-row">
        <button v-for="fault in SIM_FAULTS" :key="fault" type="button" class="sp-btn sp-btn--secondary sp-btn--sm" :data-sp-sim-fault="fault" @click="simulator.fail(fault)">{{ S.sim.faults[fault] }}</button>
        <button type="button" class="sp-btn sp-btn--secondary sp-btn--sm" data-sp-sim-recover @click="simulator.recover()">{{ S.sim.faults.recover }}</button>
      </div>
    </fieldset>
  </section>
</template>
