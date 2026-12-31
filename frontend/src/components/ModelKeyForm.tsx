import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowRight, CircleCheck, KeyRound, LockKeyhole, Search } from 'lucide-react'
import { changeModel, type ModelSettings } from '../api/models'
import { useModelMutation } from '../hooks/useModels'
import { t } from '../i18n'
import { ModelDisclosure } from './ModelDisclosure'
import { ModelDirectory, modelProviders, ProviderOptions } from './ModelDirectory'
import { ModelNamePicker } from './ModelNamePicker'

interface Props {
  settings: ModelSettings
  attachments: boolean
  onSaved: () => void
  onCancel?: () => void
}

export function ModelKeyForm({ settings, attachments, onSaved, onCancel }: Props) {
  const { personal, csrf_token: csrf } = settings
  const providers = useMemo(() => modelProviders(settings), [settings])
  const list = useMemo(() => [...providers.values()], [providers])
  const [search, setSearch] = useState(false)
  const [provider, setProvider] = useState(() => personal && providers.has(personal.provider)
    ? personal.provider : list[0]?.provider ?? '')
  const { domain, recipient_id, models: options = [], custom: customizable } = providers.get(provider) ?? {}
  const saved = personal?.provider === provider ? personal.model : undefined
  // Keep the server's first option as the initial value regardless of the
  // list's display order. A saved ID may no longer be suggested.
  const [selected, setSelected] = useState(() => saved && (customizable || options.includes(saved)) ? saved : null)
  const model = selected ?? options[0] ?? ''
  const input = useRef<HTMLInputElement>(null)
  // Never keep a credential in rendered state, navigation, storage or errors.
  const verified = useRef<{ key: string; proof: string } | null>(null)
  const [checked, setChecked] = useState(false)
  const [expired, setExpired] = useState(false)
  const [submitted, setSubmitted] = useState(false)
  const { run, busy, error } = useModelMutation()

  useEffect(() => {
    const field = input.current
    const reset = () => {
      if (field) field.value = ''
      verified.current = null
      setChecked(false)
    }
    reset()
    window.addEventListener('pagehide', reset)
    return () => {
      window.removeEventListener('pagehide', reset)
      if (field) field.value = ''
      verified.current = null
    }
  }, [provider, domain, recipient_id])

  useEffect(() => {
    if (!checked) return
    const timer = window.setTimeout(() => {
      verified.current = null
      setChecked(false)
      setExpired(true)
    }, 110_000)
    return () => window.clearTimeout(timer)
  }, [checked])

  if (!domain || (!customizable && !options.includes(model))) return <p role="status">{t('model.unavailable')}</p>
  function resetVerification(clearKey = true) {
    if (clearKey && input.current) input.current.value = ''
    verified.current = null
    setChecked(false)
    setExpired(false)
    setSubmitted(false)
  }

  function choose(next: string, model?: string) {
    if (busy) return
    resetVerification()
    setProvider(next)
    setSelected(model ?? null)
    setSearch(false)
  }

  function chooseModel(next: string) {
    resetVerification()
    setSelected(next)
  }

  function verify() {
    const key = input.current?.value.trim()
    if (busy || !input.current || !key || !model) return
    input.current.value = ''
    setExpired(false)
    setSubmitted(true)
    void run(async signal => {
      const proof = await changeModel('verify', csrf, { provider, model, key, recipient_id }, signal)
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

  return <><form className="model-form" autoComplete="off" onSubmit={event => {
    event.preventDefault()
    if (!checked) verify()
  }}>
    <div className="model-form__fields">
      <div className="model-form__provider">
        <div>
          <label htmlFor="model-provider">{t('model.provider')}</label>
          {list.length > 10 && <button className="model-link" type="button" disabled={busy}
            aria-haspopup="dialog" onClick={() => setSearch(true)}>
            <Search size={15} aria-hidden="true" />{t('model.find')}
          </button>}
        </div>
        <select id="model-provider" value={provider} disabled={busy} onChange={event => choose(event.target.value)}>
          <ProviderOptions providers={list} />
        </select>
      </div>
      {options.length ? <ModelNamePicker key={provider} models={options} value={model}
        custom={!!customizable} disabled={busy} initiallyOpen={selected === null}
        onEdit={resetVerification} onSelect={chooseModel} />
        : <label>{t('model.customId')}
            <input id="model-id" value={model} disabled={busy} autoCapitalize="none"
              spellCheck={false} autoComplete="off" maxLength={128} required pattern="\S+"
              onChange={event => chooseModel(event.target.value)} />
          </label>}
      <div className="model-form__credentials">
        <label className="model-form__key">{t('model.key')}
          <span>
            <KeyRound size={16} aria-hidden="true" />
            <input id="model-key" key={recipient_id ?? domain} ref={input} type="password" maxLength={1024} autoCapitalize="none" autoComplete="new-password"
              spellCheck={false} pattern="[!-~]+" required={!checked} disabled={busy} aria-describedby="model-verify-note"
              onChange={() => resetVerification(false)} />
            <LockKeyhole size={16} aria-hidden="true" />
          </span>
        </label>
        <ModelDisclosure target={{ provider, model, domain }} personal storage attachments={attachments} />
        {personal && <p>{t('model.replaceImpact')}</p>}
        {submitted && error && <p className="model-error" role="alert">{error}</p>}
        {expired && <p className="model-error" role="alert">{t('model.expired')}</p>}
        <div className="model-form__verify">
          <span id="model-verify-note" role="status">{busy ? t('model.working') : checked
            ? <span className="model-status"><CircleCheck size={16} aria-hidden="true" />{t('model.verified')}</span>
            : t('model.verifyNote')}</span>
          <div className="model-buttons">
            {(onCancel || checked) && <button type="button" className="model-link model-link--quiet" disabled={busy}
              onClick={() => { resetVerification(); onCancel?.() }}>{t('conversation.cancel')}</button>}
            {checked
              ? <button type="button" className="workspace-button workspace-button--primary" data-model-action="save" onClick={save}>
                  {personal ? t('model.saveReplacement') : t('model.save')}
                </button>
              : <button type="submit" className="workspace-button workspace-button--primary" data-model-action="verify" disabled={busy}>
                  {t('model.verify')}<ArrowRight size={16} aria-hidden="true" />
                </button>}
          </div>
        </div>
      </div>
    </div>
  </form>
    {search && <ModelDirectory providers={list} onClose={() => setSearch(false)} onSelect={choose} />}
  </>
}
