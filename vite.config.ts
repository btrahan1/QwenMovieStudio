import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  root: '.',
  build: {
    rollupOptions: {
      input: {
        'face-test': resolve(__dirname, 'face-test.html'),
        stage3d: resolve(__dirname, 'stage3d.html'),
        index: resolve(__dirname, 'index.html'),
      },
    },
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:4000',
      '/assets': 'http://localhost:4000',
    },
  },
});