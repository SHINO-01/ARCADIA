import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'

// the API behind the dev server: a local backend, or any running stack (ARCADIA_URL=http://localhost:8080 npx vite)
const api = process.env.ARCADIA_URL ?? 'http://localhost:8000'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  // maplibre-gl ships its own worker; pre-bundling it breaks the worker URL in dev
  optimizeDeps: { exclude: ['maplibre-gl'] },
  server: {
    port: 5173,
    proxy: {
      '/api': { target: api, changeOrigin: true },
      '/ws': { target: api.replace(/^http/, 'ws'), ws: true },
    },
  },
  build: {
    target: 'es2022',
    sourcemap: false,
    // MapLibre GL alone is ~900 kB minified; it lives in its own 'map' chunk
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (/node_modules\/(maplibre-gl|@turf)/.test(id)) return 'map'
        },
      },
    },
  },
})
