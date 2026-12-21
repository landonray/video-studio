import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => {
  const env = { ...loadEnv(mode, process.cwd(), ''), ...process.env };
  const apiTarget = `http://localhost:${env.PORT || 4305}`;
  return {
    root: 'client',
    plugins: [react()],
    build: { outDir: '../dist/client', emptyOutDir: true },
    server: {
      host: env.HOST || '0.0.0.0',
      port: Number(env.VITE_PORT || 5305),
      strictPort: true,
      proxy: {
        '/api': { target: apiTarget, changeOrigin: false },
        '/auth': { target: apiTarget, changeOrigin: false },
      },
    },
  };
});
