import { useEffect, useRef } from 'react'
import {
  ArrowLeft, ArrowUpRight, Cable, CheckCircle2, ChevronDown, CircleMinus, Clock,
  GitBranch, GitCommitHorizontal, MessageSquare, TriangleAlert,
} from 'lucide-react'
import type { ApprovalSource, ChatApproval } from '../api/contracts/approvals'
import { asGuideChange } from '../api/guide'
import { approvalPath, conversationReviewPath } from '../app-navigation'
import { chatReview, useApprovalDetail } from '../hooks/useApprovalDetail'
import type { AcceptScope } from '../hooks/useApprovalSummary'
import { appPath } from '../runtime'
import { t } from '../i18n'
import { ApprovalActions } from './ApprovalActions'
import { approvalHeading, mcpReviewTitle, RefreshApproval } from './ApprovalHeading'
import { Brand } from './Brand'
import { GuideReviewCard } from './GuideReviewCard'
import { FileChanges, LedgerChangeReview } from './LedgerChangeReview'
import { operationTitle, proposalCopy, reviewOperations, reviewValue } from './mcp-approval-review'

export function OperationReview({ operation, fileDiff }: { operation: Record<string, unknown>; fileDiff?: string }) {
  const before = typeof operation.old_directive === 'string' ? operation.old_directive : null
  const after = typeof operation.new_directive === 'string' ? operation.new_directive : null
  const diff = typeof operation.diff === 'string' ? operation.diff : null
  const title = operationTitle(operation)
  const omitted = new Set(['owner', 'repository', 'branch', 'base_head_sha', 'kind', 'title', 'summary', 'operations', 'validation', 'target_files', 'diff', 'old_directive', 'new_directive'])
  const extra = Object.entries(operation).filter(([key]) => !omitted.has(key))
  return <article className="mcp-review__operation">
    <h3>{[before, after, diff].includes(title) ? t('mcpApproval.change') : title}</h3>
    {before && <><p className="mcp-review__label">{t('mcpApproval.before')}</p><pre>{before}</pre></>}
    {after && <><p className="mcp-review__label">{t('mcpApproval.after')}</p><pre>{after}</pre></>}
    {diff && diff !== after && diff !== before && diff !== fileDiff && <pre aria-label={t('mcpApproval.exact')}>{diff}</pre>}
    {extra.length > 0 && <details open={Boolean(operation.warning || operation.risk)}><summary>{t('mcpApproval.additional')}</summary><dl>{extra.map(([key, value]) => <div key={key}><dt>{key.replace(/_/g, ' ')}</dt><dd className="mcp-review__value">{reviewValue(value)}</dd></div>)}</dl></details>}
  </article>
}

export { LedgerDiff } from './LedgerChangeReview'

function detailCopy(state: string) {
  if (state === 'reconciliation_required') {
    return { title: t('mcpApproval.reconciliation_required'), body: t('approvals.reconciliationBody') }
  }
  if (state === 'partial' || state === 'superseded' || state === 'invalidated'
    || state === 'unverified' || state === 'preparing') {
    return { title: t(`approvals.${state}`), body: t(`approvals.${state}Body`) }
  }
  return proposalCopy(state)
}

function ChangeReview({ review, reviewed }: { review: Record<string, unknown>; reviewed: boolean }) {
  const operations = reviewOperations(review)
  const diff = review.diff
  const label = t(reviewed ? 'approvals.reviewed' : 'approvals.diff')
  if (review.impact && typeof diff === 'string') {
    return <LedgerChangeReview operations={operations} impact={review.impact} diff={diff} diffLabel={label} expandDiff />
  }
  // Legacy previews may only have per-operation text. Keep it unless the exact same bytes
  // are already present in the file diff for that one operation.
  const grouped = Array.isArray(review.operations)
  const single = operations.length === 1 ? operations[0] : undefined
  const alreadyShown = single && (single.old_directive === diff || single.new_directive === diff)
  const fileDiff = grouped && typeof diff === 'string' && !alreadyShown ? diff : undefined
  return <div className="ledger-changes">
    {grouped && [review.risk, review.warning].map((warning, index) => warning
      ? <p className="approval-warning" key={index}>{reviewValue(warning)}</p> : null)}
    {operations.map((operation, index) => <OperationReview key={index} operation={operation}
      fileDiff={single ? fileDiff : undefined} />)}
    {fileDiff && <FileChanges diff={fileDiff} label={label} expanded />}
  </div>
}

