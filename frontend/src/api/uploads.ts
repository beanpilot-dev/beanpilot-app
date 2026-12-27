import { apiFetch, BASE } from './http'

export async function uploadFile(file: File): Promise<{ path: string; filename: string }> {
  const form = new FormData()
  form.append('file', file)
  const res = await apiFetch(`${BASE}/upload`, { method: 'POST', body: form, credentials: 'include' })
  if (!res.ok) throw new Error(await res.text())
  return res.json()
}
