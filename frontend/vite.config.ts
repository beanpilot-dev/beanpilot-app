import react from '@vitejs/plugin-react'
import { defineConfig, type ServerOptions } from 'vite'

export function developmentServer(origin?: string): ServerOptions {
  let app: URL | undefined
  if (origin) {
    try {
      app = new URL(origin)
      const authority = /^https?:\/\/([^/?#]+)\/?$/i.exec(origin)?.[1]
      if (!authority || /[@%*,\\\s]/.test(origin) || app.port === '0' || app.hostname.startsWith('.')
        || authority.toLowerCase().replace(/:\d+$/, '') !== app.hostname) {
        throw new Error()
      }
    } catch {
      throw new Error('Expected an HTTP(S) app origin without credentials or a path')
    }
  }

  const hostname = app?.hostname ?? 'localhost'
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(hostname)
  // Auth and discovery keep their public paths. MCP checks Host including the port.
  const upstream = { target: 'http://127.0.0.1:9000', changeOrigin: false }
  return {
    host: loopback ? hostname.replace(/[\[\]]/g, '') : true,
    port: Number(app?.port || 3000),
    strictPort: true,
    allowedHosts: loopback ? [] : [hostname],
    proxy: {
      '^/\\.well-known/(oauth-protected-resource|oauth-authorization-server|openid-configuration)(/|\\?|$)': upstream,
      '^/api/auth(/|\\?|$)': upstream,
      '/api/': {
        ...upstream,
        rewrite: path => path.slice('/api'.length),
      },
    },
  }
}

export default defineConfig(({ command }) => ({
  plugins: [react()],
  server: command === 'serve' ? developmentServer(process.env.FRONTEND_URL || process.env.BETTER_AUTH_URL) : undefined,
}))
