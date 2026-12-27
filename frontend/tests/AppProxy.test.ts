import { describe, expect, it } from 'vitest'
import { developmentServer } from '../vite.config'

describe('application development proxy', () => {
  it('uses the loopback defaults and adds only an explicitly configured hostname', () => {
    expect(developmentServer()).toMatchObject({ host: 'localhost', allowedHosts: [], port: 3000, strictPort: true })
    expect(developmentServer('http://127.0.0.1:3100')).toMatchObject({ host: '127.0.0.1', port: 3100 })
    expect(developmentServer('http://[::1]:3200')).toMatchObject({ host: '::1', port: 3200 })
    expect(developmentServer('https://books.example.test:8443/')).toMatchObject({
      allowedHosts: ['books.example.test'], port: 8443, strictPort: true,
    })
  })

  it.each([
    'https://*.test', 'https://.test', 'https://books.test:0', 'http://127.1',
    'https://user@books.test', 'https://books.test/docs', 'https://books.test?',
    'https://books.test#', 'file:///tmp', 'http://host.test\n',
  ])('does not trust %s as the app origin', origin => {
    expect(() => developmentServer(origin)).toThrow('Expected an HTTP(S) app origin')
  })

  it.each([
    ['/api/auth/get-session?fresh=1', '/api/auth/get-session?fresh=1'],
    ['/api/auth/oauth2/authorize', '/api/auth/oauth2/authorize'],
    ['/.well-known/oauth-authorization-server/api/auth', '/.well-known/oauth-authorization-server/api/auth'],
    ['/.well-known/openid-configuration?test=1', '/.well-known/openid-configuration?test=1'],
    ['/.well-known/oauth-protected-resource/api/mcp/c/id', '/.well-known/oauth-protected-resource/api/mcp/c/id'],
    ['/api/invite-requests', '/invite-requests'],
    ['/api/mcp/c/id?test=1', '/mcp/c/id?test=1'],
    ['/api/chat', '/chat'],
    ['/api/authentication', '/authentication'],
  ])('proxies %s to srv with its public authority', (path, expected) => {
    const route = Object.entries(developmentServer().proxy ?? {}).find(([pattern]) =>
      pattern.startsWith('^') ? new RegExp(pattern).test(path) : path.startsWith(pattern))?.[1]
    expect(route).toMatchObject({ target: 'http://127.0.0.1:9000', changeOrigin: false })
    if (typeof route === 'object') expect(route.rewrite?.(path) ?? path).toBe(expected)
  })
})
