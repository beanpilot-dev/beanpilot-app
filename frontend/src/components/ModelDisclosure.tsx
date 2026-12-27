import { ArrowUpRight, FileText, Server } from 'lucide-react'
import { providerName, type ModelChoice, type ModelTarget } from '../api/models'
import { publicApiBase } from '../api/http'
import { t } from '../i18n'

export function sourceName(choice: ModelChoice) {
  return choice.source === 'personal' ? t('model.personal') : t('model.builtin')
}

export function ModelDisclosure({ target, attachments, personal, storage }: {
  target: ModelTarget
  attachments: boolean
  personal: boolean
  storage?: boolean
}) {
  return <div className="model-disclosure">
    {storage && <div>
      <Server size={16} aria-hidden="true" />
      <strong>{t('model.storage')}</strong>
      <span>{typeof window !== 'undefined' && new URL(publicApiBase(), window.location.href).host} · {t('model.trust')}</span>
    </div>}
    <div>
      <ArrowUpRight size={16} aria-hidden="true" />
      <strong>{t('model.destination')}</strong>
      <span>{target.domain} · {personal ? providerName(target.provider) + ' ' + t('model.billing') : t('model.builtinBilling')}</span>
    </div>
    <div>
      <FileText size={16} aria-hidden="true" />
      <strong>{t('model.scope')}</strong>
      <span>{t('model.payload')} {attachments && (personal ? t('model.payloadText') : t('model.payloadAttachments'))} {t('model.title')}</span>
    </div>
  </div>
}
