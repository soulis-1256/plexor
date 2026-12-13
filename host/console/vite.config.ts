import { defineConfig } from 'vite';
import solidPlugin from 'vite-plugin-solid';

const consolePort = process.env.CONSOLE_PORT ?? '3000';
const vitePort = Number(process.env.VITE_PORT ?? '5173');

export default defineConfig({
  plugins: [solidPlugin()],
  build: {
    outDir: '../../build/console-dist',
    emptyOutDir: true,
    target: 'es2022',
  },
  server: {
    host: '0.0.0.0',
    port: vitePort,
    strictPort: true,
    proxy: {
      '/api': {
        target: `http://127.0.0.1:${consolePort}`,
        changeOrigin: false,
        timeout: 0,
        proxyTimeout: 0,
      },
    },
  },
});
