<script setup>
/**
 * DTMF keypad during a call (IVR menus on the other side): keys 0–9, *, #. While the pad has focus the keyboard dials
 * too; digits typed elsewhere on the page are not intercepted. Event: press(digit).
 */
defineProps({ messages: { type: Object, required: true } })
const emit = defineEmits(['press'])
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#']

function onKeydown(event) {
  if (event.altKey || event.ctrlKey || event.metaKey) return
  if (!KEYS.includes(event.key)) return
  event.preventDefault()
  emit('press', event.key)
}
</script>

<template>
  <div class="sp-pad" role="group" :aria-label="messages.keypad.label" @keydown="onKeydown">
    <button v-for="key in KEYS" :key="key" type="button" class="sp-pad__key" :aria-label="messages.keypad.digit(key)" @click="emit('press', key)">
      {{ key }}
    </button>
  </div>
</template>
