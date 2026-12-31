import { useEffect, useRef, useState } from 'react'
import { getChatApproval } from '../api/approvals'
import type { ApprovalSource, ChatApproval } from '../api/contracts/approvals'
import type { McpProposalReview } from '../api/contracts/mcp'
import { asGuideChange } from '../api/guide'
import { ApiResponseError } from '../api/http'
import { approveMcpProposal, getMcpProposal, rejectMcpProposal, undoMcpGuide } from '../api/mcp'
import { confirmPendingAction, confirmWorkflowPendingActions, discardPendingAction, discardWorkflowPendingActions } from '../api/pending-actions'
import { asRecord, failureState, proposalState, reviewOperations } from '../components/mcp-approval-review'
import { generateId } from './chat-utils'
import { useApprovalActivity } from './useApprovalActivity'
import { useApprovalRefresh, type AcceptScope } from './useApprovalSummary'

type Detail = { csrf: string; clockOffset: number; reviewed?: Record<string, unknown>[] } & (
  | { source: 'mcp'; proposal: McpProposalReview }
  | { source: 'chat'; chat: ChatApproval }
)

function requestFailure(reason: unknown) {
  if (!(reason instanceof ApiResponseError)) return null
  return failureState(asRecord(asRecord(reason.data)?.error)?.code) ?? (reason.status === 410 ? 'expired' : null)
}

async function readDetail(source: ApprovalSource, id: string, signal: AbortSignal): Promise<Detail> {
  if (source === 'chat') {
    const chat = await getChatApproval(id, signal)
    return { source, chat, csrf: chat.csrf_token, clockOffset: Date.parse(chat.now) - Date.now() }
  }
  const { proposal, csrf_token: csrf, now } = await getMcpProposal(id, signal)
  const server = now && Date.parse(now)
  return { source, proposal, csrf, clockOffset: server ? server - Date.now() : 0 }
}

function detailStatus(detail: Detail) {
  const now = Date.now() + detail.clockOffset
  if (detail.source === 'mcp') return proposalState(detail.proposal, now)
  const { item, actions } = detail.chat
  if (item.state === 'active' && Date.parse(item.expires_at) <= now) return 'expired'
  if (item.state === 'published') return 'succeeded'
  if (item.state === 'publishing') return 'dispatching'
  if ((item.state === 'failed' || item.state === 'invalidated') && actions.length === 1) {
    return failureState(actions[0].failure_code) ?? item.state
  }
  return item.state
}

export function chatReview(action: ChatApproval['actions'][number]) {
  return asRecord(asRecord(action.display_summary)?.review)
}

function hasLedgerReview(review: Record<string, unknown> | null) {
  if (!review || asRecord(review.validation)?.status !== 'validated') return false
  const operations = reviewOperations(review)
  return !!operations.length && typeof review.diff === 'string' && !!review.diff.trim()
    && operations.every(operation => typeof operation.kind === 'string')
}

export function canDecide(detail: Detail): boolean {
  if (!detail.csrf || detailStatus(detail) !== 'active') return false
  if (detail.source === 'chat') {
    const { actions, item } = detail.chat
    return !!item.conversation_id && actions.length > 0 && actions.every(action =>
      action.state === 'active' && action.workflow_id === item.id && !!action.payload_digest
      && !action.reconciliation_required && hasLedgerReview(chatReview(action)))
  }
  const { review, action_type } = detail.proposal
  if (action_type !== 'guide_change') return hasLedgerReview(review)
  return !!(asGuideChange(review?.guide) && typeof review?.diff === 'string' && review.diff.trim()
    && asRecord(review.validation)?.status === 'CLEAN')
}

