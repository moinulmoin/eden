# Validation runbook

This is the maintainer runbook. First-time users should start with
[installation](./install.md), then follow the
[Cloudflare deployment guide](./deploy.md).

## Eve compatibility gate

The gate tests two frozen fixtures: `validation/eve-compat/floor/` pins Eve
0.91.0 and `@workflow/world-postgres` 5.0.5; `validation/eve-compat/latest/`
pins Eve 1.27.0, `ai` 7.1.4, Postgres World 5.9.0, and just-bash 3.6.5, and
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
maintainer approved. It always destroys what it creates, and it creates
nothing outside the target's own server and address.

The machine it runs on needs the Node version in `.nvmrc`, the pinned pnpm,
a running Docker engine, an ssh client, and at least 3 GiB free on the
filesystem that holds the temporary directory: the run copies the fixture,
builds two images inside the Docker VM, and stages the image transfer. On
the maintainer's disk-poor Mac, free the space first; the setup step
measures it and refuses early.

Sign in the validation account's named AWS profile first. The profile is
required, and it is the same profile the harness passes to every Eden
command. Its credentials need the documented deploy policy in
[aws-policy/lightsail.json](./aws-policy/lightsail.json) plus read-only
`lightsail:GetInstances`, `lightsail:GetStaticIps` and
`lightsail:GetInstanceSnapshots`: the harness records the names of every
instance, static IP and snapshot in the account before the first write and
compares them after cleanup, and that inventory fence is what proves
nothing leaked.

```sh
pnpm install --frozen-lockfile
pnpm run build
node validation/live-aws/run.mjs --account <12 digits> --region us-east-1 --profile eden-test --env-file <file>
```

`--account` is the expected AWS account number and `--region` the expected
region. Both are compared with STS before any write, and a mismatch refuses
the run before anything exists; the account number is never printed. The
env file holds one line, `AI_GATEWAY_API_KEY=<key>`; the harness adds its
own session tokens. Never run the harness against an account whose
workloads change during the run: the inventory fence compares names, and
an instance, static IP or snapshot appearing during the run fails it and
is never deleted by it.

What it does, in order. Each step prints `✓` or `✗` with its seconds on
stderr; stdout holds exactly one JSON object at the end, with `ok`, the
target name, every step, and the measured offline windows.

1. Verifies the profile against STS, copies the `latest` compatibility
   fixture into a scratch project, and checks the local tools and disk.
2. Runs `eden preflight` and `eden deploy` without `--domain`, so the
   server serves `<ip>.sslip.io` over HTTPS with a publicly trusted
   certificate. The preflight must carry the price check, because nothing
   existed before, and the harness prints that price.
3. Proves the name-uniqueness premise the target is built on, against the
   target's own names: it asks Lightsail for a second instance and a second
   static IP under the exact same names — both requests otherwise valid —
   and expects the duplicate refusal (`AlreadyExists`, or `InvalidInput*`
   naming the collision). No other error counts, and the refusal's real
   error name and message are printed. If AWS unexpectedly accepts a
   duplicate, the run stops there, keeps the project folder, and names the
   extra resource; cleanup never deletes it.
4. Talks to the agent: health over HTTPS from outside, 401 without a
   token, then one real message to the model. The message asks the agent to
   write a marker into a file in its session through the bash tool, and the
   proof is the tool's own output, never the model's wording. Admission
   (HTTP 202, a `wrun_` id) already proved the included Postgres.
5. Deploys again over a changed project, polling health once a second while
   the deploy runs. The origin must not change, the image id must, and the
   marker turn must still replay. The summary carries the longest window
   health was unreachable — the agent-offline duration of an update.
6. Rotates the session token in the env file (and a non-secret setting,
   `FEATURE_ENABLED=1`) and deploys again. The old token must return 401
   and the new one 202.
7. Reboots the server: the harness opens port 22 for its own address only,
   fetches the short-lived ssh credentials, reads the boot id, runs
   `sudo reboot`, and closes the port again — writing and reading back the
   whole firewall set both times, and the recorded server ARN is verified
   again before the closing write. Health is sampled through the whole
   reboot, and the reboot counts only when a different boot id is read
   over ssh and health answers ready again, both within the same ten
   minutes. The summary carries how long health was unreachable, and the
   marker turn must still replay, which proves the server restarts its
   containers and its database on its own.
8. Runs `eden backup`, then changes both halves of the state — a new
   marker in the session file and a new turn in the conversation — and runs
   `eden restore` of that pair. The restore is proven, not reported: the
   conversation replays the first marker and not the post-backup one, and
   the session file reads back the first marker through a fresh model turn.
9. Runs `eden destroy` without `--delete-data`, which must refuse with
   `EVE_LS_DELETE_DATA_REQUIRED`, then `eden destroy --delete-data`, which
   must report `destroyed`, then the same command again, which must report
   `absent`.

Safety:

- The target name is generated for each run (`edenlive<8 hex>`, within
  Lightsail's name rules). There is no option to choose it.
- However the run ends once a deploy has started — a failed step, any
  number of Ctrl-C presses — cleanup runs `eden destroy --delete-data` with
  the recorded state in its own process group and on its own time budget,
  then proves independently that the instance and the static IP read as
  absent and the account-wide inventory holds no instance, static IP or
  snapshot beyond the names recorded before the first write. Anything new
  is named in the failure and never deleted. A second or later Ctrl-C
  never bypasses cleanup; only SIGKILL can, and SIGKILL cleans up nothing.
- When anything is not proved gone, the run keeps the project folder,
  prints its path and the resource names (`eden-<name>-preview` and
  `eden-<name>-preview-ip`), prints the destroy retry command, and exits
  non-zero. The project folder is what destroy needs for its `.eden`
  records, so it is never deleted while the server might exist.
- The ssh port is opened only for the caller's own address, only for the
  reboot step, and the firewall set is read back after every change. The
  short-lived ssh credentials AWS issues expire within minutes.
- Disk space, the build, ssh, Docker, and the STS identity are all checked
  before the first write, so a misconfigured machine fails fast and free.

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
