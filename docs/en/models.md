# Built-in chat

Built-in chat requires a model provider. Skip this setup when using only an external MCP client.

<a id="enable"></a>

## Enable personal models

Add these lines to `.env` in the installation directory.

```dotenv
COMPOSE_PROFILES=models
BEANPILOT_PERSONAL_MODELS=1
```

Resolve outstanding reviews, then run `docker compose up -d --wait`. In Models & keys select a provider and model, enter your key and verify the connection. The test message contains no ledger data and may incur a charge.

<a id="import"></a>

## Import before first sign-in

Initialize the owner account first. Add these variables to `.env` using a provider and model available to your account.

```dotenv
BEANPILOT_MODEL_PROVIDER=openai
BEANPILOT_MODEL_ID=gpt-4o-mini
BEANPILOT_MODEL_SET_DEFAULT=1
```

Store only the key in `provider.key` with mode `0400`. Mount the file for the temporary import process only. Keep keys out of Git, environment files and command arguments.

```sh
docker compose run --rm --no-deps --cap-add DAC_OVERRIDE \
  -v "$PWD/provider.key:/run/provider.key:ro" srv owner model-import
```

Authenticate when prompted. Remove the temporary file after success. For deliberate rotation use `model-import --replace`.

<a id="custom"></a>

## Custom providers

`BEANPILOT_MODEL_COMPAT_DOMAINS` accepts up to 16 comma-separated hostnames. Each host must support compatible streaming chat, tool calls and non-streaming completions at `https://<host>/v1/chat/completions`. Removing a host pauses its saved selection.

<a id="data"></a>

## Data sharing

The selected provider may receive messages, history, attachments, ledger data and tool results. Self-hosted instances retain filtered tool details by default. See [Backup and recovery](backup.md).
