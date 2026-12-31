import { isGuest, isOwnerRuntime } from '../runtime'
import { apiFetch, BASE } from './http'

export interface ToolDetail {
  run_id: string
  start_sequence: number
  end_sequence: number
  tool_name: string
  outcome: 'returned' | 'failed' | 'approval_required' | 'guide_suggestion'
  arguments: Record<string, unknown>
  result: Record<string, unknown>
  truncated: boolean
  workflow_id?: string
}

const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id)
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const sequence = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647

// The server projects tool-specific business fields. Never render an entire
// stream frame, display_args, error fallback or unknown envelope as JSON.
export function parseToolDetail(raw: unknown): ToolDetail | null {
  if (!object(raw) || raw.type !== 'tool_detail' || raw.version !== 1) return null
  const { run_id, start_sequence, end_sequence, tool_name, outcome, result, truncated, workflow_id } = raw
  if (!validId(run_id) || !sequence(start_sequence) || !sequence(end_sequence) || end_sequence <= start_sequence
    || !validId(tool_name) || typeof truncated !== 'boolean' || !object(raw.arguments) || !object(result)) return null
  const expected = tool_name === 'prepare_change_set' ? 'approval_required'
    : tool_name === 'prepare_guide_change' ? 'guide_suggestion' : 'returned'
  if (outcome !== 'failed' && outcome !== expected) return null
  if (outcome === 'approval_required' ? !validId(workflow_id) : workflow_id !== undefined) return null
  return {
    run_id, start_sequence, end_sequence, tool_name, outcome: outcome === 'failed' ? outcome : expected,
    arguments: raw.arguments, result, truncated,
    ...(validId(workflow_id) && { workflow_id }),
  }
}

export async function readToolDetails(conversation: string, run: string, signal: AbortSignal) {
  if (!isOwnerRuntime() || isGuest() || !validId(conversation) || !validId(run)) return []
  const response = await apiFetch(`${BASE}/conversations/${conversation}/runs/${run}/tool-details`, {
    credentials: 'include', cache: 'no-store', signal,
  })
  if (!response.ok) throw new Error('Tool details unavailable')
  const body: unknown = await response.json()
  if (!object(body) || body.run_id !== run || !Array.isArray(body.tool_details) || body.tool_details.length > 32)
    throw new Error('Invalid tool history')
  return body.tool_details.map(parseToolDetail).filter((call): call is ToolDetail => call?.run_id === run)
}
