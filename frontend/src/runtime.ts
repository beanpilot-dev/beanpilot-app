// Only the guest reverse proxy marks the HTML shell. The route alone never grants access.
export function isGuest(): boolean {
  return typeof document !== 'undefined' && document.documentElement?.dataset?.mode === 'guest'
}

export const appPath = (path: string) => isGuest() ? '/demo' + path : path
export const currentAppPath = () => location.pathname.slice(appPath('').length) || '/'
export const currentAppLocation = () => currentAppPath() + location.search + location.hash

// Set once before React mounts. Owner chat never trusts a cached review
// across a reload, a server restart or a binding change.
let ownerRuntime = false
export function setOwnerRuntime(value: boolean) { ownerRuntime = value }
export function isOwnerRuntime() { return ownerRuntime }
