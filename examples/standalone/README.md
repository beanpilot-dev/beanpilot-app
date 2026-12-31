# Run BeanPilot with your own ledger

One Linux host runs the web app, one srv process, one Agent Core process and
a dedicated PostgreSQL 16 database. Only the web app publishes a port. You
need Git, Bash, OpenSSL, curl, Python 3, tar, flock, Docker Engine with
BuildKit and matching host UIDs, recent Docker Compose with `--wait`,
and an MCP client. SSH also needs
OpenSSH. No model, email service, GitHub App or hosted account is required.

## Prepare the installation

Run commands in Bash from the app checkout as a regular Docker user. Repeat
these shell settings in each new terminal. Choose a private directory outside
the checkout on a stable local filesystem.

```bash
umask 077
export BEANPILOT_HOME="$HOME/.beanpilot"
bp() { bash examples/standalone/run.sh "$@"; }
```

Choose **one** source below. `bp init` creates a mode-0600
`$BEANPILOT_HOME/.env` from [the example](config.env.example). It generates a
project name, source UUID and separate database, session and runtime secrets.
Keep a protected copy. Never share this file, expanded Compose config or
container inspection output. Keep the same settings across restarts.

| Setting in the private file | Purpose |
| --- | --- |
| `PORT`, `APP_HOST`, `PUBLIC_ORIGIN` | Loopback port, browser host and public sign-in origin |
| `STANDALONE_BRANCH`, `STANDALONE_ENTRY_PATH`, `STANDALONE_SIDECAR_WRITE_DIR` | Branch, entry file and proposed write directory |
| `STANDALONE_SSH_URL` | Remote for SSH installations |
| `MCP_ENABLED` | Enable the external MCP interface, default `true` |
| `BEANPILOT_PERSONAL_MODELS`, `BEANPILOT_MODEL_COMPAT_DOMAINS` | Optional model relay and additional HTTPS hosts |
| `BEANPILOT_RETAIN_TOOL_DETAILS` | Keep filtered tool calls in this instance's database (`1`, default) or disable storage and retrieval (`0`) |
| `BEANPILOT_MODEL_PROVIDER`, `BEANPILOT_MODEL_ID`, `BEANPILOT_MODEL_SET_DEFAULT` | [Import a personal model before first sign-in](#import-before-first-sign-in) |

Set `MCP_ENABLED=false` for a deployment without external clients. The
owner still controls ledger write access and approves each publication.
Changing a setting cannot grant those permissions. For unattended owner
commands, pass a JSON object with `email` and `password` on standard input
from your secret store. Keep both out of shell arguments.

Commit a valid ledger on `main` first. The default entry is
`data/main.beancount`. A readable ledger needs no generated files or
extra include. Connecting and checking the source leave Git unchanged.

For another layout edit `STANDALONE_BRANCH`, `STANDALONE_ENTRY_PATH` and
`STANDALONE_SIDECAR_WRITE_DIR` in the generated file before startup. Use
repository-relative paths. The sidecar main file stays inside that directory.

### Local bare Git repository

```bash
bp init local
git clone --bare --no-local /path/to/ledger "$BEANPILOT_HOME/ledger.git"
git -C "$BEANPILOT_HOME/ledger.git" config --local beanpilot.sourceId \
  "$(sed -n 's/^STANDALONE_SOURCE_ID=//p' "$BEANPILOT_HOME/.env")"
```

This imports committed history once. The new bare copy is the publication
target. To update the original working tree, add the bare path as a remote,
fetch and fast-forward the branch yourself. For an existing dedicated bare
repository at that path skip the clone. Set its marker once on first binding.

### SSH Git server

```bash
bp init ssh
mkdir "$BEANPILOT_HOME/ssh"
ssh-keygen -t ed25519 -f "$BEANPILOT_HOME/deploy"
cp "$BEANPILOT_HOME/deploy.pub" "$BEANPILOT_HOME/ssh/deploy.pub"
ssh-agent -D -a "$BEANPILOT_HOME/ssh/signing.sock"
```

Keep this dedicated agent running under the same UID. In a second terminal
restore the shell settings above and load only this key.

```bash
SSH_AUTH_SOCK="$BEANPILOT_HOME/ssh/signing.sock" ssh-add "$BEANPILOT_HOME/deploy"
```

1. Authorize `deploy.pub` on this repository alone. Publishing needs write
   permission. Read access suffices for checks and previews.
2. Get the server public key from its administrator and verify it independently.
   Save one OpenSSH public key line without a hostname prefix in
   `$BEANPILOT_HOME/ssh/server.pub`. Only the two public files and signing
   socket enter Agent Core. Anyone with socket access can exercise the grant.
3. Set `STANDALONE_SSH_URL=ssh://git@git.example.org/group/book.git` in the
   private settings using your real server, optional port and literal path.
   Allow the Git destination through your egress firewall. After replacing
   the socket or rotating the deploy key, recreate the agent container with
   `bp up -d --wait --force-recreate agent` and check readiness again.

## Start and sign in

Default browser and MCP origin is `http://127.0.0.1:5298`. For another port
change both `PORT` and `PUBLIC_ORIGIN`. For a remote browser or client, set
`APP_HOST=books.example.org` and `PUBLIC_ORIGIN=https://books.example.org`
using your own hostname and exact trusted HTTPS origin. Keep the loopback
binding. Terminate TLS at a proxy on the same host, forward all paths to
the loopback port, preserve Host including any public port, and overwrite
`X-Forwarded-Proto` with `https`. Keep credentials and URLs out of proxy logs.

Use the [Agent Core](https://github.com/beanpilot-dev/bean-agent-core)
revision tested with this checkout. From the app root, create a separate
clone in an unused directory, then select the commit.

```bash
git clone --no-checkout https://github.com/beanpilot-dev/bean-agent-core.git ../bean-agent-core
git -C ../bean-agent-core checkout --detach 1994720a8faad90ef50b52e6a9b7b97ad4661196
export BEANPILOT_CORE_SOURCE="$(cd ../bean-agent-core && pwd)"
```

If you already have this revision in a dedicated checkout, select it there
and export its absolute path. Repeat the export in new shells before
building. The launcher reads committed files from Git and ignores local
edits. Fresh builds download base images and dependencies.

Without a local checkout or a saved pin, the launcher tries the
[latest stable Core release](https://github.com/beanpilot-dev/bean-agent-core/releases).
If there is no compatible release, the build stops. The commands above
work independently of the release feed.

The launcher checks the Core tool catalog against this app before building
and verifies the generated catalog inside the image. A successful build
saves the full commit ID in `$BEANPILOT_HOME/core.lock` with mode 0600.
Keep that file with your private settings. Subsequent builds reuse that
commit. For a local pin, supply a checkout containing it on each build.
Starting the services uses the matching local images and skips release lookup.

```bash
bp build
bp up -d --wait db agent
bp run --rm --no-deps srv node dist/db/migrate.js
bp run --rm --no-deps srv node dist/db/owner.js init
bp up -d --wait
bp ps
```

Run each step only after the previous one succeeds. The local owner command
prompts privately for an email and an 8–128 character password. Save them
securely. There is no email reset. Sign in at the configured origin. Confirm
the branch and readiness. For a failed check verify the mount or SSH grant,
branch, entry and `bean-check` result, then use **Check again**.

Writes start off. For optional changes open the workspace, review the
directory, branch, revision and any first commit, then confirm. An existing
compatible, marked sidecar can be adopted without a commit. An unmarked or
ambiguous layout requires manual review. A read-only local mount stays
read-only. An SSH server can deny publication even after a successful check.

## Optional personal model

The default installation runs without a model, a model credential or an
outbound model connection. To add browser chat, use the same compatible
app and Core revision as above. The operator of this instance can access
the messages and keys. Only enable this on a host you trust.

1. Pause work and resolve outstanding approvals before restarting. Run
   `bp down` with the current settings. Keep the database volume.
2. Run `bp model-key` once. It creates a private, random 32-byte
   `$BEANPILOT_HOME/model.key` for protecting credentials, mode 0400.
   The command refuses to overwrite an existing file. Never enter a
   provider key in this file, in Compose or in the private settings.
3. Set `BEANPILOT_PERSONAL_MODELS=1` in the private settings. Run `bp build`
   and `bp up -d --wait`. On an upgrade, run the migration step first.
4. [Import from a private file](#import-before-first-sign-in) or open
   **Models & keys** in the sidebar. Select a provider and model or
   enter an exact ID via **Custom model**.
   Verify your key with a short, potentially billable test that contains
   no ledger data. Save it, then confirm the new conversation default.
   Check the recipient and sending scope before your first message. The
   provider can receive accounts, balances, income, expenses, recent activity,
   history, tool results and a separate title request with your first message.
   Standalone chat has no attachments. Message bodies and generated titles
   live in memory and disappear on restart or eviction. A pending review
   expires on restart or within 30 minutes. Minimal receipts survive. If a
   publication is unconfirmed, check Git before doing anything else. Do not
   resubmit or rebind. Retain the database for operator reconciliation.
   Changing the default leaves existing conversations on their prior model.

**Tool call history.** After this upgrade, the database can retain filtered
arguments and results for new conversations and new turns in existing ones.
These records can include account names, amounts, dates and query results.
Protect database backups accordingly. To opt out, set
`BEANPILOT_RETAIN_TOOL_DETAILS=0` in the private `.env` before starting
the new version, then run `bp up -d`. Turning this off stops new records
and hides previous ones. It does not erase existing records or backups.
Tool history cannot authorize or replay a write.

The optional [Compose overlay](compose.models.yml) adds one outbound TLS
tunnel. The tunnel and srv share a [fixed provider list](../../srv/src/services/model-providers.json).
Allow DNS and outbound TCP 443 only for the domains you intend to use.
**Find a provider or model** searches names, domains and model IDs.
Check the exact recipient before entering a key. A gateway can forward
your request to another provider. To add a trusted compatible service,
set `BEANPILOT_MODEL_COMPAT_DOMAINS=models.example.org`
in the private settings before starting the stack. Supply up to 16 DNS
names separated by commas. Each must serve OpenAI-style streaming chat,
tools and non-streaming completions at `https://<host>/v1/chat/completions`.
Allow those exact hosts at the firewall. The tunnel accepts CONNECT only to
the configured destinations on port 443. Removing a host pauses its saved
selection until the owner explicitly replaces it or the host is restored.
The srv process verifies the provider certificate and adds the personal
key. Its browser API binds to the UI network. The runtime network exposes
only the limited model relay on srv port 9011. Core receives a short-lived
grant. Only srv mounts the sealing key. No additional port is published.
Keep the SSH-only network restricted to the configured Git host separately.

### Import before first sign-in

For a fresh installation, run `bp model-key` after `bp init` and edit the
generated settings **before** `bp build`. For example, to select an OpenAI
model for new chats, set these values in `$BEANPILOT_HOME/.env`.

```dotenv
BEANPILOT_PERSONAL_MODELS=1
BEANPILOT_MODEL_PROVIDER=openai
BEANPILOT_MODEL_ID=gpt-4o-mini
BEANPILOT_MODEL_SET_DEFAULT=1
```

Use an ID from the [provider directory](../../srv/src/services/model-providers.json)
and a [suggested or custom model ID](../../srv/src/services/model-catalog.snapshot.json).
Prefix catalog IDs containing a dot with `id:`. For a custom host, add it
to `BEANPILOT_MODEL_COMPAT_DOMAINS` and use the exact lower-case name
with a `host:` prefix, e.g. `BEANPILOT_MODEL_PROVIDER=host:models.example.org`. Check the
recipient before proceeding. Keep `BEANPILOT_MODEL_SET_DEFAULT=0` to save
the credential and choose the new-chat default later.

1. Follow the normal build, migration, owner creation and startup steps
   above. Wait for the database, agent and model tunnel to be ready.
2. Use a secret manager or private editor to put the provider API key on
   a single line in `$BEANPILOT_HOME/provider.key`. Set mode 0400 or 0600.
   The independent `model.key` must stay in place.
3. Run `bp model-import` and enter the owner credentials. The command
   sends a short, potentially billable verification request without ledger
   data. Only the [one-off container](compose.model-import.yml) mounts
   `provider.key`. After a successful import remove the temporary file
   from the installation directory. The running service uses the encrypted
   credential. Restarting never repeats the import.

Before replacing a saved credential, wait for active chats to finish. The
import command blocks new calls with the previous version. A stream already
open in the running server can continue until it ends. To interrupt an active
grant, remove the credential in **Models & keys**.

Update the settings and the private file and run `bp model-import --replace`
while the previous credential is still saved. Existing conversations
stay pinned to the prior version until you explicitly switch them. If
`credential_saved_default_not_set` appears, check the selection under
**Models & keys**. Verification and storage already succeeded.

### Rotation and removal

For rotation, stop the project, move the old sealing key to protected
storage and run `bp model-key` to generate a replacement. Recreate srv,
then verify and save your provider key again. A missing, rotated or invalid
file pauses personal dispatch. It leaves MCP, history and approval available.
After restoring a missing original file, recreate srv to restore its mount.
To disable the feature, pause work and run `bp down` **before** changing the
setting to `0`. Run `bp up -d --wait` to return to the original network.
Remove stored credentials in the UI and revoke them at the provider if
retiring them permanently.

## Connect an assistant and verify a change

1. Open `/mcp`, create a connection and issue a developer token. Store the
   one-time value in your client's secret store. Use the displayed MCP URL
   and bearer authentication. Grant `ledger:read`. Start with `ledger_status`,
   then use `ledger_query` with `bql` set to
   `SELECT account, sum(position) GROUP BY account`.
2. To test approvals on a disposable ledger, enable writes and issue a token with both
   `ledger:read` and `ledger:propose`. Ask the client to call
   `prepare_change_set` with the observed `expected_head_sha` and one
   `insert` operation containing a dated `open` directive. Open the approval link on your
   trusted origin. Reject it and verify the branch tip is unchanged.
3. Request a fresh proposal. Check the branch, base commit, files, exact
   diff and validation result. Approve only the intended change. Compare the
   published receipt SHA with Git history. The client can retrieve it with
   `proposal_get` followed by `operation_get` on the same connection.

## Teach the assistant how you keep this ledger

In ordinary chat, explain a convention in your own words. For example, say
“Separate fuel from the monthly summary so I can track car costs.” Compare the
suggested paragraph with the original. Adopt it to publish one exact change.
You can also ignore it and continue. A new message invalidates a pending
suggestion. Undo needs the same process and unchanged Git tip and expires
within 30 minutes. Use Git history to recover a cleared guide.

With management enabled, open the guide for the approved ledger directory.
Update in chat opens the same conversation input. The first adoption creates
a managed `LEDGER.md` in the configured write directory. Ordinary chats send
its contents to the selected model, including after switching providers.
Collaborators and authorized MCP readers can see it. Keep secrets and raw
statement details out. Deleting a paragraph leaves earlier Git versions intact.

A connected client can request preferences with `ledger_status` by
passing `include_guide=true`. For a change it needs
both scopes above and calls `prepare_guide_change` with the latest
`expected_head_sha`. Check the browser diff and approve or reject it.

## Maintenance and recovery

**Pause first.** Stop clients and other Git writers. Finish or reject pending
reviews and reconcile every dispatched operation with Git. A lost response
may mean the commit landed. Never replay an uncertain publication. A restart
expires pending bodies. Git stores ledger history. Agent Core's temporary
copies disappear when its container stops. PostgreSQL retains the owner,
binding, connections, dispatch evidence and receipts. Pending actions and
review diffs live only in memory.
Run one server per database without overlapping upgrades.

**Back up** to a new encrypted, access-controlled location. Save the matching
app checkout, private settings and SSH trust information separately. Protect
the signing key in its own keystore. Keep the Git history even if you roll
back the app. Freeze builds and image pulls during backup. In both the
backup and restore shells define this check for all running services.
If it fails, stop and resolve the tag mismatch before continuing.

```bash
bp_image_ids() (
  set -euo pipefail
  services=$(bp config --services)
  [[ -n $services ]] || exit 1
  for service in $services; do
    container=$(bp ps -q "$service")
    ref=$(docker container inspect -f '{{.Config.Image}}' "$container")
    selected=$(bp config --format json | python3 -I -c \
      'import json,sys; print(json.load(sys.stdin)["services"][sys.argv[1]]["image"])' "$service")
    [[ $ref == "$selected" ]] || { echo "Build selection changed for $service" >&2; exit 1; }
    running=$(docker container inspect -f '{{.Image}}' "$container")
    tagged=$(docker image inspect -f '{{.Id}}' "$ref")
    [[ $running == "$tagged" ]] || { echo "Image changed for $service" >&2; exit 1; }
    printf '%s %s %s\n' "$service" "$ref" "$running"
  done
)
```

```bash
backup=/path/to/new/private-backup
mkdir -m 700 "$backup" || exit 1
if [[ -f $BEANPILOT_HOME/core.lock ]]; then
  cp -p "$BEANPILOT_HOME/core.lock" "$backup/core.lock" || exit 1
fi
bp_image_ids > "$backup/images.txt" || exit 1
bp stop ui srv agent
if bp config --services | grep -qx model-egress; then bp stop model-egress; fi
bp exec -T db pg_dump -U postgres -Fc beanpilot > "$backup/db.dump"
mapfile -t refs < <(awk '{print $2}' "$backup/images.txt")
docker image save -o "$backup/images.tar" "${refs[@]}"
# Local source only. For SSH take an independent backup on the Git server.
git -C "$BEANPILOT_HOME/ledger.git" bundle create "$backup/ledger.bundle" --all
```

**Restart.** Use `bp up -d --wait --no-build` to resume with the saved images.
Older installations without a lock retain their original local image names
until the first successful build. Back them up before upgrading.

**Upgrade.** Back up, run `bp down` without `-v` and switch to a compatible
app checkout. Select the Core revision in the
[startup instructions](#start-and-sign-in), export `BEANPILOT_CORE_SOURCE`
and run `bp build --update-core`. To select a compatible stable release
when available, unset `BEANPILOT_CORE_SOURCE` before that command.
A failed lookup, catalog check or build
keeps the existing lock. Each build uses a separate image tag even if the
Core commit is unchanged. Check the saved images before removing unused
builds. After success, repeat database and agent startup,
migration and full startup as above. Skip both initialization commands.
Check readiness, history and receipts.

**Undo a Core selection.** The lock retains one previous selection. With
the project stopped and the matching app checkout restored, run
`bp build --rollback-core` to rebuild it. Supply the previous local checkout
for a local pin or unset `BEANPILOT_CORE_SOURCE` for the public repository.
This only switches the build. If the database has migrated, use the
pre-upgrade backup and saved images below.

**Restore or roll back.** Keep ingress closed. Stop the old project with
`bp down`. Restore the saved app checkout, settings and matching
`core.lock` with its original permissions. For a fresh database
volume on the same host, set `DB_SUFFIX=_restore1` in the private settings,
choosing a new suffix for each restore. Keep this setting after recovery.
Keep the original project name for the image tags. Loading an image archive
can replace existing tags, so isolate the restore if other projects share them.
Restore the signer for SSH. Prefer the current verified Git history. If the
local repository was lost, recreate it with
`git clone --bare "$backup/ledger.bundle" "$BEANPILOT_HOME/ledger.git"`.

```bash
docker image load -i "$backup/images.tar"
while read -r service ref expected; do
  [[ $(docker image inspect -f '{{.Id}}' "$ref") == "$expected" ]] || exit 1
done < "$backup/images.txt"
bp up -d --wait --no-build db
bp exec -T db pg_restore -U postgres --exit-on-error --no-owner -d beanpilot < "$backup/db.dump"
bp exec -T db psql -U postgres -d beanpilot -v ON_ERROR_STOP=1 \
  -c 'UPDATE personal_model_credentials SET enabled = false'
```

Keep the sealing key separate from database dumps and application images.
Disable the restored rows before starting srv, including on an in-place
or physical restore. Revalidate each provider key and explicitly select
it after checking the restored owner, binding and recipients.

For any replaced repository, even at the same address, set a fresh
`STANDALONE_SOURCE_ID` from `cat /proc/sys/kernel/random/uuid` and repeat
the local marker command for a bare copy. Start `bp up -d --wait --no-build agent`.
Verify the intended source and branch. A new local directory, changed
binding or server key requires `bp run --rm --no-deps srv node dist/db/owner.js rebind`
with the original owner credentials. This retires old sessions and connections.
Run `bp up -d --wait --no-build`. Run `bp_image_ids > "$backup/restored.txt"`
and `diff -u "$backup/images.txt" "$backup/restored.txt"`. Resolve any
difference before reopening access. Verify readiness,
compare receipts and unresolved dispatches with Git and reapply any revocations
made after the snapshot. Request fresh previews.

**Retire.** Pause as above. Revoke each connection on `/mcp` and confirm
the old token fails. Remove client credentials, revoke the repository grant,
stop the dedicated signer and run `bp down`. Keep the database volume and
Git backup until you have verified recovery.
