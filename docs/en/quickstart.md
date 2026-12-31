# Quickstart

Create a self-hosted instance on Linux with an empty local Git ledger. To use your own repository, follow [Connect an existing ledger](git.md).

<a id="requirements"></a>

## Requirements

- Linux on amd64 or arm64, with a non-root account that can run Docker
- Docker Engine and Compose v2 or v5 with volume subpaths and `up --wait`
- Git, curl and an available loopback port `5298`

<a id="download"></a>

## Download Compose

Use a new private directory. The Compose file pins matching web, server and Core images.

```sh
umask 077 &&
mkdir beanpilot-home && cd beanpilot-home &&
curl -fsSLo compose.yaml https://github.com/beanpilot-dev/beanpilot-app/releases/download/v0.1.0/compose.yaml &&
printf 'BEANPILOT_UID=%s\nBEANPILOT_GID=%s\n' "$(id -u)" "$(id -g)" > .env &&
docker compose config --quiet
```

<a id="initialize"></a>

## Initialize a ledger

```sh
mkdir ledger.git
docker compose run --rm agent init
```

Expect `Ledger registered.` The initial Git commit contains only `data/main.beancount`. Routine ledger writes start disabled.

<a id="start"></a>

## Start the services

```sh
docker compose up -d --wait
docker compose exec srv beanpilot owner init
```

Create the owner only on first installation. Store the email and password securely. There is no email reset.

<a id="verify"></a>

## Verify the installation

Open the [local app](http://127.0.0.1:5298/). In Overview, verify branch `main`, entry file `data/main.beancount` and read-only access. To start the instance again, run `docker compose up -d --wait` in the same directory.

[Connect an MCP client](mcp.md) · [Built-in chat](models.md) · [Remote access](remote.md)
