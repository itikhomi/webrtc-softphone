import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'

// Library build: dist/index.js (ESM) and dist/style.css; vue and webrtc-softphone stay external.
export default defineConfig({
  plugins: [vue()],
  build: {
    lib: {
      entry: 'src/index.js',
      formats: ['es'],
      fileName: () => 'index.js',
      cssFileName: 'style',
    },
    rollupOptions: {
      external: ['vue', 'webrtc-softphone', /^webrtc-softphone\//],
    },
    sourcemap: true,
  },
})
