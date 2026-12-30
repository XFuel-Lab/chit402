import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react-swc';

function packReceiptProxy() {
  return {
    target: 'https://api.chit402.com',
    changeOrigin: true,
    rewrite: (path: string) => path.replace(/^\/pack-receipt/, '/receipt'),
    configure(proxy: { on: (event: string, listener: (proxyRes: { headers: { location?: string } }) => void) => void }) {
      proxy.on('proxyRes', (proxyRes) => {
        const location = proxyRes.headers.location;
        if (!location) return;
        proxyRes.headers.location = location
          .replace('https://api.chit402.com/receipt/', '/pack-receipt/')
          .replace(/^\/receipt\//, '/pack-receipt/');
      });
    },
  };
}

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
      '/pack-receipt': packReceiptProxy(),
    },
  },
  preview: {
    allowedHosts: ['www.chit402.com', 'chit402.com', 'localhost', '127.0.0.1'],
    proxy: {
      '/pack-receipt': packReceiptProxy(),
    },
  },
  build: { outDir: 'dist', sourcemap: true },
});
