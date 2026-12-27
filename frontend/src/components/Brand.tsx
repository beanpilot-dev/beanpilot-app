import type { ReactNode } from 'react'
import logo from '../assets/beanpilot.svg?no-inline'
import { t } from '../i18n'

interface Props {
  href?: string
  children?: ReactNode
}

export function Brand({ href, children }: Props) {
  const content = (
    <>
      <img className="brand__logo" src={logo} alt={t('app.name')} width={144} height={24} />
      {children}
    </>
  )
  return href ? <a className="brand" href={href}>{content}</a> : <div className="brand">{content}</div>
}
