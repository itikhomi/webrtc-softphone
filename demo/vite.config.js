import { fileURLToPath, URL } from 'node:url'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

const local = (path) => fileURLToPath(new URL(path, import.meta.url))

// The demo uses the workspace sources directly (hot reload while developing the packages).
export default defineConfig({
  base: './',
  plugins: [vue()],
  resolve: {
    alias: [
      { find: /^webrtc-softphone-vue\/style\.css$/, replacement: local('../packages/vue/src/style.css') },
      { find: /^webrtc-softphone-vue$/, replacement: local('../packages/vue/src/index.js') },
      { find: /^webrtc-softphone$/, replacement: local('../packages/core/src/index.js') },
    ],
  },
  server: { port: 5173, strictPort: false },
})
