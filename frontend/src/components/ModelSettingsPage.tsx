import { useState } from 'react'
import { ArrowLeft, ArrowRight, ChevronRight, Cloud, KeyRound, Plug, RefreshCw, ShieldCheck, Trash2 } from 'lucide-react'
import { changeModel, type ModelChoice, type ModelSettings } from '../api/models'
import { useModels, useModelMutation } from '../hooks/useModels'
import { isOwnerRuntime } from '../runtime'
import { t } from '../i18n'
import { Dialog } from './Dialog'
import { ModelDisclosure, providerLabel, sourceName } from './ModelDisclosure'
import { ModelKeyForm } from './ModelKeyForm'

interface Props {
  attachments: boolean
  onChanged: () => void
  onReturn?: () => void
  onConnections?: () => void
  onChat?: () => void
}

type Confirmation = { action: 'scope' | 'default'; target: ModelChoice } | { action: 'remove' }

function personalDomain(settings: ModelSettings) {
  const personal = settings.personal
  if (!personal) return
  const recipient = settings.choices.find(item => item.source === 'personal' && item.provider === personal.provider)
  return recipient?.domain ?? [...settings.catalog, ...(settings.custom_model_providers ?? [])]
    .find(item => item.provider === personal.provider)?.domain
}

function ConfirmSettings({ modal, settings, active, attachments, onClose, onChanged }: {
  modal: Confirmation
  settings: ModelSettings
  active?: ModelChoice
  attachments: boolean
  onClose: () => void
  onChanged: () => void
}) {
  const { run, busy, error } = useModelMutation()
  const removing = modal.action === 'remove'
  const Icon = active?.source === 'personal' ? KeyRound : Cloud
  const confirm = () => {
    void run(async signal => {
      if (modal.action === 'remove' && settings.personal) {
        await changeModel('remove', settings.csrf_token, { version: settings.personal.version }, signal)
      } else if (modal.action === 'default') {
        await changeModel('default', settings.csrf_token, { id: modal.target.id, revision: settings.revision }, signal)
      }
    }, onChanged)
  }
  return <Dialog labelledBy="model-confirm-title" busy={busy} onClose={onClose}>
    <h2 id="model-confirm-title">{removing ? t('model.removeTitle')
      : modal.action === 'scope' ? t('model.scope') : t('model.defaultTitle')}</h2>
    {removing ? <>
      <div className="settings-row">
        <KeyRound size={18} aria-hidden="true" />
        <div><strong>{settings.personal?.model}</strong><small>{personalDomain(settings)}</small></div>
      </div>
      <p>{t('model.removeImpact')}</p>
    </> : modal.action === 'default' ? <>
      <div className="settings-row">
        <Icon size={18} aria-hidden="true" />
        <div><strong>{t('model.current')}</strong>
          <small>{active ? <>{active.model} · {sourceName(active)} · {active.domain}</> : t('model.noDefault')}</small>
        </div>
      </div>
      <div className="settings-row">
        <ArrowRight size={18} aria-hidden="true" />
        <div><strong>{t('model.newDefault')}</strong>
          <small>{modal.target.model} · {sourceName(modal.target)} · {modal.target.domain}</small>
        </div>
      </div>
      <p>{modal.target.source === 'personal' ? t('model.billing') : t('model.builtinBilling')} {t('model.defaultImpact')}</p>
      <details className="model-scope">
        <summary><ShieldCheck size={16} aria-hidden="true" />{t('model.scope')}</summary>
        <ModelDisclosure target={modal.target} attachments={attachments} personal={modal.target.source === 'personal'} />
      </details>
    </> : <>
      <strong>{modal.target.model} · {sourceName(modal.target)}</strong>
      <ModelDisclosure target={modal.target} attachments={attachments} personal={modal.target.source === 'personal'} />
    </>}
    {error && <p className="model-error" role="alert">{error}</p>}
    <div className="ui-dialog__actions">
      <button type="button" className="workspace-button" disabled={busy} onClick={onClose}>
        {modal.action === 'scope' ? t('nav.close') : t('conversation.cancel')}
      </button>
      {modal.action !== 'scope' && <button type="button" disabled={busy} data-model-action="confirm"
        className={removing ? 'workspace-button workspace-button--danger' : 'workspace-button workspace-button--primary'}
        onClick={confirm}>{removing ? t('model.remove') : t('model.confirmDefault')}</button>}
    </div>
  </Dialog>
}

