# Run BeanPilot with your own ledger

One Linux host runs the web app, one srv process, one Agent Core process and
a dedicated PostgreSQL 16 database. Only the web app publishes a port. You
need Git, Bash, OpenSSL, Docker Engine with matching host UIDs, recent Docker
Compose with `--wait`, and an MCP client. SSH also needs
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

Commit a valid ledger on `main` first. By default `data/main.beancount` must
include the following line and `data/agent_inc/main.beancount` must exist
(an empty file is fine). Only the sidecar directory receives approved writes.

```beancount
include "agent_inc/main.beancount"
```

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

Build from this checkout and Agent Core commit
`a033f498f6d89c48226085cad5129d57c4d3faee`. **Before that commit is available
upstream**, supply a separate local Git clone containing it. Once published,
omit the export to fetch that exact commit from the public repository.
The build uses `git archive` and ignores uncommitted Core files. Building
needs internet access for base images and dependencies.

```bash
export BEANPILOT_CORE_SOURCE=/absolute/path/to/bean-agent-core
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
branch, entry, sidecar include and `bean-check` result, then use **Check again**.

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
4. Open **Models & keys** in the sidebar. Select a provider and model.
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

The optional [Compose overlay](compose.models.yml) adds one outbound TLS
tunnel. Allow the tunnel DNS and TCP 443 to `api.openai.com` and
`api.deepseek.com`. It accepts CONNECT only to those exact destinations.
The srv process verifies the provider certificate and adds the personal
key. Its browser API binds to the UI network. The runtime network exposes
only the limited model relay on srv port 9011. Core receives a short-lived
grant. Only srv mounts the sealing key. No additional port is published.
Keep the SSH-only network restricted to the configured Git host separately.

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
   and bearer authentication. Grant `ledger:read` for `ledger_status` and
   `ledger_report` with `report_kind` set to `trial_balance`.
2. To test approvals on a disposable ledger, issue a token with both
   `ledger:read` and `ledger:propose`. Ask the client to call
   `prepare_change_set` for a new account. Open the approval link on your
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

Read the guide under Ledger connection, or Overview if MCP is disabled.
Update in chat opens the same conversation input. The first adoption creates
a managed `LEDGER.md` in the configured write directory. Ordinary chats send
its contents to the selected model, including after switching providers.
Collaborators and authorized MCP readers can see it. Keep secrets and raw
statement details out. Deleting a paragraph leaves earlier Git versions intact.

A connected client receives preferences with `ledger_status` by default.
Pass `include_guide=false` to omit them for one call. For a change it needs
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
  set -eu
  for service in $(bp config --services); do
    container=$(bp ps -q "$service")
    ref=$(docker container inspect -f '{{.Config.Image}}' "$container")
    running=$(docker container inspect -f '{{.Image}}' "$container")
    tagged=$(docker image inspect -f '{{.Id}}' "$ref")
    [[ $running == "$tagged" ]] || { echo "Image changed for $service" >&2; exit 1; }
    printf '%s %s %s\n' "$service" "$ref" "$running"
  done
)
```

```bash
backup=/path/to/new/private-backup
mkdir -m 700 "$backup"
bp_image_ids > "$backup/images.txt" || exit 1
bp stop ui srv agent
if bp config --services | grep -qx model-egress; then bp stop model-egress; fi
bp exec -T db pg_dump -U postgres -Fc beanpilot > "$backup/db.dump"
mapfile -t refs < <(awk '{print $2}' "$backup/images.txt")
docker image save -o "$backup/images.tar" "${refs[@]}"
# Local source only. For SSH take an independent backup on the Git server.
git -C "$BEANPILOT_HOME/ledger.git" bundle create "$backup/ledger.bundle" --all
```

**Restart or upgrade.** Use `bp up -d --wait` to resume. To upgrade, back up,
run `bp down` without `-v`, switch to a compatible checkout and repeat the
build, database and agent startup, migration and full startup above. Skip
both initialization commands. Check readiness, history and receipts.

**Restore or roll back.** Keep ingress closed. Stop the old project with
`bp down`. Use the saved app checkout and settings. For a fresh database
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
