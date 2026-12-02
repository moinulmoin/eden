# Local Docker live check

Run from the repo root with the workspace Node version, Python 3, and a local
Linux Docker engine or Docker Desktop/OrbStack on macOS. Select a local Docker
context. The harness needs neither a Cloudflare login nor a model key.

```sh
pnpm install --frozen-lockfile
pnpm run build
docker pull postgres:16
node validation/live-docker/run.mjs
```

Use a private `TMPDIR` with space for the copied fixture and build files.
The runner starts its own temporary Postgres 16 container and tests the frozen
`latest` fixture. It runs Eden's Docker entry point directly until the public
Docker flag ships. On a build without the Docker target it exits 1 with
`DOCKER_LIVE_DEPLOY` and still cleans up.

The runner prints one JSON summary. It verifies standalone refusals, loopback
health, bearer authentication, and the admitted run in Postgres. Repeating
deploy must replace the container without changing the URL or losing the
conversation volume's sentinel. It checks runtime values against CLI/service
output, Docker argv, records, labels, and all saved image layers. Container
environment inspection is outside that guarantee: a Docker administrator can
read runtime secrets.

Destroy must report verified absence, and independent Docker inventory checks
must agree. A foreign container and volume and the test database must survive
Eden's destroy. The harness then removes its scoped test resources. It never
prunes shared images or engine caches. If it can't prove ownership of a volume,
it reports the exact name and fails cleanup rather than deleting it. The
companion GitHub Actions workflow runs only on manual dispatch.
