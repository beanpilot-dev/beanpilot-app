# MCP tools

Clients discover available tools with `tools/list`. Token scopes, the approved directory and instance capabilities determine which tools appear. These tables list the tools and required arguments for v0.1.0.

<a id="read"></a>

## Read operations

Requires `ledger:read`. Obtain `head_sha` from `ledger_status`. Pass it as `expected_head_sha` to pin subsequent reads.

| Tool | Required arguments | Result |
| --- | --- | --- |
| `ledger_status` | None | Branch, revision, validation, write directory and optional guide |
| `ledger_accounts` | None | Accounts, opening dates and status |
| `ledger_directives` | None | Directive summaries and references, newest first |
| `ledger_get_directive` | `ref` | Source text, location, revision and editability |
| `ledger_inventory` | `account` | Units by commodity and position details |
| `ledger_query` | `bql` | Row count `count` and records `rows` |

<a id="propose"></a>

## Simulation and proposals

`ledger_simulate` requires read access and an approved directory. It runs on a disposable snapshot. Proposals additionally require `ledger:propose`.

| Tool | Required arguments | Result |
| --- | --- | --- |
| `ledger_simulate` | `operations` | Validation, impact and optional query results |
| `prepare_change_set` | `expected_head_sha`, `operations` | Approval link and proposal ID for ledger changes |
| `prepare_guide_change` | `expected_head_sha`, `action` and [action-specific text](guide.md#update) | Separate guide proposal or unchanged result |

<a id="receipts"></a>

## Status and receipts

Use the original connection with `ledger:read` and `ledger:propose`. Publication begins only after browser approval.

| Tool | Required arguments | Result |
| --- | --- | --- |
| `proposal_get` | `proposal_id` | Proposal status and review information |
| `operation_get` | `operation_id` | Publication status and receipt |

<a id="limits"></a>

## Limits

`ledger_query.bql` accepts 1 to 16,384 characters. For paginated tools use `offset` and `limit` and check `total`. See `ledger.max_operations` and `ledger.max_argument_bytes` in `ledger_status` for change set limits.

[Tool schemas](https://github.com/beanpilot-dev/beanpilot-app/blob/v0.1.0/srv/src/services/ledger-tools.json) · [MCP registration](https://github.com/beanpilot-dev/beanpilot-app/blob/v0.1.0/srv/src/services/mcp-gateway.ts)
