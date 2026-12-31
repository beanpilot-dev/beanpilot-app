# Connect an MCP client

Self-hosted instances use bearer tokens. Choose a client with remote MCP and custom authentication support. MCP works without a model key in BeanPilot.

<a id="settings"></a>

## Connection settings

| Parameter | Default |
| --- | --- |
| Management page | [Open MCP connections](http://127.0.0.1:5298/mcp) |
| Service endpoint | `http://127.0.0.1:5298/api/mcp/c/<connection-id>` |
| Authentication | `Authorization: Bearer <token>` |
| Read access | `ledger:read` |
| Proposal access | `ledger:read` and `ledger:propose` |

Copy the full URL for your connection, including its ID, from the app. For [remote access](remote.md), open the app at its public origin first.

<a id="token"></a>

## Issue a token

1. In MCP connections, add a connection and name it for the client.
2. Issue a developer token and grant only the required scopes.
3. Save the endpoint in the client configuration and the one-time token in its credential store.

Anyone with the token can read authorized ledger data. Keep it out of conversations.

<a id="verify"></a>

## Verify the connection

Call `ledger_status` with an empty object.

```json
{}
```

| Response field | Meaning |
| --- | --- |
| `head_sha` | Current Git revision |
| `preflight.status` | Ledger validation status |
| `ledger.entry_path` | Entry file |
| `ledger.sidecar_write_dir` | Approved write directory. A value of `null` means read-only access |

<a id="revoke"></a>

## Revoke access

Delete the connection in MCP connections. This invalidates its tokens and preserves existing approval records. Use a separate connection for each client.

[Tool reference](tools.md) · [Query the ledger](query.md) · [Missing proposal tools](troubleshooting.md#tools)
