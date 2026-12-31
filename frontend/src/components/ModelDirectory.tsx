import { useState } from 'react'
import { X } from 'lucide-react'
import type { ModelProvider, ModelSettings } from '../api/models'
import { t } from '../i18n'
import { Dialog } from './Dialog'
import { providerLabel } from './ModelDisclosure'

type Provider = ModelProvider & { label: string; models: string[]; custom: boolean }

// Older Core versions advertise a flat catalog with no custom model support.
// Always use the identifiers and destinations returned by this installation.
export function modelProviders({ catalog, custom_model_providers }: ModelSettings) {
  const result = new Map<string, Provider>()
  for (const { provider, domain, name, direct, model } of catalog) {
    const row = result.get(provider)
    if (row) row.models.push(model)
    else result.set(provider, {
      provider, domain, direct, label: providerLabel(provider, domain, name), models: [model], custom: false,
    })
  }
  for (const entry of custom_model_providers ?? []) {
    const { provider, domain, name } = entry
    result.set(provider, {
      ...entry, label: providerLabel(provider, domain, name), custom: true,
      models: entry.models ?? result.get(provider)?.models ?? [],
    })
  }
  return result
}

function group(provider: Provider) {
  if (provider.provider.startsWith('compatible-')) return 'model.configured'
  if (provider.direct === undefined) return 'model.presets'
  return provider.direct ? 'model.direct' : 'model.directory'
}

export function ProviderOptions({ providers }: { providers: Provider[] }) {
  const groups = ['model.direct', 'model.directory', 'model.presets', 'model.configured'] as const
  return groups.map(key => {
    const list = providers.filter(p => group(p) === key)
    return list.length > 0 && <optgroup label={t(key)} key={key}>
      {list.map(p => <option key={p.provider} value={p.provider}>{p.label} · {p.domain}</option>)}
    </optgroup>
  })
}

export function findModels(providers: Provider[], input: string) {
  const terms = input.trim().toLowerCase().split(/\s+/)
  // Match a provider once, or show the exact matching models. Rank exact
  // model IDs ahead of substring matches across the different gateways.
  const matches: { provider: Provider; model?: string; rank: number }[] = []
  for (const provider of providers) {
    const tokens = [provider.label, provider.domain, provider.provider].join(' ').toLowerCase()
    const remaining = terms.filter(term => !tokens.includes(term))
    if (!remaining.length) {
      matches.push({ provider, rank: 0 })
      continue
    }
    for (const model of provider.models) {
      const lower = model.toLowerCase()
      if (remaining.every(term => lower.includes(term))) {
        matches.push({ provider, model, rank: remaining.includes(lower) ? 1 : 2 })
      }
    }
  }
  return matches.sort((a, b) => a.rank - b.rank)
}

export function ModelDirectory({ providers, onSelect, onClose }: {
  providers: Provider[]
  onSelect: (provider: string, model?: string) => void
  onClose: () => void
}) {
  const [query, setQuery] = useState('')
  const [limit, setLimit] = useState(50)
  const matches = findModels(providers, query)
  return <Dialog labelledBy="model-find-title" onClose={onClose} className="model-directory">
    <header>
      <h2 id="model-find-title">{t('model.find')}</h2>
      <button type="button" className="icon-btn" onClick={onClose} aria-label={t('nav.close')}>
        <X size={17} aria-hidden="true" />
      </button>
    </header>
    <input type="search" autoFocus autoComplete="off" autoCapitalize="none" spellCheck={false}
      aria-label={t('model.search')} placeholder={t('model.search')} value={query}
      onChange={event => { setQuery(event.target.value); setLimit(50) }} />
    <div key={query} className="model-directory__results">
      {matches.length === 0 && <p role="status">{t('model.noMatch')}</p>}
      {matches.slice(0, limit).map(({ provider, model }) => (
        <button type="button" key={provider.provider + ':' + (model ?? '')}
          onClick={() => onSelect(provider.provider, model)}>
          <strong>{model ?? provider.label}</strong>
          <small>{t(group(provider))} · {model && <>{provider.label} · </>}{provider.domain}</small>
        </button>
      ))}
      {matches.length > limit && <button className="model-link" type="button"
        onClick={() => setLimit(limit + 50)}>{t('model.more')}</button>}
    </div>
  </Dialog>
}