// Keep only the presentation the owner already saw. Never copy credentials,
// executable actions or an old "active" status into a publication receipt.
function withReviewedContent(previous: Detail | undefined, next: Detail): Detail {
  const state = detailStatus(next)
  if (!previous || !['queued', 'dispatching', 'succeeded', 'rejected'].includes(state)) return next
  // Only a definitive dismissal of every reviewed member may keep a local preview.
  if (state === 'rejected' && (next.source === 'mcp' ? !!next.proposal.operation :
    next.chat.actions.some(action => action.state !== 'discarded' || action.reconciliation_required))) return next
  const before = previous.source === 'chat' ? previous.chat.target : previous.proposal.target
  const after = next.source === 'chat' ? next.chat.target : next.proposal.target
  if (before.repository_id !== after.repository_id || before.branch !== after.branch
    || before.base_head_sha !== after.base_head_sha) return next

  if (previous.source === 'chat' && next.source === 'chat') {
    const { chat } = previous
    const updated = next.chat
    if (chat.item.id !== updated.item.id || chat.item.conversation_id !== updated.item.conversation_id
      || chat.scope.revision !== updated.scope.revision || chat.actions.length !== updated.actions.length
      || !chat.actions.every((action, i) => action.id === updated.actions[i].id && action.payload_digest
        && action.payload_digest === updated.actions[i].payload_digest)) return next
    const reviewed = previous.reviewed ?? (canDecide(previous) && chat.actions.map(chatReview))
    if (reviewed && reviewed.every(value => value !== null)) return { ...next, reviewed }
  }
  if (previous.source === 'mcp' && next.source === 'mcp') {
    const { proposal } = previous
    const updated = next.proposal
    if (!proposal.digest || proposal.id !== updated.id || proposal.digest !== updated.digest
      || !proposal.review_revision || proposal.review_revision !== updated.review_revision
      || proposal.action_type !== updated.action_type || !proposal.target.config_revision
      || proposal.target.config_revision !== updated.target.config_revision) return next
    const reviewed = previous.reviewed ?? (canDecide(previous) && proposal.review && [proposal.review])
    if (reviewed) return { ...next, reviewed }
  }
  return next
}

async function decideChat(chat: ChatApproval, approve: boolean) {
  const { actions, item, csrf_token } = chat
  const key = generateId()
  if (actions.length === 1) {
    const submit = approve ? confirmPendingAction : discardPendingAction
    return submit(item.conversation_id!, actions[0].id, key, csrf_token)
  }
  const submit = approve ? confirmWorkflowPendingActions : discardWorkflowPendingActions
  return submit(item.id, key, actions, csrf_token)
}

