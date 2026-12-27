import { useState } from 'react'
import { ArrowLeft, ChevronRight, CircleCheck, CirclePlus, Cloud, KeyRound, Plug, Replace, Trash2 } from 'lucide-react'
import { changeModel, providerName, type ModelChoice, type ModelSettings } from '../api/models'
import { useModels, useModelMutation } from '../hooks/useModels'
import { isOwnerRuntime } from '../runtime'
import { t } from '../i18n'
import { Dialog } from './Dialog'
import { ModelDisclosure, sourceName } from './ModelDisclosure'
import { ModelKeyForm } from './ModelKeyForm'

interface Props {
  attachments: boolean
  onChanged: () => void
  onReturn?: () => void
  onConnections?: () => void
  onChat?: () => void
}

type Confirmation = { action: 'scope' | 'default'; target: ModelChoice } | { action: 'remove' }

function ConfirmSettings({ modal, settings, attachments, onClose, onChanged }: {
  modal: Confirmation
  settings: ModelSettings
  attachments: boolean
  onClose: () => void
  onChanged: () => void
}) {
  const { run, busy, error } = useModelMutation()
  const removing = modal.action === 'remove'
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
    {removing ? <p>{t('model.removeImpact')}</p> : <>
      <strong>{modal.target.model} · {sourceName(modal.target)}</strong>
      <ModelDisclosure target={modal.target} attachments={attachments} personal={modal.target.source === 'personal'} />
      {modal.action === 'default' && <p>{t('model.defaultImpact')}</p>}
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
  const target = personal && settings.catalog.find(item =>
    item.provider === personal.provider && item.model === personal.model)
  const Icon = !active ? Plug : active.source === 'personal' ? KeyRound : Cloud
  const usable = personal?.available && own

  return <>
    <section className="model-card model-card__row" aria-label={t('model.default')}>
      <div className="model-identity">
        <span className="model-icon"><Icon size={21} aria-hidden="true" /></span>
        <div>
          <div className="model-buttons">
            <h2>{active?.model ?? t('model.noDefault')}</h2>
            {active && <span className="model-badge">{active.available ? t('model.default') : t('model.paused')}</span>}
          </div>
          <p>{active ? sourceName(active) + ' · ' + active.domain : t('model.optional')}</p>
        </div>
      </div>
      <div className="model-buttons">
        {builtin && builtin.id !== defaultId && <button type="button"
          className="workspace-button" data-model-action="restore" onClick={() => setModal({ action: 'default', target: builtin })}>
          {t('model.restore')}
        </button>}
        {active && <button type="button" className="model-link" data-model-action="scope"
          onClick={() => setModal({ action: 'scope', target: active })}>
          {t('model.scope')} <ChevronRight size={14} />
        </button>}
      </div>
    </section>
    <section className="workspace-overview__section">
      <div className="workspace-overview__section-heading model-card__row">
        <h2>{editing ? personal ? t('model.replace') : t('model.add') : t('model.personal')}</h2>
        {!editing && !personal && settings.can_manage && settings.catalog.length > 0 && <button type="button" data-model-action="add"
          className="workspace-button workspace-button--primary" onClick={() => setEditing(true)}>
          <CirclePlus size={16} aria-hidden="true" /> {t('model.add')}
        </button>}
      </div>
      {editing ? <ModelKeyForm settings={settings} attachments={attachments} onSaved={onChanged}
        onCancel={() => setEditing(false)} /> : personal ? <div className="model-card">
        <div className="model-card__row">
          <div className="model-identity">
            <span className="model-icon model-icon--neutral"><KeyRound size={20} aria-hidden="true" /></span>
            <div>
              <h3>{providerName(personal.provider)} · {personal.model}</h3>
              <p>{target?.domain}</p>
            </div>
          </div>
          {usable
            ? <span className="model-status"><CircleCheck size={16} /> {t('model.ready')}</span>
            : <span className="model-error">{t('model.paused')}</span>}
        </div>
        {target && <ModelDisclosure target={target} personal storage attachments={attachments} />}
        <div className="model-card__row">
          <div className="model-buttons">
            {settings.can_manage && settings.catalog.length > 0 && <button type="button" className="workspace-button" data-model-action="replace"
              onClick={() => setEditing(true)}><Replace size={15} />{t('model.replace')}</button>}
            <button type="button" className="workspace-button model-error" data-model-action="remove"
              onClick={() => setModal({ action: 'remove' })}><Trash2 size={15} />{t('model.remove')}</button>
          </div>
          {usable && (usable.id !== defaultId
            ? <button type="button" className="workspace-button workspace-button--primary" data-model-action="default"
                onClick={() => setModal({ action: 'default', target: usable })}>{t('model.setDefault')}</button>
            : onChat && <button type="button" className="model-link" onClick={onChat}>{t('nav.newConversation')} <ChevronRight size={14} /></button>)}
        </div>
      </div> : <div className="model-card"><p>{!settings.can_manage || settings.catalog.length === 0 ? t('model.unavailable')
        : builtin ? t('model.useBuiltin') : t('model.addHint')}</p></div>}
    </section>
    {modal && <ConfirmSettings settings={settings} modal={modal} attachments={attachments}
      onClose={() => setModal(null)} onChanged={onChanged} />}
  </>
}

export function ModelSettingsPage({ attachments, onChanged, onReturn, onConnections, onChat }: Props) {
  const { settings, error, refresh } = useModels(true, null)
  return <div className="workspace-home">
    <main className="workspace-overview model-settings">
      <header className="workspace-overview__heading">
        <div className="model-card__row">
          <h1>{t('model.settings')}</h1>
          {onReturn && <button type="button" className="model-link" data-model-action="back" onClick={onReturn}>
            <ArrowLeft size={15} />{t('model.back')}
          </button>}
        </div>
        <p>{t('model.defaultImpact')}</p>
      </header>
      {settings
        ? <ModelSettingsContent settings={settings} attachments={attachments} onChat={onChat}
            onChanged={() => { refresh(); onChanged() }} />
        : error
          ? <p role="alert">{error} <button type="button" className="model-link" onClick={refresh}>{t('setup.tryAgain')}</button></p>
          : <p role="status">{t('app.loading')}</p>}
      {isOwnerRuntime() && <p className="model-note">{t('model.retention')}</p>}
      {onConnections && settings?.selected && <aside className="model-note"><Plug size={16} aria-hidden="true" />
        <span>{t('model.optional')} <button type="button" className="model-link" onClick={onConnections}>
          {t('mcpConnections.title')}
        </button></span>
      </aside>}
    </main>
  </div>
}
