# Validation runbook

This is the maintainer runbook. First-time users should start with
[installation](./install.md), then follow the
[Eve deployment guide](./deploy.md).

## Eve compatibility gate

The gate tests two frozen fixtures: `validation/eve-compat/floor/` pins Eve
0.91.0 and `@workflow/world-postgres` 5.0.5; `validation/eve-compat/latest/`
pins Eve 1.10.0, Postgres World 5.5.3, and just-bash 3.6.2. Renovate updates
only the latest fixture's exact pins, in separate pull requests without
automerge, once a release is one day old; the floor stays frozen.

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

## AWS fence check

The AWS target is in development and is not available in a released Eden yet.

With a local Docker Engine that runs `linux/amd64`, OpenSSL, and a built
workspace, pull the images listed in the [AWS fence
workflow](../.github/workflows/live-aws-fence.yml), then run:

```sh
EDEN_TEST_AWS_FENCE=1 pnpm exec vitest run packages/cli/test/eve-aws-entry-live.test.ts
```

This builds the stock Eve image and starts disposable Postgres 16 and
PgBouncer 1.25.2 containers. It exercises the AWS entry override without
contacting AWS or Cloudflare. It checks that a transaction-pooled contender
refuses a reused session without starting Eve. A session-pooled contender
on a separate session waits for the lock and reports it busy.
It disconnects a holder's test network and checks that a replacement takes
the lock within 30 seconds and starts its child within 45 seconds.
The default suite skips it. The manual **AWS fence validation** workflow
runs the same check on Linux with Docker's reaping init.

## AWS Emulator check

The AWS target is in development and is not available in a released Eden yet.

