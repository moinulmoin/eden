# Validation runbook

This is the maintainer runbook. First-time users should start with
[installation](./install.md), then follow the
[Cloudflare deployment guide](./deploy.md).

## Eve compatibility gate

The gate tests two frozen fixtures: `validation/eve-compat/floor/` pins Eve
0.91.0 and `@workflow/world-postgres` 5.0.5; `validation/eve-compat/latest/`
pins Eve 1.24.0, `ai` 7.1.4, Postgres World 5.9.0, and just-bash 3.6.5, and
carries one TypeScript schedule, `agent/schedules/digest.ts`, whose cron
exists only in Eve's build summary. Renovate updates only the latest
fixture's exact pins, in separate pull requests without automerge, once a
release is one day old; the floor stays frozen.

The separate socket-free Docker Linux sandbox build proof stages the floor's
scaffolding with explicit Eve 1.7.0 and World 5.5.2 pins. That reviewed
in-development sandbox pair does not track the latest public-target fixture.

Start a local Postgres service, then run both fixtures from the repository root:

```sh
docker run --rm -d --name eden-compat-postgres -e POSTGRES_PASSWORD=postgres -p 5432:5432 postgres:16
WORKFLOW_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres pnpm run compat:eve:local
```

Append `floor` or `latest` to run only that fixture, and `postgres` or `eden`
to run only that leg. Wait until Postgres is ready before running the gate. The
database user must have `CREATEDB`: the script creates and deletes fresh
databases for each run.

The gate runs two legs for each fixture.

The Postgres leg tests Eve itself. It performs a frozen install, typecheck,
production build/start, and bootstrap. It checks public health, fail-closed
bearer auth, and keyless session admission. The public Eve eval runner is
optional and runs when a model API key is available.

The Eden leg tests Eden. It needs Docker with linux/amd64 support and a built
workspace (`pnpm run build`), and no Cloudflare account:

1. It copies the fixture, selects `@moinulmoin/eden-world-cloudflare` in
   `agent/agent.ts`, and installs that package from a tarball packed from
   `packages/world-cloudflare`. The tarball is served over local HTTP because
   Eden installs a project from its lockfile inside a Docker build. The
   lockfile is resolved at run time, as a user's `npm install` would. The
   live check below installs the World the same way, with the same code.
2. It runs the built `eden preflight --json` in-process with a Cloudflare read
   that reports no access. `VAL-BUILD-001` to `VAL-BUILD-007` and every other
   check must pass; only the two `VAL-CLI-007` Cloudflare checks may not. The
   only warning allowed is the missing model key.
3. It builds Eden's image again through the CLI package's own functions,
   because preflight removes the one it built, and starts it. The World core
   from the installed package serves the World RPC inside the container, from
   `packages/world-cloudflare/test/server.mjs`. This is the same core the
   Durable Object wraps, not the Durable Object itself.
4. It checks health, fail-closed bearer auth, and keyless session admission,
   then removes the container, both images, and the copied project.

CI runs both legs on pull requests and pushes to `main`, with Postgres 16.
The Postgres leg runs in the main job and the Eden leg in one parallel job
per fixture. Publish runs both legs on both fixtures in one step on version tags.
See [Current Eve compatibility](./eve-compatibility.md) for compatibility details.

Stop the local service afterward:

```sh
docker stop eden-compat-postgres
```

## Live check on AWS

Run this before a release that changes the AWS target. It needs a real AWS
account, ssh, a local Docker engine, and direct access to AWS. It does not
run in CI. It creates a real server that bills real money: the $12/month
instance runs for under an hour and inbound transfer is free, so a full run
costs a few cents — the run never exceeds the one-dollar ceiling the
maintainer approved. It always destroys what it creates.

```sh
pnpm install --frozen-lockfile
pnpm run build
AWS_REGION=us-east-1 AWS_PROFILE=eden-test node validation/live-aws/run.mjs
```

`AWS_REGION` is required and `AWS_PROFILE` names the validation account's
profile (environment credentials without a profile work too). The profile's
credentials need the documented deploy policy in
[aws-policy/lightsail.json](./aws-policy/lightsail.json) and nothing else;
the harness reboot step uses only actions that policy already grants. Never
run it against an account with other workloads: the duplicate-name proof
creates and deletes probe resources in it.

