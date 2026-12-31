# Connect an existing ledger

For a new instance, [download Compose](quickstart.md#download) and choose one source below. Before changing the source of an existing instance, read [Backup and recovery](backup.md).

| Source | Destination for publications | Initial setup |
| --- | --- | --- |
| Local bare repository | Independent copy in the installation directory | Register once with `agent init` |
| SSH remote | Selected branch on the remote | Skip local registration |

<a id="paths"></a>

## Ledger paths

Set these in `.env` before starting the services. The entry and write directory are relative to the repository root.

```dotenv
STANDALONE_BRANCH=main
STANDALONE_ENTRY_PATH=data/main.beancount
STANDALONE_SIDECAR_WRITE_DIR=data/agent_inc
```

<a id="local"></a>

## Local bare repository

```sh
git clone --bare --no-local /path/to/your/ledger ledger.git
docker compose run --rm agent init
```

Replace the repository path. The import copies committed history once. Future commits go to the copy and do not sync automatically with the original. Registration records an identifier in the copy’s Git configuration and preserves existing history.

To enforce a read-only mount, set `BEANPILOT_GIT_READ_ONLY=true` after registration and before starting the services.

<a id="ssh"></a>

## SSH remote

Follow the [key setup example](https://github.com/beanpilot-dev/beanpilot-app/blob/v0.1.0/examples/standalone/README.md#ssh-git-server) using your installation directory as `BEANPILOT_HOME`. Skip the source installer’s `bp init ssh`.

| Path under the installation directory | Contents |
| --- | --- |
| `ssh/deploy.pub` | Public deploy key for this repository |
| `ssh/server.pub` | Independently verified server public key without a hostname prefix |
| `ssh/signing.sock` | Dedicated SSH agent socket with only the matching key loaded |

Keep only those three entries in the directory. Store private keys elsewhere. Add these settings to `.env` and replace the remote URL.

```dotenv
STANDALONE_SSH_URL=ssh://git@git.example.org/group/book.git
BEANPILOT_GIT_DIR=./ssh
BEANPILOT_GIT_READ_ONLY=true
```

The read-only mount protects the SSH directory. The Git server controls permission to publish to the remote. Restore the agent socket after a host restart.

<a id="start"></a>

## Start and verify

[Start the services](quickstart.md#start) and check the branch, entry file and validation status. Writes remain disabled on initial connection.