[AWS Emulator](https://docs.aws.amazon.com/emulator/latest/userguide/getting-started-docker.html)
is Amazon's local emulator of the AWS APIs. It needs no AWS account, keeps
its state in memory, and does not run containers. With a built workspace,
Docker, and curl, run:

```sh
validation/aws-emulator/run.sh
```

The script builds an image with AWS Emulator 1.0.1046 from
`validation/aws-emulator/Dockerfile`. The file pins the base image digest
and the package URL and checksum for each architecture. The script starts one
emulator container on loopback and runs the provider's transaction through
the provider's own SDK clients. A load hook points those clients at the
emulator. The shell holds the emulator's run keys and no other credential.

The check creates a VPC, two subnets, a routed internet gateway, a public
hosted zone, and an issued ACM certificate in the emulator. It then runs the
identity pin, the network and certificate reads, the names-free inspection,
deploy with the shipped entry, and destroy. Deploy must reach the candidate
stack update and start the connectivity job. The emulator does not execute
the job, so Eden must wait its observation window and report
`DEPLOY_INDETERMINATE` after observing the task RUNNING.

The emulator answers a few requests with loopback substitutes where AWS
answers with public names. The check translates three of them before the
provider sees the reply and logs every translation: the ECR repository URI,
the load balancer DNS name, and the physical ID of the task mount policy.
To reach the job, it also supplies the emulator's missing EFS network
interfaces and ALB attachment metadata, separates their reused IPs, and
restores the EFS IAM authorization field dropped from task-definition
replies. The emulator omits the entry point's `Fn::FindInMap` value, so the
check restores that argument from the shipped entry source too. These are
fabricated observations, not proof of AWS behavior.
Immediately before RunTask, it temporarily removes the execution role's
`aws:RequestedRegion` condition on ECR authorization in the emulator. Its
Fargate image-pull simulation omits that request context. The original
policy is restored when job observation ends. No provider source, template,
or other IAM statement changes.

The script prints one table row per step with the verdict and the failure
code, then one JSON summary. The summary names the Docker Engine version,
its storage driver and status, and whether the image ID was the config
digest or an index or manifest digest. It exits 0 when the transaction reaches the
non-executing connectivity job and every refusal was an expected absence,
1 when the emulator refused a request for any other reason, 2 when
the harness failed, and 70 when a request tried to leave loopback. On a
failure the per-call log stays in the temporary directory and the script
prints its path.

The manual **AWS Emulator** workflow runs the same script on a GitHub runner.
It is dispatch-only, needs no secrets, and is not required.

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

The internal transaction proof uses `sandbox-transaction` in the same
workflow, with the exact commit SHA as `ref`. It runs a lifecycle lane, a
fault lane (failed and interrupted transactions) and sharded
deploy/update/destroy crash lanes on disposable Linux amd64 and arm64
runners with Engine 28 and cgroup v2. Native helper images use the runner's
architecture. The existing amd64 Eve image uses pinned emulation on arm64.
The workflow accepts only a full 40-character SHA and selects it once
before expanding the matrix.
Crash lanes start with one discovery on amd64. It runs deploy, update and
destroy once and gives each step key a class and a family from the Eden
code that ran it. A class is an engine object change, a record write, an
incidental step (file sync, packaging and Postgres probes, read-only
admin) or a read. A record's family is an intent, a verified record, a
pointer or lock write, a broker ledger write, a preparation record or
another generation record. A key with several call sites takes its strongest class and the report
lists every class seen. An unclassified call fails discovery. On amd64
each operation crashes before its first step, after every pointer, lock
and broker ledger write, and after one engine key per verb and resource
kind (service, then broker, then proxy). After each intent record that
directly precedes a chosen engine key, it crashes once more, because the
action may or may not have happened. It also crashes after 2 seeded
preparation or generation records and 5 seeded incidental or read keys.
arm64 crashes at 10 seeded points per operation. Shards keep each job
under 120 minutes. A plan over 30 job-hours on amd64 drops its 2 seeded
record points, and one still over 30 on amd64 or 16 on arm64 stops before
the shards run unless the `approved_job_hours` input covers it. A last
job checks that every chosen point ran and lists every key with its class,
family and the points crashed.
After each scenario the lane removes the images that scenario built, after
scanning them, and prunes build cache unused for 15 minutes, so a long lane
cannot fill the runner's disk. It records the lowest free-disk bucket seen,
and the bucket and the number of retained runtime contexts at a failure.
For the controlled DNS step, the lifecycle lane runs a DNS witness on the
runner at `127.0.0.66` and lists it first in the runner's
`/etc/resolv.conf`, then restarts the engine before the scenarios. The
witness answers only `private.test` and `mixed.test` and refuses other
names, so the engine's resolver falls through to the runner's upstream.
The proxy stays read-only, and nothing is written inside it.
The fixture resolves exact platform manifests from the pinned Node index.
It pulls and verifies amd64 before its emulation control, then pulls and
verifies the separate native helper manifest on arm64.
Only a sanitized summary is retained. Failures retain stable CLI codes,
failed check IDs and fixed child-operation diagnostics, not raw child
arguments or output.
Worker failures name the failed turn or raw-network check. Raw-network
checks retain only a fixed check name, pass/fail and an exit code.
Loopback controls and each external connection attempt are separate.
Only `ENETUNREACH` and `EHOSTUNREACH` pass a raw-network negative;
connection refusal, other errors and timeouts still fail.
The loopback connect control sends no payload before the client closes.
The turn reader follows Eve's stream contract: it counts the stored
lines it consumed, reconnects with `startIndex` at that count after each
`stream.lease-ended` record, and reads interleaved `progress` lines, so a
turn that outlives the 60-second lease still settles within the same turn
timeout. A stream that ends without a settled turn fails with a fixed
`turn-stream-*` check and records whether the delivery's `turn.started`
was seen; one that closes first also names which fixed fact type came
last. After the engine restart the proof reconciles and admits the
broker, then sends the marker turn as a plain message, with no prewarm,
with a 600-second budget. If
that turn times out, the proof also records fixed
`stall-*` categories: broker admission open or not, reconciled or not,
active command count zero or not, exactly one running session worker or
not, and the service container running or not. They retain no epoch,
count or status value.
Workspace snapshots use the pinned native Node reader, not a candidate
worker image that may have been retired.
File-checkpoint IDs replace per-run 32- and 64-character hex identities
with a fixed name. Before/after faults still select each occurrence by
its ordinal. Missing reader images have a fixed `image-not-found`
child-failure reason without retaining the image reference.
Build failures also retain fixed failing-step and cause categories, plus
a fixed canary verdict when one was emitted. Earlier cached steps do not
decide the failing-step category.
Postgres readiness uses an authenticated TCP query against the final
server. Writer observations surround each invocation, rerun and lifecycle
mutation. Successful destroy reruns independently prove `CURRENT` and
target inventories absent before cleanup. An unreadable trace fails the
audit instead of becoming an empty trace.

The proof stages the exact packed CLI and unpublished provider in a
private offline npm cache. The project still uses the exact public
registry-shaped provider pin and unchanged frozen installs. It exercises
the internal policy argument; it does not enable a public selector.
Staging primes the global npm bootstrap and verifies a fresh global
installation offline before the image builds.
Do not run this fault harness against the shared Mac engine.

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
   `eden skill`: `just-bash`, the sandbox module, a bearer-token authenticator, and
   the Cloudflare World. The World is packed from `packages/world-cloudflare`
   and served over local HTTP until the run ends, as in the gate's Eden leg,
   so the run checks the World in this checkout, published or not. This
   makes the project a pnpm project; see Safety below.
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
