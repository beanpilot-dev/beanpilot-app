import type { ApprovalSource } from './api/contracts/approvals'

export type AppRoute =
  | { kind: 'overview' }
  | { kind: 'approvals' }
  | { kind: 'approval'; source: ApprovalSource; id: string }
  | { kind: 'mcp' }
  | { kind: 'guide' }
  | { kind: 'models' }
  | { kind: 'playground' }
  | { kind: 'onboarding' }
  | { kind: 'admin' }
  | { kind: 'conversation'; conversationId: string }

export function parseAppRoute(pathname: string, hash = ''): AppRoute {
  if (pathname === '/approvals') return { kind: 'approvals' }
  const approval = /^\/approvals\/(chat|mcp)\/([a-zA-Z0-9_-]{1,160})$/.exec(pathname)
  if (approval) return { kind: 'approval', source: approval[1] as ApprovalSource, id: approval[2] }
  if (pathname === '/models') return { kind: 'models' }
  if (pathname === '/ledger-guide' || (pathname === '/mcp' && hash === '#ledger-guide')) return { kind: 'guide' }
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

export function conversationReviewPath(conversationId: string, workflowId: string): string {
  return conversationPath(conversationId) + '#review-' + encodeURIComponent(workflowId)
}

// An invalid review link is still an explicit target. Never interpret it
// as permission to select another review in this conversation.
export function reviewTargetFromHash(hash: string): string | undefined {
  if (!hash.startsWith('#review-')) return undefined
  return /^#review-([a-zA-Z0-9_-]{1,160})$/.exec(hash)?.[1] ?? ''
}

export function approvalPath(source: ApprovalSource, id: string): string {
  return `/approvals/${source}/${encodeURIComponent(id)}`
}

export function workspaceRouteRedirect(
  route: AppRoute,
  workspaceStatus: string | null,
  setupStatus: string | null = null,
  preserveOnboardingReturn = false,
): '/' | '/onboarding' | null {
  if (route.kind === 'admin' || route.kind === 'mcp' || route.kind === 'approvals'
    || route.kind === 'approval' || workspaceStatus === null) return null
  if (route.kind === 'onboarding' && preserveOnboardingReturn) return null
  if (workspaceStatus === 'ready') {
    return route.kind === 'onboarding' ? '/' : null
  }
  const setupCompleted = workspaceStatus !== 'setting_up' && setupStatus === 'completed'
  if (setupCompleted) return route.kind === 'onboarding' && !preserveOnboardingReturn ? '/' : null
  return route.kind === 'onboarding' ? null : '/onboarding'
}
