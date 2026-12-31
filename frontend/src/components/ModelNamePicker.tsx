import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { Check, ChevronDown, Plus, Search } from 'lucide-react'
import { t } from '../i18n'

interface Props {
  models: string[]
  value: string
  custom: boolean
  disabled: boolean
  initiallyOpen: boolean
  onEdit: () => void
  onSelect: (model: string) => void
}

const byName = new Intl.Collator('en', { numeric: true })

export function ModelNamePicker({ models, value, custom, disabled, initiallyOpen, onEdit, onSelect }: Props) {
  // A filter is temporary. Escape can always restore the last selection.
  const [query, setQuery] = useState<string | null>(initiallyOpen ? '' : null)
  const [active, setActive] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const picker = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const open = query !== null && !disabled
  const typed = query?.trim() ?? ''
  const sorted = useMemo(() => [...models].sort((a, b) => byName.compare(b, a)), [models])
  const matches = typed ? sorted.filter(id => id.toLowerCase().includes(typed.toLowerCase())) : sorted
  const editableId = custom && !models.includes(value) ? value : ''
  const offerCustom = custom && !matches.includes(typed)
  const count = matches.length + Number(offerCustom)
  const activeId = open && active >= 0 && active < count ? 'model-choice-' + active : undefined

  useEffect(() => {
    if (activeId) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' })
    else if (list.current) list.current.scrollTop = 0
  }, [activeId, query])

  useEffect(() => {
    // The first list opens without stealing focus. Dismiss it when the
    // owner goes straight to the key or elsewhere on the page.
    if (!open || query) return
    function dismiss(event: Event) {
      if (!picker.current?.contains(event.target as Node)) close()
    }
    document.addEventListener('pointerdown', dismiss)
    document.addEventListener('focusin', dismiss)
    return () => {
      document.removeEventListener('pointerdown', dismiss)
      document.removeEventListener('focusin', dismiss)
    }
  }, [open, query])

  function close() {
    setActive(-1)
    setQuery(null)
  }

  function commit(next: string) {
    if (next !== value && (custom || models.includes(next))) onSelect(next)
    close()
  }

  function pick(next: string) {
    input.current?.focus({ preventScroll: true })
    commit(next)
    input.current?.select()
  }

  function keyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Enter' || event.key === 'Escape') {
      // Selecting a model must never submit a potentially billable probe.
      event.preventDefault()
      if (event.key === 'Escape') close()
      else if (!open) setQuery('')
      else if (activeId) pick(matches[active] ?? typed)
      else if (typed) pick(typed)
      else close()
      return
    }
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return
    event.preventDefault()
    if (!open) setQuery('')
    if (count) setActive(event.key === 'ArrowDown' ? (active + 1) % count : active <= 0 ? count - 1 : active - 1)
  }

  return <div ref={picker} className="model-name">
    <div className="model-name__heading">
      <label htmlFor="model-name">{t('model.model')}</label>
      <small role="status">{t('model.count', { count: matches.length })}</small>
    </div>
    <div className="model-name__field">
      <Search size={16} aria-hidden="true" />
      <input id="model-name" ref={input} role="combobox" type="search" autoComplete="off"
        autoCapitalize="none" spellCheck={false} maxLength={128} required={!value} pattern="\S+"
        aria-expanded={open} aria-autocomplete="list" aria-controls={open ? 'model-options' : undefined}
        aria-activedescendant={activeId} value={open ? query : value} disabled={disabled}
        placeholder={!custom ? t('model.filter') : !value && !open ? t('model.enterId') : t('model.findOrType')}
        onFocus={() => setQuery(editableId)} onClick={() => { if (!open) setQuery(editableId) }}
        onChange={event => { onEdit(); setQuery(event.target.value); setActive(-1) }}
        onKeyDown={keyDown} onBlur={() => { if (open) commit(typed || value) }} />
      <button type="button" disabled={disabled} tabIndex={-1} aria-expanded={open}
        aria-label={open ? t('model.collapse') : t('model.expand')}
        onMouseDown={event => event.preventDefault()}
        onClick={() => { if (open) close(); else { input.current?.focus(); setQuery('') } }}>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
    </div>
    {open && <div id="model-options" role="listbox" aria-label={t('model.model')}
      onMouseDown={event => event.preventDefault()}>
      <div className="model-name__matches" ref={list}>
        {matches.map((id, index) => <button key={id} type="button" role="option"
          value={id} tabIndex={-1} id={'model-choice-' + index} aria-selected={value === id}
          data-current={active === index || undefined} onClick={() => pick(id)}>
          <code>{id}</code>{value === id && <Check size={16} aria-hidden="true" />}
        </button>)}
      </div>
      {offerCustom && <button type="button" role="option" data-custom tabIndex={-1}
        id={'model-choice-' + matches.length} aria-selected={!!typed && typed === value}
        data-current={active === matches.length || undefined} onClick={() => pick(typed)}>
        <Plus size={16} aria-hidden="true" />{typed ? t('model.useId', { id: typed }) : t('model.custom')}
      </button>}
      {!count && <p>{t('model.noMatch')}</p>}
    </div>}
  </div>
}
