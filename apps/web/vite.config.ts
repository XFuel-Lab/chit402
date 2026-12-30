import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react-swc';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 3000,
    strictPort: false,
    // Windows: some setups resolve localhost poorly; 0.0.0.0 + http://127.0.0.1:PORT is reliable
    host: true,
    proxy: {
      '/v1/receipts/check': {
        target: 'http://127.0.0.1:3002',
        changeOrigin: true,
      },
      '/v1/receipts/feedback': {
        target: 'http://127.0.0.1:3002',
        changeOrigin: true,
      },
      '/pack-receipt': {
        target: 'https://api.chit402.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/pack-receipt/, '/receipt'),
      },
      '/receipt': {
        target: 'https://api.chit402.com',
        changeOrigin: true,
      },
    },
  },
  preview: {
    allowedHosts: ['www.chit402.com', 'chit402.com', 'localhost', '127.0.0.1'],
    proxy: {
      '/pack-receipt': {
        target: 'https://api.chit402.com',
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/pack-receipt/, '/receipt'),
      },
      '/receipt': {
        target: 'https://api.chit402.com',
        changeOrigin: true,
      },
    },
  },
  build: { outDir: 'dist', sourcemap: true },
});
