# Eden

Eden deploys an existing [Vercel Eve](https://github.com/vercel/eve) project to
your own Cloudflare account, a local Docker Engine, or your AWS account.

![eden deploy: live on workers.dev, a real model reply, an in-place update, then eden destroy — a real run, sped up, recorded on Eve 0.81.0, which is below the 0.91.0 Eden now requires](https://raw.githubusercontent.com/moinulmoin/eden/main/docs/assets/eden-deploy.gif)

Pick a target: **Cloudflare** for a public URL with no server to run,
**Docker** for one always-on machine you own, **AWS** for a public HTTPS
endpoint inside your own AWS account. [Choose a
target](https://github.com/moinulmoin/eden/blob/main/docs/targets.md) compares
the three on cost, idle behavior, updates, data, and limits.

If you already have an Eve project, start with the [Cloudflare](#cloudflare)
or [Docker](#docker) quick start, or read [Deploy to
AWS](https://github.com/moinulmoin/eden/blob/main/docs/aws.md).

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
- Docker or OrbStack with Linux/amd64 container support — Eden builds the
  image on the machine that deploys, on every target
- an Eve project on `0.91.0` or later, with one root `package-lock.json` or
  an exact `packageManager: "pnpm@..."` pin and matching `pnpm-lock.yaml`
- `just-bash` as a production dependency, selected explicitly in
  `agent/sandbox.ts` (or `agent/sandbox/sandbox.ts` if that folder exists)
- any providers, databases, Workflow World, credentials, and external services
  already required by that Eve project

Bun project lockfiles and native Windows are not supported.

### Cloudflare only

- a Cloudflare account on the Workers Paid plan (required for Containers)
- a sign-in with Cloudflare's `cf` CLI, or `CLOUDFLARE_API_TOKEN` set:

  ```sh
  npx cf@1.4.0 auth login
  ```

  A new `cf` login also asks for billing read and write access, which Eden
  never uses. A login you already have keeps its scopes, and you can revoke
  `cf`'s access under [Manage OAuth authorizations](https://dash.cloudflare.com/?to=/profile/access-management/authorization) in the Cloudflare dashboard.

### Docker only

- a trusted local Docker Engine (stable 28 or later) with a Unix socket
  and Linux/amd64 support
- a dedicated Postgres database for each target
- an explicit private env file for preflight and deploy

### AWS only

- AWS access keys with the documented Lightsail deploy policy:
  [Deploy to AWS](https://github.com/moinulmoin/eden/blob/main/docs/aws.md)
- a local ssh client and a local Docker engine
- nothing else: no config file, no certificate, no database — the server
  carries both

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

`eden preflight` is an optional diagnostic that publishes nothing. With the
Postgres World it can migrate the supplied database, so back the database up
first. You do not need to run it before `deploy`:

```sh
eden preflight \
  --project ./my-eve-app \
  --env preview \
  --name my-eve-preview
```

Ship a change by running the same deploy again. Eden updates the target it
owns in place: same Worker and URL, the new code, and every conversation's
sandbox files carried into the new Container.

Remove exactly that deployment when finished, with the same environment
and name:

```sh
eden destroy --env preview --name my-eve-preview
```

Destroy always requires an explicit `--name`. It verifies Eden's ownership
record and the current remote identity before removing anything. It never
deletes by prefix or broad account search. Cloudflare may keep some
[registry objects](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md#eve_registry_objects_kept).

### Docker

Use a trusted local Docker Engine (stable 28 or later) with a Unix socket and
Linux/amd64 support. No Cloudflare login or `cf` is needed. The project uses
the Postgres World paired with its Eve version, and the target gets its own
database with a direct, unpooled URL in the env file.

From the Eve project root:

```sh
npx -- @moinulmoin/eden preflight --target docker --name my-agent \
  --env-file ~/.config/my-agent/docker.env --json
npx -- @moinulmoin/eden deploy --target docker --name my-agent \
  --env-file ~/.config/my-agent/docker.env --json
```

The agent listens on the loopback URL in `deployment.origin`. Deploy again
with the same options and database to update; the container is replaced and
the update can interrupt service, while the URL, network, and conversation
volume stay. To remove the target and its conversation volume, run the
command below. It takes no env file and leaves Postgres alone:

```sh
npx -- @moinulmoin/eden destroy --target docker --env preview --name my-agent --json
```

[Deploy to Docker](https://github.com/moinulmoin/eden/blob/main/docs/docker.md)
has the full setup: the project and database, the env file, and verifying
with a real message. Remote access is a reverse proxy you run; see the
[Docker security boundary](https://github.com/moinulmoin/eden/blob/main/docs/security.md#docker-security-boundary).


## Command map

| Command | Purpose |
| --- | --- |
| `eden preflight [--target cloudflare\|docker\|aws]` | Build and inspect an Eve candidate without publishing; with the Postgres World, the Cloudflare preflight can migrate the supplied database |
| `eden deploy [--target cloudflare\|docker\|aws]` | Deploy an existing Eve project to one exact target, or update one Eden owns in place |
| `eden destroy [--target cloudflare\|docker\|aws]` | Remove one exact Eden-owned Eve deployment |
| `eden backup --target aws` | Take one verified paired backup on the AWS small server |
| `eden restore --target aws` | Restore one backup pair on the AWS small server |

Cloudflare is the default. Backup and restore exist on AWS only. Run
`eden <command> --help` for command-specific
options. Add `--target docker` or `--target aws` for that target's help.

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
  World. On Cloudflare we recommend `@moinulmoin/eden-world-cloudflare`, with
  Eden `0.21.1` or newer, so conversations carry on across updates; see
  [setup](https://github.com/moinulmoin/eden/blob/main/docs/deploy.md#cloudflare-world-setup-recommended).
  The Postgres World also keeps conversations across Eden updates, but an Eve
  upgrade ends them.
- On Cloudflare, standard 5-field cron schedules wake the Container;
  unsupported cron forms only run while it is awake.
- Cloudflare uses one Container instance per kept version (`standard-1`, 1/2 vCPU,
  4 GiB) and does not promise horizontal scaling or custom domains.
- Bun is an installer only; Node remains the runtime.

## Telemetry

Eden sends one anonymous usage event when `eden preflight`, `eden deploy`,
`eden destroy`, `eden backup` or `eden restore` ends: the command, its
outcome, a duration bucket, OS,
CPU architecture, Node, Eden, and Eve versions, World kind, whether it runs
in CI, and a random install ID. It never sends names, account IDs, paths,
URLs, error messages, or secrets. Turn it off with `EDEN_TELEMETRY=0` or
`DO_NOT_TRACK=1`. Every field is listed in the
[Telemetry section](https://github.com/moinulmoin/eden#telemetry).

## Documentation

- [Documentation index](https://github.com/moinulmoin/eden/blob/main/docs/README.md)
- [Installation](https://github.com/moinulmoin/eden/blob/main/docs/install.md)
- [Choose a target](https://github.com/moinulmoin/eden/blob/main/docs/targets.md)
- [Deploy to Cloudflare](https://github.com/moinulmoin/eden/blob/main/docs/deploy.md)
- [Deploy to Docker](https://github.com/moinulmoin/eden/blob/main/docs/docker.md)
- [Deploy to AWS](https://github.com/moinulmoin/eden/blob/main/docs/aws.md)
- [How Eden works](https://github.com/moinulmoin/eden/blob/main/docs/how-it-works.md)
- [Security](https://github.com/moinulmoin/eden/blob/main/docs/security.md)
- [FAQ](https://github.com/moinulmoin/eden/blob/main/docs/faq.md)
- [Reference](https://github.com/moinulmoin/eden/blob/main/docs/reference.md)
- [Troubleshooting](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md)
- [Validation and cleanup](https://github.com/moinulmoin/eden/blob/main/docs/validation.md)

## License

Apache-2.0. The package includes `LICENSE` and `NOTICE` with the applicable Eve
and Cloudflare attribution.
