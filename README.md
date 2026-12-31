# BeanPilot

Connect an MCP assistant to a Beancount ledger in Git. Review proposed
changes in your browser before publishing them. The same application
supports a single owner and hosted workspaces.

[Documentation](docs/README.md) · [English](docs/en/index.md) · [简体中文](docs/zh-CN/index.md)

## Self-host

Run one owner and one Git ledger on a Linux host with Docker Engine and
recent Docker Compose v2 or v5 (including volume subpaths and `up --wait`).
The [release](https://github.com/beanpilot-dev/beanpilot-app/releases/latest)
pairs the web UI, API and [Agent Core](https://github.com/beanpilot-dev/bean-agent-core)
for amd64 and arm64. Only the web port is published. MCP works without
a GitHub App, hosted account or model key.

In a **new private directory**, as a regular user with Docker access, download
one file. Keep this directory and the same Compose project name across restarts.

```sh
umask 077
curl -fsSLo compose.yaml https://github.com/beanpilot-dev/beanpilot-app/releases/latest/download/compose.yaml
```

Choose a ledger. For [SSH](#ssh) skip the local Git steps below.

- **New local ledger** — run `mkdir ledger.git`. The first registration makes
  one Git commit containing only `data/main.beancount`.
- **Existing local ledger** — run `git clone --bare --no-local /path/to/your/ledger ledger.git`.
  This imports committed history once. The new copy receives future publications.
  Registration adds a source ID to its Git config and leaves history unchanged.

The defaults are branch `main`, entry `data/main.beancount` and a Linux user
and group of 1000. For a different account set `BEANPILOT_UID` and
`BEANPILOT_GID` to the numbers from `id -u` and `id -g` in a private `.env`
**before** starting. For another ledger layout set `STANDALONE_BRANCH`,
`STANDALONE_ENTRY_PATH` and `STANDALONE_SIDECAR_WRITE_DIR` there.

```sh
docker compose run --rm agent init
docker compose up -d --wait
docker compose exec srv beanpilot owner init
```

Keep the owner's email and password safe. There is no email reset.
Open [BeanPilot](http://127.0.0.1:5298). Check the branch and entry.
**Writes start off.** Enabling them requires a separate review of the
directory and any setup commit. Further changes require approval.
To enforce a read-only mount, set `BEANPILOT_GIT_READ_ONLY=true` after
local registration and before `up`.

### SSH

Use a dedicated directory named `ssh` with only these three entries.
Use the same non-root UID as the deployment account.

1. `deploy.pub` holds the public deploy key for this repository.
2. `server.pub` holds one independently verified server public key
   without a hostname prefix.
3. `signing.sock` is a live SSH agent socket with only the corresponding
   deploy key. Keep the private keys outside this directory. Access to
   the socket allows use of this grant.

Follow the [key setup example](examples/standalone/README.md#ssh-git-server)
with `BEANPILOT_HOME` set to this private directory. Skip `bp init ssh`.
Set the following in `.env` using the real repository URL.

```dotenv
STANDALONE_SSH_URL=ssh://git@git.example.org/group/book.git
BEANPILOT_GIT_DIR=./ssh
BEANPILOT_GIT_READ_ONLY=true
```

Run `docker compose up -d --wait` and `docker compose exec srv beanpilot owner init`.
SSH uses the remote's grant for writes. The read-only mount protects the key
directory. To keep the ledger read-only, use a read-only deploy grant.

## Connect an assistant

Open [MCP connections](http://127.0.0.1:5298/mcp) and add a connection.
Issue a developer token with `ledger:read`. Put the displayed URL and bearer
token in your client's secure configuration. Ask it to run `ledger_status`.
Add `ledger:propose` to a new token to allow proposals. Review the exact
changes in the browser. The client cannot approve its own proposal.

For remote clients use a trusted HTTPS proxy on the same host. Set
`APP_HOST=books.example.org` and `PUBLIC_ORIGIN=https://books.example.org`
to your actual hostname and origin. Preserve Host, overwrite
`X-Forwarded-Proto` with `https`, and keep request data out of proxy logs.
Change `PORT` to select another loopback port. `MCP_ENABLED=false` disables
external clients. `BEANPILOT_RETAIN_TOOL_DETAILS=0` disables new tool history
and access to retained details.

### Optional chat before first sign-in

For the built-in chat, enable the provider tunnel and personal models in
`.env` before `up`. The last three settings are only needed for CLI import.
Use a provider and model available to your account.

```dotenv
COMPOSE_PROFILES=models
BEANPILOT_PERSONAL_MODELS=1
BEANPILOT_MODEL_PROVIDER=openai
BEANPILOT_MODEL_ID=gpt-4o-mini
BEANPILOT_MODEL_SET_DEFAULT=1
```

After owner initialization, either open **Models & keys** or place the
provider key alone in a dedicated `provider.key` file with mode 0400.
Only mount it for this command. The temporary process can read the
owner-only file using `DAC_OVERRIDE`. The server runs without that capability.

```sh
docker compose run --rm --no-deps --cap-add DAC_OVERRIDE \
  -v "$PWD/provider.key:/run/provider.key:ro" srv owner model-import
```

Enter your owner credentials privately. Verification sends a short, potentially
billable test without ledger data. Remove the import file after success.
Use `model-import --replace` for deliberate rotation. Keep keys out of
`.env`, Git and shell arguments. Providers can receive messages, history,
ledger data and tool results during chat. Only use an instance you trust.

### Restart, backup and upgrade

- For routine startup use `docker compose up -d --wait`. The first run
  generates persistent database, owner, model and runtime keys. Keep the
  `pgdata`, `control_keys`, `db_secret` and `runtime_keys` volumes together.
  A restart loses in-memory messages and pending previews. Resolve approvals
  first and check Git before repeating an uncertain publication.
- Stop clients, stop the stack with `docker compose down` and take a
  consistent backup of all four volumes, your Git source including its local
  configuration, settings and Compose file. Keep backups private. Never
  run `down -v` on a live installation. The database can include tool details.
- Save the old Compose file and the matching backup. Download the next
  reviewed file into the same directory, run `docker compose pull` and
  `docker compose up -d --wait`. Migrations run before the API starts.
  For rollback restore the matching data and previous Compose together in
  an isolated environment first. Never overwrite newer Git history.
- During recovery keep ingress and personal models off. Restore the original
  numeric UID and GID, keys, source ID and Git config. Recreating a local
  repository can change its filesystem identity. Verify the source, Git
  history, pending publications and revocations before reconnecting. If
  the binding changed, run `docker compose exec srv beanpilot owner rebind`
  and issue fresh MCP connections. Revoke stale or restored credentials
  before allowing traffic. Check provider keys before enabling models again.
  Do not set a different `STANDALONE_SOURCE_ID` on existing volumes.
- For a source build or an existing `bp` installation, use the
  [source installation guide](examples/standalone/README.md). Those
  installations have their own settings, keys and upgrade procedure.

## Try a sample ledger

Run from the application root with Bash, Docker with Compose v2, Git, OpenSSL,
tar and a free loopback port. The first build downloads public sources, base
images and dependencies. No GitHub account, model key or hosted service is
required.

```sh
bash examples/guest/run.sh
```

Open [the trial](http://127.0.0.1:5297/demo/) on this machine. Review the
sample change, decline or approve it, then reload to check the result. The
trial uses synthetic data and scripted responses. Keep personal data out of it.
Set `TRIAL_PORT` to change the port. The launcher creates a temporary database
and credentials, runs migrations explicitly before starting the server and
cleans up the containers, volumes and project images on exit. Press Ctrl+C to
stop. Shared base images and Docker build caches can remain. If interrupted
by a machine failure, identify the exact `beanpilot-trial-…` project with
`docker compose ls -a` and remove only that project in Docker.

For an automated check with Node.js 22.21 or later run
`bash examples/guest/run.sh --verify`. The process exits after verification.

The trial builds [Agent Core](https://github.com/beanpilot-dev/bean-agent-core)
from [the same Core pin](release/core-revision).
Set `BEANPILOT_CORE_SOURCE` to a trusted local Git checkout containing that
commit to skip the fetch. Only the pinned Git tree is used.

## Account configuration

[The account example](examples/account.env.example) describes a separate
single-owner server. Supply the process environment externally. Use a
dedicated PostgreSQL database and a matching private standalone runtime with
its own configured Git origin. Keep the two random secrets distinct. Never
attach the trial database. Serve the app and its API at one origin using
HTTPS outside loopback. In the server image run `npm run db:migrate:prod`
before startup and `npm run owner:init` interactively for first access.
Use one server process. A restart discards pending previews. Verify uncertain
publications against Git before preparing another change.

Standalone MCP uses developer tokens. Its ledger operations require no model
key. SSH requires your own repository grant and pinned server public key.
Hosted GitHub, sign-in and model integrations require separate operator
credentials. The trial does not provision these services.

## Security

Report suspected vulnerabilities privately to the maintainers using the
repository's private security reporting channel when enabled. Omit credentials,
ledger data and private repository identifiers from reports and public issues.

## License

BeanPilot application code is licensed under the [GNU General Public License,
version 3 only](LICENSE) (`GPL-3.0-only`). See [NOTICE](NOTICE.md) for
contributor credits, logo display permission and reserved trademark rights.
Third-party components retain their [own terms](THIRD_PARTY_NOTICES.md).
