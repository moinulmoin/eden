# Deploy to Docker

The Docker target runs your Eve server as one container on a local Docker
engine, reachable at a loopback URL. It uses no Cloudflare account, no `cf`
login, and no AWS credentials. It never sleeps and never bills per minute —
the cost is your machine and your database.

## Before you start

Use a trusted local Docker Engine (stable 28 or later) with a Unix socket and
Linux/amd64 support. Loopback means only the host reaches the agent; to
expose it beyond the host, bring your own
[reverse proxy](./security.md#docker-security-boundary) — TLS, access
control, and route filtering are yours.

Eve's connection sign-ins and remote-agent callbacks need a
[public callback origin](https://eve.dev/docs/guides/deployment/self-hosting#set-the-public-callback-origin).
This target does not support setting one yet: Eve uses
`http://127.0.0.1:8080`, and `WORKFLOW_LOCAL_BASE_URL` in the env file is
refused.

## Set up the project

For a fresh project, scaffold Eve and install the paired Postgres World:

```sh
npx eve@1.28.0 init my-agent --non-interactive
cd my-agent
npm pkg set dependencies.eve="1.28.0"
npm install just-bash@3.6.5 @workflow/world-postgres@5.9.0
```

Copy the sandbox and channel auth examples (steps 1 and 2 of the
[fresh-project setup](../README.md#starting-from-a-fresh-eve-project)).
In `agent/agent.ts`, set `experimental.workflow.world` to
`"@workflow/world-postgres"`.
Keep `package-lock.json` and add `.eden/` to `.gitignore`.
If you already have a project, use the
[Postgres World paired with your Eve version](./deploy.md#durable-state-postgres-world).

## Give the target its own database

Use a fixed address and port: a randomly published port changed after an
OrbStack restart. Put `POSTGRES_PASSWORD=<your database password>` in a
private `~/.config/my-agent/postgres.env` file (`openssl rand -hex 24` needs
no URL encoding), then start Postgres 16. Containers on Linux cannot reach the
host's `127.0.0.1`, so publish on the bridge gateway there. Never publish on
`0.0.0.0`: that offers the database to the network.

```sh
BIND="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')"  # Linux; on OrbStack: BIND=127.0.0.1
docker run -d --name my-agent-postgres \
  --env-file ~/.config/my-agent/postgres.env \
  --restart unless-stopped \
  --stop-signal SIGTERM --stop-timeout 60 \
  --volume my-agent-pgdata:/var/lib/postgresql/data \
  --publish "$BIND:32797:5432" postgres:16
docker run --rm --add-host host.docker.internal:host-gateway postgres:16 \
  pg_isready -h host.docker.internal -p 32797   # expect "accepting connections"
docker port my-agent-postgres                   # expect your BIND address
```

The Linux address (usually `172.17.0.1`) is private to the host; other
containers there can reach it too. On `no response`, run the check again after
a few seconds: Postgres may still be starting. If it stays on Linux, a host
firewall may block containers from the host.

`--stop-signal SIGTERM` makes Postgres wait for the agent to disconnect when
the Docker engine stops, so the agent can release its open session first.

In a private `~/.config/my-agent/docker.env` file outside the project, set
these values for this database and a Vercel AI Gateway model:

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

## Deploy

From the Eve project root, deploy with Eden from npm. It builds and boot-checks
before it replaces anything, and takes a few minutes:

```sh
npx -- @moinulmoin/eden deploy --target docker --name my-agent \
  --env-file ~/.config/my-agent/docker.env --json | tee ~/.config/my-agent/deploy.json
```

To check first without deploying, run `preflight` with the same options. It
does the same build, so running both means building twice.

Load the address and the bearer token without printing the token, then send a
first message:

```sh
ORIGIN="$(node -p 'require(process.argv[1]).deployment.origin' ~/.config/my-agent/deploy.json)"
AGENT_AUTH_TOKEN="$(sed -n 's/^AGENT_AUTH_TOKEN=//p' ~/.config/my-agent/docker.env)"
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

Stop the stream at the `turn.settled` event. The agent works if its
`data.outcome` is `"completed"`.

Later, in a new terminal, set `ORIGIN` as above and:

```sh
curl -sS "$ORIGIN/eve/v1/health"   # expect "status":"ready"
docker logs --tail 30 "$(node -p 'require(process.argv[1]).deployment.container.id' ~/.config/my-agent/deploy.json)"
```

To change a key, edit the env file and run the same deploy command again.

## A real Linux shell: DockerSandbox

By default the agent's shell is `just-bash`, a simulation. On this target only,
you can use Eve's `DockerSandbox` instead: each session gets its own Linux
container with Python, git, Node.js and npm. Use a machine that runs only this
agent.

```ts
// agent/sandbox.ts
import { defineSandbox } from "eve/sandbox";
import { DockerSandbox } from "eve/sandbox/docker";

export const environment = DockerSandbox.environment();
export default defineSandbox(() => environment.open({ networkPolicy: "deny-all" }));
```

```sh
npx -- @moinulmoin/eden deploy --target docker --name my-agent \
  --env-file ~/.config/my-agent/docker.env --allow-docker-socket --json
```

Every deploy needs the flag:

> This gives your project, its dependencies and Eve control of this Docker
> engine during setup and while serving. They can read or erase other containers,
> databases and host files Docker can access. Use a dedicated machine. The
> agent's shell gets no socket.

With `allow-all` (Eve's default) `npm install`, `pip` and `git clone` can reach
the network, and so can anything else the agent runs. See
[Security](./security.md#dockersandbox-and-the-docker-socket).

What to know:

- It needs Eve `1.27.0` or later and Eve's own sandbox image. Workspace seed
  files and skills work. A sandbox `Dockerfile`, your own image, `env` or a
  `prepare` step is refused.
- There is no `sudo`, so no `apt-get install`. Each sandbox gets 512 MB, 1 CPU
  and 256 processes. There is no disk limit.
- Files in a sandbox are scratch. They live in stopped containers, so
  `docker container prune` or `docker system prune` deletes them, and Eve then
  starts an empty sandbox. They are not in your database.
- One DockerSandbox target per Docker engine. A second one is refused.
- A target keeps its sandbox for life. To switch from or to `just-bash`, deploy
  under a new name with its own database.
- Updates keep old sandbox templates. Sessions that already have a sandbox keep
  its old seed files.
- A template is named from its content. If `eve dev` or `eve start` on the same
  engine already made it, Eden uses it and never deletes it.
- Destroy keeps a template that a container Eden did not start still uses, and
  says so.
- Destroy needs `--delete-data`. It removes this target's sandbox containers and
  templates and lists them. The base image `ghcr.io/vercel/eve` stays.

The first turn after a Docker restart can wait several minutes while Postgres
job locks expire; see
[Sessions wait minutes after a restart](./troubleshooting.md#sessions-wait-minutes-after-a-restart).

## Update and destroy

Deploy again with the same options and database to keep the URL, the conversation volume, and
replayable session history. After an Eve version upgrade, new messages to
existing sessions on Docker's Postgres World return
[HTTP 409 `session_stranded`](./troubleshooting.md#old-sessions-return-session_stranded-after-an-eve-upgrade),
so start new sessions. Preflight and deploy warn first with
[`EVE_VERSION_CHANGE_ENDS_SESSIONS`](./troubleshooting.md#eve_version_change_ends_sessions-warning).

On Docker, a one-line change to `agent/instructions.md` and redeploy with
Eden `0.17.1`, Eve `1.7.0`, and Postgres World `5.5.2` replaced the image
and container but kept the URL, network, and conversation volume. The same
session replayed its history, accepted a new turn (HTTP 202), recalled its
first turn, and read its pre-update file.

The update can interrupt service; the downtime of a Docker update was not
measured.

If a deploy is interrupted, run the same command again. It can find the agent
offline and brings it back. See
[Interrupted Docker deploys](./troubleshooting.md#interrupted-docker-deploys).

To remove the target and its conversation volume, run the command below
with the environment and name it was deployed with (without `--env` the
command means `preview`). It takes no env file and leaves Postgres alone.

```sh
npx -- @moinulmoin/eden destroy --target docker --env preview --name my-agent --json
```

## More

- [Docker reference](./reference.md#docker-target): the exact contract, the
  JSON result fields, and the ownership records.
- [Docker troubleshooting](./troubleshooting.md#docker-target): the failure
  and warning codes.

Return to the [documentation index](./README.md).
