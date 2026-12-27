// Only the guest reverse proxy marks the HTML shell. The route alone never grants access.
export function isGuest(): boolean {
  return typeof document !== 'undefined' && document.documentElement?.dataset?.mode === 'guest'
}

export const appPath = (path: string) => isGuest() ? '/demo' + path : path
export const currentAppPath = () => location.pathname.slice(appPath('').length) || '/'
