import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

export default defineConfig({
  // Set VITE_BASE_PATH=/repo-name/ when hosting under a subpath (GitHub Pages).
  // Defaults to "/" so dev, preview and Vercel root deployments are unaffected.
  base: process.env.VITE_BASE_PATH || '/',
  plugins: [
    react(),
    tailwindcss(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg'],
      manifest: {
        name: 'SRA Carpets — Business Management System',
        short_name: 'SRA Carpets',
        description: 'Offline-first business management system for SRA Carpets main shop and retail counters',
        theme_color: '#142B4A',
        background_color: '#F5F7F9',
        display: 'standalone',
        icons: [
          {
            src: 'favicon.svg',
            sizes: 'any',
            type: 'image/svg+xml',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        globPatterns: ['**/*.{js,css,html,svg,png,woff2}'],
        maximumFileSizeToCacheInBytes: 5 * 1024 * 1024,
        // A new build must take over immediately, without the shop having to
        // clear caches or open a private tab.
        skipWaiting: true,
        clientsClaim: true,
        cleanupOutdatedCaches: true,
        navigateFallback: 'index.html',
        // the escape hatch must always come from the network, never the cache
        navigateFallbackDenylist: [/reset\.html/],
        globIgnores: ['**/reset.html'],
      },
    }),
  ],
  server: {
    host: '0.0.0.0',
    port: 5173,
    allowedHosts: true,
  },
  preview: {
    host: '0.0.0.0',
    port: 4173,
    allowedHosts: true,
  },
})
