<script setup>
/**
 * Error banner body with steps and a link (accepting the PBX certificate). The link opens in a new tab; the host is
 * shown as text in case the click does not work and it has to be typed.
 *   info: { text, steps?: string[], link?: { href, label, host }, note? }
 */
defineProps({ info: { type: Object, required: true } })
</script>

<template>
  <div class="sp-help">
    <p v-if="info.text">{{ info.text }}</p>
    <ol v-if="info.steps?.length" class="sp-help__steps">
      <li v-for="(step, index) in info.steps" :key="index">{{ step }}</li>
    </ol>
    <p v-if="info.link" class="sp-help__link">
      <a :href="info.link.href" target="_blank" rel="noopener noreferrer" data-sp-cert-link>{{ info.link.label }}</a>
      <span class="sp-help__host">{{ info.link.host }}</span>
    </p>
    <p v-if="info.note" class="sp-help__note">{{ info.note }}</p>
  </div>
</template>
