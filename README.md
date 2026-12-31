# BeanPilot

Connect an MCP assistant to a Beancount ledger in Git. Review proposed
changes in your browser before publishing them. The same application
supports a single owner and hosted workspaces.

## Run your own ledger

Follow the [standalone installation guide](examples/standalone/README.md)
to connect a local bare Git repository or a fixed SSH origin. No GitHub App
or model key is required for MCP. Use the guide's `BEANPILOT_CORE_SOURCE`
instructions to build from the matching [Agent Core commit](https://github.com/beanpilot-dev/bean-agent-core/commit/1994720a8faad90ef50b52e6a9b7b97ad4661196).
You can build this version without a published Core release.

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
from commit `1994720a8faad90ef50b52e6a9b7b97ad4661196`.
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
