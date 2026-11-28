import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { fileURLToPath } from 'node:url'

// Один проект: браузерный клиент (Vite) и Node-сервер (tsc, см. tsconfig.server.json).
// В разработке клиент живёт на :5173 и проксирует /api на сервер :3000 —
// так cookie сессии остаются на одном источнике и CORS не нужен.
export default defineConfig({
  base: './',
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:3000',
        changeOrigin: false,
      },
    },
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts', 'server/**/*.test.ts', 'shared/**/*.test.ts', 'tests/**/*.test.ts'],
    // node:sqlite появился в Node 22.5 как экспериментальный модуль и ещё не
    // попал в список встроенных модулей Vite — грузим его напрямую, без бандлера.
    alias: {
      'node:sqlite': fileURLToPath(new URL('./tests/node-sqlite.ts', import.meta.url)),
    },
  },
})
