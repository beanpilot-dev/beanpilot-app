# Troubleshooting

Identify where the failure occurred. After clicking Approve, check the original review and Git receipt before repeating any operation.

<a id="startup"></a>

## Cannot open the app

```sh
docker compose ps -a
```

Setup and migration services may exit successfully. Check the long-running services, port and browser location. For remote clients verify the [origin and proxy](remote.md).

<a id="ledger"></a>

## Ledger check fails

Verify the branch, entry file and include paths. For a registered local bare repository check the UID and GID. For SSH check the agent socket, deploy grant and host key.

<a id="tools"></a>

## Missing proposal tools

- Check `ledger.sidecar_write_dir` in `ledger_status`. If it is `null`, [enable writes](approval.md#enable).
- Verify both `ledger:read` and `ledger:propose` on the same token.
- Update the client credentials and refresh `tools/list`. If the client caches the previous list, start a fresh client session.

<a id="expired"></a>

## Expired approval link

An expired preview, service restart or branch update can invalidate an earlier review. Check the original proposal and Git history first. Only request a fresh preview on the latest revision after confirming the change was never published.

<a id="publication"></a>

## Connection lost after approval

Look up the original proposal in Approvals. On the original MCP connection you can also call `proposal_get` and `operation_get`. Compare the receipt with Git history. Do not retry the write or rebind the ledger while the outcome is uncertain.
