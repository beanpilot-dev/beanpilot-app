export interface RegistrationStatus {
  openRegistration: boolean
}

export interface ActivationVerification {
  valid: boolean
  email?: string
  reason?: 'expired' | 'used' | 'not_found' | string
  registered?: boolean
}

export interface InviteRequest {
  email: string
  getting_started: 'maintain_github' | 'local_or_other' | 'new_to_beancount'
  help_with?: string
  agreed_terms: boolean
  beta_updates: boolean
}
