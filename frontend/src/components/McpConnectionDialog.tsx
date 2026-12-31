import type { FormEvent } from 'react'
import { Dialog } from './Dialog'
import { t } from '../i18n'

interface Props {
  mode: 'create' | 'rename' | 'revoke' | 'delete'
  repository: string
  branch?: string
  label: string
  busy: boolean
  error: string | null
  onLabel: (label: string) => void
  onClose: () => void
  restoreFocus: () => void
  onSubmit: (event: FormEvent<HTMLFormElement>) => void
}

export function McpConnectionDialog({ mode, repository, branch, label, busy, error, onLabel, onClose, restoreFocus, onSubmit }: Props) {
  const title = t(`mcpConnections.${mode}`)
  const destructive = mode === 'delete' || mode === 'revoke'
  return <Dialog className="mcp-connection-dialog" labelledBy="mcp-dialog-title" busy={busy} onClose={onClose} restoreFocus={restoreFocus}>
    <form onSubmit={onSubmit}>
      <h2 id="mcp-dialog-title">{title}</h2>
      <small><bdi>{repository}</bdi>{branch && <> / <bdi>{branch}</bdi></>}</small>
      {destructive ? <p>{mode === 'revoke'
        ? t('mcpConnections.confirmRevoke', { label })
        : <><strong><bdi>{label}</bdi> </strong>{t('mcpConnections.deleteBody')}</>}</p> : <label>
        <span>{t('mcpConnections.name')}</span>
        <input autoFocus required maxLength={120} value={label} onChange={(event) => onLabel(event.target.value)} disabled={busy} autoComplete="off" />
        <small>{t('mcpConnections.nameHint')}</small>
      </label>}
      {error && <p role="alert" className="mcp-management__message--error">{error}</p>}
      <div className="ui-dialog__actions">
        <button autoFocus={destructive} className="workspace-button" type="button" disabled={busy} onClick={onClose}>{t('mcpConnections.cancel')}</button>
        <button className={`workspace-button ${destructive ? 'workspace-button--danger' : 'workspace-button--primary'}`} type="submit" disabled={busy || (!destructive && !label.trim())}>{busy ? t('mcpConnections.working') : mode === 'rename' ? t('mcpConnections.save') : title}</button>
      </div>
    </form>
  </Dialog>
}
