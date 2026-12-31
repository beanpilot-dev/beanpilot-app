import { useEffect } from 'react'

export function McpProfilePage({ connectionId }: { connectionId: string }) {
  useEffect(() => {
    window.location.replace(`/mcp?mcp_profile=${encodeURIComponent(connectionId)}#mcp-connections`)
  }, [connectionId])
  return null
}
