import { CircleHelp } from 'lucide-react'
import { t } from '../i18n'
import { CredentialField } from './McpCredentialField'

export function GuideHelp({ branch }: { branch?: string }) {
  return <details className="guide-help">
    <summary><CircleHelp size={16} aria-hidden="true" />{t('guide.help')}</summary>
    <p>{t('guide.helpIntro')} {branch && <code>{branch}</code>}</p>
    <blockquote>{t('guide.example')}</blockquote>
    <p>{t('guide.helpRead')} {t('guide.readers')}</p>
    <p>{t('guide.forget')}</p>
    <CredentialField label={t('guide.instructions')} value={t('guide.prompt')} />
  </details>
}
