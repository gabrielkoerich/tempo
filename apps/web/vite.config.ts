import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    // Mirrors what nginx does in the container, so dev and production are both
    // same-origin and the session cookie behaves identically in each
    proxy: {
      '/api': {
        target: process.env.VITE_API_TARGET ?? 'http://localhost:8787',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ''),
      },
    },
  },
  build: {
    outDir: 'dist',
    // No sourcemap in the built bundle.
    //
    // It carried no secret, which was checked rather than assumed, but it
    // served four megabytes of the original TypeScript to anyone who asked,
    // comments included. Those comments say where every guard is and why, and
    // nothing here consumes a map: no error reporter, no upload step. The dev
    // server keeps its own maps, which this setting does not touch.
    sourcemap: false,
  },
})
