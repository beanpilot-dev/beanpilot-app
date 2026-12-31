# BeanPilot documentation

BeanPilot lets assistants query a Git-backed Beancount ledger and propose changes for review. A self-hosted instance supports one owner and one ledger. You can use MCP without configuring a model.

<a id="tasks"></a>

## Common tasks

- [Install BeanPilot](quickstart.md) with one Compose file and an empty ledger.
- [Connect an existing ledger](git.md) using a local copy or an SSH remote.
- [Connect an MCP client](mcp.md), issue a token and check read access.
- [Enable built-in chat](models.md) with a provider, model and personal key.

<a id="reference"></a>

## Reference

| Topic | Page |
| --- | --- |
| Ports, paths, feature switches and defaults | [Environment variables](config.md) |
| Permissions, required arguments and results | [MCP tools](tools.md) |
| Account totals and dated inventory | [Query the ledger](query.md) |
| Write scope, approvals and Git receipts | [Writes and approvals](approval.md) |
| Bookkeeping conventions stored with the ledger | [Ledger guide](guide.md) |

<a id="editions"></a>

## Editions

These pages cover the [v0.1.0 release](https://github.com/beanpilot-dev/beanpilot-app/releases/tag/v0.1.0). See the [source installation instructions](https://github.com/beanpilot-dev/beanpilot-app/blob/v0.1.0/examples/standalone/README.md) or [hosted setup guide](https://beanpilot.wbw1537.dev/guide) for other installations.
