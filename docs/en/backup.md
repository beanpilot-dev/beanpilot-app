# Backup and recovery

Keep the complete Git repository to take your Beancount ledger elsewhere. A full instance restore also requires matching database, keys and installation settings.

<a id="inventory"></a>

## Data inventory

| Location | Contents |
| --- | --- |
| Git repository and configuration | Entries, entry file, ledger guide, history and source identity |
| `pgdata` | Accounts, connections, approval state and tool details that may contain ledger data |
| `control_keys`, `db_secret`, `runtime_keys` | Instance keys and credentials |
| Installation directory and external settings | `compose.yaml`, `.env`, project name, UID and GID, SSH authorization settings |

<a id="backup"></a>

## Consistent backup

1. Pause clients and other Git writers. Resolve pending approvals. Check Git for any uncertain publication.
2. Run `docker compose down` in the original directory. **Omit `-v` to preserve the data volumes.**
3. Back up the entire inventory together. Restrict access to sensitive data and credentials. Verify that you can restore the backup.
4. Resume with `docker compose up -d --wait`.

<a id="upgrade"></a>

## Upgrade

Keep the previous Compose file and consistent backup. Place the reviewed new Compose file in the same directory and keep the project name.

```sh
docker compose pull
docker compose up -d --wait
```

Verify login, the current branch and a [read-only query](query.md). Upgrades run database migrations.

<a id="restore"></a>

## Restore

Restore the matching version, configuration, volumes and source identity in isolation first. Keep external access and personal models off. Preserve Git history newer than the backup and reconcile outstanding publications.

**Rebinding to a changed source deletes saved model credentials and selections, tool details and tool activity, MCP connections and login sessions. It detaches previous conversations and invalidates associated proposals.** Keep an offline backup. Rebind only after verifying the source change and resolving uncertain publications.

If required, run `docker compose exec srv beanpilot owner rebind`. Sign in again, recreate MCP connections and import any personal keys again. Revoke stale credentials restored from backup before reopening access.
