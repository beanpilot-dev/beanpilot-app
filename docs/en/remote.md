# Remote access

The web service listens on `127.0.0.1:5298` by default. Both the browser and the MCP client need a path to the instance, even when they run on different machines.

<a id="forwarding"></a>

## Forward a local port

Run this on the computer with the browser, replacing the SSH destination. This works for temporary administration and clients on the same computer.

```sh
ssh -N -L 5298:127.0.0.1:5298 user@your-server
```

Keep the session open and go to the [local app](http://127.0.0.1:5298/). An assistant running elsewhere cannot use this loopback address.

<a id="https"></a>

## HTTPS reverse proxy

Run a trusted HTTPS proxy on the deployment host and forward to the loopback port. Set your actual host and origin in `.env`.

```dotenv
APP_HOST=books.example.org
PUBLIC_ORIGIN=https://books.example.org
```

Preserve the incoming Host header and overwrite `X-Forwarded-Proto` with `https`. Keep credentials and request contents out of logs. Resolve outstanding reviews before running `docker compose up -d --wait`.

<a id="verify"></a>

## Verify the endpoint

Sign in at the new origin and copy the endpoint from MCP connections. Check DNS and reachability from the client’s environment. Verify authorization with [ledger_status](mcp.md#verify).