function Revision({ sha, label }: { sha: string; label: string }) {
  return <details className="approval-version">
    <summary aria-label={label + ' ' + sha} title={sha}>
      <GitCommitHorizontal size={15} aria-hidden="true" /><code>{sha.slice(0, 7)}</code>
    </summary>
    <code>{sha}</code>
  </details>
}

function LedgerTarget({ target, name }: { target: ChatApproval['target']; name?: string }) {
  const { repository_id: id, branch } = target
  const fingerprint = (!name || name === id) && /^sha256:[0-9a-f]{64}$/i.test(id)
  const identity = <>
    <GitBranch size={16} aria-hidden="true" />
    <span className="visually-hidden">{t('approvals.ledger')}</span>
    {fingerprint ? <code>{id.slice(7, 15)}…{id.slice(-4)}</code> : <bdi title={id}>{name ?? id}</bdi>} /
    <span className="visually-hidden">{t('mcpApproval.branch')}</span>
    <bdi>{branch}</bdi>
  </>
  if (!fingerprint) return <span>{identity}</span>
  return <details className="approval-version approval-source-id">
    <summary title={id}>{identity}<ChevronDown size={14} aria-hidden="true" /></summary>
    <code>{id}</code>
  </details>
}

function Commit({ sha }: { sha: unknown }) {
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) return null
  return <Revision sha={sha} label={t('mcpApproval.commit')} />
}

function memberState(action: ChatApproval['actions'][number]) {
  if (action.reconciliation_required) return t('approvals.reconciliation_required')
  switch (action.state) {
    case 'confirmed':
    case 'applied': return t('approvals.published')
    case 'claimed':
    case 'applying': return t('approvals.publishing')
    case 'discarded': return t('approvals.rejected')
    case 'failed': return t('approvals.failed')
    case 'superseded': return t('approvals.superseded')
    case 'expired': return t('approvals.expired')
    default: return t('approvals.unverified')
  }
}

function ChatResult({ chat }: { chat: ChatApproval }) {
  const { item, actions } = chat
  return <>
    {actions.length > 1 && actions.map((action, index) => <div key={action.id} className="approval-result">
      <span>{t('approvals.groupTitle', { count: index + 1 })} · {memberState(action)}</span>
      {!action.reconciliation_required && (action.state === 'applied' || action.state === 'confirmed') &&
        <Commit sha={action.result_receipt?.commit_sha} />}
    </div>)}
    {item.state === 'published' && item.run_state && <p className="approval-continuation" role="status">
      {item.run_state === 'failed' ? t('processing.resumeFailed')
        : item.run_state === 'waiting_for_review' ? t('approvals.waiting') : t('processing.resuming')}
    </p>}
  </>
}

function StateRow({ state, title, sha, updated }: {
  state: string
  title: string
  sha: unknown
  updated?: string
}) {
  const published = state === 'succeeded'
  const rejected = state === 'rejected'
  const pending = state === 'queued' || state === 'dispatching' || state === 'preparing'
  const Icon = published ? CheckCircle2 : rejected ? CircleMinus : pending ? Clock : TriangleAlert
  return <div className="approval-decision mcp-review__receipt" data-state={state}>
    <span role="status"><Icon size={17} aria-hidden="true" />
      <strong>{published ? t('approvals.published') : rejected ? t('approvals.rejected') : title}</strong>
      {rejected && <span>{t('approvals.dismissed')}</span>}
    </span>
    {published && <Commit sha={sha} />}
    {rejected && updated && <time dateTime={updated} title={new Date(updated).toLocaleString()}>
      {new Date(updated).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}
    </time>}
  </div>
}

