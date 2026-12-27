export type AppRoute =
  | { kind: 'overview' }
  | { kind: 'mcp' }
  | { kind: 'models' }
  | { kind: 'playground' }
  | { kind: 'onboarding' }
  | { kind: 'admin' }
  | { kind: 'conversation'; conversationId: string }

export function parseAppRoute(pathname: string): AppRoute {
  if (pathname === '/models') return { kind: 'models' }
  if (pathname === '/mcp') return { kind: 'mcp' }
  if (pathname === '/admin') return { kind: 'admin' }
  if (pathname === '/onboarding') return { kind: 'onboarding' }
  if (pathname === '/playground') return { kind: 'playground' }
  if (pathname.startsWith('/conversations/')) {
    const [, , rawId] = pathname.split('/')
    try {
      if (rawId) return { kind: 'conversation', conversationId: decodeURIComponent(rawId) }
    } catch {
      return { kind: 'overview' }
    }
  }
  return { kind: 'overview' }
}

export function conversationPath(conversationId: string): string {
  return `/conversations/${encodeURIComponent(conversationId)}`
}

export function workspaceRouteRedirect(
  route: AppRoute,
  workspaceStatus: string | null,
  setupStatus: string | null = null,
  preserveOnboardingReturn = false,
): '/' | '/onboarding' | null {
  if (route.kind === 'admin' || route.kind === 'mcp' || workspaceStatus === null) return null
  if (route.kind === 'onboarding' && preserveOnboardingReturn) return null
  if (workspaceStatus === 'ready') {
    return route.kind === 'onboarding' ? '/' : null
  }
  const setupCompleted = setupStatus === 'completed'
  if (setupCompleted) return route.kind === 'onboarding' && !preserveOnboardingReturn ? '/' : null
  return route.kind === 'onboarding' ? null : '/onboarding'
}