What it does, in order. Each step prints `✓` or `✗` with its time on
stderr; stdout holds exactly one JSON object at the end, with `ok`, the
target name, every step, and the measured offline windows.

1. Proves the name-uniqueness premise the target is built on: it creates one
   probe instance and one probe static IP, tries to create a second of each
   under the exact same names, expects Lightsail to refuse both, and deletes
   the probes.
2. Copies the `latest` compatibility fixture into a scratch project and
   deploys it without `--domain`, so the server serves `<ip>.sslip.io`. The
   result must carry the price check, because nothing existed before. A
   session admitted over HTTPS (HTTP 202, a `wrun_` id) proves the included
   Postgres: admission writes the workflow run through the World. A request
   without the token returns 401.
3. Deploys again over a changed project, polling the health endpoint once a
   second while the deploy runs. The origin must not change, the image id
   must, and the summary carries the longest window health was unreachable —
   the agent-offline duration of an update.
4. Rotates the session token in the env file and deploys again. The old
   token must return 401 and the new one 202.
5. Reboots the server: the harness opens port 22 for its own address with
   the same SDK calls Eden uses, fetches the short-lived ssh credentials,
   runs `sudo reboot`, and closes the port again. It measures how long
   health was unreachable and checks the agent serves after the boot, which
   proves the server starts its containers on its own. Port 22 must refuse
   connections afterward.
6. Runs `eden backup` and checks the pair is verified on the server, then
   `eden restore` of that pair and checks health again.
7. Runs `eden destroy --delete-data`, which must report `destroyed`, then
   the same command again, which must report `absent`. The instance and the
   static IP must be gone from the account.

Safety:

