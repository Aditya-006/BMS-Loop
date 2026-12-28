import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// The browser only calls /api/*. In development Vite forwards those requests
// to the local API server (npm run server); on Vercel they go to api/index.js.
const verifier = process.env.API_URL || 'http://127.0.0.1:8787'

export default defineConfig({
  plugins: [react()],
  server: { proxy: { '/api': { target: verifier, changeOrigin: true } } },
  preview: { proxy: { '/api': { target: verifier, changeOrigin: true } } },
})