export function ModelSettingsContent({ settings, attachments, onChanged, onChat }: {
  settings: ModelSettings
  attachments: boolean
  onChanged: () => void
  onChat?: () => void
}) {
  const [editing, setEditing] = useState(false)
  const [modal, setModal] = useState<Confirmation | null>(null)
  const { personal, choices, default_id: defaultId } = settings
  const active = settings.selected ?? choices.find(item => item.id === defaultId)
  const builtin = choices.find(item => item.source === 'builtin' && item.available)
  const own = choices.find(item => item.source === 'personal' && item.available)
  const Icon = !active ? Plug : active.source === 'personal' ? KeyRound : Cloud
  const usable = personal?.available && own
  const domain = personalDomain(settings)
  const providerName = settings.custom_model_providers?.find(item => item.provider === personal?.provider)?.name
  const canEdit = settings.can_manage && !!(settings.catalog.length || settings.custom_model_providers?.length)
  const showForm = canEdit && (!personal || editing)
  const scope = active && <button type="button" className="model-link" data-model-action="scope"
    aria-haspopup="dialog" onClick={() => setModal({ action: 'scope', target: active })}>
    <ShieldCheck size={16} aria-hidden="true" />{t('model.scope')}
  </button>

  return <>
    <section aria-label={t('model.default')}>
      {showForm ? <div className="model-default">
        <div>
          <small>{t('model.default')}</small>
          <h2><Icon size={20} aria-hidden="true" />{active?.model ?? t('model.noDefault')}</h2>
        </div>
        <div className="model-default__source">
          {active ? <>
            {!active.available && <span className="model-error">{t('model.paused')} · </span>}
            {sourceName(active)}<small>{active.domain}</small>
          </> : <small>{t('model.optional')}</small>}
        </div>
        {scope}
      </div> : <>
        <h2>{t('model.default')}</h2>
        <div className="settings-row">
          <Icon size={18} aria-hidden="true" />
          <div>
            <strong>{active?.model ?? t('model.noDefault')}</strong>
            <small>{active ? <>
              {!active.available && <span className="model-error">{t('model.paused')} · </span>}
              {sourceName(active)} · {active.domain}
            </> : t('model.optional')}</small>
          </div>
          {scope}
        </div>
      </>}
      {builtin && builtin.id !== defaultId && <button type="button"
        className="model-link" data-model-action="restore" aria-haspopup="dialog"
        onClick={() => setModal({ action: 'default', target: builtin })}>
        <Cloud size={16} aria-hidden="true" />{t('model.restore')}
      </button>}
    </section>
    <section>
      <h2>{showForm ? personal ? t('model.replace') : t('model.add') : t('model.personal')}</h2>
      {showForm ? <ModelKeyForm settings={settings} attachments={attachments} onSaved={onChanged}
        onCancel={personal ? () => setEditing(false) : undefined} /> : personal ? <>
        <div className="settings-row">
          <KeyRound size={18} aria-hidden="true" />
          <div>
            <strong>{personal.model}</strong>
            <small>{providerLabel(personal.provider, domain, providerName)}{domain && <> · {domain}</>}</small>
          </div>
          {usable ? usable.id !== defaultId
            ? <button type="button" className="workspace-button workspace-button--primary" data-model-action="default"
                aria-haspopup="dialog" onClick={() => setModal({ action: 'default', target: usable })}>{t('model.setDefault')}</button>
            : onChat && <button type="button" className="model-link" onClick={onChat}>{t('nav.newConversation')} <ChevronRight size={14} /></button>
            : <span className="model-error">{t('model.paused')}</span>}
        </div>
        <div className="model-card__row">
          {canEdit && <button type="button" className="model-link" data-model-action="replace"
            onClick={() => setEditing(true)}><RefreshCw size={16} aria-hidden="true" />{t('model.replace')}</button>}
          <button type="button" className="model-link model-link--quiet" data-model-action="remove"
            aria-haspopup="dialog" onClick={() => setModal({ action: 'remove' })}>
            <Trash2 size={16} aria-hidden="true" />{t('model.remove')}
          </button>
        </div>
      </> : <p>{t('model.unavailable')}</p>}
    </section>
    {modal && <ConfirmSettings settings={settings} modal={modal} active={active} attachments={attachments}
      onClose={() => setModal(null)} onChanged={() => { setModal(null); onChanged() }} />}
  </>
}

export function ModelSettingsPage({ attachments, onChanged, onReturn, onConnections, onChat }: Props) {
  const { settings, refreshing, error, refresh } = useModels(true, null, 'settings')
  return <div className="workspace-home">
    <main className="workspace-overview model-settings">
      <header className="workspace-overview__heading model-card__row">
        <h1>{t('model.settings')}</h1>
        {onReturn && <button type="button" className="model-link model-link--quiet" data-model-action="back" onClick={onReturn}>
          <ArrowLeft size={16} aria-hidden="true" />{t('model.back')}
        </button>}
      </header>
      {settings
        ? <fieldset className="model-settings__content" disabled={refreshing} aria-busy={refreshing}>
            <ModelSettingsContent key={settings.personal?.version ?? 'empty'} settings={settings}
              attachments={attachments} onChat={onChat} onChanged={() => { refresh(); onChanged() }} />
          </fieldset>
        : error
          ? <p role="alert">{error} <button type="button" className="model-link" onClick={refresh}>{t('setup.tryAgain')}</button></p>
          : <p role="status">{t('app.loading')}</p>}
      {isOwnerRuntime() && <p className="model-note">{t('model.retention')}</p>}
      {onConnections && settings && !settings.selected && !settings.default_id && <aside className="model-note"><Plug size={16} aria-hidden="true" />
        <button type="button" className="model-link" onClick={onConnections}>
          {t('mcpConnections.title')}
        </button>
      </aside>}
    </main>
  </div>
}
