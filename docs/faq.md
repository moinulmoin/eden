# FAQ

Short answers to the questions people ask most. Each links to the page with
the details.

## Choosing a target

### Which target should I use?

- **A public URL without running a server:** Cloudflare, the default. It
  sleeps when idle and wakes in about 10–15 seconds.
- **A machine you own that stays on:** Docker. Eden adds no hosting fee, but
  the URL is loopback; remote access is your own reverse proxy.
- **Your own AWS account:** AWS. One small server, database included, at $12 a
  month. It never sleeps, serves your own domain or an sslip.io address over
  HTTPS, and an update takes the agent offline only for seconds. It is one
  server with no failover.

[Choose a target](./targets.md) compares the three on cost, what you need
first, idle behavior, updates, where data lives, and limits.

## Plans and cost

### Does it run on the Cloudflare free plan?

No. On Cloudflare, Containers need the Workers Paid plan ($5/month). That is
the only plan requirement. The Docker and AWS targets use no Cloudflare plan:
Docker runs on your machine, and AWS bills its own services (see
[What it costs](./aws.md#what-it-costs)).

### What does it cost to run on Cloudflare?

Estimates, not measured bills, from Cloudflare's
[Containers pricing](https://developers.cloudflare.com/containers/platform/pricing/)
on 2026-12-26: **about $6 a month** if the agent is awake 30 hours, $12 at 8
days, **about $32** if it is always awake. AWS starts at $12 plus snapshots.
This covers the $5 Workers Paid plan and one `standard-1` container's memory
and disk; CPU time, traffic, other Cloudflare services and your model are
extra. Any request that reaches the agent wakes it for another hour, also a
rejected one, so **an uptime monitor keeps it awake and paid.**

## Your project

### Do I have to change my Eve code?

Not your agent code. The project does need:

- npm with one root `package-lock.json`, or pnpm with an exact
  `packageManager: "pnpm@..."` pin and matching `pnpm-lock.yaml`; no mixed lockfiles
- `just-bash` as a production dependency (`npm add just-bash` or `pnpm add just-bash`); a fresh
  `eve init` project does not include it
- an explicit `JustBashSandbox` module; the production
  default has no provider in Eden's builder and does not fall back to `just-bash`
- a real [Eve authenticator](https://eve.dev/docs/guides/auth-and-route-protection);
  the generated Vercel and localhost ones do not grant access on a public URL
- on Cloudflare, recommended: the
  [Cloudflare World](./deploy.md#cloudflare-world-setup-recommended), a package
  and one setting in `agent/agent.ts`

The README's
[fresh project steps](../README.md#starting-from-a-fresh-eve-project) cover
the setup, including the sandbox module.

### Which Eve versions work?

Current `eden preflight` and `eden deploy` require Eve `>=0.91.0`.
Existing deployments on older Eve keep running, and `eden destroy` still works.
To redeploy an older project unchanged, use
`npx @moinulmoin/eden@0.11.5 deploy` with the same `--project`, `--env`, `--name`,
and `.eden` folder. That CLI is frozen and unmaintained. Upgrading Eve instead
may strand Postgres-World sessions; see
[session_stranded](./troubleshooting.md#old-sessions-return-session_stranded-after-an-eve-upgrade).

With an updated Cloudflare World declaring `deploymentAffinity`, Eve upgrades
keep existing sessions working; update both the CLI and the World package.
See [Eve compatibility](./eve-compatibility.md) for the tested versions and the
World each one needs.

### Are npm, Bun, or Windows supported?

npm projects deploy as-is using frozen `npm ci` installs; no pnpm conversion is
needed. Exact-pinned pnpm projects are also supported. Eden runs on Node
`^24.22.0 || ^26.12.0` on macOS and Linux; Bun project lockfiles and native Windows are not
supported. Bun can install the Eden CLI, but Eden itself runs on Node.

`.npmrc` is excluded from build layers. Private registries and installs requiring
project `.npmrc` configuration are not supported.

## Secrets and safety

### Are my env-file secrets baked into the image?

No. The image is built without them, and your env file, any `.env*` file, and
credential files such as `.npmrc` and `*.pem` are left out of the project
copy. Cloudflare uploads the values as Worker secrets and hands them to the
container as environment variables when it starts. Docker passes the values
into its container without a secret store. AWS writes them to root-only
files on the server, which Docker administrators there and anyone who can
snapshot its disk can read. See
[Security](./security.md).

### Who can reach my agent?

On Cloudflare, anyone with the `workers.dev` URL can send requests, and on
AWS anyone who reaches your domain or sslip.io address; your Eve
authenticator is what protects
the agent. On Cloudflare, Eden blocks Eve's internal queue routes from the
outside; on AWS, Caddy blocks them the same way. Docker listens
on loopback, so only the host can reach it unless you add a reverse proxy.
See [What is public](./security.md#what-is-public).

## Running it

### How long does a deploy take?

Deploy and update timings include the local build; destroy does not. Measured
runs:

- **Cloudflare**, the 2026-12-03 release check: updates 255–295 seconds,
  destroy 44 seconds.
- **Docker**, the GitHub-runner harness: deploy 148–191 seconds.
- **AWS**, ranges over the validation runs on real Lightsail: a first
  deploy 235–434 seconds, an update 154–380 seconds end to end with the
  agent offline 5.7–9.1 seconds of it, a backup 2.3–4.6 seconds offline
  (two measurements), a restore 4.6–5.7 seconds offline, a destroy 16–18
  seconds. Deploy and update times depend on the uplink,
  because every deploy ships the whole image while the old version keeps
  serving.

Cloudflare and Docker update downtime was not measured. The step-by-step
times, with what each run included, are in the
[Cloudflare](./eve-compatibility-history.md#cloudflare-check-for-release-0171-2026-12-03)
and [Docker](./eve-compatibility-history.md#eve-1200-in-the-latest-fixture-2026-12-18)
validation records.


### How fast does a sleeping agent wake up?

About 10–15 seconds, mostly Eve's server starting. The container itself starts
in about a second. See [Sleep and wake](./how-it-works.md#sleep-and-wake).

### Do schedules run while the agent sleeps?

Yes, for standard 5-field cron expressions: a Cloudflare Cron Trigger wakes
the container in time. During an Eve upgrade, a scheduled job can fire on
both versions until the old version finishes its running work and file
transfers. Eden then stops its schedules. Other expressions only run while
the container is awake. See
[Schedules](./how-it-works.md#schedules).

### Does my data survive sleep and updates?

Files the agent writes survive sleep. Same-version updates carry conversation
sandbox files (up to 1 GiB compressed); Eve's default local Workflow World
resets, so every update ends open conversations. On Cloudflare we recommend the
[Cloudflare World](./deploy.md#cloudflare-world-setup-recommended), with Eden
`0.21.1` or newer: conversations carry on across updates. With the updated
Cloudflare World, sessions keep their ID, history,
and sandbox files across Eve upgrades. Interrupted file transfers can be
retried without overwriting active files. Postgres also provides durable
state across updates.
See [Where your data lives](./how-it-works.md#where-your-data-lives).

### How do I ship a change?

Run the same `eden deploy` again, with the same `--env-file`. On Cloudflare
the public URL stays the same; the same Eve version updates in place, so
running work uses the new code. Docker replaces the container at the same
loopback origin, and AWS swaps the containers on the same server with
seconds of downtime. Keep
code and state backward-compatible.

With a World declaring `deploymentAffinity`, a new Eve version keeps the old
one running. Existing sessions move on their next message; idle sessions
move without a message. Running work finishes on the old version.

### Why is an old version still kept after a session moves?

A session's first run stays on its original version until the session ends,
so that version is kept. Sessions adopted from Eden `0.9.0` stay on the old
version until they end and do not move to the new one.

A later deploy removes old versions once their sessions end and their
queued work and file transfers finish. Inactive Cloudflare instance records
can remain until destroy. Eden keeps at most 10 versions, including current
and legacy. If cleanup cannot make room, deploy refuses and lists the
blocking versions and live session counts. There is no override flag.

### Can I deploy from CI or another machine?

`--json` gives scripts a machine-readable result. Any machine with Docker,
Node, and the target's credential can deploy: a `cf` sign-in or
`CLOUDFLARE_API_TOKEN` for Cloudflare, nothing extra for Docker, and AWS
credentials plus the system ssh for AWS. Updating or destroying an existing
target needs the `.eden/` folder Eden wrote. Run from the project root that
holds it, or select that root with `--project`. Keep the folder out of git.
If it is lost, see
[The `.eden/` folder is lost](./troubleshooting.md#the-eden-folder-is-lost).

### How do I remove everything?

The command differs per target. Without `--target` it selects Cloudflare:
the plain form never removes a Docker or AWS target, and removes a same-named
Cloudflare deployment instead.

Destroy selects a target by project, environment and name, and another
environment or name is another target. Set all three from the target's
deployment record, and confirm them, before you run anything. Without
`--env` the command means `preview`:

```sh
PROJECT_ROOT=/path/to/my-agent   # the folder that holds the target's .eden/
ENVIRONMENT=preview              # preview or production, as deployed
TARGET_NAME=my-agent             # the exact name deploy printed
```

Destroy stops any session still running. Run the form for your target:

```sh
# Cloudflare
eden destroy --project "$PROJECT_ROOT" --env "$ENVIRONMENT" --name "$TARGET_NAME"

# Docker
eden destroy --target docker --project "$PROJECT_ROOT" --env "$ENVIRONMENT" --name "$TARGET_NAME"

# AWS: --delete-data consents to the permanent loss of the database on the server
eden destroy --target aws --project "$PROJECT_ROOT" --env "$ENVIRONMENT" --name "$TARGET_NAME" --delete-data
```

On Cloudflare it deletes only the Worker, Container application, retained
instances, and registry objects for that target, including legacy
deployments. It checks what remains and reports any
[`EVE_REGISTRY_OBJECTS_KEPT`](./troubleshooting.md#eve_registry_objects_kept).
Docker removes the owned container and conversation volume. AWS deletes the
server, its disk — database, session files and backup pairs included — and
its automatic snapshots, and lists manual snapshots, which keep billing and
are never deleted. An external Postgres database, if you use one with another
target, is not touched.

Cloudflare's registry keeps some objects after that. It refuses to delete
container snapshots, which still hold the agent's files, and documents that
it removes one 30 days after it was created or last restored. It refuses to
delete an artifact it makes for each pushed image. And it can accept the
delete of a manifest and still list it, which was seen for an earlier image
with no tag. Destroy succeeds and
lists each of these in the warning `EVE_REGISTRY_OBJECTS_KEPT`. It is not
known when Cloudflare removes the last two kinds, or whether kept objects
count toward the 50 GB of image storage per account. See
[`EVE_REGISTRY_OBJECTS_KEPT`](./troubleshooting.md#eve_registry_objects_kept).

## Compared to other setups

### Why no real Linux sandbox with git and npm?

On your own machine you can have one: Eve's `DockerSandbox` on
[`--target docker`](./docker.md#a-real-linux-shell-dockersandbox). Everywhere
else Eve prepares its sandbox during `eve build`, Eden's builder has no Docker
daemon, and Eden supports only `just-bash`, a simulated shell.
[Select it explicitly](./deploy.md#sandbox-setup); the production
default no longer falls back to it.

Older Eve releases could select microsandbox when `/dev/kvm` was visible.
Eden hid that device in its builder to keep their existing `just-bash`
selection. Historical microsandbox preparation inside a Cloudflare container
added about 7 minutes per deploy in testing; that is not an available provider
on Eve `0.83.0`, which removed microsandbox.

### How is this different from running on Vercel?

It is the same Eve app, built by your own `eve build`. The differences:

- the sandbox is `just-bash`, not Vercel Sandbox
- Eve upgrades keep old versions for existing sessions; same-version updates
  still run in-flight work on new code. Older Worlds without
  `deploymentAffinity` do not keep old versions
- a sleeping agent takes 10–15 seconds to wake
- one instance per kept version, up to 10 versions, `workers.dev` URL only,
  no custom domains yet

### Why not just run `eve start` on a server?

You can; Eve supports self-hosting. Eden adds the target part: building and
publishing the container, and on Cloudflare sleep and wake with disk
snapshots, carrying conversations across updates, and waking for schedules,
plus exact cleanup on every target. The Docker target is close to `eve start`
on your machine, with preflight, updates, and ownership-checked cleanup.

Return to the [documentation index](./README.md).
