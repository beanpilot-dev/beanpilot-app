# Releasing BeanPilot

For an installation start at [Self-host](../README.md#self-host).

1. Update [core-revision](core-revision) in an application change. Use a full
   commit from the public [Core main branch](https://github.com/beanpilot-dev/bean-agent-core)
   that passed Agent Core CI. Check the matching ledger tool catalog.
2. Run **Product release** from protected `main` with an unused stable version
   such as `v0.1.0`. Keep this commit at the tip through publication. No registry
   credentials are needed in repository settings.
3. Both Linux architectures build and test independently. The six returned
   image digests form three indexes in `ghcr.io/beanpilot-dev/beanpilot`.
   Check the source, revision and architecture before making a new package
   public. On first publication only, a package administrator needs to enable
   public downloads for this package in [package settings](https://github.com/orgs/beanpilot-dev/packages/container/beanpilot/settings).
   Re-run failed jobs if the anonymous install check ran before that change.
   Keep the same workflow run so the tested digests remain the inputs.
4. The installer uses only immutable image digests. Both architectures must
   pull anonymously and pass the same owner, MCP and approval smoke test.
   Stable tags use `vMAJOR.MINOR.PATCH-ui`, `-srv` and `-core`.
   The release holds `compose.yaml`, its checksum in `beanpilot.json` and two
   source archives with separate licenses. If a version conflicts with an
   existing release or a different stable image, choose a new version.
   Keep the old image digests available for rollback.

## Local verification

From the repository root, with Python 3.10+ and Docker Compose available,
run the following as a non-root user on a disposable Linux host.

```sh
python3 -m unittest discover -s release
docker compose -f release/compose.yaml.in config --quiet
```

To exercise an existing reviewed release, use its unmodified `compose.yaml`.
The smoke test copies the file into a fresh private directory and removes
only its temporary stack and data. It never uses a real ledger or provider.

```sh
docker compose --profile models -f /path/to/compose.yaml pull
python3 release/smoke.py /path/to/compose.yaml
```

The browser regression uses an already built App and a trusted Core image.
Set `CHAT_PREVIEW_IMAGE` to its local image ID or full pinned image reference
before running `bash srv/scripts/chat-e2e/run.sh`. See the [checks workflow](../.github/workflows/checks.yml)
for the browser and dependency installation steps.
