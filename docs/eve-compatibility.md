# Eve compatibility

## Supported versions

`eden preflight` and `eden deploy` need Eve `0.91.0` or later. Older projects
fail with `EVE_VERSION_UNSUPPORTED` before anything is built. `eden destroy`
works for every deployment, whatever Eve it runs.

Agents already deployed from an older Eve keep running. To redeploy an
unchanged older project, run the previous CLI with the same `--project`,
`--env`, and `--name`, from the folder that holds the project's `.eden/`
records:

```sh
npx @moinulmoin/eden@0.11.5 deploy --project <dir> --env <env> --name <name> --env-file <file>
```

That CLI is frozen and gets no fixes. Moving the project to a supported Eve is
the long-term path; see [session behavior across Eve upgrades](#session-behavior-across-eve-upgrades)
for what happens to running sessions.

**Tested** means a fixture in this repository builds and boots the pair in
CI. **Accepted** means `eden preflight` and `eden deploy` take the version:
Eden read what it compiled. Eve `1.10.0` to `1.27.0` were each also built
and booted once on a local Postgres World, in every Postgres World its row
names, with a health check and a session request; `1.8.0` and `1.9.0` were
not. No fixture builds an accepted version.

The Postgres World column is for every target; Docker and AWS require it.
The Cloudflare World column is for the Cloudflare target only, and the
kept-version behavior in this page is Cloudflare's.

| Eve | Postgres World | Cloudflare World | Status |
| --- | --- | --- | --- |
| `0.91.0`, the oldest supported | `@workflow/world-postgres` `5.0.5` | `@moinulmoin/eden-world-cloudflare` `0.11.2` or later | Tested: CI and Publish build the pinned Postgres World and the workspace Cloudflare World |
| `1.28.0`, the latest tested | `@workflow/world-postgres` `5.9.0` | `@moinulmoin/eden-world-cloudflare` `0.11.2` or later | Tested: same |
| `1.22.0`, `1.23.0`, `1.24.0`, `1.25.0`, `1.26.0`, `1.27.0` | `@workflow/world-postgres` `5.9.0` | `@moinulmoin/eden-world-cloudflare` `0.11.2` or later | Accepted |
| `1.21.0` | `@workflow/world-postgres` `5.8.1` (`5.9.0` runs but needs pnpm or npm `--legacy-peer-deps` to install) | `@moinulmoin/eden-world-cloudflare` `0.11.2` or later | Accepted |
| `1.20.0` | `@workflow/world-postgres` `5.6.3`, `5.7.0`, `5.8.0` or `5.8.1` | `@moinulmoin/eden-world-cloudflare` `0.11.2` or later | Accepted |
| `1.17.0`, `1.18.0`, `1.19.0` | `@workflow/world-postgres` `5.6.3`, `5.7.0` or `5.8.0` | `@moinulmoin/eden-world-cloudflare` `0.11.2` or later | Accepted |
| `1.14.0`, `1.15.0`, `1.16.0` | `@workflow/world-postgres` `5.6.3` | `@moinulmoin/eden-world-cloudflare` `0.11.2` or later | Accepted. World `5.7.0` and `5.8.0` do not start on these Eve versions |
| `1.11.0`, `1.12.0`, `1.13.0` | `@workflow/world-postgres` `5.6.3` | `@moinulmoin/eden-world-cloudflare` `0.11.2` or later | Accepted |
| `1.8.0`, `1.9.0`, `1.10.0` | `@workflow/world-postgres` `5.5.3` | `@moinulmoin/eden-world-cloudflare` `0.11.2` or later | Accepted, with preflight pairing tests |

The Cloudflare World column is what the pairing check accepts on that Eve.
Only the floor and latest rows run it.

Versions between the floor and latest, such as `1.5.0`, are still accepted by
`eden preflight` and `eden deploy`, but the gate no longer tests them.
Eve `1.8.0` to `1.11.0` bundle Workflow core `5.9.0` and `@workflow/world`
`5.4.2`; `1.18.0` to `1.21.0` bundle `5.12.0` and `5.5.1`; `1.22.0` to
`1.28.0` bundle `5.13.2` and `5.5.3`. Postgres World
`5.9.0` uses `@workflow/world` `5.5.3`, the same line. Postgres World
`5.5.3` reports lost database connections as retryable transport errors.
Postgres World `5.9.0` also logs a pooled connection the server drops
instead of crashing the process, skips and logs a run row that fails its
schema during startup recovery instead of failing `start()`, and adds
migration `0038`, which restores the terminal status of runs an upstream
race before `5.1.0` set back to `running`; upgrading a database migrated by
`5.8.1` applies it with `bootstrap`.
Eve `1.21.0` declares the peer range `@workflow/world-postgres`
`>=5.5.0 <5.9.0`, written before `5.9.0` was released. `npm` enforces peer
ranges, so in an Eve `1.21.0` project `npm install
@workflow/world-postgres@5.9.0` fails with `ERESOLVE` and exits 1; `pnpm`
warns and installs. Nothing enforces the range at runtime — Eve's runtime
World check reads the World's `@workflow/world` line. An existing project
that wants `5.9.0` on Eve `1.21.0` installs it with pnpm, or with npm's
`--legacy-peer-deps`. Eve `1.22.0` widens the range to `>=5.5.0 <5.10.0`,
so npm, pnpm and bun all install `5.9.0` on it, and the
[fresh-project steps](../README.md#starting-from-a-fresh-eve-project)
install `5.9.0` directly.

An Eve newer than `1.28.0` is accepted with one `EVE_VERSION_UNTESTED`
warning. Eve publishes several releases a week, so Eden refuses a version
only when it cannot read what that Eve built; see
[what Eden reads from a build](#what-eden-reads-from-a-build).

Postgres World `5.7.0`, `5.8.0`, `5.8.1` and `5.9.0` declare Workflow spec
11. Eve `1.14.0` to `1.16.0` support spec 6 through 10 and stop at start
with Eve's own error, "this Workflow runtime supports Worlds with spec
version 6 through 10". Eve `1.17.0` and later support spec 11.
`EVE_WORLD_PAIRING` refuses that pair in preflight and deploy on every Eve
older than `1.17.0`, including the versions the rows above accept with
`5.5.3` or `5.6.3`: install `@workflow/world-postgres@5.6.3`, or upgrade
Eve to `1.17.0` or later.

Eve `1.26.0` removes the default limit on model steps in a turn. An agent that
relied on it opts back in with Eve's `createMaxStepsHarness()`. It also caps a
tool output the model sees at 48,000 bytes by default; `1.28.0` raises that to
100,000 bytes.

Eve `1.28.0` needs `ai` `7.1.20` or later. Upgrade `ai` together with Eve.
On `1.28.0`, a plain HTTP request to a WebSocket-only channel route answers
`404`; on `1.27.0` it answered `426`.

Eve `1.26.0` to `1.28.0` keep only one of two schedules that have the same
file name in different folders, such as `schedules/billing/sweep.ts` and
`schedules/other/sweep.ts`, and print no warning. Eve `1.25.0` keeps both.
Give such schedules different file names before upgrading Eve.

Eve `1.13.0` changes the Workflow step IDs of runs Eve starts from compiled
package files without a versioned module specifier: they become
package-relative, and upstream says runs persisted under the old IDs do not
match after the upgrade. Eden's images run Eve from its published package,
which that note does not name, and no upgrade across `1.13.0` has been run
here. A session that does not resume after that upgrade on the Postgres
World is this change; start a new session.

## What Eden reads from a build

Eden reads the Workflow World, the AI Gateway routing and the schedules from
what `eve build` wrote. It reads them as data and never imports or runs the
build output.

- Up to Eve `1.10.0`: `.output/.eve/compile/compiled-agent-manifest.json`.
- From `1.11.0`: the JSON data bound in `agent-entry.mjs` (`createAgentEntry`
  in `1.11.0`, `agentEntryData` with `bundleFormatVersion` `1` from
  `1.12.0`) for the World and the routing, and Eve's build summary
  `.eve/agent-summary.json` for the schedules and their cron. A TypeScript
  schedule's cron exists only there.
- From `1.26.0` (`bundleFormatVersion` `2`): the same two files. The data no
  longer records the routing. Eden takes it as AI Gateway when `agent.ts` is
  plain data with a string model or none, or when the summary's model ID starts
  with `gateway/`. An `agent.ts` that holds code and names a string model gets
  no `EVE_AI_GATEWAY_KEY_MISSING` warning.

A build with none of these, a `bundleFormatVersion` other than `1` or `2`, a
literal
that is not JSON, a summary without the cron of a compiled schedule, or a
shape Eden does not know in a field it validates — the compiled World and
each schedule's name, cron and time zone — stops `eden preflight` and
`eden deploy` with `EVE_COMPILED_AGENT_UNREADABLE`. Eden never falls back to
a local World or to no schedules. A compiled manifest, compiled agent entry
or build summary larger than 8 MiB, the most Eden reads of each compiled
file, also stops with this code;
[troubleshooting](./troubleshooting.md#eve_compiled_agent_unreadable--eden-cannot-read-what-eve-built)
says what to do then.

Eve `1.10.0` limits channel sessions to their members by default. If an
authenticated teammate or service needs to use another caller's session,
configure [`sessionAccess`](./security.md#what-is-public) in Eve. Sessions
created before `1.10.0` keep the old access rules. For local durable sessions,
use `eve build` and `eve start`, then
`eve remote connect --url <url> --session <id>`. `eve dev` uses memory and no
longer takes `--resume`.
Eve also adds opt-in Python and JavaScript commands to `JustBashSandbox`.
Eden's sandbox setup does not change.

For databases created before Postgres World `5.0`, upstream requires
`bootstrap` before upgrading so migration `0034` runs. `eden deploy` already
runs the World's `bootstrap` before starting the new version. An upgrade
from such an old database has not been tested here.

The latest fixture also pins `ai` `7.1.20`, the oldest Eve `1.28.0` accepts.
Eve `1.14.0` to `1.27.0` need `7.1.4` or later; with `ai` `7.0.173` they fail
`eve build`. It pins
`just-bash` `3.6.5`, which makes the parser, glob and regex scanners
linear-time and hardens the worker, filesystem, archive and `curl`
boundaries. Its release notes name no change to the sandbox interface Eve
selects. The `eden skill` setup and the Cloudflare live check install this
same version. The latest fixture carries one TypeScript schedule,
`agent/schedules/digest.ts`, so the gate proves Eden reads a schedule from
Eve `1.28.0`'s build.

Projects that use Eve's experimental MCP event subscriptions need to switch
to the new `eve__search` and `eve__subscribe` tools. See the
[Eve 1.6.0 changelog](https://github.com/vercel/eve/blob/eve%401.6.0/packages/eve/CHANGELOG.md#160).

Eve `1.5.0` no longer sets `WORKFLOW_SPEC_VERSION=9`, so new runs use the
spec version the World declares. The Postgres World `5.5.3` declares spec 10.
The Cloudflare World declares spec 8, so its runs stay on Workflow's earlier
execution engine. `rateLimit` from `eve/experimental/workflow` needs a
spec 10 run and cannot be used there.

Eve `1.3.0` changes one thing for sessions started before Eve `1.0`. Its
release notes say that on a World without deployment affinity, a message
sent to such a session's original address now ends that session and starts
a fresh one, where the session used to stay stuck. Eve skips this check on a
World that declares `deploymentAffinity`. The Cloudflare World declares it,
so sessions there still move to the new version. The Postgres World
declares it only when given a deployment ID, which Eden does not set, so the
change applies there. Eve `1.4.0` adds to it, again only on a World without
deployment affinity: after an upgrade, Eve parks a turn the earlier version
started instead of replaying it, and cancels a connection event subscription
the earlier version started, so the agent must watch those events again. A
message sent to a session's ID over HTTP is not affected: on the Postgres
World, a session started on `0.91.0` answered HTTP 409 `session_stranded`
after an upgrade to `1.2.0`, `1.3.0` and `1.5.0` alike.

From `1.0.0-rc.6`, Eve refuses to start a session unless the World creates the
session's run and its start hook together. Older Worlds fail every new session
with HTTP 500, so preflight stops them with `EVE_WORLD_PAIRING`.

New Eve projects pin `engines.node` to `26.x` (`eve@1.28.0 init` still
does). Eden builds and runs every project on Node.js `24.17.0`, which Eve
still supports, so the pin needs no change.

Eve `1.21.0` and later default a project that names no model to
`google/gemini-helium` with medium reasoning, and `eve init` writes that
model into `agent/agent.ts`. Eden reads the AI Gateway routing the same way
whichever model a project names.

The Cloudflare World declares `queueAuthMode: "skip"`, which Workflow SDK 6
will require. It means Eve does not check queue deliveries itself. That is
accurate on Eden: the Worker answers `404` for the workflow queue routes from
the internet, and Eden delivers queued work to the container itself. Eve
`0.91.0` does not read the setting. Cloudflare World `0.12.0` and older
declare nothing, so Eve `1.0.2` and later log there that the World declares no
`queueAuthMode` and that the route should be protected. That log line is
harmless; update the World package to remove it.

## What every project needs

A Docker target that uses
[DockerSandbox](./docker.md#a-real-linux-shell-dockersandbox) does not need
`just-bash`.

- `just-bash` as a production dependency, selected explicitly in
  `agent/sandbox.ts` (or `agent/sandbox/sandbox.ts` when an `agent/sandbox/`
  folder exists):

  ```ts
  import { defineSandbox } from 'eve/sandbox';
  import { JustBashSandbox } from 'eve/sandbox/just-bash';

  export const environment = JustBashSandbox.environment();
  export default defineSandbox(() => environment.open());
  ```

- A real Eve authenticator; the ones `eve init` generates reject every
  Cloudflare caller.
- A durable World if sessions and pending approvals must survive updates.

The [fresh-project steps](../README.md#starting-from-a-fresh-eve-project) cover
all three.

## How Eden keeps this list true

- **Preflight** checks the Eve version and sandbox before building. After
  packaging, it reads what Eve compiled, then `EVE_WORLD_PAIRING` checks the
  installed World version line, atomic start hooks, and the Cloudflare
  World's RPC auth. None of these checks changes Cloudflare.
- **CI** builds and boots two pinned projects under `validation/eve-compat/`,
  the floor and latest rows above, and requires a real session to start. It does this twice:
  with `eve start` on the Postgres World, and with `eden preflight` and Eden's
  own image on the Cloudflare World built from this repository. The second run
  uses the World's core over local RPC, not a Durable Object. Both legs run
  on pushes to `main`, on pull requests, and before publishing a release.
  See [validation](./validation.md).
- **Renovate** opens a pull request when a new version of `eve`,
  `@workflow/world-postgres`, or `just-bash`, including release candidates, is
  one day old, so CI runs against it. The wait matches pnpm's one-day release
  age, which the fixture's frozen install enforces.
- **A live check on Cloudflare** runs before any release that changes deploy,
  runtime, or World code. One command, `pnpm run check:live`, deploys a fresh
  project to a temporary target with the Cloudflare World built from this
  repository, runs bash in a session, updates in place, upgrades Eve, lets
  the container sleep and wakes it, then destroys the target. It needs the
  maintainer's `cf` sign-in or `CLOUDFLARE_API_TOKEN`, so it does not run in CI.
  See [validation](./validation.md#live-check-on-cloudflare). On 2026-12-22
  it passed all 18 steps on commit
  `0904f1d7aed12b00e0e143dc030f6dbe2c6d3e2a`, upgrading its project from
  Eve `0.91.0` to Eve `1.24.0`; see
  [compatibility history](./eve-compatibility-history.md).

## Session behavior across Eve upgrades

Update both the Eden CLI and the project's Cloudflare World package. The
installed World must declare `deploymentAffinity`; updating the CLI alone
keeps the older behavior and the warning that an Eve upgrade ends sessions.

The same Eve version updates in place. Running work then uses the new code,
so keep code and state backward-compatible. A new Eve version gets a new
container. Existing sessions move on their next message with the same ID,
history, and sandbox files. Idle sessions move without a message. Work
already running finishes on the old version.

Sessions adopted from Eden `0.9.0` stay on the old version until they end;
they do not move to the new version. A session's first run also stays on
its original version until the session ends, so that version is kept even
after the session moves.

Interrupted sandbox transfers can be retried without overwriting active
files. Each container sleeps independently, but not during running work or
file transfers. A scheduled job can fire on both versions until the old
version finishes its work and Eden stops its schedules.

A later deploy removes old versions once their sessions end and their queued
work and transfers finish. Inactive instance records can remain until destroy.
Eden keeps at most 10 versions, including current and legacy. If cleanup
cannot make room, deploy refuses and lists the blocking versions and live
session counts. There is no override. Destroy removes every version,
including sessions still running. See
[Updating an agent](./deploy.md#updating-an-agent).

With the Postgres World or an older Cloudflare World, sessions do not move:
after an Eve upgrade they return HTTP 409 `session_stranded` and users start
new ones.

## History

Dated live runs and notes about older Eve versions are in
[Eve compatibility history](./eve-compatibility-history.md).
