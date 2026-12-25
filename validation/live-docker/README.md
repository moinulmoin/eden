# Local Docker live check

Run from the repo root with the workspace Node version, Python 3, and Docker
Engine 28 or later. Select a local Docker context. The harness needs neither a
Cloudflare login nor a model key.

```sh
pnpm install --frozen-lockfile
pnpm run build
docker pull postgres:16
node validation/live-docker/run.mjs
```

Use a private `TMPDIR` with space for the copied fixture and build files.
The runner starts its own temporary Postgres 16 container and tests the frozen
`latest` fixture through the built public CLI with `--target docker`.

The runner prints one JSON summary. It verifies standalone refusals, loopback
health, bearer authentication, and the admitted run in Postgres. Repeating
deploy must replace the container without changing the URL or losing the
conversation volume's sentinel. It checks runtime values against CLI/service
output, Docker argv, records, labels, and all saved image layers. Container
environment inspection is outside that guarantee: a Docker administrator can
read runtime secrets.

A last step deploys a copy of the fixture with Eve's `DockerSandbox` and a
model that needs no key: the refusal without `--allow-docker-socket`, a session
that runs Python, git and `npm install`, the sandbox limits, an update that
keeps the file, a refused second target, and a destroy that removes only
its own session and leaves a container started from its template (as plain Eve
would), that template, and a foreign image with a similar name. It pulls Eve's sandbox image and needs
the npm registry.

Destroy must report verified absence, and independent Docker inventory checks
must agree. A foreign container and volume and the test database must survive
Eden's destroy. The harness then removes its scoped test resources. It never
prunes shared images or engine caches. If it can't prove ownership of a volume,
it reports the exact name and fails cleanup rather than deleting it.

The [Docker harness workflow](../../.github/workflows/docker-harness.yml)
runs on pull requests and pushes to `main` that change the CLI source, the
Cloudflare runtime package, or this harness. It runs separately from CI and
is not a required check. The
[manual workflow](../../.github/workflows/live-docker.yml) can test a selected
source ref. It also runs the seven-case real-engine suite if that ref has it.
