# Deploy to Cloudflare

This page is the Cloudflare target, Eden's default. For Docker, follow
[Deploy to Docker](./docker.md); for AWS, follow
[Deploy to AWS](./aws.md); to compare the three first, read
[Choose a target](./targets.md).

Eden Deploy takes an existing Eve project directory and runs the real Eve
application on Cloudflare. It does not rewrite the project or replace Eve's
providers, databases, Workflow World, authentication, schedules, channels, or
sandbox.

Start with [installation and account setup](./install.md).

## What Eden deploys

Eden runs the project's own `eve build`, starts the official project-local
`eve start --host 0.0.0.0 --port 8080` supervisor inside bounded Cloudflare
Containers (`standard-1`: 1/2 vCPU, 4 GiB), attached to the Worker's
Durable Objects (`scheduling_policy: "durable_object"`), and routes the public
surface through one generic Worker. After an Eve upgrade, older versions
stay available until their sessions end.

Eden owns build orchestration, packaging, publication, deployment identity, and
exact cleanup. Eve remains the application and workflow authority.

## Requirements

Before deploying, confirm:

- `eden --help` starts successfully.
- `node --version` shows `v24.22.0` or newer on the 24 line, or `v26.12.0` or
  newer on the 26 line.
- `npx cf@1.4.0 auth whoami` shows the intended Cloudflare account, and
  only that one, on the Workers Paid plan, which Containers requires.
- Docker or OrbStack is running with Linux/amd64 support.
- The selected Eve root contains `package.json` and one `package-lock.json`
  (npm), or `pnpm-lock.yaml` with an exact `packageManager: "pnpm@..."` pin.
- No competing package-manager lockfiles are present.
- The project uses Eve `0.91.0` or later.
- The matching dependencies are installed and `node_modules/.bin/eve` resolves
  to the project-local Eve package.
- The project declares `just-bash` as a production dependency
  (`npm add just-bash` or `pnpm add just-bash`).
