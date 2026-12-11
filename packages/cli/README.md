# Eden

Eden deploys an existing [Vercel Eve](https://github.com/vercel/eve) project to
your own Cloudflare account or to a local Docker Engine.

![eden deploy on Eve 0.81.0: live on workers.dev, a real model reply, an in-place update, then eden destroy (real run, sped up)](https://raw.githubusercontent.com/moinulmoin/eden/main/docs/assets/eden-deploy.gif)

If you already have an Eve project, start with the [Cloudflare](#cloudflare)
or [Docker](#docker) quick start.

## Install

Use any one of these package managers:

```sh
npm install --global @moinulmoin/eden
```

```sh
pnpm add --global @moinulmoin/eden
```

```sh
bun add --global @moinulmoin/eden
```

Then confirm the CLI is available:

```sh
eden --version
```

Bun can install Eden, but Eden still runs on Node. Do not use `bunx --bun`.

## Requirements

### All targets

- macOS or Linux
- Node `^24.22.0 || ^26.12.0`
- an Eve project on `0.91.0` or later, with one root `package-lock.json` or
  an exact `packageManager: "pnpm@..."` pin and matching `pnpm-lock.yaml`
- `just-bash` as a production dependency, selected explicitly in
  `agent/sandbox.ts` (or `agent/sandbox/sandbox.ts` if that folder exists)
- any providers, databases, Workflow World, credentials, and external services
  already required by that Eve project

Bun project lockfiles and native Windows are not supported.

### Cloudflare only

- Docker or OrbStack with Linux/amd64 container support
- a Cloudflare account on the Workers Paid plan (required for Containers)
- a sign-in with Cloudflare's `cf` CLI, or `CLOUDFLARE_API_TOKEN` set:

  ```sh
  npx cf@1.0.0-rc.9 auth login
  ```

  A new `cf` login also asks for billing read and write access, which Eden
  never uses. A login you already have keeps its scopes, and you can revoke
  `cf`'s access under [Manage OAuth authorizations](https://dash.cloudflare.com/?to=/profile/access-management/authorization) in the Cloudflare dashboard.

### Docker only

- a trusted local Docker Engine (stable 28 or later) with a Unix socket
  and Linux/amd64 support
- a dedicated Postgres database for each target
- an explicit private env file for preflight and deploy

## Quick start

### Cloudflare

From inside the Eve project:

```sh
npx @moinulmoin/eden deploy
```

With no flags, `deploy` uses the current directory, the `preview`
environment, and a target name derived deterministically from the project's
`package.json` name. Deploy performs its checks inline, installs the
project's npm or pinned pnpm lockfile, runs its project-local Eve executable,
packages the real Eve server into one Cloudflare Container, and publishes one
Worker in front of it.

Explicit selectors still work, and `--name` is required for `--env
production` and `destroy`:

```sh
eden deploy \
  --project ./my-eve-app \
  --env preview \
  --name my-eve-preview
```

A successful command prints progress lines followed by a summary with the
target, the Eve version, and its `workers.dev` URL on its own line. Eden does not
change the source directory. All three commands accept `--json` for the
machine-readable result object, for scripts and CI.

If the Eve project needs runtime values, put them in a regular owner-readable
environment file outside source control:

```sh
eden deploy \
  --project ./my-eve-app \
  --env preview \
  --name my-eve-preview \
  --env-file ~/.config/my-eve-app/preview.env
```

`eden preflight` is an optional diagnostic that changes nothing on
Cloudflare. You do not need to run it before `deploy`:

```sh
eden preflight \
  --project ./my-eve-app \
  --env preview \
  --name my-eve-preview
```

Ship a change by running the same deploy again. Eden updates the target it
owns in place: same Worker and URL, the new code, and every conversation's
sandbox files carried into the new Container.

Remove exactly that deployment when finished:

```sh
eden destroy --name my-eve-preview
```

Destroy always requires an explicit `--name`. It verifies Eden's ownership
record and the current remote identity before removing anything. It never
deletes by prefix or broad account search. Cloudflare may keep some
[registry objects](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md#eve_registry_objects_kept).

### Docker

Use a trusted local Docker Engine (stable 28 or later) with a Unix socket and
Linux/amd64 support. No Cloudflare login or `cf` is needed.

For a fresh project, scaffold Eve and install the paired Postgres World:

```sh
npx eve@1.10.0 init my-agent --non-interactive
cd my-agent
npm pkg set dependencies.eve="1.10.0"
npm install just-bash@3.6.2 @workflow/world-postgres@5.5.3
```

Copy the sandbox and channel auth examples (steps 1 and 2 of the
[fresh-project setup](https://github.com/moinulmoin/eden#starting-from-a-fresh-eve-project)).
In `agent/agent.ts`, set `experimental.workflow.world` to
`"@workflow/world-postgres"`.
Keep `package-lock.json` and add `.eden/` to `.gitignore`.
If you already have a project, use the
[Postgres World paired with your Eve version](https://github.com/moinulmoin/eden/blob/main/docs/deploy.md#durable-state-postgres-world).

Give this target its own database. Use a fixed address and port: on OrbStack,
a randomly published Postgres port changed after an engine restart, leaving
the agent trying the old port. For local Postgres on OrbStack, put
`POSTGRES_PASSWORD=<your database password>` in a private
`~/.config/my-agent/postgres.env` file and start Postgres 16 on a fixed
loopback port:

```sh
docker run -d --name my-agent-postgres \
  --env-file ~/.config/my-agent/postgres.env \
  --restart unless-stopped \
  --stop-signal SIGTERM --stop-timeout 60 \
  --volume my-agent-pgdata:/var/lib/postgresql/data \
  --publish 127.0.0.1:32797:5432 postgres:16
```

`--stop-signal SIGTERM` makes Postgres wait for the agent to disconnect when
the Docker engine stops, so the agent can release its open session first.

In a private `~/.config/my-agent/docker.env` file outside the project, set
these values for the OrbStack example with a Vercel AI Gateway model:

```text
WORKFLOW_POSTGRES_URL=postgres://postgres:<url-encoded-password>@host.docker.internal:32797/postgres
AI_GATEWAY_API_KEY=<your key>
AGENT_AUTH_TOKEN=<a long random string>
```

Use a direct, unpooled database URL and verify it from a container, where
`127.0.0.1` is not the Docker host. In a test on OrbStack, the agent
container retried on its own and was ready about a minute after Postgres
was reachable again at the original address and port.
Set Docker to start at login: after a host reboot, the agent can come back
only once the Docker engine is running and Postgres is reachable.

From the Eve project root, run preflight and deploy with Eden from npm:

```sh
npx -- @moinulmoin/eden preflight --target docker --name my-agent \
  --env-file ~/.config/my-agent/docker.env --json
npx -- @moinulmoin/eden deploy --target docker --name my-agent \
  --env-file ~/.config/my-agent/docker.env --json
```

Set `ORIGIN` to the loopback URL in `deployment.origin` and load the env
file's bearer token into `AGENT_AUTH_TOKEN` without printing it. Send a first
message:

```sh
printf 'Authorization: Bearer %s\n' "$AGENT_AUTH_TOKEN" |
  curl -sS -i "$ORIGIN/eve/v1/session" -H @- \
    -H 'Content-Type: application/json' \
    -d '{"message":"Reply with one word: ready"}'
```

Expect HTTP 202. Set `SESSION_ID` to the returned `sessionId` and read the
reply from the stream:

```sh
printf 'Authorization: Bearer %s\n' "$AGENT_AUTH_TOKEN" |
  curl -sSN "$ORIGIN/eve/v1/session/$SESSION_ID/stream" -H @-
```

Stop the stream after `turn.settled`.

Deploy again with the same options and database to keep the URL, the conversation volume, and
replayable session history. After an Eve version upgrade, new messages to
existing sessions on Docker's Postgres World return
[HTTP 409 `session_stranded`](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md#old-sessions-return-session_stranded-after-an-eve-upgrade),
so start new sessions.

On Docker, a one-line change to `agent/instructions.md` and redeploy with
Eden `0.17.1`, Eve `1.7.0`, and Postgres World `5.5.2` replaced the image
and container but kept the URL, network, and conversation volume. The same
session replayed its history, accepted a new turn (HTTP 202), recalled its
first turn, and read its pre-update file.

The update can interrupt service. To expose the app beyond the host,
bring your own
[reverse proxy](https://github.com/moinulmoin/eden/blob/main/docs/security.md#docker-security-boundary).

To remove the target and its conversation volume, run the command below.
It takes no env file and leaves Postgres alone.

```sh
npx -- @moinulmoin/eden destroy --target docker --name my-agent --json
```

See the [Docker reference](https://github.com/moinulmoin/eden/blob/main/docs/reference.md#docker-target) for details.

## Command map

| Command | Purpose |
| --- | --- |
| `eden preflight [--target cloudflare\|docker]` | Build and inspect an Eve candidate without remote mutation |
| `eden deploy [--target cloudflare\|docker]` | Deploy an existing Eve project to one exact target, or update one Eden owns in place |
| `eden destroy [--target cloudflare\|docker]` | Remove one exact Eden-owned Eve deployment |

Cloudflare is the default. Run `eden <command> --help` for command-specific
options. Add `--target docker` for Docker-specific help.

## What Eden does not do

- Deploy does not replace the Eve project's providers, databases, Workflow
  World, authentication, schedules, or channels.
- The agent's sandbox is `just-bash`, a simulated shell, not a real Linux VM
  like Vercel Sandbox. Files, `grep`/`sed`/`jq`/`sqlite3`, and `curl` work;
  `python`, `git`, and `npm` do not. A sandbox Dockerfile cannot provide a
  Linux VM on Eden.
- On Cloudflare, Container files survive sleep via snapshots, and image
  updates carry Eve's sandbox sessions — every conversation's files — across
  the image change through the Durable Object's storage (capped at 1 GiB compressed).
  The rest of `/workspace` still resets to the new image. Durable Workflow
  state across updates needs a project-configured
  World, such as Postgres or `@moinulmoin/eden-world-cloudflare`.
- On Cloudflare, standard 5-field cron schedules wake the Container;
  unsupported cron forms only run while it is awake.
- Cloudflare uses one Container instance per kept version (`standard-1`, 1/2 vCPU,
  4 GiB) and does not promise horizontal scaling or custom domains.
- Bun is an installer only; Node remains the runtime.

## Telemetry

Eden sends one anonymous usage event when `eden preflight`, `eden deploy`,
or `eden destroy` ends: the command, its outcome, a duration bucket, OS,
CPU architecture, Node, Eden, and Eve versions, World kind, whether it runs
in CI, and a random install ID. It never sends names, account IDs, paths,
URLs, error messages, or secrets. Turn it off with `EDEN_TELEMETRY=0` or
`DO_NOT_TRACK=1`. Every field is listed in the
[Telemetry section](https://github.com/moinulmoin/eden#telemetry).

## Documentation

- [Documentation index](https://github.com/moinulmoin/eden/blob/main/docs/README.md)
- [Installation](https://github.com/moinulmoin/eden/blob/main/docs/install.md)
- [Deploying Eve projects](https://github.com/moinulmoin/eden/blob/main/docs/deploy.md)
- [How Eden works](https://github.com/moinulmoin/eden/blob/main/docs/how-it-works.md)
- [Security](https://github.com/moinulmoin/eden/blob/main/docs/security.md)
- [FAQ](https://github.com/moinulmoin/eden/blob/main/docs/faq.md)
- [Reference](https://github.com/moinulmoin/eden/blob/main/docs/reference.md)
- [Troubleshooting](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md)
- [Validation and cleanup](https://github.com/moinulmoin/eden/blob/main/docs/validation.md)

## License

Apache-2.0. The package includes `LICENSE` and `NOTICE` with the applicable Eve
and Cloudflare attribution.
