/** Only used for redirects returned by the server's signed OAuth flow. */
export function oauthRedirectTarget(value: string, appOrigin: string): string {
  const authority = /^https?:\/\/([^/?#]+)/i.exec(value)?.[1]
  if ((!authority && !/^\/(?!\/)/.test(value)) || (authority && /[@%*,]/.test(authority))
    || /[\s\\#\u0000-\u001f\u007f]/.test(value)) throw new Error('Invalid OAuth redirect')
  const target = new URL(value, appOrigin)
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(target.hostname)
  if (loopback && authority && authority.toLowerCase().replace(/:\d+$/, '') !== target.hostname) throw new Error('Invalid OAuth redirect')
  if (target.username || target.password || target.port === '0'
    || (target.protocol !== 'https:' && !(target.protocol === 'http:' && (target.origin === appOrigin || loopback)))) {
    throw new Error('Invalid OAuth redirect')
  }
  return target.toString()
}
