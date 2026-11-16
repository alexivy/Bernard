import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';

export default defineConfig({
  root: fileURLToPath(new URL('.', import.meta.url)),
  build: {
    outDir: fileURLToPath(new URL('../../../.build/webchat', import.meta.url)),
    emptyOutDir: true,
    sourcemap: false,
    rolldownOptions: {
      onLog(level, log, handler) {
        // This is a browser-only app; dependency React Server Component directives have no runtime role.
        if (log.code === 'MODULE_LEVEL_DIRECTIVE' && log.message.includes('use client')) return;
        handler(level, log);
      },
    },
  },
  server: { host: '127.0.0.1' },
});
