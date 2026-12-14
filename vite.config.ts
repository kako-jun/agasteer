import { defineConfig } from 'vitest/config'
import { svelte } from '@sveltejs/vite-plugin-svelte'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  define: {
    __BUILD_DATE__: JSON.stringify(new Date().toISOString().split('T')[0]),
  },
  plugins: [
    svelte(),
    VitePWA({
      registerType: 'prompt',
      workbox: {
        globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
      },
      manifest: {
        name: 'Agasteer',
        short_name: 'Agasteer',
        description: 'A simple markdown note-taking app that syncs with GitHub or GitLab',
        theme_color: '#1a1a1a',
        background_color: '#46B278',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        icons: [
          {
            src: '/icon-192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: '/icon-512.png',
            sizes: '512x512',
            type: 'image/png',
          },
        ],
      },
    }),
  ],
  base: '/',
  test: {
    // GitLab のプロジェクト情報キャッシュ（#423）をテストごとに空にする
    setupFiles: ['src/test/reset-gitlab-cache.ts'],
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          codemirror: [
            'codemirror',
            '@codemirror/view',
            '@codemirror/state',
            '@codemirror/commands',
            '@codemirror/lang-markdown',
            '@codemirror/theme-one-dark',
          ],
          'markdown-tools': ['marked', 'dompurify'],
          i18n: ['svelte-i18n'],
        },
      },
    },
  },
})
