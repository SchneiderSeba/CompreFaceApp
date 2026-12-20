import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const loopback = 'http://localhost:3000'
const sameOrigin = process.env.VITE_API_SAME_ORIGIN === 'true'
const target = process.env.API_PROXY_TARGET || loopback
if (sameOrigin) {
  const upstream = new URL(target)
  if (!process.env.API_PROXY_TARGET || !['http:', 'https:'].includes(upstream.protocol) ||
      upstream.origin !== target || upstream.username || upstream.password) {
    throw new Error('API_PROXY_TARGET debe indicar el origen exacto del backend')
  }
}
const hosts = (process.env.FRONTEND_ALLOWED_HOSTS || '').split(',').map(host => host.trim()).filter(Boolean)
const paths = ['/api', '/csrf-token', '/kiosk', '/admin/kiosks', '/admin/checkins', '/recognize-face', '/recognize', '/capture']
const proxy = (upstream: string) => Object.fromEntries(paths.map(prefix => [
  `^${prefix}(?:/|\\?|$)`,
  { target: upstream, changeOrigin: true, timeout: 25_000, proxyTimeout: 25_000 }
]))

export default defineConfig({
  plugins: [
    react({
      babel: {
        plugins: [['babel-plugin-react-compiler']],
      },
    }),
  ],
  server: { proxy: proxy(loopback) },
  preview: { allowedHosts: hosts, proxy: proxy(target) },
})
