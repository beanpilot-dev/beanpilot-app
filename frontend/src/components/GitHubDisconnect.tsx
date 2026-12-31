import { useId, useState } from 'react'
import { ApiResponseError } from '../api/http'
import { resetGitHubIntegration } from '../api/workspace'
import { t } from '../i18n'
import { Dialog } from './Dialog'

interface Props {
  accessId?: string | null
  csrfToken?: string
  repository?: string
  disabled?: boolean
  onRefresh: () => void | Promise<void>
}

/** A confirmation always names the version visible when the dialog opened.
 * The server independently checks it under the workspace lock. */
export function GitHubDisconnect({ accessId, csrfToken, repository, disabled, onRefresh }: Props) {
  const titleId = useId()
  const [target, setTarget] = useState<{ id: string; name?: string }>()
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState<'reset' | 'stale' | 'refresh'>()
  const changed = target?.id !== accessId || failure === 'stale'

  async function confirm() {
    if (!target || busy || changed || disabled || !csrfToken) return
    setBusy(true)
    try {
      if (failure !== 'refresh') {
        try {
          await resetGitHubIntegration(csrfToken, target.id)
        } catch (error) {
          if (!(error instanceof ApiResponseError) || error.status !== 409) {
            setFailure('reset')
            return
          }
          setFailure('stale')
          await Promise.resolve(onRefresh()).catch(() => undefined)
          return
        }
      }
      // Refresh failures can only retry the read, never the disconnect.
      try {
        await onRefresh()
        setTarget(undefined)
      } catch {
        setFailure('refresh')
      }
    } finally {
      setBusy(false)
    }
  }

  return <>
    <button className="link quiet" type="button" disabled={disabled || busy || !accessId || !csrfToken}
      onClick={() => { if (accessId) { setFailure(undefined); setTarget({ id: accessId, name: repository }) } }}>
      {t('overview.github.reset')}
    </button>
    {target && <Dialog labelledBy={titleId} busy={busy} onClose={() => setTarget(undefined)}>
      <h2 id={titleId}>{t('overview.github.reset')}</h2>
      {target.name && <p><code><bdi>{target.name}</bdi></code></p>}
      {changed || failure === 'refresh'
        ? <p className="mcp-review__error" role="alert">{changed ? t('overview.github.resetChanged') : t('access.refreshFailure')}</p>
        : <p>{t('overview.github.confirmReset')}</p>}
      {!changed && failure === 'reset' && <p className="mcp-review__error" role="alert">{t('overview.github.resetError')}</p>}
      <div className="ui-dialog__actions">
        <button autoFocus className="link quiet" type="button" disabled={busy} onClick={() => setTarget(undefined)}>{t('conversation.cancel')}</button>
        {!changed && <button className={failure === 'refresh' ? 'workspace-button' : 'workspace-button workspace-button--danger'} type="button"
          disabled={busy || disabled || !csrfToken} onClick={() => void confirm()}>
          {failure === 'refresh' ? t('access.retry') : busy ? t('overview.github.resetting') : t('overview.github.reset')}
        </button>}
      </div>
    </Dialog>}
  </>
}
