import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
// The app imports the shared core lib from ../agent/src and reads ../deployments + ../docs/proof at build time.
export default defineConfig({
  plugins: [react()],
  resolve: { dedupe: ['viem'] },
  server: { host: '127.0.0.1', port: 5288, strictPort: true, fs: { allow: ['..'] }, proxy: { '/api/agent': 'http://127.0.0.1:5289' } },
  preview: { host: '127.0.0.1', port: 5288, strictPort: true },
});