// One keyed instance owns exactly one proposal. Only the authenticated status
// read is retried. Changing tabs or leaving the page never dispatches a write.
export function useApprovalDetail(source: ApprovalSource, id: string, onUndo: (id: string) => void, acceptScope?: AcceptScope) {
  const { busy, activity } = useApprovalActivity(source, id)
  const { visible, revision, refresh } = useApprovalRefresh(true)
  const [detail, setDetail] = useState<Detail>()
  const [failure, setFailure] = useState<string>()
  const [lost, setLost] = useState(false)
  const [loading, setLoading] = useState(true)
  const [approvedHere, setApprovedHere] = useState(false)
  const [undoError, setUndoError] = useState(false)
  const [decision, setDecision] = useState(0)
  const published = useRef<Detail>()
  const mounted = useRef(false)
  const reading = useRef<AbortController>()
  const state = detail ? detailStatus(detail) : failure
  const chat = detail?.source === 'chat' ? detail.chat : undefined
  const proposal = detail?.source === 'mcp' ? detail.proposal : undefined
  const reviewedGuide = proposal?.action_type === 'guide_change' && asGuideChange(detail?.reviewed?.[0]?.guide)
  const undoable = approvedHere && !!reviewedGuide && !reviewedGuide.deleted && state === 'succeeded'
  const item = chat?.item ?? proposal
  const continuing = state === 'succeeded' && chat?.item.run_state === 'processing'
  const previousState = useRef<string>()
  useEffect(() => {
    if (!state) return
    const observed = continuing ? 'continuing' : state
    if (previousState.current && previousState.current !== observed) {
      activity.notify({ source, id, origin: 'status', conversationId: chat?.item.conversation_id })
    }
    previousState.current = observed
  }, [state, continuing, source, id, chat?.item.conversation_id, activity])

  useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false }
  }, [])

  useEffect(() => {
    if (!visible) {
      published.current = undefined
      setApprovedHere(false)
      setDetail(undefined)
      return
    }
    if (busy) return
    const controller = new AbortController()
    reading.current = controller
    // An MCP POST can itself return a definitive receipt or operation ID.
    if (published.current) {
      const receipt = published.current
      if (receipt.source === 'mcp' && (!acceptScope || acceptScope(receipt.proposal.target))) {
        setDetail(previous => withReviewedContent(previous, receipt))
      } else {
        setDetail(undefined)
        setFailure('unknown')
      }
      published.current = undefined
      setLoading(false)
      return
    }
    setLoading(true)
    queueMicrotask(() => {
      if (controller.signal.aborted) return
      void readDetail(source, id, controller.signal).then(result => {
        if (controller.signal.aborted) return
        const scope = result.source === 'chat' ? result.chat.scope : result.proposal.target
        if (acceptScope && !acceptScope(scope)) {
          setDetail(undefined)
          setFailure('unknown')
          return
        }
        setDetail(previous => withReviewedContent(previous, result))
        setFailure(undefined)
        if (detailStatus(result) !== 'active') setLost(false)
      }, reason => {
        if (controller.signal.aborted) return
        setDetail(undefined)
        setFailure(requestFailure(reason) ?? 'unknown')
      }).finally(() => {
        if (!controller.signal.aborted) setLoading(false)
      })
    })
    return () => controller.abort()
  }, [source, id, busy, visible, revision, decision, acceptScope])

  useEffect(() => {
    if (!visible || !detail || busy || loading || !item) return
    if (state === 'active') {
      const ms = Date.parse(item.expires_at) - Date.now() - detail.clockOffset
      const timer = window.setTimeout(refresh, Math.max(0, Math.min(2147483647, ms + 1)))
      return () => window.clearTimeout(timer)
    }
    if (state !== 'queued' && state !== 'dispatching' && state !== 'preparing' && !continuing) return
    const timer = window.setTimeout(refresh, 2500)
    return () => window.clearTimeout(timer)
  }, [busy, visible, loading, detail, state, continuing, item, refresh])

  async function resolve(kind: 'approve' | 'reject' | 'undo') {
    if (!detail || busy || loading || lost || !visible) return
    if (kind === 'undo' ? !(proposal && undoable && state === 'succeeded') : !canDecide(detail)) return
    const settle = activity.begin({ source, id, origin: 'detail', conversationId: chat?.item.conversation_id })
    if (!settle) return
    reading.current?.abort()
    setApprovedHere(false)
    setUndoError(false)
    try {
      if (kind === 'undo') {
        const result = await undoMcpGuide(id, detail.csrf)
        if (!/^[a-zA-Z0-9_-]{1,160}$/.test(result.proposal.id) || result.proposal.id === id) throw new Error('Invalid reversal')
        if (mounted.current) onUndo(result.proposal.id)
      } else if (detail.source === 'chat') {
        // The conversation owns the timeline and any automatic continuation.
        // Re-read this exact workflow, never the current conversation's latest.
        await decideChat(detail.chat, kind === 'approve')
      } else {
        const result = kind === 'approve' ? await approveMcpProposal(id, detail.csrf) : await rejectMcpProposal(id, detail.csrf)
        if (result.proposal.id !== id || result.proposal.status === 'active') throw new Error('Invalid decision')
        if (!mounted.current) return
        setApprovedHere(kind === 'approve' && !document.hidden)
        if (!document.hidden) published.current = {
          source: 'mcp', csrf: detail.csrf, clockOffset: detail.clockOffset, proposal: result.proposal,
        }
      }
    } catch (reason) {
      if (!mounted.current) return
      if (kind === 'undo') setUndoError(true)
      else {
        setFailure(requestFailure(reason) ?? 'unknown')
        setLost(true)
      }
    } finally {
      if (mounted.current) {
        setLoading(true)
        setDecision(value => value + 1)
      }
      settle()
    }
  }

  return {
    detail, state, chat, proposal, busy, loading, undoError, undoable, lost, visible,
    ready: !!detail && !lost && canDecide(detail),
    resolve,
    retry() {
      if (busy || loading) return
      setLoading(true)
      setLost(false)
      refresh()
    },
  }
}