- The target name is generated for each run (`edenlive<8 hex>` at most,
  within Lightsail's name rules). There is no option to choose it.
- Once a deploy has started, `eden destroy` runs when a step fails and on
  Ctrl-C. If destroy itself fails, the script prints the retry command and
  keeps the project folder, because destroy needs its `.eden` records. A
  killed process (SIGKILL) cleans up nothing.
- The probe resources of step 1 are deleted inside the step; if the step
  itself dies they are named `edenlvdup<8 hex>` and `edenlvdup<8 hex>-ip`
  and safe to delete in the Lightsail console.

The runtime and offline figures this produces replace the estimates in
[Deploy to AWS](./aws.md). Add a dated entry for each run to
[Eve compatibility history](./eve-compatibility-history.md).

## Live check on Docker

Use the Node version in `.nvmrc`, the pinned pnpm version, Python 3, and a
stable Docker Engine 28 or later running Linux containers. Select a local Docker
context without `DOCKER_HOST` or `DOCKER_CONTEXT` overrides. From the repository
root:

```sh
pnpm install --frozen-lockfile
pnpm run build
docker pull postgres:16
node validation/live-docker/run.mjs
```

The harness runs `eden preflight`, `eden deploy`, and `eden destroy` with
`--target docker` against the frozen `latest` fixture. It starts its own
disposable Postgres 16 container and needs no Cloudflare login, model key, or
existing database. It checks preflight refusals, health, bearer auth, and
session persistence in Postgres. An update must replace the container at the
same URL and keep a file on the conversation volume. Destroy must remove the
target without deleting the database or unrelated resources. The harness
cleans up its test resources and prints one JSON summary.

GitHub Actions runs the same harness in the separate, non-required **Docker
harness** workflow on pull requests and pushes to `main` that change
`packages/cli/src/**`, `packages/runtime-cloudflare/**`, or
`validation/live-docker/**`. It runs alongside the existing compatibility gate
and does not run the seven-case provider suite.

For the manual check, open **Actions → Docker live validation → Run workflow**.
The optional `ref` input accepts a branch, tag, or commit. Leave it empty to
test the dispatched commit. The harness comes from the dispatched commit even
when you select another ref to test. If the selected code contains
`packages/cli/test/eve-docker-live.test.ts`, the workflow also runs the seven
cases in that file serially and logs per-case timings. This step runs even if
the harness fails, but not if the harness was skipped or the workflow was
canceled. The suite uses its own disposable Postgres 16 instance.

## Docker Linux sandbox proof

The Docker Linux sandbox is in development and is not available in a released Eden yet.

In **Docker live validation**, select `sandbox` and `sandbox-relay` in
separate runs with the full commit SHA as `ref`. Both use disposable
Linux amd64 and arm64 runners and build from a fresh CLI tarball.
`sandbox` tests the broker and the lack of a relay route in `none`.
`sandbox-relay` checks that the same worker survives a transient proxy
refusal and reaches the npm registry through the real proxy in
`registries`. It also checks other sessions' response times during a
full relay startup refusal, cancellation by drain and reconcile, and
cleanup after ending or killing a waiting worker.
The separate `sandbox-measure` suite uses a temporary direct bridge for
tool timings. It does not prove proxy policy.

## Live check on Cloudflare

Run this before a release that changes deploy, update, destroy, runtime, or
World behavior. It uses the real Cloudflare account that the `cf` CLI on this
machine is signed in to (or the one `CLOUDFLARE_API_TOKEN` names), Docker, and direct access to
`registry.cloudflare.com` for the catalog read; that read never uses a
proxy. It does not run in CI.

```sh
pnpm run check:live -- --env-file ~/.config/eden/eve-compat.env
```

The env file must hold `AI_GATEWAY_API_KEY=<key>`. The script copies only
that value into its own temporary env file and never prints it. Allow about
30 minutes; this is an estimate, not a time limit.

What it does, in order:

1. Builds the local CLI.
2. Makes a fresh project with `npx eve@<version> init` and the steps from
   `eden skill`: `just-bash` at the latest fixture's version, the sandbox
   module, a bearer-token authenticator, and the Cloudflare World. The World
   is packed from `packages/world-cloudflare` and served over local HTTP
   until the run ends, as in the gate's Eden leg, so the run checks the World
   in this checkout, published or not. This makes the project a pnpm project;
   see Safety below.
3. Runs `eden preflight`, then `eden deploy`, and waits for health. This
   first deploy is interrupted on purpose. A local proxy in front of
   `cf deploy` refuses the read of the Worker version it just uploaded, so
   `cf deploy` exits 1 after the upload and before the Container application
   exists. The step fails unless `cf deploy` ran exactly once and Eden then
   ran `cf containers applications create` and `cf workers triggers deploy`,
   both with exit code 0. Every other request reaches Cloudflare unchanged.
4. Sends a session request without the token, which must return 401, and
   posts to the two workflow queue routes with the token, which must return
   404.
5. Starts a session whose turn runs bash and writes a file.
6. Deploys again on the same Eve version. The URL must not change, and
   `VAL-LIFE-007` must pass with nothing kept: the update deleted the image
   it replaced. The same session must answer and still have its file. A new
   session must start.
7. Upgrades the project's Eve version and deploys. The same session must
   continue with the same ID, its earlier turns, and its file. A new session
   must report the new Eve version.
8. Starts a session on the last Eve version and asks its server process
   whether Eve logged the Workflow SDK's `queueAuthMode` warning. It must
   not have.
9. Sends no requests for longer than the idle window, then sends one. The
   server process must be younger than the wait, and the file must still be
   there.
10. Runs `eden destroy` and waits up to 60 seconds for the public URL to
    return 404, if one was recorded. It reports how long that took and checks
    once that no Worker, secret, or Container application for the target
    remains. It reads the registry's catalog, which also shows
    manifests that have no tag. It uses a pull-only credential and checks it
    against the account the deploy result named, if one was recorded. It
    starts just before the target's repositories and reads pages of 25
    entries, with up to four tries per page. It asks after the last entry
    of each page until the catalog returns an empty one, and counts only
    the target's entries. The only registry objects that may remain are
    the exact ones destroy reported in `EVE_REGISTRY_OBJECTS_KEPT`, and
    none of them may be `accepted-still-listed`. The
    destroy step lists them, and the final JSON object has them in
    `registryObjectsKept`.

The deployed Worker keeps no logs, and the script records none. `cf`'s tail
needs Workers logs enabled, which Eden's Worker does not have. So when a
step fails there is no tail output; the step's own error is what you get.

Each step prints `✓`, `✗`, or `-` (skipped) with its time. The last output
is one JSON object with `ok`, the target, and every step. The exit code is
`0` when no step fails. A step that failed because an `eden` command
failed also has `edenOutput`: the whole JSON object that command printed,
with every check, passed or failed, so the read that failed can be told
from the ones that passed. The model key and the session token are
redacted in it as everywhere else.

Defaults and options:

| Option | Default | Effect |
| --- | --- | --- |
| `--env-file <path>` | Required | File holding `AI_GATEWAY_API_KEY` |
| `--eve <version>` | The floor fixture's Eve | Eve version the project starts on |
| `--upgrade-to <version>` | The latest fixture's Eve | Eve version for step 7; the step is skipped when it equals `--eve` |
| `--world <source>` | `workspace` | `workspace` packs `packages/world-cloudflare` into a pnpm project; `latest` or an exact version installs the published `@moinulmoin/eden-world-cloudflare` into an npm project |
| `--model <id>` | The fixtures' model and fallbacks | AI Gateway model |
| `--sleep-after <time>` | `90s` | Idle window for step 9 in whole seconds or minutes (for example `90s` or `3m`), set with `EDEN_EVE_CONTAINER_SLEEP_AFTER` |
| `--skip-sleep` | off | Skip step 9 and leave `EDEN_EVE_CONTAINER_SLEEP_AFTER` unchanged (1 hour if unset) |
| `--keep-work` | off | Keep the temporary project folder; the target is still destroyed |
| `--help`, `-h` | off | Print help |

The run always takes its `just-bash` version, and by default its Eve
versions, from the compatibility fixtures. A run without `--eve` or
`--upgrade-to` therefore uses the versions the gate tests.

Safety:

- The target name is generated for each run (`eden-live-<date>-<8 hex>`).
  There is no option to choose it, and the script refuses to run `eden`
  against any other name.
- Once a deploy has started, `eden destroy` runs when a step fails and on
  Ctrl-C. If destroy itself fails, the script prints the retry command and
  keeps the project folder, because destroy needs its `.eden` records. A
  killed process (SIGKILL) cleans up nothing.
- Eden rejects `file:` dependencies, and takes the packages of an npm
  project only from the public npm registry. A pnpm lockfile may name a
  tarball URL. So with the workspace World the project is converted to pnpm,
  pinned to this repository's pnpm version, with the floor fixture's
  `pnpm-workspace.yaml` and `minimumReleaseAge: 0`. The tarball server is
  on this machine. pnpm downloads the tarball from its host URL when it
  writes the lockfile, and Eden's local Docker build downloads it from the
  URL that Docker can reach. Cloudflare receives the built image.
- With `--world latest` or an exact version the project stays an npm
  project, as `eve init` makes it and as the README's steps do. Use it to
  check the npm path, for example after a release.
- Eden gives no access to Eve's log on Cloudflare. For step 8 the project
  has one tool that a user's project does not: it reports the server
  process's uptime and any line that process wrote about `queueAuthMode`.
  Eve loads tools when it starts, before it handles queued work. Step 8
  fails on Eve 1.0 with a published World that declares no
  `queueAuthMode`, which is `0.12.0` and older.
- The proof of each tool step is the tool's own output in the session
  stream, not the model's wording. A model that ignores the request gets two
  more tries.

Add a dated entry for each run to
[Eve compatibility history](./eve-compatibility-history.md).

## Provisional limits

- npm projects with one root `package-lock.json` and exact-pinned pnpm projects
  are supported; mixed locks, Bun project lockfiles, and native Windows are not.
- `.npmrc` is excluded from build layers; private registries are unsupported.
- One Container instance per kept version; no horizontal scaling or
  custom domains.
- Container disk survives sleep via snapshots. Only conversation sandbox
  files carry over on image updates. For durable workflow state, use the
  [Cloudflare World](./deploy.md#durable-state-on-cloudflare-no-database) or
  [Postgres World](./deploy.md#durable-state-postgres-world).

## Cleanup

For a deployed validation, remove only the resources created for that exact
`--env`/`--name` target. Verify the deployment URL returns 404 and
resource/secret listings no longer contain the temporary entries. Check that
the registry lists nothing the destroy did not report. Preserve shared
preview or production resources.
