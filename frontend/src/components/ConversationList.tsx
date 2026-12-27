import { Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import type { Conversation } from '../api/contracts/chat'
import { createConversation, listConversations } from '../api/conversations'
import { t } from '../i18n'

interface Props {
  onSelect: (conv: Conversation) => void
}

export function ConversationList({ onSelect }: Props) {
  const [conversations, setConversations] = useState<Conversation[]>([])
  const [loading, setLoading] = useState(true)
  const [creating, setCreating] = useState(false)
  const [newName, setNewName] = useState('')
  const [newTag, setNewTag] = useState('')
  const [newScope, setNewScope] = useState('')

  useEffect(() => {
    listConversations().then(setConversations).finally(() => setLoading(false))
  }, [])

  const handleCreate = async () => {
    const name = newName.trim()
    if (!name) return
    const tag = newTag.trim() || undefined
    const whitelist = newScope.trim()
      ? newScope.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined
    const conv = await createConversation(name, tag, whitelist)
    setConversations((prev) => [conv, ...prev])
    setNewName(''); setNewTag(''); setNewScope(''); setCreating(false)
    onSelect(conv)
  }

  return (
    <div className="conv-list">
      <div className="conv-list__header">
        <span className="conv-list__title">{t('nav.conversations')}</span>
        <button className="icon-btn" onClick={() => setCreating((v) => !v)} title={t('nav.newConversation')}>
          <Plus size={18} />
        </button>
      </div>

      {creating && (
        <div className="conv-list__form">
          <input
            className="input"
            placeholder={t('conversation.name.example')}
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            autoFocus
          />
          <input
            className="input"
            placeholder={t('conversation.tag.example')}
            value={newTag}
            onChange={(e) => setNewTag(e.target.value)}
          />
          <input
            className="input"
            placeholder={t('conversation.scope.example')}
            value={newScope}
            onChange={(e) => setNewScope(e.target.value)}
          />
          <div className="conv-list__form-actions">
            <button className="btn btn--confirm" onClick={handleCreate} disabled={!newName.trim()}>
              {t('conversation.create')}
            </button>
            <button className="btn btn--cancel" onClick={() => setCreating(false)}>
              {t('conversation.cancel')}
            </button>
          </div>
        </div>
      )}

      {loading ? (
        <p className="conv-list__muted">{t('app.loading')}</p>
      ) : conversations.length === 0 ? (
        <p className="conv-list__muted">{t('nav.noConversationsYet')}</p>
      ) : (
        <ul className="conv-list__items">
          {conversations.map((conv) => (
            <li key={conv.id} className="conv-list__item" onClick={() => onSelect(conv)}>
              <span className="conv-list__name">{conv.name}</span>
              {conv.tag && <span className="conv-list__tag">{conv.tag}</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
