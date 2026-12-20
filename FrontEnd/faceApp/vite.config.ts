import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

// https://vite.dev/config/
export default defineConfig({
  plugins: [
    react({
      babel: {
        plugins: [['babel-plugin-react-compiler']],
      },
    }),
  ],
  server: {
    allowedHosts: true
  },
  preview: {
    proxy: Object.fromEntries(
      ['/api', '/csrf-token', '/kiosk', '/admin/kiosks', '/admin/checkins', '/recognize-face', '/capture']
        .map(prefix => [prefix, 'http://localhost:3000'])
    ),
  },
})
