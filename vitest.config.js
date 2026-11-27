import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  plugins: [vue()],
  test: {
    projects: [
      {
        extends: true,
        test: { name: 'core', include: ['packages/core/test/**/*.test.js'], environment: 'node' },
      },
      {
        extends: true,
        test: { name: 'vue', include: ['packages/vue/test/**/*.test.js'], environment: 'happy-dom' },
      },
    ],
  },
})