interface Props {
  source: ApprovalSource
  id: string
  ledgerName?: string
  repositoryId?: string
  acceptScope?: AcceptScope
  standalonePage?: boolean
  fromConversation?: string
  onNavigate?: (path: string) => void
}

export function ApprovalDetail(props: Props) {
  // A sibling proposal (even one with identical content) must get fresh
  // request ownership, undo eligibility and an independent decision.
  return <Detail key={props.source + '/' + props.id} {...props} />
}

function Detail({ source, id, standalonePage, fromConversation, onNavigate, ledgerName, repositoryId, acceptScope }: Props) {
  function navigate(path: string) {
    if (onNavigate) onNavigate(path)
    else window.location.assign(appPath(path))
  }
  const { state, detail, chat, proposal, lost, visible, loading, busy, undoable, undoError, ready, resolve, retry } =
    useApprovalDetail(source, id, next => navigate(approvalPath('mcp', next)), acceptScope)
  const target = chat?.target ?? proposal?.target
  const item = chat?.item ?? proposal
  const guide = proposal?.action_type === 'guide_change'
  const active = state === 'active'
  const reviewed = !!detail?.reviewed
  const reviews = detail?.reviewed ?? (active ? chat ? chat.actions.map(chatReview) : [proposal?.review] : [])
  const change = guide && asGuideChange(reviews[0]?.guide)
  const diff = reviews[0]?.diff
  const copy = state ? detailCopy(state) : null
  const files = Array.from(new Set(reviews.flatMap(review =>
    Array.isArray(review?.target_files) ? review.target_files.filter((file): file is string => typeof file === 'string') : [])))
  const SourceIcon = source === 'chat' ? MessageSquare : Cable
  const updating = loading || busy
  const heading = useRef<HTMLHeadingElement>(null)
  const previous = useRef<string>()
  const conversation = chat?.item.conversation_id
  const group = chat && chat.actions.length > 1

  const actions = chat?.actions ?? []
  const pending = state === 'queued' || state === 'dispatching'
  const decided = state === 'succeeded' || state === 'rejected'
  const showPreview = active || reviewed
  const title = guide ? t('guide.title')
    : chat ? approvalHeading(chat.item).title : mcpReviewTitle(reviews[0])
  const description = copy && (!showPreview || (!active && !decided)) ? copy.body : undefined
  // Direct links have no workspace shell. A current hosted change set includes its
  // bound repository name. An older or standalone proposal can have just a source ID.
  const review = reviews[0]
  const preparedName = proposal?.action_type === 'change_set' && review && review.branch === proposal.target.branch
    && review.base_head_sha === proposal.target.base_head_sha && typeof review.repository === 'string'
    && /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(review.repository) ? review.repository : undefined
  const ledger = target && ledgerName && repositoryId === target.repository_id ? ledgerName : preparedName
  const created = item && new Date(item.created_at)
  const expires = item && new Date(item.expires_at)
  const resultSha = proposal ? proposal.operation?.receipt?.commit_sha
    : !group && !actions[0]?.reconciliation_required ? actions[0]?.result_receipt?.commit_sha : null
  const receipt = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (state && (!previous.current || (previous.current !== state && document.activeElement === document.body))) {
      const target = previous.current && receipt.current ? receipt.current : heading.current
      target?.focus({ preventScroll: true })
    }
    if (state) previous.current = state
  }, [state])

  return <div className={'mcp-review approval-detail' + (standalonePage ? '' : ' approval-detail--embedded')}>
    {standalonePage && <header className="page-header"><Brand href={appPath('/')} /></header>}
    <main className="workspace-overview mcp-review__content">
      <button className="link approval-back" type="button" onClick={() =>
        navigate(fromConversation ? conversationReviewPath(fromConversation, id) : '/approvals')}>
        <ArrowLeft size={16} aria-hidden="true" />
        {fromConversation ? t('approvals.returnConversation') : t('approvals.back')}
      </button>
      <header className="workspace-overview__heading approval-page__heading">
        <h1 tabIndex={-1} ref={heading}>{showPreview ? title : copy?.title ?? t('mcpApproval.title')}</h1>
        <RefreshApproval updating={updating} onRefresh={retry} />
      </header>
      {description && <p className="mcp-review__intro" role="status" data-caution={!pending && !decided}>
        {!pending && !decided && <TriangleAlert size={17} aria-hidden="true" />}{description}
      </p>}
      {!detail && !state && <p role="status">{t(busy ? 'auth.pleaseWait' : 'mcpApproval.loading')}</p>}
      {lost && <p className="mcp-review__error" role="alert">{t('mcpApproval.actionError')}</p>}
      {visible && detail && item && target && created && expires && <>
        <div className="approval-detail__origin">
          <span>
            <SourceIcon size={16} aria-hidden="true" />{t(`approvals.${source}`)}
            {chat?.item.source_name && <> · <bdi>{chat.item.source_name}</bdi></>}
          </span>
          <LedgerTarget target={target} name={ledger} />
          {conversation && !fromConversation && <button className="link" type="button"
            onClick={() => navigate(conversationReviewPath(conversation, id))}>
            {t('approvals.conversation')}<ArrowUpRight size={14} aria-hidden="true" />
          </button>}
          <time dateTime={item.created_at} title={created.toLocaleString()}>{created.toLocaleDateString()}</time>
        </div>

        {group && showPreview && <p className="approval-warning">{t('approvals.group')}</p>}
        {active && !lost && !ready && <p className="approval-notice" role="alert">{t('mcpApproval.noReview')}</p>}
        {guide && (ready || reviewed) && change && typeof diff === 'string' && diff &&
          <GuideReviewCard change={change} busy={updating} canApprove={ready} readOnly={reviewed}
            onDecide={approve => void resolve(approve ? 'approve' : 'reject')}>
            <FileChanges diff={diff} expanded={change.deleted}
              label={t(reviewed ? 'approvals.reviewed' : 'mcpApproval.fullDiff')} />
          </GuideReviewCard>}
        {!guide && reviews.map((review, index) => review && <div key={actions[index]?.id ?? id}>
          {group && <h2 className="approval-member">{t('approvals.groupTitle', { count: index + 1 })}</h2>}
          <ChangeReview review={review} reviewed={reviewed} />
        </div>)}
        {!guide && ready && <ApprovalActions busy={updating} canApprove={ready}
          onDecide={approve => void resolve(approve ? 'approve' : 'reject')} />}
        {state && copy && !active && <div className="approval-outcome" ref={receipt} tabIndex={-1}>
          {(showPreview || (state === 'succeeded' && !!resultSha)) &&
            <StateRow state={state} title={copy.title} sha={resultSha} updated={chat?.item.updated_at} />}
          {chat && <ChatResult chat={chat} />}
        </div>}
        {guide && state === 'succeeded' && undoable && <button type="button" className="workspace-button"
          disabled={updating || !detail.csrf} onClick={() => void resolve('undo')}>{t('guide.undo')}</button>}
        {undoError && <p className="mcp-review__error" role="alert">{t('guide.undoError')}</p>}

        <footer className="approval-detail__facts">
          {target.base_head_sha && <div>{t('mcpApproval.revision')}
            <Revision label={t('mcpApproval.revision')} sha={target.base_head_sha} /></div>}
          <span>{t('approvals.created')} <time dateTime={item.created_at} title={created.toLocaleString()}>
            {created.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}</time></span>
          {active && <span>{t('mcpApproval.expires')} <time dateTime={item.expires_at}>
            {expires.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' })}</time></span>}
          <code title={id}>#{id.slice(-7)}</code>
          {!!files.length && <span className="approval-files">{t('mcpApproval.files')}
            {files.map(file => <code key={file}><bdi>{file}</bdi></code>)}</span>}
        </footer>
      </>}
    </main>
  </div>
}
