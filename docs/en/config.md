# Environment variables

These settings apply to the release `compose.yaml`. Edit `.env` in the same directory and validate with `docker compose config --quiet`. Resolve pending approvals before applying changes with `docker compose up -d --wait`.

<a id="network"></a>

## Network and access

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `5298` | Host loopback port |
| `APP_HOST` | `127.0.0.1` | Web hostname |
| `PUBLIC_ORIGIN` | `http://127.0.0.1:<PORT>` | Public origin with scheme and any non-default port |
| `MCP_ENABLED` | `true` | Allow external MCP connections |

<a id="git"></a>

## Git and ledger

| Variable | Default | Purpose |
| --- | --- | --- |
| `BEANPILOT_UID` | `1000` | Ledger service user ID |
| `BEANPILOT_GID` | `1000` | Ledger service group ID |
| `BEANPILOT_GIT_DIR` | `./ledger.git` | Local bare repository or dedicated SSH directory |
| `BEANPILOT_GIT_READ_ONLY` | `false` | Read-only mount. SSH requires `true` and separate remote permissions |
| `STANDALONE_BRANCH` | `main` | Target branch |
| `STANDALONE_ENTRY_PATH` | `data/main.beancount` | Entry file |
| `STANDALONE_SIDECAR_WRITE_DIR` | `data/agent_inc` | Proposed write directory, subject to owner approval |
| `STANDALONE_SSH_URL` | Empty | Set for SSH access |
| `STANDALONE_SOURCE_ID` | Generated on first use | Source identity. Keep this value stable with existing volumes |

<a id="models"></a>

## Chat and models

| Variable | Default | Purpose |
| --- | --- | --- |
| `COMPOSE_PROFILES` | Empty | Use `models` to start provider egress |
| `BEANPILOT_PERSONAL_MODELS` | `0` | Use `1` to enable personal models |
| `BEANPILOT_MODEL_COMPAT_DOMAINS` | Empty | Additional compatible provider hostnames |
| `BEANPILOT_MODEL_PROVIDER` | Empty | Provider ID for CLI import |
| `BEANPILOT_MODEL_ID` | Empty | Model ID for CLI import |
| `BEANPILOT_MODEL_SET_DEFAULT` | `0` | Use `1` to select the imported model by default |
| `BEANPILOT_RETAIN_TOOL_DETAILS` | `1` | Use `0` to stop recording and reading tool details. Existing rows remain |

[Remote access](remote.md) · [Key import](models.md#import) · [Download Compose](https://github.com/beanpilot-dev/beanpilot-app/releases/download/v0.1.0/compose.yaml)