- The project explicitly selects `JustBashSandbox` using the
  [sandbox setup](#sandbox-setup) below. The production default no longer
  falls back to `just-bash`; Eden's builder has no Docker daemon.
- Every provider, credential, database, external API, and Workflow World
  required by the Eve project is reachable from Cloudflare.
- Recommended: the project uses the
  [Cloudflare World](#cloudflare-world-setup-recommended), so conversations
  carry on across updates.
- Registry cleanup needs direct access to `registry.cloudflare.com`.
  [Eden's own registry requests](./security.md#what-eden-can-change-in-your-cloudflare-account)
  never use a proxy.

From the Eve project root, these checks should succeed:

```sh
test -f package-lock.json
npm ci --ignore-scripts --no-audit --no-fund
test -x node_modules/.bin/eve
docker version
```

For pnpm instead, check `packageManager` for the exact pin, check for
`pnpm-lock.yaml`, and run `pnpm install --frozen-lockfile`.

Eden supports npm projects as-is with v2/v3 lockfiles, defaulting to npm
`11.13.0` when `packageManager` is absent or using an exact npm pin at version
7 or newer. Exact-pinned pnpm projects are also supported.
npm dependency lifecycle scripts do not run. Mixed lockfiles, Bun lockfiles,
and native Windows are not supported. `.npmrc` is excluded from build layers;
private registries and installs that need project `.npmrc` configuration are
unsupported.

### Sandbox setup

Eden supports only `just-bash`. Add it as a production dependency and keep
the lockfile in sync:

```sh
npm install just-bash
# For a pnpm project: pnpm add just-bash
```

Create or update `agent/sandbox.ts`, or
`agent/sandbox/sandbox.ts` if the project has an `agent/sandbox/` folder (Eve
ignores or rejects `agent/sandbox.ts` next to that folder):

```ts
import { defineSandbox } from 'eve/sandbox';
import { JustBashSandbox } from 'eve/sandbox/just-bash';

export const environment = JustBashSandbox.environment();
export default defineSandbox(() => environment.open());
```

Eve `0.83.0`'s production default selects Vercel Sandbox or Docker when
available, but neither is available in Eden's isolated builder. Its `just-bash`
fallback is limited to development and evaluation. Eden rejects the production
default early rather than substituting a provider. Docker, Vercel Sandbox,
and other providers are unsupported, even when selected by a project module.
Before Eve `0.83.0`, the default fell back to `just-bash` in Eden's isolated
builder, which has no Docker daemon or `/dev/kvm`. Eve `0.83.0` removed
microsandbox. The one exception is Eve's `DockerSandbox` on
[`--target docker`](./docker.md#a-real-linux-shell-dockersandbox).

#### Python and JavaScript

Both are off by default, and need Eve `1.10.0` or later. Older versions ignore
the options without a message. Turn them on in the sandbox module:

```ts
export const environment = JustBashSandbox.environment({
  python: true,
  javascript: true,
});
```

`python3` (or `python`) is CPython compiled to WebAssembly, with the standard
library only. It has no `sqlite3`, `ssl` or `ctypes` module; `sqlite3` is a
shell command instead. `js-exec` runs JavaScript in QuickJS. Both read and write the
sandbox files, which are kept after a restart. This was run on the Docker
target with Eve `1.27.0` and `1.28.0` and `just-bash` `3.6.5`. `python3` also ran in a
session on Cloudflare with Eve `1.28.0`. AWS builds the same image, but Python was not
run there.

What does not work:

- There is no `pip` and no `npm`. `node` is not Node.js.
- Python cannot reach the network. `js-exec` can, through `fetch`.
- One `python3` or `js-exec` command stops after 30 seconds.
- Python cannot read or write a file over 8 MiB. It reports `OSError` or
  `FileNotFoundError`.
- `js-exec` cannot read a file over about 6 MB, and a 9 MB write timed out.

A Python call used about 60 to 90 MB more memory while it ran. `js-exec` has a
64 MB memory limit. Allow for this on the 2 GB AWS server.

What the network reaches is described in
[Security](./security.md#sandbox-network).

### Cloudflare World setup (recommended)

With Eve's default local World, every update ends the open conversations. With
the Cloudflare World they carry on. It needs two edits and no database. First,
install the package:

```sh
npm install @moinulmoin/eden-world-cloudflare
# For a pnpm project: pnpm add @moinulmoin/eden-world-cloudflare
```

Then select it in `agent/agent.ts`. The setting is named `experimental`
because that is Eve's name for it:

```ts
export default defineAgent({
  // …your model and other settings
  experimental: { workflow: { world: "@moinulmoin/eden-world-cloudflare" } },
});
```

Use Eden `0.21.1` or newer. Older versions could leave the agent awake after a
crash, so it kept costing money.

Read the [limits](#cloudflare-world-limits). If this agent is already deployed,
read [moving from the default World](#moving-from-the-default-world) first.

## First successful preview deployment

With no flags, `eden deploy` and `eden preflight` use the current directory,
the `preview` environment, and a target name derived deterministically from
the project's `package.json` name. From the Eve project root, `eden deploy`
is sufficient. For an explicit target, use a unique lowercase Worker name and
keep the same selectors for deploy and destroy:

```sh
PROJECT_ROOT="/absolute/path/to/my-eve-project"
ENVIRONMENT="preview"
WORKER_NAME="my-eve-preview-$(date +%s)"
```

Use an absolute project path when following this guide. Eden does not search
parent or sibling directories.

### Optional environment file

If the Eve application needs runtime values, create an owner-readable file
outside the project and outside source control:

```sh
ENV_FILE="$HOME/.config/my-eve-project/preview.env"
mkdir -p "$(dirname "$ENV_FILE")"
chmod 700 "$(dirname "$ENV_FILE")"
touch "$ENV_FILE"
chmod 600 "$ENV_FILE"
```

The file uses `KEY=VALUE` records:

```text
PROJECT_PROVIDER_KEY=replace-with-the-project-owned-value
PROJECT_WORLD_URL=https://example.invalid
```

Use the names required by the Eve project. Do not copy these illustrative names
unless the project actually consumes them.

Eden parses variable names, not secret values. Values flow through the protected
deployment path into the Container environment and Cloudflare secrets. They are
not placed in argv, image layers, generated artifacts, or normal logs.
Reserved host variables such as `HOST`, `PORT`, `NITRO_*`, `NODE_ENV`,
`NODE_EXTRA_CA_CERTS`, and Eden's identity variables are rejected.

### Optional preflight

`deploy` runs every required check inline. Preflight is useful when diagnosing a
project before you deploy. It builds and inspects the candidate but does not
publish Cloudflare resources. With the Postgres World it does run the World's
idempotent schema migration against the database in your env file, exactly as
deploy does, so back the database up first:

```sh
eden preflight \
  --project "$PROJECT_ROOT" \
  --env "$ENVIRONMENT" \
  --name "$WORKER_NAME" \
  --env-file "$ENV_FILE"
```

Omit `--env-file` when the project needs no additional runtime values.

### Deploy

```sh
eden deploy \
  --project "$PROJECT_ROOT" \
  --env "$ENVIRONMENT" \
  --name "$WORKER_NAME" \
  --env-file "$ENV_FILE"
```

Again, omit `--env-file` when it is not needed.

Eden writes its build output and deployment records to `.eden/` in the
project. Do not commit it: one build was 245 MB in a test, and its files
record absolute paths on your machine. Add `.eden` to the project's
`.gitignore`. Updates and `destroy` need this folder. Run them from the
project root that holds it, or select that root with `--project`. If it is
lost, see
[The `.eden/` folder is lost](./troubleshooting.md#the-eden-folder-is-lost).

A successful command prints progress lines and a summary ending with the
exact `workers.dev` URL on its own line. Eden promotes the generation only
after the public `/eve/v1/health` route reports the expected ready identity.
Pass `--json` to `preflight`, `deploy`, or `destroy` to print the
machine-readable result object instead, for scripts and CI.

Copy the printed URL:

```sh
DEPLOY_URL="https://replace-with-the-printed-workers-dev-url"
curl --fail --silent "$DEPLOY_URL/eve/v1/health"
```

The response must report `status: "ready"`. Then use the Eve project's normal
public interface to execute one representative request. Health proves startup;
a normal application request proves that the project-owned providers and
services work from the deployed environment.

Later, in a new terminal, the same URL and health check work. Send a real
message as the [skill's Verify steps](../skills/eden/SKILL.md#verify) show;
each request wakes the agent. Eden turns on neither Workers Logs nor container
logs, so there is no log to read afterwards. To change a key, edit the env file
and run the same deploy command again.

## Updating an agent

Run `eden deploy` again with the same project, environment, name, and
`--env-file`. Only the variables in this deploy's env file reach the new
container, so an update without it starts the agent with none of them. When
Eden's immutable deployment record proves it owns the existing target (same
account, project, and exact Worker and Container names), deploy becomes an
update instead of failing with `VAL-CLI-007-TARGET-CONFLICT`:

1. It builds and boot-checks the new image locally, exactly like a first
   deploy.
2. With a Cloudflare World declaring `deploymentAffinity`, the same Eve
   version updates in place. Eden carries conversation files under
   `/workspace/.eve/sandbox-cache/just-bash/sessions` through Durable Object
   storage (up to 1 GiB compressed). The rest of `/workspace` resets to the
   new image.
3. A new Eve version gets a new container. The old version stays available
   for existing sessions and finishes work already running.
4. A later deploy removes old versions once their sessions end and their
   queued work and file transfers finish. Their container storage, images,
   and registry repositories are deleted. Cloudflare can keep inactive
   instance records until `eden destroy` removes the Container application.
5. Eden keeps at most **10 versions**, including the current and any legacy
   version. If adding a version would exceed that limit after cleanup,
   deploy refuses and lists the blocking versions and live session counts.
   There is no override flag.
6. Eden publishes the same public Worker and health-checks the new release.
   Durable Object state and migration history survive.

Deploy rotates the reserved `EDEN_EVE_CONTROL_TOKEN` Worker secret to manage
old versions. This creates an additional Worker version and can take seconds
to activate. The token is not saved locally or written to logs.

### Eve upgrades and retained sessions

Update both the Eden CLI and the project's Cloudflare World package. With a
World declaring `deploymentAffinity`, existing sessions move to the new Eve
version on their next message, keeping their session ID, history, and sandbox
files. Idle sessions move without a message. Work already running finishes
on the old version. Interrupted file transfers can be retried without
overwriting active files on the new version.

A session's first run stays on its original version until the session ends,
so that version is kept even after the session moves.

Targets deployed with Eden ≤`0.9.0` are different: on the next deploy their
legacy version is retired because its World RPC was unauthenticated. The
same applies to any kept version built without World RPC authentication.
Their sessions end even if work is running; their next message fails, sometimes
with Eve's generic "Failed to send the session message" error. Users must start
new sessions.
Deploy warns how many versions were retired, removes their routes immediately,
and cleans up their containers and images after the new deployment is healthy.
If cleanup fails, its recorded resources are retried on the next deploy.

Old versions sleep independently when idle, but not during running work or
file transfers. When an old version finishes its running work, Eden stops
its schedules. **Until then, a scheduled job can fire on both versions.**
This window lasts as long as that work, not a fixed timeout.

If you deploy a previously kept Eve version again, Eden may need to restart
it to enable schedules. If running work prevents the restart, its readiness
check can fail. Let that work finish, then retry the same target.

**Capability gate:** if the project's installed World does not declare
`deploymentAffinity`, Eden keeps the previous single-image update behavior
and warns that changing Eve can strand sessions. That includes older
Cloudflare World packages; upgrading the CLI alone does not enable affinity.
The [recorded `0.82.0` → `0.83.0` failure](./eve-compatibility-history.md#eve-0820-to-0830-live-upgrade-2026-10-23)
shows what happens with an older World.

The summary prints `✓ updated <name>` (in `--json`, `deployment.operation` is
`update`). A target that exists but isn't provably Eden's still fails with
`VAL-CLI-007-TARGET-CONFLICT`; production still requires an explicit `--name`.

**Same-version updates resume in-flight runs on new code.** Eden separates
Eve versions, not every code release. Keep step names and input or state
shapes backward-compatible until older runs finish, or let them finish
before a breaking change (`EVE_UPDATE_IN_FLIGHT`). Worlds
without affinity likewise resume in-flight work on new code. Switching
Workflow Worlds between deploys is a data migration: existing state doesn't
move with it (`EVE_UPDATE_WORLD_SWITCH`).

With the Postgres World, state lives in your database, so it survives updates
and also `destroy`.

## Exact cleanup

Destroy with the same project, environment, and Worker name. It is not a
drain: it removes retained deployments even if sessions still need them:

```sh
eden destroy \
  --project "$PROJECT_ROOT" \
  --env "$ENVIRONMENT" \
  --name "$WORKER_NAME"
```

`destroy` rejects `--env-file`; cleanup does not need application secrets.
Destroy needs the `.eden/` folder the deploy wrote. Run from the project
root that holds it or select it with `--project`. Keep it out of git. If it
is lost, follow
[The `.eden/` folder is lost](./troubleshooting.md#the-eden-folder-is-lost).
Destroy requires Eden's immutable ownership record, checks the current remote
identity, removes only that Worker and Container application and **every
retained container instance**, verifies bounded absence, and only then clears
the target's `CURRENT` pointer. It never deletes by prefix or broad account
search.

The record's Container name must match Eden's exact derived name. A live
Worker must also match the recorded identities through authenticated
provider settings, with the Container namespace matching its Worker binding.
If the Worker is already absent, cleanup of its recorded, exact-name
Container and images is still supported. A failed inventory read stops
cleanup as indeterminate; it never counts as absence. These checks do not
make untrusted `.eden` records safe: deployment IDs are public.

Destroy tries to remove every tag and manifest in the registry repositories
the records prove this target owns, including legacy images and recorded
images from aborted pushes. Cloudflare may keep some objects; destroy reports
their exact refs in
[`EVE_REGISTRY_OBJECTS_KEPT`](./troubleshooting.md#eve_registry_objects_kept).
If Eden cannot read the registry directly, the Worker and Container may
already be gone when cleanup fails.

After a healthy deployment is promoted, `deploy` also verifies and removes its
exact retained local Docker image and publication tags. The immutable
generation label must match before Eden removes anything. An indeterminate
publication keeps its exact local evidence instead of guessing at cleanup.

Confirm the URL returns HTTP 404:

```sh
test "$(curl --silent --show-error --output /dev/null --write-out '%{http_code}' "$DEPLOY_URL/eve/v1/health")" = 404
```

Also compare the Cloudflare Workers list and the Container inventory before and
after the run:

```sh
npx cf@1.4.0 containers applications list
```

The exact Worker and Container must be gone. Use the
[registry inventory steps](./troubleshooting.md#checking-for-leftovers-yourself)
to check that the registry lists nothing the destroy did not report. An
unreachable URL alone is not sufficient cleanup evidence.

Maintainers validating Eden against the current Eve release should also follow
the [Eve compatibility page](./eve-compatibility.md).

## Preview and production

`--project` defaults to the current directory and `--env` defaults to
`preview`. `--env` accepts `preview` or `production`. `preflight` and
`deploy` derive the target name from `package.json` when `--name` is omitted;
`--env production` and `destroy` always require an explicit `--name`.

Use preview first. Production is a separate explicit target for downstream
users that intentionally operate preview and production deployments. A preview
success does not establish a production SLA.

## Project-owned services and durability

The Eve project's providers, models, credentials, databases, queues, external
APIs, channels, schedules, sandbox, authentication, authorization, and
configured Workflow World remain authoritative. Eden never substitutes a model
provider or service silently.

### Workflow queue routing

Eden returns 404 for public requests to Workflow queue delivery routes
(`/.well-known/workflow/v1/flow` and `/step`). Token-bearing
`webhook/<token>` and `manifest.json` routes remain forwarded to Eve.
The container's own requests to its exact public hostname are intercepted
and delivered back into the same container over the internal port. Other
outbound hosts go directly to the internet without Worker interception.
HTTPS self-origin delivery trusts Cloudflare's runtime-mounted Containers CA.
`WORKFLOW_LOCAL_BASE_URL` remains the public origin, preserving Eve-generated
callback URLs.

A preview deployment that boots Eve's local Workflow World proves health,
startup, and fresh request handling only. Container-local disk survives sleep
— when the Container has been idle for the sleep window, Eden snapshots the
writable filesystem and stops the instance, and the next request restores
that snapshot — and an update carries Eve's sandbox sessions (conversation
files) across the image change through the Durable Object's storage.
Local World *state* still resets on update, and snapshots expire after
30 idle days. Schedules still
fire while the Container sleeps (see "Schedules" below). Durable Object
memory always survives sleep and restarts.

Production durability requires a project-configured, Cloudflare-reachable,
durable Eve-compatible Workflow World. On Cloudflare, use the recommended
[Cloudflare World](#durable-state-on-cloudflare-no-database). The
[Postgres World](#durable-state-postgres-world) is also tested. Eden runs one `standard-1`
Container instance per kept version
(1/2 vCPU, 4 GiB; awake time is billed at 4 GiB, asleep costs nothing) and
does not promise horizontal scaling or custom domains.

## Schedules

Authored Eve schedules (`agent/schedules/*`) keep firing while the Container
sleeps. When `eve build` reports schedules, Eden adds one every-minute
Cloudflare Cron Trigger to the generated Worker. Each minute the Worker
checks whether any schedule's next tick lands within the next four minutes;
when one does it issues an internal wake request to the Container so Eve's
own in-process Nitro scheduler fires the tick itself, evaluated in UTC like
on Vercel. During an Eve upgrade, a scheduled job can fire on both versions
until the old version finishes its running work. Eden then stops the old
version's schedules.

Standard 5-field cron expressions (`minute hour day-of-month month
day-of-week`) are supported — the same subset Eve documents and Vercel Cron
evaluates. The wake trigger evaluates UTC, so the schedule's `timezone` must
be omitted or be UTC itself (`UTC` or a name for it, such as `Etc/UTC`).
A schedule using anything else (for example a seconds field, an `@daily`
shortcut, or another time zone like `America/New_York`) cannot be evaluated
ahead of time, so `eden deploy` warns and that schedule only fires while the
Container is already awake.

Because the every-minute trigger exists to wake the Container, a project
with schedules pays one scheduled invocation per minute (~43k/month), which
is well inside the Workers Paid allocation.

After a deploy, Cloudflare can take up to ~17 minutes to start delivering the
Cron Trigger (observed live). With the default 1-hour sleep the Container stays
awake through that window, so ticks still fire; with a much shorter sleep
override, a tick in that window can be missed.

The Container sleeps after 1 hour without requests: Eden snapshots its
filesystem, then stops it. `EDEN_EVE_CONTAINER_SLEEP_AFTER=<duration>` (for
example `90s` or `3h`) overrides this at deploy time, up to `345m` (5 h 45
min) — Cloudflare stops a container within 6 hours of its Durable Object going
idle, and Eden must snapshot before that.

## Durable state on Cloudflare (no database)

The Cloudflare World is the recommended setup on Cloudflare, because
conversations carry on across Eden updates. Set it up with the
[two edits above](#cloudflare-world-setup-recommended). Use Eden `0.21.1` or
newer. Eden never changes your project for you.

Eden provisions one SQLite-backed Durable Object on your Cloudflare account.
Workflow state and stream chunks live outside the Container's disposable disk;
queue alarms wake the Container for workflow delivery. No database URL or
external database account is required. Eden supplies `EDEN_WORLD_URL` and
`CBOR_NATIVE_ACCELERATION_DISABLED=true` automatically. The World RPC endpoint
is private to intercepted Container requests; public `/__eden/world/*` requests
return 404.

`eden destroy` permanently deletes this state along with the Worker. It is not
a restart mechanism: preserve the Worker and Durable Object when restarting a
Container. Cloudflare's [Worker deletion contract](https://developers.cloudflare.com/api/typescript/resources/workers/subresources/scripts/methods/delete/)
deletes the Worker's Durable Object namespaces when deleting the whole Worker.

**Updates keep this state.** Running `eden deploy` again on a target Eden owns
updates it in place (see [Updating an agent](#updating-an-agent)): the same
Worker and Durable Object, so stored sessions and pending approvals survive.
Only `eden destroy` deletes them.

**Eve upgrades keep conversations.** Each one moves to the new Eve version,
usually on its next message. In a live check of an upgrade from Eve `0.91.0` to
`1.28.0`, the old conversation still answered, with its earlier turns and its
small file. Other version
pairs, long histories and many conversations during an upgrade were not tested
live. See [Eve upgrades and retained sessions](#eve-upgrades-and-retained-sessions).

**Long sessions stay bounded.** When Eve compacts a session's history, it moves
the session to a fresh workflow run with the same session ID, stream, and
channel address. Cloudflare World `0.9.0` and earlier don't support this: Eve
logs `session handoff unavailable` and the session's run history keeps growing.

**Sleep is snapshot-based.** With this World the container's idle sleep is
driven by a Durable Object alarm: after the sleep window, Eden snapshots the
container's filesystem, stops the instance, and restores the snapshot on the
next request. Workflow memory lives in the Durable Object and survives container
restarts and updates. The [2026-11-19 live check](./eve-compatibility-history.md#registry-cleanup-run-on-cloudflare-2026-11-19)
verified sleep and wake with the workspace World.

### Cloudflare World limits

- **Storage:** 10 GB per agent. This is Cloudflare's limit for the Durable
  Object that holds the state.
- **Many conversations at once:** replies get slower. With 25 at once a reply
  took about 5 s, and with 100 about 19 s. These times have no model time in
  them.
- **Long conversations:** replies get slower. Over 200 messages in one
  conversation, a reply went from 0.6 s to 2.7 s.
- **Crashes:** after a crash the interrupted step runs again, so a tool may run
  twice. Make tools safe to repeat. If crashes keep interrupting the same
  answer, Eve fails it, and the user sends another message.
- **Not tested live:** very large histories, and what happens at 10 GB.

### Moving from the default World

This applies to an agent that is already deployed with Eve's default local
World. Switching ends its current conversations, and their files can no longer
be reached. This happens once. After that, updates keep conversations. Finish
anything you need from the old conversations first.

Make the [two edits](#cloudflare-world-setup-recommended) and run `eden deploy`
again. Eden does not ask before it switches. The deploy result carries these
warnings:

- [`EVE_UPDATE_WORLD_SWITCH`](./troubleshooting.md#eve_update_world_switch):
  "existing sessions and pending approvals stay in the previous World and do
  not migrate to the new one."
- [`EVE_UNAUTHENTICATED_VERSIONS_RETIRED`](./troubleshooting.md#eve_unauthenticated_versions_retired):
  the old version was retired and its sessions ended.
- `EVE_UPDATE_IN_FLIGHT`: printed on every update of an agent with a durable
  World.

In a live switch, an old conversation then answered HTTP 409
`session_not_active`. Start a new one.

## Durable state (Postgres World)

Container-local disk survives sleep via snapshots, and updates now carry
Eve's sandbox sessions (conversation files) across the image change through
the Durable Object's storage — but local World *state* (pending approvals and
in-flight sessions) still reinitializes across an update. Eden has tested
the Postgres World
(`@workflow/world-postgres`) end to end: a pending tool approval survived a
full `eden destroy` + `eden deploy` container replacement. This section is
the tested recipe; other durable Worlds are project-owned and untested here.

The [2026-11-07 live run](./eve-compatibility-history.md#eve-100-rc6-with-the-postgres-world-2026-11-07)
records an in-place update on Cloudflare with a Neon database.

Any Postgres reachable from Cloudflare works — for example a Neon project or
a Supabase project. Cloudflare itself has no hosted Postgres; the database
is always external.

The connection URL **must be a direct, unpooled connection that supports
`LISTEN`/`NOTIFY`**. The World delivers live session events over Postgres
`LISTEN`/`pg_notify`. Transaction-mode poolers — Neon's `-pooler` host
(PgBouncer) and Supabase's pooler on port 6543 — accept `LISTEN` but never
deliver notifications, so `GET /eve/v1/session/<id>/stream` returns headers
and then hangs forever even though events persist in the database. On Neon
use the `DATABASE_URL_UNPOOLED` value (the host without `-pooler`); on
Supabase use the direct connection on port 5432. Sessions still execute
against a pooled URL — only live streaming silently breaks — so this is
easy to miss; `eden preflight` warns when it sees a pooled URL.

### 1. Add the version-paired dependency

Use the tested pairs below. Eden checks the installed World after the
packaging build, before booting the runtime image. Eve `1.28.0`, the latest
tested, bundles Workflow core `5.13.2` and `@workflow/world` `5.5.3`:

```sh
npm add @workflow/world-postgres@5.9.0
```

| Eve | `@workflow/world-postgres` |
| --- | --- |
| `1.22.0` and later | `5.9.0` |
| `1.20.0` to `1.21.0` | `5.8.1` (`5.6.3`, `5.7.0` and `5.8.0` also start) |
| `1.17.0` to `1.19.0` | `5.8.0` (`5.6.3` and `5.7.0` also start) |
| `1.11.0` to `1.16.0` | `5.6.3` |
| `1.8.0` to `1.10.0` | `5.5.3` |

Eve `1.21.0` and older declare a peer range that stops below `5.9.0`, so
`npm` refuses the pair there; see the
[compatibility table](./eve-compatibility.md#supported-versions) for what
an existing project on such an Eve does to run `5.9.0`.

Preflight and deploy refuse World `5.7.0` and later on Eve `1.14.0` to
`1.16.0`, which do not start them; see
[`EVE_WORLD_PAIRING`](./troubleshooting.md#eve_world_pairing--the-world-version-does-not-pair-with-eve).

Eve `1.0.0-rc.6` and later refuse to start a session unless the World creates the
session's run and its start hook together, and the Postgres World does that
from `5.1.1`. With an older release every new session fails with HTTP 500, so
`eden preflight` and `eden deploy` stop with `EVE_WORLD_PAIRING` first.

Eve `0.91.0` bundles `@workflow/world` `5.0.5` and pairs with
`@workflow/world-postgres@5.0.5`.

Use `pnpm add` instead for a pnpm project; keep the existing package manager
and its matching lockfile.

For other Eve versions, select a compatible Postgres World. The
[`EVE_WORLD_PAIRING` check](./troubleshooting.md#eve_world_pairing--the-world-version-does-not-pair-with-eve)
compares the World's `@workflow/core` or `@workflow/world` dependency with
Eve's `@workflow/core`: the majors must match, and if both declare a
prerelease family those must match too.

### 2. Select the World in `agent.ts`

```ts
export default {
  // …
  experimental: { workflow: { world: "@workflow/world-postgres" } },
};
```

This field is resolved at `eve build`; `WORKFLOW_TARGET_WORLD` is ignored by
the Eve runtime plugin.

### 3. Environment file

Create the `--env-file` **outside the project root** and outside source
control. Eden leaves an env file inside the project out of the image, but
keeping it outside keeps it out of your repository:

```text
WORKFLOW_POSTGRES_URL=postgres://<direct-unpooled-host>/<database>
```

Use the direct URL described above; `WORKFLOW_POSTGRES_URL` falls back to
`DATABASE_URL` when unset. Nothing else is needed: Eden sets
`CBOR_NATIVE_ACCELERATION_DISABLED` in the container image itself, exempts
the optional `cbor-extract` native addon (cbor-x then uses its pure-JS path),
and runs the World's idempotent schema migration (`node_modules/.bin/bootstrap`,
drizzle migrations + graphile-worker schema) inside the disposable deploy
container against the env-file URL before publishing. A migration failure
fails the deploy with `EVE-WORLD_MIGRATION_FAILED`.

### 4. Deploy and verify

```sh
eden deploy --project "$PROJECT_ROOT" --env preview \
  --name "$WORKER_NAME" --env-file "$ENV_FILE"
```

The same Postgres World pairs with the Docker and AWS targets; on those it is
required, not optional.

Verify durability, not just health:

```sh
curl --fail --silent "$DEPLOY_URL/eve/v1/health"          # status: "ready"
curl -N "$DEPLOY_URL/eve/v1/session/<id>/stream"          # must emit NDJSON, not just headers
```

Then start a turn that parks on an approval, run `eden destroy` + `eden
deploy`, and confirm the pending approval is still resolvable. If the stream
hangs with headers only, the URL is pooled — fix step 3.

## Common failures

See [Troubleshooting](./troubleshooting.md) for every failure and warning
code, grouped by the stage where it appears, with the fix for each.

Return to the [documentation index](./README.md).
