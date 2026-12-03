import { resolve } from 'path'
import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import basicSsl from '@vitejs/plugin-basic-ssl'

export default defineConfig({
  base: '/',
  root: resolve('src/renderer'),
  build: {
    outDir: resolve('dist'),
    emptyOutDir: true
  },
  // VITE_LAN_HTTPS serves the dev server over HTTPS with a self-signed cert so
  // it can be opened from a phone on the LAN: getUserMedia (the QR scanner's
  // camera) only works in a secure context on any origin other than localhost.
  plugins: [vue(), ...(process.env.VITE_LAN_HTTPS === 'true' ? [basicSsl()] : [])],
  resolve: {
    alias: {
      '@renderer': resolve('src/renderer/src'),
      '@shared': resolve('src/shared'),
      '@browser': resolve('src/browser')
    }
  },
  server: {
    proxy: {
      '/ollama': {
        target: 'http://127.0.0.1:11434',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/ollama/, '')
      }
    }
  }
})
