import { ArrowUpRight, FileText, Server, ShieldCheck } from 'lucide-react'
import { providerName, type ModelChoice, type ModelTarget } from '../api/models'
import { publicApiBase } from '../api/http'
import { t } from '../i18n'

export function sourceName(choice: ModelChoice) {
  return choice.source === 'personal' ? t('model.personal') : t('model.builtin')
}

// Labels for exact hosts returned by this instance. Never infer destinations,
// provider IDs or model suggestions from these names.
export function providerLabel(provider: string, domain?: string, name?: string) {
  if (!provider.startsWith('compatible-') || !domain) return name || providerName(provider)
  switch (domain) {
    case 'api.moonshot.cn': return 'Kimi'
    case 'api.minimax.io': return 'MiniMax'
    case 'api.siliconflow.cn': return t('model.siliconFlow')
    case 'api.together.ai': return 'Together AI'
    default: return t('model.customProvider')
  }
}

export function ModelDisclosure({ target, attachments, personal, storage }: {
  target: ModelTarget
  attachments: boolean
  personal: boolean
  storage?: boolean
}) {
  const scope = <>{t('model.payload')} {attachments && (personal ? t('model.payloadText') : t('model.payloadAttachments'))} {t('model.title')}</>
  const billing = personal ? t('model.billing') : t('model.builtinBilling')
  if (storage) return <div className="model-privacy">
    <dl aria-live="polite">
      <div>
        <dt><Server size={16} aria-hidden="true" />{t('model.storage')}</dt>
        <dd>{typeof window !== 'undefined' && new URL(publicApiBase(), window.location.href).host}</dd>
      </div>
      <div>
        <dt><ArrowUpRight size={16} aria-hidden="true" />{t('model.recipient')}</dt>
        <dd>{target.domain}</dd>
      </div>
    </dl>
    <details>
      <summary><ShieldCheck size={16} aria-hidden="true" />{t('model.keyScope')}</summary>
      <p>{t('model.trust')} {billing}</p>
      <p>{scope}</p>
    </details>
  </div>
  return <div className="model-disclosure">
    <div>
      <ArrowUpRight size={16} aria-hidden="true" />
      <strong>{t('model.destination')}</strong>
      <span>{target.domain} · {billing}</span>
    </div>
    <div>
      <FileText size={16} aria-hidden="true" />
      <strong>{t('model.scope')}</strong>
      <span>{scope}</span>
    </div>
  </div>
}
