import { useState } from 'react'
import type { InputHTMLAttributes, ReactNode } from 'react'
import { Eye, EyeOff } from 'lucide-react'
import { t } from '../i18n'

interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, 'type' | 'className' | 'id'> {
  id: string
  label: string
  labelAccessory?: ReactNode
}

export function AccountPasswordField({ id, label, labelAccessory, ...inputProps }: Props) {
  const [visible, setVisible] = useState(false)
  return (
    <div className="login-page__field">
      <div className="login-page__label-row"><label htmlFor={id}>{label}</label>{labelAccessory}</div>
      <div className="login-page__password">
        <input {...inputProps} id={id} className="login-page__input" type={visible ? 'text' : 'password'} />
        <button className="login-page__reveal" type="button" aria-label={visible ? t('auth.hidePassword') : t('auth.showPassword')}
          aria-pressed={visible} aria-controls={id} disabled={inputProps.disabled} onClick={() => setVisible((value) => !value)}>
          {visible ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
        </button>
      </div>
    </div>
  )
}
