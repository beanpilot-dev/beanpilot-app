import { useEffect, useRef, useState } from 'react'
import { CircleCheck } from 'lucide-react'
import { changeModel, providerName, type ModelSettings } from '../api/models'
import { useModelMutation } from '../hooks/useModels'
import { t } from '../i18n'
import { ModelDisclosure } from './ModelDisclosure'

interface Props {
  settings: ModelSettings
  attachments: boolean
  onSaved: () => void
  onCancel: () => void
}

export function ModelKeyForm({ settings, attachments, onSaved, onCancel }: Props) {
  const { personal, catalog, csrf_token: csrf } = settings
  const providers = [...new Set(catalog.map(entry => entry.provider))]
  const [target, setTarget] = useState(() => catalog.find(entry =>
    entry.provider === personal?.provider && entry.model === personal.model) ?? catalog[0])
  const input = useRef<HTMLInputElement>(null)
  // Never keep a credential in rendered state, navigation, storage or errors.
  const verified = useRef<{ key: string; proof: string } | null>(null)
  const [checked, setChecked] = useState(false)
  const [expired, setExpired] = useState(false)
  const { run, busy, error } = useModelMutation()

  useEffect(() => {
    const field = input.current
    const reset = () => {
      if (field) field.value = ''
      verified.current = null
      setChecked(false)
    }
    window.addEventListener('pagehide', reset)
    return () => {
      window.removeEventListener('pagehide', reset)
      if (field) field.value = ''
      verified.current = null
    }
  }, [])

  useEffect(() => {
    if (!checked) return
    const timer = window.setTimeout(() => {
      verified.current = null
      setChecked(false)
      setExpired(true)
    }, 110_000)
    return () => window.clearTimeout(timer)
  }, [checked])

  if (!target) return <p role="status">{t('model.unavailable')}</p>
  const { provider, model } = target
  function select(entry: typeof target) {
    if (input.current) input.current.value = ''
    verified.current = null
    setChecked(false)
    setExpired(false)
    setTarget(entry)
  }

  function verify() {
    const key = input.current?.value.trim()
    if (busy || !input.current || !key) return
    input.current.value = ''
    setExpired(false)
    void run(async signal => {
      const proof = await changeModel('verify', csrf, { provider, model, key }, signal)
      if (!signal.aborted) verified.current = { key, proof }
    }, () => setChecked(true))
  }

  function save() {
    const credential = verified.current
    if (!credential || busy) return
    verified.current = null
    setChecked(false)
    void run(async signal => {
      await changeModel('save', csrf, { provider, model, ...credential, version: personal?.version ?? null }, signal)
    }, onSaved)
  }

  return <form className="model-card model-form" autoComplete="off" onSubmit={event => {
    event.preventDefault()
    if (!checked) verify()
  }}>
    <div className="model-form__fields">
      <label>{t('model.provider')}
        <select id="model-provider" value={provider} disabled={busy || checked}
          onChange={event => select(catalog.find(entry => entry.provider === event.target.value)!)}>
          {providers.map(name => <option key={name} value={name}>{providerName(name)}</option>)}
        </select>
      </label>
      <label>{t('model.model')}
        <select id="model-name" value={model} disabled={busy || checked}
          onChange={event => select(catalog.find(entry => entry.provider === provider && entry.model === event.target.value)!)}>
          {catalog.filter(entry => entry.provider === provider).map(entry => <option key={entry.model}>{entry.model}</option>)}
        </select>
      </label>
    </div>
    <label>{t('model.key')}
      <input id="model-key" ref={input} type="password" maxLength={1024} autoCapitalize="none" autoComplete="new-password" spellCheck={false}
        pattern="[!-~]+" required disabled={busy || checked} aria-describedby="model-verify-note" />
    </label>
    <ModelDisclosure target={target} personal storage attachments={attachments} />
    {personal && <p>{t('model.replaceImpact')}</p>}
    <p id="model-verify-note">{t('model.verifyNote')}</p>
    {error && <p className="model-error" role="alert">{error}</p>}
    {expired && <p className="model-error" role="alert">{t('model.expired')}</p>}
    <div className="model-card__row">
      <span className="model-status" role="status">{busy ? t('model.working') : checked && <>
        <CircleCheck size={16} /> {t('model.verified')}
      </>}</span>
      <div className="model-buttons">
        <button type="button" className="workspace-button" disabled={busy} onClick={onCancel}>{t('conversation.cancel')}</button>
        {checked
          ? <button type="button" className="workspace-button workspace-button--primary" data-model-action="save" onClick={save}>
              {personal ? t('model.saveReplacement') : t('model.save')}
            </button>
          : <button type="submit" className="workspace-button workspace-button--primary" data-model-action="verify" disabled={busy}>
              {t('model.verify')}
            </button>}
      </div>
    </div>
  </form>
}
