# Eve compatibility history

## Validation of 0.21.1 (2026-12-29)

The release commit changes versions, the changelog and this file on top of
`d578a2d56276d7efacecd1544e8b88fa3ee6763e`. Eve `1.28.0` with Postgres World
`5.9.0` is still the latest tested pair.

- **Cloudflare, crash mid-answer**
  ([eden#197](https://github.com/moinulmoin/eden/pull/197)). Run on
  `e29212f16326120d773061a273b4712a54ac1298`, which has the same files as
  `d394a6330922fad55ae02f4595d10ce7acd74c29`, with a scripted model. After a crash mid-answer the turn finished
  and the container slept about 95 seconds later. A target left awake on
  `0.21.0` slept after the update. This was before
  [eden#198](https://github.com/moinulmoin/eden/pull/198).
- **Cloudflare, message while going to sleep**
  ([eden#198](https://github.com/moinulmoin/eden/pull/198)). Tested against
  fakes only. The race itself was not run live.
- **Final live checks** on `821d6c452246817194d647496cc5f023a2c33a60`, which
  has both changes. All 18 steps of the Cloudflare live check passed, upgrading
  Eve `0.91.0` to `1.28.0`. The
  [Docker live workflow](https://github.com/moinulmoin/eden/actions/runs/52443951967)
  passed.
- **Gates.** With the release versions, on Linux x86_64 (Node `24.22.3`,
  Docker Engine `29.10.2`, `postgres:16`), build, typecheck, lint, test (960
  passed, 14 skipped) and the site build passed. `compat:eve:local` passed both
  legs on the floor and latest fixtures, with no model call and no Cloudflare
  account.

## Validation of 0.21.0 (2026-12-27)

The release commit changes versions, the changelog and docs on top of
`65c50494f31147fa33a9b6cac45484a2fe01d086`. Eve `1.28.0` with Postgres World
`5.9.0` is still the latest tested pair.

The live checks below ran on 2026-12-27. The last Cloudflare run used
`5940d63d00b04939c5289e9ff1c7328889243f09`; the release commit differs from it
only in this file. The other live runs used
`2289669a316648cae8e8c12111b1e876818daddd`, before
[eden#193](https://github.com/moinulmoin/eden/pull/193), which changes only the
Cloudflare provider in the CLI's code.

- **Cloudflare, with eden#193.** All 18 steps of the live check passed. With the
  packed CLI installed on its own, on two fresh targets, an update from Eve
  `1.27.0` to `1.28.0` was followed by a deploy that retired the old version at
  the first try.
- **Docker, live.** The
  [manual workflow](https://github.com/moinulmoin/eden/actions/runs/52031818425)
  passed: all 18 steps with the latest fixture, and the 7 real-engine tests.
- **AWS, live.** All 13 steps of the live check passed. On a second server, an
  update from Eve `1.27.0` to `1.28.0` warned with
  `EVE_VERSION_CHANGE_ENDS_SESSIONS`, the old session answered HTTP 409
  `session_stranded` and a new one completed. There the agent ran Python, the
  update ran from a moved project folder, a backup from a copy was refused
  with `EVE_SERVER_OCCUPIED`, and a manual copy of an automatic snapshot was
  kept at destroy.
- **Cloudflare, live check.** The first run stopped on HTTP 404, where 401 was
  expected, right after a fresh deploy. The cause was not found. The second run
  passed all 18 steps, upgrading Eve `0.91.0` to `1.28.0`.
- **Cloudflare, installed CLI.** With the packed CLI installed on its own and a
  scripted model, a target deployed by the published `0.20.1` was updated and
  moved from Eve `1.27.0` to `1.28.0`. One deploy failed on an HTTP 404 from
  the deployment-control route and passed when run again. That led to
  [eden#193](https://github.com/moinulmoin/eden/pull/193).
- **Audit and recheck.** An audit of `6eff0a37615b852b72c893a6d8b0e67b8d0a1fce`
  found that the earlier dependency build stage could skip an approved build
  script on pnpm (reproduced with Prisma client generation) and flagged overly
  broad AWS copy wording. [eden#192](https://github.com/moinulmoin/eden/pull/192)
  fixed both and merged as `c40557c6c4d84bdf0e45db893d8c09899aad4652`. The
  recheck passed on real Docker with the same Prisma case (including a
  schema-only edit), npm `11.13.0` preflights with a root postinstall, and
  pnpm `10.30.0` / `11.21.0` stage checks.
- **Gates.** With the release versions, on Linux x86_64 (Node `24.22.3`,
  Docker Engine `29.10.2`, `postgres:16`), build, typecheck, lint, test (950
  passed, 14 skipped) and the site build passed. `compat:eve:local` passed both
  legs on the floor and latest fixtures, with no model call and no Cloudflare
  account.

Each result below was run while its change was in review, on Linux with a
scripted model where a model was needed.

- **Faster deploys** ([eden#187](https://github.com/moinulmoin/eden/pull/187)).
  Warm Docker runs on one machine, three per command, against `463a774`, using
  the commands of EDEN-211 (latest pnpm fixture, whose `pnpm-workspace.yaml`
  only sets `allowBuilds: { cbor-extract: false }`), before
  [eden#192](https://github.com/moinulmoin/eden/pull/192). The medians went
  from 146 to 88 seconds for a first deploy and from 182 to 129 seconds after
  a one-line edit. `.eden` after nine builds went from 3143 MB to 43 MB.
- **Eve upgrade warning**
  ([eden#180](https://github.com/moinulmoin/eden/pull/180)). On real Docker,
  from Eve `1.27.0` to `1.28.0`, preflight and deploy warned and the old session
  answered HTTP 409. AWS ran against fakes only.
- **Generated login** ([eden#183](https://github.com/moinulmoin/eden/pull/183)).
  A fresh `1.28.0` project on real Docker got the warning, and a session request
  got 401. Two AWS preflights in a row passed against a fake AWS account.
- **AWS destroy and moved folders**
  ([eden#183](https://github.com/moinulmoin/eden/pull/183),
  [eden#181](https://github.com/moinulmoin/eden/pull/181)) were tested against
  fakes only.

## Validation of 0.20.1 (2026-12-26)

0.20.1 is 0.20.0 with one change, the Cloudflare control client fix from
[eden#182](https://github.com/moinulmoin/eden/pull/182).

- **Cloudflare, deploying after an Eve upgrade.** Run on
  `1f722e1e6efac6ac4baa065da582151835837c49`, not on the release commit. That
  commit also held the changes of
  [eden#180](https://github.com/moinulmoin/eden/pull/180) and
  [eden#181](https://github.com/moinulmoin/eden/pull/181), which are not in
  0.20.1. The CLI was installed alone, the model was scripted, and the project
  used the published `0.20.0` World and went from Eve `1.27.0` to `1.28.0`.
  With the published `0.20.0` CLI, the next deploy failed with
  `EVE_EXECUTION_FAILED` and the open session kept answering. With the fix, the
  same deploy passed and kept the old version. The first deploy after the
  session ended retired it. The target was destroyed and proved gone.

The full Cloudflare live check, Docker and AWS were not run again for 0.20.1.

## Validation of 0.20.0 (2026-12-25)

Each result below was run on a commit before the release commit.

- **Cloudflare, `cf` `1.4.0`.** All 18 steps of the live check passed on
  `40c790e0e11ecc011628116d0d6467875f135b1a` in 15 minutes 6 seconds, upgrading
  Eve `0.91.0` to `1.28.0`. The target was destroyed and proved gone. The check
  does not reach `cf workers secrets bulk-edit`; that command was run by itself
  against the real API.
- **Python on Cloudflare.** On the same commit, a separate Eve `1.28.0` project
  with `python: true` and a scripted model ran `python3` `3.13.2` in a session,
  then was destroyed.
- **Python and JavaScript.** Both ran on the Docker target with Eve `1.27.0`
  in [eden#174](https://github.com/moinulmoin/eden/pull/174), and their files
  were read again after a container restart.
- **Interrupted Docker deploys.** On Docker Engine `29.10.2`, deploys killed
  from the build to after promotion, including ones made by the published
  `0.19.1`, were finished by running the deploy again
  ([eden#176](https://github.com/moinulmoin/eden/pull/176)).
  [eden#178](https://github.com/moinulmoin/eden/pull/178) then narrowed lock
  takeover: after a `0.19.1` update was killed, the new CLI stopped with
  `EVE_DEPLOY_BUSY` and recovered after the printed `rm`.
- **Docker.** The
  [Docker live check](https://github.com/moinulmoin/eden/actions/runs/51847079273)
  passed on `40c790e0e11ecc011628116d0d6467875f135b1a` with the Eve `1.28.0`
  fixture: all 18 steps, DockerSandbox included, and the 7 real-engine tests.
- **DockerSandbox beside plain Eve.** On
  `eb7b60dd4890ad15ae8361be735c1b1572c4ae2a`, a plain `eve start` sharing a
  template kept serving through destroy.

**AWS** was not run again for 0.20.0. Its own code did not change, apart from
one unused argument that was removed. The image it builds is shared with the
other targets and did change.

## Eve 1.28.0 as the latest tested Eve (2026-12-25)

Between the published `1.27.0` and `1.28.0` packages the Workflow pins
(`@workflow/core` `5.13.2`, `@workflow/world` `5.5.3`), the Postgres World
range, the route strings and the compiled `bundleFormatVersion` (2) are the
same. `1.28.0` moves the `ai` peer range to `^7.1.20`, upgrades Nitro and
Rolldown, raises the tool output cap to 100,000 bytes, and copies the whole
`just-bash` package into the build output, including the `vendor` folder that
Python needs.

On 2026-12-25, on a Linux x86_64 cloud machine (Node `24.22.3`, Docker
Engine `29.10.2`, `postgres:16`), each proof ran once, with a scripted local
model where a model was needed:

- Published Eden `0.19.1` passed preflight and deploy to Docker for a fresh
  `1.28.0` project with `python: true`, with one `EVE_VERSION_UNTESTED`
  warning, and a session ran `python3`.
- `compat:eve:local` passed both legs for the floor and for latest on
  `1.28.0`.
- The fresh-project install and `eve build` passed with npm, pnpm and bun.
  `pnpm add` exited 1 on ignored build scripts, as on `1.27.0`.
- A Docker deploy on `1.27.0` was updated to `1.28.0` with a CLI built from
  this change. The update succeeded. The session started on `1.27.0` then
  answered HTTP 409 `session_stranded`, as
  [documented for the Postgres World](./eve-compatibility.md#session-behavior-across-eve-upgrades).
  A new session ran `python3`. An every-minute TypeScript schedule fired.
- A `DockerSandbox` project deployed with `--allow-docker-socket`, ran
  `python3`, `git` and `node`, and read its file back in the same session.

Not run: the Cloudflare, AWS and Docker live checks.

## Validation of 0.19.1 (2026-12-24)

**AWS.** One run on real Lightsail, us-east-1, in the maintainer's test
account, with nothing patched, on commit
`09a9357cfc1cee5c640051b66c70d6da9df2a4a9`, from 17:13 to 17:27 UTC. The test
project pins Eve `1.27.0`. All 13 steps passed in 13.3 minutes:

| Step | Seconds |
| --- | --- |
| Setup | 2.1 |
| Preflight | 70.6 |
| First deploy | 263.0 |
| A duplicate server and static IP are refused | 2.0 |
| A session runs bash and writes a file | 8.6 |
| Update | 170.0 |
| Secrets change | 146.4 |
| Reboot | 46.6 |
| Backup | 23.0 |
| Change data after the backup | 4.6 |
| Restore | 31.1 |
| Destroy without `--delete-data` is refused | 0.1 |
| Destroy, and again | 16.0 |

The agent was offline 6.9 seconds for the update, 3.4 for the backup, 23.2
for the reboot and 4.6 for the restore. Afterwards the account held no
instance, static IP, instance snapshot or disk.

Two earlier runs the same day, on commit
`e0eebd702bf695506819208c13eca13b77c6a5b1`, failed at the first deploy. Both
cleaned up to an empty account.

- At 14:35 UTC: `EVE_SERVER_UNREACHABLE`. The server refused the ssh login for
  300 seconds.
- At 15:00 UTC: `EVE_SERVER_PUBLIC_UNVERIFIED`. There was no HTTPS certificate
  within 120 seconds.

Causes found afterwards are fixed in the commit that passed. It is not proven
that they are what stopped these two runs.

**Cloudflare and Docker.** No live check was run for 0.19.1. For these targets
only the reading of Eve's build changed, and CI covers it.

## Validation of 0.19.0 (2026-12-23)

Three live checks ran on 2026-12-23 on commit
`301d7dc7ab61ddadab58ee5e52d7238ef3489a86`. Its tree equals that of
`18b8767442ad909d14ad7c3e8d6134f35625bf7e`, the commit the release was cut
from.

**AWS.** One run on real Lightsail, us-east-1, in the maintainer's test
account, with nothing patched. All 13 steps passed in 14.9 minutes:

| Step | Seconds |
| --- | --- |
| Setup | 2.1 |
| Preflight | 167.1 |
| First deploy | 256.9 |
| A duplicate server and static IP are refused | 1.9 |
| A session runs bash and writes a file | 5.2 |
| Update | 159.9 |
| Secrets change | 152.3 |
| Reboot | 49.2 |
| Backup | 25.8 |
| Change data after the backup | 5.8 |
| Restore | 31.8 |
| Destroy without `--delete-data` is refused | 0.5 |
| Destroy, and again | 17.7 |

The agent was offline 5.7 seconds for the update, 4.6 for the backup, 25.2
for the reboot and 5.7 for the restore. Afterwards the account held no
instance, static IP, instance snapshot or disk.

**Cloudflare.** The live check passed 18 of 18 steps, upgrading a project
from Eve `0.91.0` to `1.25.0`, and nothing of its target remained.

**Docker.** The
[Docker live check](https://github.com/moinulmoin/eden/actions/runs/51418722312)
passed with that commit as the code under test.

## AWS validation of the Lightsail small server (2026-12-23)

The AWS target of the small-server line was validated on
2026-12-23 on real Lightsail, in the maintainer's test account, through the
public CLI exactly as a user runs it. The first attempts surfaced four
faults no emulation had:

- The documented deploy policy could not work as written: `GetInstance`,
  `GetStaticIp` and `EnableAddOn` accept no resource scope, so AWS denied
  them under the ARN scopes the policy carried; `AttachStaticIp` must be
  granted on both the instance and the static-IP ARN; and AWS lists
  `TagResource` as a required dependent action of the tagged
  `CreateInstances`, so the create itself was denied without it.
- Lightsail collects the server's host keys over port 22 itself, so
  closing port 22 right after the boot left them unwitnessed forever and
  no deploy could connect. The firewall now carries the
  `lightsail-connect` source while the keys may need witnessing, and the
  key read waits for them within a bounded time.
- The access-details certificate check required `ssh-` and refused the
  real `ecdsa-sha2-nistp256-cert-v01@openssh.com` line; any OpenSSH
  certificate line is accepted now.
- A backup reported done before the agent answered again; it now waits
  for health first.

With those fixes every step from deploy to destroy passed.
The figures below are ranges over the validation runs; deploy and update
times depend on the uplink, because every deploy ships the whole image:

- A first deploy passed in 235 to 434 seconds, including the local build
  and the whole-image upload.
- An update passed in 154 to 380 seconds end to end, with the agent
  offline 5.7 to 9.1 seconds of it.
- A backup passed with the agent offline 2.3–4.6 seconds, two
  measurements on a real server; an observation, not a promise.
- A restore of one backup pair passed with the agent offline 4.7 to 5.7
  seconds.
- A reboot of the server had HTTPS back in 24 to 26 seconds, both
  containers returning on their restart policies.
- A destroy passed in 16 to 18 seconds.

## Eve 1.27.0 as the latest tested Eve (2026-12-24)

Eve `1.26.0` changed what Eden reads. `agent-entry.mjs` is now
`bundleFormatVersion` 2: the World is still in `hostMetadata`, but the data
is split into `nodeSlots` and `staticResources`, schedules are named in the
slots, and no model routing is recorded. Eden `0.19.0` and earlier refuse
such a build with `EVE_COMPILED_AGENT_UNREADABLE`. Eden now reads formats 1
and 2; see [what Eden reads from a build](./eve-compatibility.md#what-eden-reads-from-a-build).

Between the published `1.25.0`, `1.26.0` and `1.27.0` packages the
dependencies, peer ranges and Node.js engine are identical: Workflow core
`5.13.2`, `@workflow/world` `5.5.3`, and `@workflow/world-postgres`
`>=5.5.0 <5.10.0`. Postgres World stays `5.9.0`.

On 2026-12-24, on a Linux x86_64 cloud machine (Node `24.22.3`, Docker
Engine `29.10.2`, `postgres:16`), each proof ran once:

- The latest fixture was built and booted on all three versions with a
  scripted local model that called `bash`. Health, the 401 and 202 session
  answers, the stream headers (version 27), the order of stream events, the
  `bash` result and the just-bash `sessions` folder layout matched. The built
  server held the same route strings.
- `compat:eve:local` passed both legs for the floor and for latest on
  `1.27.0`, and both legs with the latest fixture pinned to `1.26.0` by hand.
- The fresh-project steps ran with `npx eve@1.27.0 init` in npm, pnpm and bun
  projects, and `eve build` passed in each. In the pnpm project with pnpm
  `11.21.0`, `pnpm install` exited 1 on ignored build scripts, as on `1.25.0`,
  and `pnpm add` exited 0. With pnpm `12.11.2`, `pnpm add` exited 1 on ignored
  build scripts, on `1.25.0` as on `1.27.0`.

## Eve 1.25.0 as the latest tested Eve (2026-12-23)

Eve `1.25.0` compiles the same shape Eden reads. For the latest fixture
project, `.output/.eve/compile/agent-entry.mjs` is byte-identical between
`1.24.0` and `1.25.0`, every leaf path in `agentEntryData`,
`compile-metadata`, `sandbox-prepared-artifacts` and the build summary
matches, and `bundleFormatVersion` 1 and compile version 7 are unchanged;
the only differences are the metadata's generator version and the model
catalog's fetch time. It bundles Workflow core `5.13.2` with
`@workflow/world` `5.5.3`, the same pair `1.22.0` to `1.24.0` bundle. The
peer range `>=5.5.0 <5.10.0` is unchanged since `1.22.0`, so Postgres World
`5.9.0` still installs without a flag. The health and session routes, the
NDJSON session stream and the just-bash sandbox's `sessions` folder layout
are unchanged: the modules that serve them are byte-identical in the two
published packages. The latest fixture moved from Eve `1.24.0` to `1.25.0`;
Postgres World stays `5.9.0` with `ai` `7.1.4` and `just-bash` `3.6.5`.
Eve `1.24.0` now sits in the accepted row `1.22.0` and `1.23.0` already
held.

On 2026-12-23, on the Linux x86_64 cloud machine of the thread that made
this change (Node `24.22.3`, npm `11.19.1`, pnpm `11.21.0`, bun `1.4.4`,
Docker Engine `29.10.2`), each proof ran once. The fresh-project steps the
READMEs document were run exactly as written — `npx eve@1.25.0 init
my-agent --non-interactive`, `npm pkg set dependencies.eve="1.25.0"`, then
the install — in npm, pnpm and bun projects. `npm install` exited 0 and
`eve build` passed in the npm project. In the pnpm project `pnpm install`
itself exits 1 on a fresh Eve project — on `1.25.0` as the earlier entry
recorded for `1.24.0` — because pnpm 11 fails ignored build scripts;
`pnpm add just-bash@3.6.5 @workflow/world-postgres@5.9.0` exited 0 and
`eve build` passed there. `bun install` and
`bun add just-bash@3.6.5 @workflow/world-postgres@5.9.0` exited 0 and
`eve build` passed in the bun project. The upgrade from a project on Eve
`1.24.0` ran once: a copy of the fixture pinned to `1.24.0` was built and
booted on a fresh `postgres:16` database (`bootstrap` applied 39
migrations, 0000 to 0038), a session was admitted
(`wrun_01MAHW6WS3KD901AAQ4C4HSA68`) and ended over HTTP, and the project
was rebuilt on `1.25.0` against the same database:

- `pnpm exec bootstrap` printed `No migrations to apply`: the schema was
  already current, because the Postgres World stayed `5.9.0` across the
  Eve upgrade.
- `eve start` on `1.25.0` reported healthy on the same database.
  `POST /eve/v1/session` answered 401 without a bearer token and admitted
  `wrun_01MAHW797FAHC2PSWPJE2VBMNH` with one, and a message to the ended
  pre-upgrade session answered 409 `session_not_active`, the same answer
  Eve `1.24.0` gave before the upgrade. The server log carried no errors.
  No model key was present, so no session was kept in flight across the
  upgrade; live-session continuity is untested here, and the docs claim
  nothing about it.

`WORKFLOW_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
pnpm run compat:eve:local` passed, exit 0 in 324 seconds, with both
fixtures and both legs: the floor's Eve `0.91.0` and the latest fixture's
Eve `1.25.0`, each built and booted on the pinned Postgres World (`5.0.5`
and `5.9.0`) and then through `eden preflight` and Eden's own linux/amd64
image on the workspace Cloudflare World. The latest fixture passed
`VAL-BUILD-001` to `007`, `EVE-WORLD`, `EVE-SCHEDULES` and
`EVE_WORLD_PAIRING`, and admitted a session `wrun_01MAHX2Q2PXGTN8Q6EQTS19CTF`;
its Postgres leg, rerun alone for the record, admitted
`wrun_01MAHXAZW1R9SGE4YDXNH107AD`. The floor passed the same checks
without `EVE-SCHEDULES` and admitted `wrun_01MAHWXSPGBJK7FTEMF0R59NAX` in
the Eden leg; its Postgres leg, rerun alone for the record, admitted
`wrun_01MAHXBRWEHB4G9582Y8BDYY7E`. Only the two
`VAL-CLI-007` Cloudflare checks did not pass, as the gate documents for a
machine without Cloudflare access. No model key was present, so the eval
runner was skipped. `pnpm run typecheck` and `pnpm run lint` passed, and
the test suite passed 1319 tests with 25 skipped and none failed.

CI built both fixtures on commit
`7397de3cbba7c9aea74aff38e1d28eeb6994b6c6`: CI run
[51388582711](https://github.com/moinulmoin/eden/actions/runs/51388582711)
passed `eden-compat (latest)` from `17:00:12Z` to `17:04:03Z`,
`eden-compat (floor)` from `17:00:12Z` to `17:03:47Z`, and `gate`, which
runs both Postgres legs, from `17:00:13Z` to `17:06:20Z`. Docker harness
run [51388583442](https://github.com/moinulmoin/eden/actions/runs/51388583442)
and Docker sandbox build proof run
[51388582690](https://github.com/moinulmoin/eden/actions/runs/51388582690)
passed. None was rerun.

## Eve 1.24.0 as the latest tested Eve (2026-12-22)

Eve `1.24.0` compiles the same shape Eden reads. Its embedded compiled
artifacts are key-identical in shape to `1.22.0`'s — every leaf path in
`agentEntryData`, `metadata` and `sandboxPreparedArtifacts` matches, with
`bundleFormatVersion` 1 and compile version 7 unchanged; the only
differences are the project's own directory paths and the model catalog's
data rows — and it bundles Workflow core `5.13.2` with `@workflow/world`
`5.5.3`, the same pair `1.22.0` and `1.23.0` bundle. The peer range
`>=5.5.0 <5.10.0` is unchanged since `1.22.0`, so Postgres World `5.9.0`
still installs without a flag. The latest fixture moved from Eve `1.22.0`
to `1.24.0`; Postgres World stays `5.9.0` with `ai` `7.1.4` and
`just-bash` `3.6.5`. Eve `1.23.0` shares the pair `1.22.0` already held:
it was built and booted once on Postgres World `5.9.0` (healthy, 401
unauthenticated, session `wrun_01MAEVG123PWXR9AWQV9860JQ3`), and both now
sit in the accepted rows.

On 2026-12-22, on the Linux x86_64 cloud machine of the thread that made
this change (Node `24.22.3`, npm `11.19.1`, pnpm `11.21.0`, bun `1.4.4`,
Docker Engine `29.10.2`), each proof ran once. The fresh-project steps the
READMEs document were run exactly as written — `npx eve@1.24.0 init
my-agent --non-interactive`, `npm pkg set dependencies.eve="1.24.0"`, then
the install — in npm, pnpm and bun projects. `npm install` exited 0 and
`eve build` passed in the npm project; the pnpm project installed Eve
`1.24.0` with `@workflow/world-postgres` `5.9.0` and `eve build` passed
there too, though `pnpm install` itself exits 1 on a fresh Eve project —
on `1.22.0` exactly as on `1.24.0` — because pnpm 11 fails ignored build
scripts and `eve init` writes `allowBuilds` placeholders instead of
booleans; `bun install` exited 0 (154 packages) and `eve build` passed in
the bun project. The upgrade from a project on Eve `1.22.0` ran once: a
copy of the fixture pinned to `1.22.0` was built and booted on a fresh
`postgres:16` database (`bootstrap` applied 39 migrations, 0000 to 0038),
a session was admitted (`wrun_01MAEVGXX66FAPGSEKEPXJTA25`) and ended over
HTTP, and the project was rebuilt on `1.24.0` against the same database:

- `pnpm exec bootstrap` printed `No migrations to apply`: the schema was
  already current, because the Postgres World stayed `5.9.0` across the
  Eve upgrade.
- `eve start` on `1.24.0` reported healthy on the same database.
  `POST /eve/v1/session` answered 401 without a bearer token and admitted
  `wrun_01MAEVHH81AJW6TZZDQ0C2GTQB` with one, and a message to the ended
  pre-upgrade session answered 404, the same answer Eve `1.22.0` gave
  before the upgrade. The server log carried no errors. No model key was
  present, so no session was kept in flight across the upgrade;
  live-session continuity is untested here, and the docs claim nothing
  about it.

`WORKFLOW_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
pnpm run compat:eve:local` passed, exit 0 in 383 seconds, with both
fixtures and both legs: the floor's Eve `0.91.0` and the latest fixture's
Eve `1.24.0`, each built and booted on the pinned Postgres World (`5.0.5`
and `5.9.0`) and then through `eden preflight` and Eden's own linux/amd64
image on the workspace Cloudflare World. The latest fixture passed
`VAL-BUILD-001` to `007`, `EVE-WORLD`, `EVE-SCHEDULES` and
`EVE_WORLD_PAIRING`, and admitted a session `wrun_01MAEVYVNKV13TKTT2HB29AY5E`;
its Postgres leg admitted `wrun_01MAEVSZY5V1H1GH6SD1G6AQPA`. The floor
passed the same checks without `EVE-SCHEDULES` and admitted
`wrun_01MAEVSJ26D852K5MTD26XNFDF` and `wrun_01MAEVKW9BBCHA23Q3CC381J9W`.
Only the two `VAL-CLI-007` Cloudflare checks did not pass, as the gate
documents for a machine without Cloudflare access. No model key was
present, so the eval runner was skipped. `pnpm run typecheck` and
`pnpm run lint` passed, and the test suite passed 1270 tests with 25 skipped and none failed.

CI built both fixtures on commit
`92137fdc7261867d1b36621028fa262656f26271`: CI run
[51060094970](https://github.com/moinulmoin/eden/actions/runs/51060094970)
passed `eden-compat (latest)` from `12:41:53Z` to `12:44:24Z`,
`eden-compat (floor)` from `12:41:56Z` to `12:44:07Z`, and `gate`, which
runs both Postgres legs, from `12:41:41Z` to `12:46:58Z`. Docker sandbox
build proof run
[51060094996](https://github.com/moinulmoin/eden/actions/runs/51060094996)
passed. Neither was rerun.

On 2026-12-22 the unmodified live check on Cloudflare ran once on commit
`0904f1d7aed12b00e0e143dc030f6dbe2c6d3e2a` with
`pnpm run check:live -- --env-file <path>` (`pnpm run check:live` exits
without an env file),
target `eden-live-20261222-9b4e43d5`, from `13:50:47Z` to `14:10:53Z`,
exit 0. Every step passed:

| Step | Seconds | Result |
| --- | ---: | --- |
| Build the local CLI | 1.5 | Passed |
| Create a fresh project on Eve 0.91.0 | 39.0 | Passed; Cloudflare World packed from this workspace, pnpm project, just-bash 3.6.5 |
| `eden preflight` | 200.6 | 14 checks passed, no warnings |
| `eden deploy` (fresh, cf deploy interrupted after its upload) | 206.9 | cf exited 1 after 6 refused reads of the uploaded version; Eden then ran `containers applications create` and `workers triggers deploy`, both exit 0 |
| Unauthenticated session is refused | 0.2 | HTTP 401 |
| Workflow queue routes are closed to the internet | 0.4 | POST `/.well-known/workflow/v1/flow` and `/step` with the bearer token: HTTP 404 |
| Session runs bash and writes a file | 5.9 | Passed on Eve 0.91.0 |
| `eden deploy` (update in place, same Eve) | 173.3 | Passed; `EVE_UPDATE_IN_FLIGHT`; superseded image deleted by tag (`VAL-LIFE-007`) |
| Same session continues after the update | 4.9 | Earlier turn and file intact |
| New session starts after the update | 3.8 | Bash ran on Eve 0.91.0 |
| Upgrade the project to Eve 1.24.0 | 3.4 | Passed |
| `eden deploy` (Eve upgrade) | 288.2 | Passed; `EVE_UPDATE_IN_FLIGHT` |
| Same session continues after the Eve upgrade | 9.2 | Earlier turns and file intact |
| New session starts on Eve 1.24.0 | 3.4 | Bash ran on Eve 1.24.0 |
| Eve logged no queueAuthMode warning | 3.6 | Passed; server output watched from 19.2 s after start had no `queueAuthMode` line |
| Sleep and wake | 175.3 | 165 s idle with a 90 s window; first health after wake took 3 s; the server process restarted; session and file intact |
| `eden destroy` | 76.4 | Passed |
| Nothing of the target remains | 5.4 | Public URL returned 404 after 0.2 s; no Worker, secrets, or Container application; nothing in the registry listing |

After the run, the account readback showed no `eden-live` Worker among the
same 25 workers as before, no containers, and no registry images. Nothing
created by the check was left behind. The run was not repeated.

[Docker live validation 51073893661](https://github.com/moinulmoin/eden/actions/runs/51073893661)
passed on the same commit. The latest fixture passed all 17 steps and
cleanup, and the separate real-engine suite passed all seven tests. The
`docker-live-latest` job ran from `13:49:20Z` to `14:20:18Z`. It was not
rerun.



## AWS validation of 0.18.0 (2026-12-22)

The AWS target of the release was validated once on 2026-12-22 on commit
`0904f1d7aed12b00e0e143dc030f6dbe2c6d3e2a`, in the maintainer's test
account, us-east-1, through the public CLI exactly as a user runs it: the packed CLI
tarball installed globally with npm plus the 12 AWS SDK packages
`docs/install.md` names. The run window was about `14:01Z` to `14:59Z`.
Every step passed:

- `eden preflight` passed 15 of 15 checks with no warnings.
- A first deploy passed in 567 seconds end to end, including the local
  build and the image upload. Unauthenticated admission answered HTTP 401,
  the bearer admitted HTTP 202, a session ran bash and wrote a file to the
  EFS session mount, and an SSE stream of seven frames paced over 30
  seconds passed through the load balancer.
- A code update passed in 406 seconds, with the agent down for 203
  seconds of it. The session's Postgres row read back through the
  replacement task and the file was intact.
- A secrets change passed in 379 seconds, with the agent down for 208
  seconds: after it, requests carrying the old secret value answered 401
  and the new value 202.
- A deploy against the exact stack with its target state file deleted
  adopted the stack. A deploy pointed at a different database was refused
  before any write with `EVE_AWS_POSTGRES_UNAVAILABLE`.
- A destroy passed in 277 seconds. Run again right after, it answered
  `absent` in 3 seconds with the identical sorted retained-id list. The
  receipt's entries were verified against live AWS, and the operator
  deleted the retained file system and log group by the documented
  exact-identity procedure.

Every task in the run became healthy 20 seconds after its registration and
no task was ever stopped by a health check; peak memory was 37 to 38
percent of 1 GiB. CloudTrail for the window showed exactly one access
denial, the documented service-linked-role no-op. The list-price estimate
for the run was about $0.052. After the run the account read empty across
every service, and nothing was manually deleted except the retained storage
by the documented procedure. The run was not repeated.

## Eve 1.22.0 as the latest tested Eve (2026-12-21)

Eve `1.22.0` compiles the same shape Eden reads. Its `agentEntryData`
literals are byte-identical in shape to `1.21.0`'s — 244 paths each with
zero differences, both at `bundleFormatVersion` 1 with compile metadata
version 7 and agent-summary schema 5 — and it bundles Workflow core
`5.13.2` with `@workflow/world` `5.5.3`, the line Postgres World `5.9.0`
uses. It widens the `@workflow/world-postgres` peer range to
`>=5.5.0 <5.10.0`, so `5.9.0` installs without a flag on every package
manager. The latest fixture moved from Eve `1.21.0` to `1.22.0`; Postgres
World stays `5.9.0` with `ai` `7.1.4` and `just-bash` `3.6.5`, and the
documented fresh-project install moves from `5.8.1` to `5.9.0`, because
the peer conflict that forced `5.8.1` on Eve `1.21.0` is gone.

On 2026-12-21, on the Linux x86_64 cloud machine of the thread that made
this change (Node `24.22.3`, npm `11.19.1`, pnpm `11.21.0`, bun `1.4.4`,
Docker Engine `29.10.2`), each proof ran once. The fresh-project steps the
READMEs document were run exactly as written — `npx eve@1.22.0 init
my-agent --non-interactive`, `npm pkg set dependencies.eve="1.22.0"`, then
the install — three times: `npm install` exited 0, `corepack pnpm install`
exited 0, and `bun install` exited 0 after adding 205 packages, and each
installed Eve `1.22.0` with `@workflow/world-postgres` `5.9.0`. The upgrade
from a project on Eve `1.21.0` ran once: a copy of the fixture pinned to
`1.21.0` was built and booted on a fresh `postgres:16` database
(`bootstrap` applied 39 migrations, 0000 to 0038), a session was admitted
and ended, and the project was rebuilt on `1.22.0` against the same
database:

- `pnpm exec bootstrap` printed `No migrations to apply`: the schema was
  already current, because the Postgres World stayed `5.9.0` across the
  Eve upgrade.
- `eve start` on `1.22.0` reported healthy. `POST /eve/v1/session`
  answered 401 without a bearer token and 202
  (`wrun_01MAD4BEN3BF2KY6ETMWKN2G1T`) with one, and a message to the
  ended pre-upgrade session answered 409 `session_not_active`, the same
  answer Eve `1.21.0` gave before the upgrade. The log carried no errors.
  No model key was present, so no session was kept in flight across the
  upgrade; live-session continuity is untested here, and the docs claim
  nothing about it.

`WORKFLOW_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
pnpm run compat:eve:local` passed, exit 0 in 331 seconds, with both
fixtures and both legs: the floor's Eve `0.91.0` and the latest fixture's
Eve `1.22.0`, each built and booted on the pinned Postgres World (`5.0.5`
and `5.9.0`) and then through `eden preflight` and Eden's own linux/amd64
image on the workspace Cloudflare World. The latest fixture passed
`VAL-BUILD-001` to `007`, `EVE-WORLD`, `EVE-SCHEDULES` and
`EVE_WORLD_PAIRING`, and admitted a session `wrun_01MAD4P6MHFTTNYNJ5C17TQY8B`;
its Postgres leg admitted `wrun_01MAD4HBGPWR83N4CA20GXDD18`. The floor
passed the same checks without `EVE-SCHEDULES` and admitted
`wrun_01MAD4GXF8DD9RR7D1P0SP0B49` and `wrun_01MAD4CM6Z5Z9FY53JJJJK649V`.
Only the two `VAL-CLI-007` Cloudflare checks did not pass, as the gate
documents for a machine without Cloudflare access. No model key was
present, so the eval runner was skipped. `pnpm run typecheck` and
`pnpm run lint` passed, and the test suite passed 1256 tests with 25 skipped and none failed.

CI built both fixtures on commit
`3fb41c211e7466502c1eac96a7ed43628a847be2`: CI run
[50893052899](https://github.com/moinulmoin/eden/actions/runs/50893052899)
passed `eden-compat (latest)` from `20:34:37Z` to `20:38:22Z`,
`eden-compat (floor)` from `20:34:38Z` to `20:38:13Z`, and `gate`, which
runs both Postgres legs, from `20:34:38Z` to `20:40:27Z`. Docker sandbox
build proof run
[50893052882](https://github.com/moinulmoin/eden/actions/runs/50893052882)
passed. Neither was rerun.


## Postgres World 5.9.0 in the latest fixture (2026-12-21)

Postgres World `5.9.0` changes nothing Eden reads. It uses `@workflow/world`
`5.5.3`, the same `5.x` line as `5.8.1`'s `5.5.2`, and still declares spec
11, so `EVE_WORLD_PAIRING` and its `POSTGRES_WORLD_FIRST_EVE` rows did not
change. Upstream, it exports `handleConnectionErrors` for caller-supplied
pools (a pool `createWorld` itself makes is already handled), skips and logs
a run row that fails its schema during startup recovery instead of failing
`start()`, and adds migration `0038_repair_ended_runs_marked_active`, which
restores the terminal status of runs a race before `5.1.0` set back to
`running`. Eve `1.21.0` declares the peer range `@workflow/world-postgres`
`>=5.5.0 <5.9.0`, written before `5.9.0` was released. The range is install
metadata: `npm` enforces it and refuses the pair with `ERESOLVE` on Eve
`1.21.0` (verified once on this machine: exit 1, while
`@workflow/world-postgres@5.8.1` installed cleanly), `pnpm` warns and
installs, and nothing enforces it at runtime, because Eve's runtime World
check reads the World's `@workflow/world` line. The gate installs with
pnpm, so it passes on this pair. Eve `1.22.0`, published the same day,
widens the range to `>=5.5.0 <5.10.0`. The latest fixture moved from
Postgres World `5.8.1` to `5.9.0`; Eve stays `1.21.0` with `ai` `7.1.4` and
`just-bash` `3.6.5`, and the documented fresh-project install stays
`5.8.1`.

On 2026-12-21, on the Linux x86_64 cloud machine of the thread that made
this change (Node `24.22.3`, pnpm `11.21.0`, Docker Engine `29.10.2`), the
upgrade from a database migrated by `5.8.1` ran once. A copy of the latest
fixture pinned to `@workflow/world-postgres` `5.8.1` was built and booted on
a fresh `postgres:16` database: `pnpm exec bootstrap` applied migrations
0000 to 0037, and `eve start` admitted two sessions. One was ended over HTTP
(`POST /eve/v1/session/<id>/end`, 202), and the ended run's row read
`completed` before Eve was stopped. Two rows were then corrupted by hand:
the ended run was set back to `running` with its completion time kept (the
pre-`5.1.0` race shape migration 0038 repairs), and a copy of another run
was inserted as `running` with a completion time and no terminal event.
The project was rebuilt on `@workflow/world-postgres` `5.9.0` against the
same database:

- `pnpm exec bootstrap` applied exactly one migration,
  `0038_repair_ended_runs_marked_active`. After it, the racy run read
  `completed` again; the row without a terminal event was left `running`,
  as the migration's own comment says it must be.
- `eve start` on `5.9.0` reported ready. Its log carried the new startup
  recovery line, `Skipping run 10dafdbc… in startup recovery: its row
  (status "running") does not match the run schema`, exactly once, and the
  server stayed up.
- `POST /eve/v1/session` answered 401 without a bearer token and 202
  (`wrun_01MAD0DSH9EJ33G79NNJ60Y8SZ`) with one. The two pre-upgrade
  sessions behaved as ended sessions must: messages to them returned 409
  `session_not_active`, the same answer Eve `5.8.1` gave before the
  upgrade. No model call was made anywhere in the test.

`WORKFLOW_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
pnpm run compat:eve:local` passed, exit 0 in 321 seconds, with both fixtures
and both legs: the floor's Eve `0.91.0` and the latest fixture's Eve
`1.21.0`, each built and booted on the pinned Postgres World (`5.0.5` and
`5.9.0`) and then through `eden preflight` and Eden's own linux/amd64 image
on the workspace Cloudflare World. The latest fixture passed `VAL-BUILD-001`
to `007`, `EVE-WORLD`, `EVE-SCHEDULES` and `EVE_WORLD_PAIRING`, and admitted
a session `wrun_01MAD0RRBZ582VDG0CF601GQKA`; its Postgres leg admitted
`wrun_01MAD0MS6QNH325ETWXX5387X8`. The floor passed the same checks without
`EVE-SCHEDULES` and admitted `wrun_01MAD0FHPRG1YM3S59NZ8KGY6K` and
`wrun_01MAD0MBN6CH0N2DHPEM90JQTB`. Only the two `VAL-CLI-007` Cloudflare
checks did not pass, as the gate documents for a machine without Cloudflare
access. No model key was present, so the eval runner was skipped.
`pnpm run typecheck` and `pnpm run lint` passed, and the test suite passed
1256 tests with 25 skipped and none failed.

CI built both fixtures on commit
`8cbdd169eaab54a2a88e87ab02077823f2af1d71`: CI run
[50880415425](https://github.com/moinulmoin/eden/actions/runs/50880415425)
passed `eden-compat (floor)` from `19:26:50Z` to `19:29:54Z`,
`eden-compat (latest)` from `19:26:50Z` to `19:29:38Z`, and `gate`, which
runs both Postgres legs, from `19:26:50Z` to `19:32:43Z`. Docker sandbox
build proof run
[50880415680](https://github.com/moinulmoin/eden/actions/runs/50880415680)
passed. Neither was rerun.

## Eden 0.17.4 release checks (2026-12-20)

One run of `pnpm run check:live -- --env-file ~/.config/eden/eve-compat.env`
passed **18 of 18 steps**, exit 0, on commit
`51b5a52843fb0788765ae86089cd23e2919a721b`. The 0.17.4 release commit has the
same tree as that commit except for versions, the lockfile, the changelog,
and this entry. The run started at `2026-12-20T16:44:09.732Z` and finished
at `2026-12-20T17:03:26.078Z` (19 minutes 16.346 seconds). The target was
`eden-live-20261220-49e5415a`.

The run used macOS on the maintainer's machine with Node `24.22.3`, pnpm
`11.21.0`, Docker `29.8.2`, and `cf` `1.1.0`. `cf auth whoami` confirmed the
maintainer's OAuth login; `CLOUDFLARE_API_TOKEN` was unset and Eden
telemetry was off. No other live check was running. The internal disk had
12 GiB free at launch and 9.7 GiB at exit. The run started on Eve `0.91.0`,
upgraded to `1.21.0`, and used Cloudflare World `0.17.3` packed from this
workspace — the same World tree that release 0.17.4 carries, before its
version bump — with `just-bash` `3.6.5`, the version the latest fixture
pins.

| Step | Seconds | Result |
| --- | ---: | --- |
| Build the local CLI | 1.3 | Passed |
| Create a fresh Eve 0.91.0 project | 32.3 | Passed |
| Preflight | 98.3 | 14 checks passed, no warnings |
| Fresh deploy, with cf interrupted after upload | 277.7 | cf exited 1 after 6 refused reads of the uploaded version; Eden finished with `containers applications create` and `workers triggers deploy`, both exit 0 |
| Unauthenticated session | 0.2 | HTTP 401 |
| Public workflow queue routes | 0.4 | Both POST routes returned HTTP 404 with the bearer token |
| Session runs bash and writes a file | 5.0 | Passed |
| Same-Eve update | 204.7 | Passed; `EVE_UPDATE_IN_FLIGHT`; superseded image deleted by tag (`VAL-LIFE-007`) |
| Same session after update | 4.4 | Earlier turn and file intact |
| New session after update | 2.6 | Bash ran on Eve 0.91.0 |
| Upgrade project to Eve 1.21.0 | 2.8 | Passed |
| Eve-upgrade deploy | 242.6 | Passed; `EVE_UPDATE_IN_FLIGHT` |
| Same session after upgrade | 9.8 | Earlier turns and file intact |
| New session on Eve 1.21.0 | 3.1 | Bash ran |
| No queueAuthMode warning | 3.8 | Passed; server output watched from 14.1 s after start had no `queueAuthMode` line |
| Sleep and wake | 176.3 | 165 s idle with a 90 s window; health after wake in 2.9 s; server restarted; session and file intact |
| Destroy | 79.3 | Passed |
| Verify cleanup | 6.0 | Public URL returned 404 after 0.2 s; no Worker, secrets, or Container application; nothing in the registry listing |

After the run, the account readback showed no `eden-live` Worker among 25
workers, no containers, and no registry images. Nothing created by the check
was left behind, and nothing was manually deleted. The harness removed its
temporary project, and no local Docker object matched the target name. The
run was not repeated.

[Docker live validation 50651983513](https://github.com/moinulmoin/eden/actions/runs/50651983513)
passed on the same commit. It was dispatched once from `main` with
`ref=51b5a52843fb0788765ae86089cd23e2919a721b`; `pnpm install
--frozen-lockfile` passed there. The latest fixture passed all 17 steps and
cleanup, and the separate real-engine suite passed all seven cases. The
`docker-live-latest` job ran from `16:43:18Z` to `17:16:23Z`. It was not
rerun.

## Eve 1.21.0 in the latest fixture (2026-12-19)

Eve `1.21.0` changes nothing Eden reads. It upgrades the bundled rolldown from
`1.3.2` to `1.5.1`, removes `undici` from its production dependencies, and
defaults a project that names no model to `google/gemini-helium` with medium
reasoning. The latest fixture moved from Eve `1.20.0` to `1.21.0` with
Postgres World `5.8.1`, `ai` `7.1.4` and `just-bash` `3.6.5`.

On 2026-12-19, on the Linux x86_64 cloud machine of the thread that made this
change (Node `24.22.3`, pnpm `11.21.0`, Docker Engine `29.10.2`), copies of
the latest fixture were built with `pnpm run typecheck && pnpm run build` and
booted on a disposable Postgres 16 World. Each copy had its Eve and World
versions installed first. One `postgres:16` container held a database per
boot. `pnpm exec bootstrap` ran the World's `bootstrap`, and
`pnpm exec eve start --host 127.0.0.1 --port <port>` started Eve. "Built and
booted" means `/eve/v1/health` reported ready and `POST /eve/v1/session`
answered 401 without a bearer token and 202 with one. No model call was made.

| Eve | Postgres World | Result | Compiled shape |
| --- | --- | --- | --- |
| `1.21.0` | `5.8.1` | Built and booted | bundle format 1, `agentEntryData` |
| `1.21.0` | `5.8.0` | Built and booted | bundle format 1 |
| `1.20.0` | `5.8.1` | Built and booted | bundle format 1 |

Two builds of the same project, on Eve `1.20.0` and `1.21.0`, wrote the same
five entries in `.output/.eve/compile` (`agent-entry.mjs`,
`compile-metadata.json`, `model-metadata.json`,
`sandbox-prepared-artifacts.json`, `workspace-resources`), the same
`bundleFormatVersion` `1`, the same compile-metadata `version` `7`, and the
same `vercel-eve-agent-summary` `schemaVersion` `5` with the cron of
`agent/schedules/digest.ts`. A structural comparison of the two
`agentEntryData` literals, 412 paths each, found no path that only one of them
had; only `generator.version`, which names the Eve version, differed. Eden
read the World, the AI Gateway routing and the schedule from both.

The Eve `1.21.0` manifest declares the `@workflow/world-postgres` peer range
`>=5.5.0 <5.9.0` and the `@workflow/core` dev pin `5.12.0`, as `1.20.0` does.
Postgres World `5.8.1` uses `@workflow/world` `5.5.2`, the same line as
`5.8.0`'s `5.5.1`, and declares spec 11, so `EVE_WORLD_PAIRING` and its
`POSTGRES_WORLD_FIRST_EVE` rows did not change.

`WORKFLOW_POSTGRES_URL=postgres://postgres:postgres@127.0.0.1:5432/postgres
pnpm run compat:eve:local` passed with both fixtures and both legs: the floor's
Eve `0.91.0` and the latest fixture's Eve `1.21.0`, each built and booted on
the pinned Postgres World (`5.0.5` and `5.8.1`) and then through
`eden preflight` and Eden's own linux/amd64 image on the workspace Cloudflare
World. The latest fixture passed `VAL-BUILD-001` to `007`, `EVE-WORLD`,
`EVE-SCHEDULES` and `EVE_WORLD_PAIRING`, and admitted a session
`wrun_01MA6JVCS7TTA4092KTDDN0N44`. The floor passed the same checks without
`EVE-SCHEDULES` and admitted `wrun_01MA6JP8F5ZM27E8BT87X23RH3`.

CI built both fixtures on commit
`89f18e8147f96d3335959b233aec485dc420b3ef`: CI run
[50459451981](https://github.com/moinulmoin/eden/actions/runs/50459451981)
passed `eden-compat (floor)` from `07:23:06Z` to `07:26:31Z`,
`eden-compat (latest)` from `07:23:05Z` to `07:26:11Z`, and `gate`, which
runs both Postgres legs, from `07:23:06Z` to `07:31:34Z`. Docker harness run
[50459451894](https://github.com/moinulmoin/eden/actions/runs/50459451894)
passed `docker-harness` from `07:23:06Z` to `07:29:18Z`, and Docker sandbox
build proof run
[50459451901](https://github.com/moinulmoin/eden/actions/runs/50459451901)
passed.

## Eve 1.20.0 in the latest fixture (2026-12-18)

Eve `1.11.0` stopped writing `compiled-agent-manifest.json`, so Eden took
every World as local, dropped schedules and lost the AI Gateway warning.
Eden now reads the World and the routing from the manifest (up to `1.10.0`)
or the JSON data in `agent-entry.mjs`, and the schedules from Eve's build
summary. The latest fixture moved from Eve `1.10.0` to `1.20.0` with
Postgres World `5.8.0`, `ai` `7.1.4` and `just-bash` `3.6.5`.

On 2026-12-18, on the Linux x86_64 cloud machine of the thread that made
this change (Node `24.22.3`, pnpm `11.21.0`, Docker Engine `29.10.2`),
copies of the previous latest fixture, each with a TypeScript schedule, a
time-zoned TypeScript schedule and a Markdown schedule, were built with
`pnpm run typecheck && pnpm run build` and booted on a disposable Postgres 16
World. Each copy had its Eve and World versions installed first. One
`postgres:16` container held a database per boot. `node
node_modules/@workflow/world-postgres/bin/setup.js` ran the World's
`bootstrap`, and `node node_modules/eve/bin/eve.js start --host 127.0.0.1
--port <port>` started Eve. "Built and booted" means `/eve/v1/health`
reported ready with a `workflowId` and `POST /eve/v1/session` answered 401
without a bearer token and 202 with one. No model call was made. These rows
are local runs, not CI runs; Eve `1.8.0` and `1.9.0` were not built. CI built
the floor fixture and the latest fixture on commit
`fcd0f7abf04cdef52a63f308d0fed42a3a3d7b9b`: CI run
[50335692179](https://github.com/moinulmoin/eden/actions/runs/50335692179)
passed `eden-compat (floor)` from `16:15:03Z` to `16:17:40Z`, `eden-compat
(latest)` from `16:15:04Z` to `16:18:15Z` and `gate`, which runs the
Postgres leg, from `16:15:05Z` to `16:21:38Z`.

| Eve | Postgres World | Result | Compiled shape |
| --- | --- | --- | --- |
| `0.91.0`, the floor fixture | `5.0.5` | Built and booted | manifest v55 |
| `1.10.0` | `5.5.3` | Built and booted | manifest v57 |
| `1.11.0` | `5.6.3` | Built and booted | `createAgentEntry(<JSON>)` |
| `1.12.0`, `1.13.0` | `5.6.3` | Built and booted | bundle format 1, `agentEntryData` |
| `1.14.0` | `5.6.3` | Built and booted | bundle format 1 |
| `1.14.0` | `5.7.0` | Built; stopped at start | bundle format 1 |
| `1.15.0`, `1.16.0` | `5.6.3` | Built and booted | bundle format 1 |
| `1.15.0`, `1.16.0` | `5.7.0` | Built; stopped at start | bundle format 1 |
| `1.17.0`, `1.18.0` | `5.6.3`, `5.7.0`, `5.8.0` | Built and booted | bundle format 1 |
| `1.19.0` | `5.7.0`, `5.8.0` | Built and booted | bundle format 1 |
| `1.20.0` | `5.6.3`, `5.7.0`, `5.8.0` | Built and booted | bundle format 1 |

"Stopped at start" is Eve's own error: those Worlds declare Workflow spec
11, and Eve `1.14.0` to `1.16.0` support spec 6 through 10. Eve `1.17.0` and
later support 11, and `EVE_WORLD_PAIRING` refuses those pairs in preflight
and deploy. Every build with `ai` `7.0.173` on Eve `1.14.0` and later failed
`eve build` with `MISSING_EXPORT`; `ai` `7.1.4` built everywhere.

On a built Eve `1.20.0` project with a TypeScript schedule due every minute,
`eve start` came up 15 seconds before a minute boundary and the schedule's
handler ran at `2026-12-18T15:28:00.003Z`. Eve evaluates the cron itself;
Eden reads it only to wake the Container in time.

The workspace Cloudflare World and Eve's default local World were compiled
with Eve `1.20.0` on the same machine, and Eden read both; neither was
booted.

Two Docker live validations ran on GitHub runners, each dispatched from
`main` at `580caab65cb1a840e12435d2029df3f26cc86340` with the code commit in
the `ref` input. The checkout log printed the exact SHA. The runners had
Docker Engine `29.4.2` (API 1.54, linux/amd64), Node `v24.24.0` and pnpm
`11.21.0`.

[Docker live validation 50332692543](https://github.com/moinulmoin/eden/actions/runs/50332692543)
passed on code commit
`4d97f16b3bb30d48274441cf8bf795099c0180ca`. The latest fixture passed all 17
steps and cleanup, from `15:59:56Z` to `16:06:06Z`: deploy 191.0 seconds,
update 137.6 seconds, destroy 18.3 seconds. The separate real-engine suite
passed all seven cases in 2,293.35 seconds, from `16:06:06Z` to `16:44:20Z`.
The job ran from `15:59:24Z` to `16:44:23Z`.

[Docker live validation 50335719952](https://github.com/moinulmoin/eden/actions/runs/50335719952)
passed on code commit
`fcd0f7abf04cdef52a63f308d0fed42a3a3d7b9b`. The latest fixture passed all 17
steps and cleanup, from `16:15:43Z` to `16:20:33Z`: deploy 148.3 seconds,
update 100.3 seconds, destroy 15.6 seconds. The separate real-engine suite
passed all seven cases in 1,732.14 seconds, from `16:20:33Z` to `16:49:26Z`.
The job ran from `16:15:13Z` to `16:49:29Z`. Neither run was repeated, and
neither ran on the commit that adds the `EVE_WORLD_PAIRING` refusal.

The Cloudflare live check was not run for the rows above. It runs on the
final code commit before release.

## just-bash 3.6.4 in the latest fixture (2026-12-11)

The latest fixture moved from `just-bash` `3.6.2` to `3.6.4`, and the
Cloudflare live check and the `eden skill` setup now install that version
instead of the newest release on npm.

[Docker live validation 48823231348](https://github.com/moinulmoin/eden/actions/runs/48823231348)
passed on code commit `5d79988d228a391425d5a0217b6c652ef024b224`. It was
dispatched from `main` at `4409318c367bc0a1ef211b644ba83c86df9d62ea` with
`ref=5d79988d228a391425d5a0217b6c652ef024b224`, and the checkout log
printed that exact SHA. The runner had Docker Engine `29.4.2` (API 1.54,
linux/amd64). The latest fixture passed all 17 steps and cleanup, from
`16:17:48Z` to `16:22:10Z`: deploy 135.9 seconds, update 89.6 seconds,
destroy 13.6 seconds. The separate real-engine suite passed all seven cases
in 1,621.95 seconds. The job ran from `16:17:24Z` to `16:49:15Z`. It was not
repeated.

The Cloudflare live check was not run for this change. The Eden `0.17.3`
release check below already ran on `just-bash` `3.6.4`, because npm
resolved the newest release that day: target `eden-live-20261211-b4d04686`,
18 of 18 steps, on code commit
`a4460d987e0525be4ba01e68b3d0bbf44584c5fa`.

## Eden 0.17.3 release checks (2026-12-11)

One run of `pnpm run check:live -- --env-file ~/.config/eden/eve-compat.env`
passed **18 of 18 steps**, exit 0, on final release code commit
`a4460d987e0525be4ba01e68b3d0bbf44584c5fa`. It started at
`2026-12-11T13:09:09.445Z` and finished at `2026-12-11T13:23:27.245Z`
(14 minutes 17.800 seconds). The target was `eden-live-20261211-b4d04686`.

The run used macOS, Node `24.22.3`, pnpm `11.21.0`, Docker `29.8.2`, and
`cf` `1.0.0-rc.9`. `cf auth whoami` confirmed the maintainer's OAuth login;
`CLOUDFLARE_API_TOKEN` was unset and Eden telemetry was off. No other live
check was running. The internal disk had 13 GiB free (13,622,632 KiB) at
launch and 11.7 GiB (12,251,956 KiB) at exit. The run started on Eve
`0.91.0`, upgraded to `1.10.0`, and used Cloudflare World `0.17.3` packed
from this workspace with `just-bash` `3.6.4`. The step that installs
`just-bash` named no version then, so npm resolved the newest release that
day. The gate's floor fixture pins `3.6.0`, and its latest fixture pinned
`3.6.2` at the time.

| Step | Seconds | Result |
| --- | ---: | --- |
| Build the local CLI | 7.9 | Passed |
| Create a fresh Eve 0.91.0 project | 28.9 | Passed |
| Preflight | 86.1 | 14 checks passed, no warnings |
| Fresh deploy, with cf interrupted after upload | 173.3 | cf exited 1 after 6 injected refused version reads; Eden finished with `containers applications create` and `workers triggers deploy`, both exit 0 |
| Unauthenticated session | 0.2 | HTTP 401 |
| Public workflow queue routes | 0.4 | Both POST routes returned HTTP 404 with the bearer token |
| Session runs bash and writes a file | 5.1 | Passed |
| Same-Eve update | 94.3 | Passed; `EVE_UPDATE_IN_FLIGHT`; superseded image deleted by tag |
| Same session after update | 4.8 | Earlier turn and file intact |
| New session after update | 3.5 | Bash ran on Eve 0.91.0 |
| Upgrade project to Eve 1.10.0 | 2.0 | Passed |
| Eve-upgrade deploy | 169.9 | Passed; `EVE_UPDATE_IN_FLIGHT` |
| Same session after upgrade | 14.5 | Earlier turns and file intact |
| New session on Eve 1.10.0 | 6.3 | Bash ran |
| No queueAuthMode warning | 5.9 | Passed; the server process's output, watched from 0.8 s after start, had no `queueAuthMode` line |
| Sleep and wake | 183.5 | 165 s idle with a 90 s window; health after wake in 4.3 s; server restarted; session and file intact |
| Destroy | 35.0 | Passed; 12 registry objects reported as kept |
| Verify cleanup | 31.6 | Public URL returned 404 after 0.2 s; no Worker, secrets, or Container application; only the 12 reported objects remained in the registry listing |

The 12 objects were 9 `refused-snapshot` objects and 3
`refused-singleton-artifact` objects: 6 tags and 6 digests in total. None
were `accepted-still-listed`, and no unexpected registry entries remained.
The harness removed its temporary project. No local container, image,
network, or volume matched the target name afterward. The run was not
repeated.

[Docker live validation 48787522838](https://github.com/moinulmoin/eden/actions/runs/48787522838)
passed on the same release code commit. It was dispatched from `main` at
`d653406f025593d900059e02485ef0561f92d40e` with `ref=a4460d987e0525be4ba01e68b3d0bbf44584c5fa`; the install/build log
printed that exact checkout SHA, and `pnpm install --frozen-lockfile`
passed there. The runner had Docker Engine `29.4.2`. The latest fixture
passed all 17 steps and cleanup. The separate real-engine suite passed all
seven cases in 2,227.11 seconds: ownership refusal and repeated destroy,
database environment isolation, foreign packaging receipts, changed volume
birth, changed env file and failed readiness, interrupted create, and
interrupted update. The job ran from `12:59:09Z` to `13:42:42Z`. It was
not repeated.

## Docker restart recovery with Postgres smart shutdown (2026-12-11)

[Run 48688398125](https://github.com/moinulmoin/eden/actions/runs/48688398125)
measured the public Docker target on `main` at
`83f1368ad1026592b0ef14cd9ed96ec45c3fa263`, with the service's
30-second stop timeout. It ran on GitHub's ubuntu-24.04 runner with Docker
`28.0.4`, the `latest` fixture (Eve `1.10.0`, `@workflow/world-postgres`
`5.5.3`, JustBash) and a mock model that runs one bash call. Postgres 16 ran
on the same engine with a named volume and `--restart unless-stopped`.

Each round completed a fresh turn, confirmed the session's delivery lease
was held by a locked `workflow_flows` job, ran `sudo systemctl restart
docker`, and sent one message once the service was healthy. The first three
rounds used Postgres with `--stop-signal SIGTERM --stop-timeout 60`. Then the
job recreated Postgres on the same volume with the image's default stop and
ran a control round.

| Round | Postgres stop | Postgres log | Lease after restart | Service log | Turn started | Turn completed |
| --- | --- | --- | --- | --- | ---: | ---: |
| 1 | `SIGTERM`, 60 s | smart shutdown | released | graceful shutdown complete | 0.2 s | 0.3 s |
| 2 | `SIGTERM`, 60 s | smart shutdown | released | graceful shutdown complete | 0.2 s | 0.3 s |
| 3 | `SIGTERM`, 60 s | smart shutdown | released | graceful shutdown complete | 0.2 s | 0.3 s |
| Control | default `SIGINT` | fast shutdown | held | `Failed to release job`, connections ended by Postgres | 400.3 s | 400.3 s |

Both containers exited 0 in every round. Postgres finished 0.3 seconds
before the service in the smart rounds and 1.0 second before it in the
control. In every round, the lease was held by a locked job 5 seconds after
the message. In
[run 48687278575](https://github.com/moinulmoin/eden/actions/runs/48687278575),
the lease was gone about two minutes after a turn. The run was not
repeated.

## Docker restart recovery measurement (2026-12-10)

[Run 48646040045](https://github.com/moinulmoin/eden/actions/runs/48646040045)
measured the public Docker target on `main` at
`89daf0d260b037a576c7186cb0df9dfb069a3551`. It ran on GitHub's
ubuntu-24.04 runner with Docker `28.0.4`. The project was the `latest`
fixture (Eve `1.10.0`, `@workflow/world-postgres` `5.5.3`, JustBash) with a
mock model that runs one bash call. Postgres 16 ran in a container with a
named volume and `--restart unless-stopped`.

Each job completed a first turn, then ran `sudo systemctl restart docker`
(1.8 seconds). The service was healthy 2.9 seconds after the restart, on the
same origin, and one message was sent at once.

| Env file | Turn started | Turn completed |
| --- | ---: | ---: |
| No stale-lock setting | 305.5 s | 305.6 s |
| `WORKFLOW_POSTGRES_JOB_LOCK_STALE_SECONDS=30` | 28.4 s | 28.5 s |

In both jobs, the session's delivery lease was present and its owner
Graphile job was locked before the restart, after it, and 5 seconds after
the message. The run was not repeated.

[Run 48652186133](https://github.com/moinulmoin/eden/actions/runs/48652186133)
repeated the setup on the same commit with no stale-lock setting, then ran
two interruptions in turn. Each sent one message as soon as the service was
healthy again.

| Interruption | Container exit | Healthy after | Lease after recovery | Turn started | Turn completed |
| --- | ---: | ---: | --- | ---: | ---: |
| `docker stop` (5.2 s), then `docker start` | 0 | 6.5 s | released | 0.3 s | 0.4 s |
| `sudo systemctl restart docker` (6.9 s) | 0 | 8.0 s | released | 0.4 s | 0.5 s |

The container had Docker's default stop timeout and signal, and no init.
Its logs showed Graphile Worker's graceful shutdown start and complete, and
the server close, both times. The first run recorded neither the exit code
nor the logs, so why its engine restart kept the lock is not measured.

## Eden 0.17.2 release checks (2026-12-08)

One run of `pnpm run check:live -- --env-file ~/.config/eden/eve-compat.env`
passed **18 of 18 steps**, exit 0, on final release code commit
`a6cf8cc3094c067464e4ccaf52a94834eb8af1f9`. It started at
`2026-12-08T20:09:11.976Z` and finished at `2026-12-08T20:25:25.406Z`
(16 minutes 13.430 seconds). The target was `eden-live-20261208-6e50a297`.

The run used macOS, Node `24.22.3`, pnpm `11.21.0`, Docker `29.8.2`, and
`cf` `1.0.0-rc.9`. `cf auth whoami` confirmed the maintainer's OAuth login;
`CLOUDFLARE_API_TOKEN` was unset and Eden telemetry was off. No other live
check was running. The internal disk had 19 GiB free (20,368,528 KiB) at
launch and 21 GiB at exit. The run started on Eve `0.91.0`, upgraded to
`1.10.0`, and used Cloudflare World `0.17.2` packed from this workspace
with `just-bash` `3.6.2`.

| Step | Seconds | Result |
| --- | ---: | --- |
| Build the local CLI | 2.1 | Passed |
| Create a fresh Eve 0.91.0 project | 26.7 | Passed |
| Preflight | 105.9 | 14 checks passed, no warnings |
| Fresh deploy, with cf interrupted after upload | 198.6 | cf exited 1 after 6 injected refused version reads; Eden finished with `containers applications create` and `workers triggers deploy`, both exit 0 |
| Unauthenticated session | 0.2 | HTTP 401 |
| Public workflow queue routes | 0.4 | Both POST routes returned HTTP 404 with the bearer token |
| Session runs bash and writes a file | 5.8 | Passed |
| Same-Eve update | 109.5 | Passed; `EVE_UPDATE_IN_FLIGHT`; superseded image deleted by tag |
| Same session after update | 5.6 | Earlier turn and file intact |
| New session after update | 4.4 | Bash ran on Eve 0.91.0 |
| Upgrade project to Eve 1.10.0 | 2.1 | Passed |
| Eve-upgrade deploy | 206.0 | Passed; `EVE_UPDATE_IN_FLIGHT` |
| Same session after upgrade | 16.1 | Earlier turns and file intact |
| New session on Eve 1.10.0 | 6.6 | Bash ran |
| No queueAuthMode warning | 7.1 | Passed |
| Sleep and wake | 189.4 | 165 s idle with a 90 s window; health after wake in 8.3 s; server restarted; session and file intact |
| Destroy | 42.6 | Passed; 15 registry objects reported as kept |
| Verify cleanup | 39.5 | Public URL returned 404 after 0.2 s; no Worker, secrets, or Container application; only the 15 reported objects remained in the registry listing |

The 15 objects were 12 `refused-snapshot` objects and 3
`refused-singleton-artifact` objects: 8 tags and 7 digests in total. None
were `accepted-still-listed`, and no unexpected registry entries remained.
The harness removed its temporary project. No local container, image,
network, or volume matched the target name afterward. The run was not repeated.

[Docker live validation 48150402226](https://github.com/moinulmoin/eden/actions/runs/48150402226)
passed on the same release code commit. It was dispatched from `main` with
`ref=a6cf8cc3094c067464e4ccaf52a94834eb8af1f9`; the install/build log printed
that exact checkout SHA. The latest fixture passed all 17 steps and cleanup.
The separate real-engine suite passed all seven cases in 1,314.88 seconds:
ownership refusal and repeated destroy, database environment isolation,
foreign packaging receipts, changed volume birth, changed env file and
failed readiness, interrupted create, and interrupted update. The job ran
from `20:09:12Z` to `20:35:22Z`. It was not repeated.

## cf 1.0.0-rc.9 live check (2026-12-08)

One run of `pnpm run check:live -- --env-file ~/.config/eden/eve-compat.env`
passed **18 of 18 steps**, exit 0, on final code commit `8eb9007f`.
It started at `2026-12-08T19:15:33.576Z` and finished at
`2026-12-08T19:33:24.704Z` (17 minutes 51.128 seconds). The target was
`eden-live-20261208-f3d31f29`. The disk preflight reported 21 GiB free on
`/System/Volumes/Data`; no other live check was running.

The run used macOS, Node `24.22.3`, `cf` `1.0.0-rc.9`, the maintainer's
OAuth login, and no `CLOUDFLARE_API_TOKEN`. It started on Eve `0.91.0`,
upgraded to Eve `1.10.0`, and used Cloudflare World `0.17.1` packed from
this workspace with `just-bash` `3.6.2`.

| Step | Seconds | Result |
| --- | ---: | --- |
| Build the local CLI | 4.2 | Passed |
| Create a fresh Eve 0.91.0 project | 38.9 | Passed |
| Preflight | 147.8 | 14 checks passed, no warnings |
| Fresh deploy, with cf interrupted after upload | 266.6 | cf exited 1 after 6 injected refused version reads; Eden finished with `containers applications create` and `workers triggers deploy`, both exit 0 |
| Unauthenticated session | 0.2 | HTTP 401 |
| Public workflow queue routes | 0.3 | Both POST routes returned HTTP 404 with the bearer token |
| Session runs bash and writes a file | 7.9 | Passed |
| Same-Eve update | 101.5 | Passed; `EVE_UPDATE_IN_FLIGHT`; superseded image deleted by tag |
| Same session after update | 5.8 | Earlier turn and file intact |
| New session after update | 3.6 | Bash ran on Eve 0.91.0 |
| Upgrade project to Eve 1.10.0 | 1.9 | Passed |
| Eve-upgrade deploy | 197.7 | Passed; `EVE_UPDATE_IN_FLIGHT` |
| Same session after upgrade | 21.6 | Earlier turns and file intact |
| New session on Eve 1.10.0 | 6.5 | Bash ran |
| No queueAuthMode warning | 6.8 | Passed |
| Sleep and wake | 185.4 | 165 s idle with a 90 s window; health after wake in 5.2 s; server restarted; session and file intact |
| Destroy | 37.7 | Passed; 12 registry objects reported as kept |
| Verify cleanup | 30.4 | Public URL returned 404 after 0.2 s; no Worker, secrets, or Container application; only the 12 reported objects remained in the registry listing |

The 12 objects were 9 `refused-snapshot` objects and 3
`refused-singleton-artifact` objects. There were no `accepted-still-listed`
objects and no unexpected registry entries. This is not a claim that the
registry became empty. The run was not repeated.

## cf 1.0.0-rc.9 command audit (2026-12-08)

Read the [rc.7](https://github.com/cloudflare/cf/releases/tag/cf%401.0.0-rc.7),
[rc.8](https://github.com/cloudflare/cf/releases/tag/cf%401.0.0-rc.8), and
[rc.9](https://github.com/cloudflare/cf/releases/tag/cf%401.0.0-rc.9) release
notes. The generated API command renames do not affect Eden's commands.
Eden does not run `cf init`, `cf migrate`, or `cf self-update` (formerly
`cf update`). Eden publishes Build Output with `--prebuilt`, so the new
OpenNext source-build refusal does not apply. Eden does not pass `--force`
to deploy, so it does not bypass the new active-traffic-split approval.

The audit used Node `24.22.3` on macOS, with `CLOUDFLARE_API_TOKEN` unset.
`cf auth whoami --profile default` returned the saved OAuth login for
`moinulislammoin2019@gmail.com`, `authenticated: true`, `tokenValid: true`,
and exactly one account with a string `id`. Eden's own runner returned the
same fields. Its loopback token capture also worked with rc.9: a read of
the account's Workers subdomain through Eden's API reader returned HTTP 200
and a string `result.subdomain`. No token was printed or written.

Read `packages/cli/src` and `validation/` for every `cf` invocation. Every
command and flag below was present in rc.9 help. Commands that change
resources were also run with `--dry-run`, using dummy values and Eden's
generated Build Output, not with a real mutation during this audit.

| Command and arguments Eden sends | Output Eden consumes | Audit result |
| --- | --- | --- |
| `auth whoami` | JSON `authenticated`, `tokenValid`, `accounts[].id`; exit 0 does not prove a login | Real OAuth call passed |
| `auth whoami` against Eden's loopback API | A GET of `/accounts`, `/memberships`, or `/user`, a bearer header, and user agent `cf-cli/1.0.0-rc.9`; no stdout fields | Real OAuth API read passed |
| `containers push --tag <local-image>` | Exit code; stderr `-25299`, `already exists in the keychain`, `Login failed with code: <n>`, `Docker command exited with code: <n>` | Dry run passed; login and Docker failure strings remain in rc.9 code |
| `workers secrets bulk-edit --worker <name> --secrets @secrets.json` | Exit code; JSON file maps names to `{ type: "secret_text", text }` | Dry run passed |
| `deploy --prebuilt`, optionally `--secrets-file secrets.json` | Exit code; stderr `application settings were not fully applied`; no stdout fields | Both dry runs passed; failure string remains in rc.9 code |
| `containers applications create --body <json>` | Exit code only; body has `name`, `scheduling_policy: "durable_object"`, `durable_objects.namespace_id` | Dry run passed |
| `workers triggers deploy --prebuilt` | Exit code only | Dry run passed |
| `containers registries credentials generate registry.cloudflare.com --permissions push --permissions pull --expiration-minutes 5` | JSON `account_id`, `registry_host`, `username`, `password`; exit code | Dry run passed; live validation uses the real credential |
| The same credential command with only `--permissions pull` | Same JSON fields; used by live validation | Dry run passed |
| `workers delete <name> --force` | Exit code; absence is checked through Cloudflare's API after failure | Dry run passed |
| `containers applications delete <id> --force` | Exit code; absence is checked through Cloudflare's API after failure | Dry run passed |
| `containers applications list --name <name>` | Exit code and exact `[]` for the live check's absent target | Real read of a random nonexistent name passed |

`cf` runs non-interactively in its own folder, with an empty
`cloudflare.config.ts`. Eden selects the profile through
`CLOUDFLARE_AUTH_PROFILE` (default `default`) and pins resource commands with
`CLOUDFLARE_ACCOUNT_ID`; the Build Output also sets `settings.accountId`.
`CLOUDFLARE_API_BASE_URL`, `CF_DELEGATION`, `CF_QUIET`, and `NO_COLOR` retain
their existing use. Loopback capture disables proxies and telemetry.
Direct Cloudflare API response fields are not `cf` output fields.

The documented operator commands `auth login`, `workers get`,
`workers deployments list --worker`, `containers images list`, and
`containers images delete` also passed rc.9 help checks. Real reads of a
random absent Worker with `workers get` and `workers deployments list`
both exited 1 with a not-found response. No login, self-update, or deletion
of an existing resource was run during the command audit.

Dated records of live runs and notes about older Eve versions. Each one
describes what was true when it was recorded. For what Eden supports today,
see [Eve compatibility](./eve-compatibility.md).

## Eve 1.10.0 compatibility checks (2026-12-08)

A fresh copy of the latest fixture with Eve `1.10.0`, Postgres World `5.5.3`,
and `just-bash` `3.6.2` passed frozen install, typecheck, production build,
and `node --check .output/server/index.mjs`. The build emitted compiled
manifest version `57` with JustBash and the Postgres World. A separate
`eve init --non-interactive` scaffold generated a dependency on Eve `^1.10.0`
and a Node `26.x` pin.

Eve still bundles Workflow core `5.9.0` and `@workflow/world` `5.4.2`.
The CLI's preflight tests accepted Eve `1.10.0` with Postgres World `5.5.3`
and workspace Cloudflare World `0.17.1`. The supported floor and the
in-development Docker Linux sandbox's reviewed Eve `1.7.0` / World `5.5.2`
pair did not change.

The [Postgres gate and both Eden fixtures](https://github.com/moinulmoin/eden/actions/runs/48106593550)
and the [socket-free sandbox build](https://github.com/moinulmoin/eden/actions/runs/48106593704)
passed.

The Cloudflare live check passed 17 of 18 steps on
[`68f735c8`](https://github.com/moinulmoin/eden/commit/68f735c81052b79d16bf8cbaf04d5396d2fa998f).
It ran from 16:48 to 17:08 UTC on `eden-live-20261208-4ce6fd1f`, upgrading
Eve `0.91.0` to `1.10.0` with workspace Cloudflare World `0.17.1`.
Preflight passed all 14 checks. The same-Eve update deleted the superseded
image. A session kept its history and file through the upgrade and sleep,
and a fresh `1.10.0` session ran bash.

`eden destroy` passed, but the final readback failed: the public health URL
returned HTTP 200 instead of 404. The same check found no Worker, Worker
secrets, or Container application, and no registry objects beyond the 15
destroy reported it could not delete. A read-only repeat of the public
health request returned HTTP 404 at 17:09:18 UTC. The live run remains failed.

## Eve 1.9.0 and Postgres World 5.5.3 checks (2026-12-05)

`pnpm run check:live -- --env-file <file>` passed all 18 steps on
[`9db1a953`](https://github.com/moinulmoin/eden/commit/9db1a95329dcea65af26449cee1e58097c193c58).
The Mac had 15 GiB free before launch. The run used Node `24.22.3`,
`cf` `1.0.0-rc.6`, the required maintainer OAuth account, workspace
Cloudflare World `0.17.1`, and `just-bash` `3.6.2`. No API token was set.
It ran `13:43:36Z`–`13:58:06Z` on `eden-live-20261205-46bbcd79`, upgrading
Eve `0.91.0` to `1.9.0`.

- Preflight passed 14 checks without warnings. Fresh deploy recovered from
  the harness's interrupted upload. Same-Eve update passed `VAL-LIFE-007`
  and deleted the superseded image by its tag.
- The original session kept its earlier turns and file through both
  updates. A fresh session ran bash on Eve `1.9.0`. Eve logged no
  `queueAuthMode` warning.
- After 165 seconds idle, health returned in 3.2 seconds and server uptime
  was five seconds. The original session still answered with its file intact.
- Destroy and independent readback found HTTP 404, no Worker, no secrets,
  and no Container application. The registry held exactly the 12 reported
  refused objects: nine snapshots and three singleton artifacts; none were
  `accepted-still-listed`.

The PR's CI passed the Postgres gate, floor and latest Eden legs, and the
separate socket-free sandbox build. The sandbox proof retains its reviewed
Eve `1.7.0` / World `5.5.2` pair rather than following the latest fixture.
Disposable Eve `1.8.0` and `1.9.0` projects with Postgres World `5.5.3` and
`just-bash` `3.6.2` passed install, typecheck, production build and server
syntax checks. Eve `1.8.0` has preflight version/pairing coverage but no
separate CI or live fixture. No upgrade from a pre-5.0 Postgres database
was tested.

## Cloudflare check for release 0.17.1 (2026-12-03)

`pnpm run check:live` passed all 18 steps on
[`a1507403`](https://github.com/moinulmoin/eden/commit/a15074039b2c6daf35b4de9600a920b58ef4ce2e).
The run used macOS, Docker `29.8.2`, Node `24.22.3`, `cf` `1.0.0-rc.6`
with an OAuth login, and the workspace Cloudflare World (`0.17.0`).
`CLOUDFLARE_API_TOKEN` was not set and telemetry was off. It ran from
`16:43:41Z` to `17:12:42Z` on `eden-live-20261203-469a0ef9`, from Eve
`0.91.0` to `1.7.0`.

- Preflight passed 14 checks without warnings in 581.4 seconds. The
  fresh deploy took 244.9 seconds. `cf deploy` exited 1 after six refused
  reads injected by the harness; Eden finished the deploy.
- The same-Eve update took 294.7 seconds and passed `VAL-LIFE-007`: the
  superseded image was deleted by its tag after promotion. The Eve `1.7.0`
  deploy took 254.5 seconds. Both updates reported `EVE_UPDATE_IN_FLIGHT`
  and completed. The first session kept its earlier turns and file through
  both updates, and a new session ran bash on Eve `1.7.0`. Eve logged no
  `queueAuthMode` warning.
- The first session kept its file after sleep and wake. After 165 seconds
  idle, health returned in 3.8 seconds and the server was 6 seconds old.
- Destroy took 44 seconds. Independent readback took 32.7 seconds and
  found HTTP 404, no Worker, no secrets, and no Container application.
  The catalog held exactly the 15 reported objects: 12 `refused-snapshot`
  and three `refused-singleton-artifact`, with none `accepted-still-listed`.

## Eve 1.7.0 and Postgres World 5.5.2 checks (2026-12-03)

Compared the published Eve `1.6.1` and `1.7.0` packages and Postgres World
`5.5.1` and `5.5.2`. Eve still bundles Workflow core `5.8.0` and World
`5.4.0`. Postgres World still uses World `5.4.1`. The Eve floor and World
pairing checks are unchanged.

- Eve `1.7.0` adds configurable history compaction and uses OpenAI's
  encrypted compaction by default on OpenAI Responses models. Session
  projections drop abandoned model attempts. Following a session through
  `eve/server` now checks that it is available; bounded reads are unchanged.
  The production start command and HTTP health and session routes still
  use the same contract.
- Postgres World `5.5.2` keeps the same compiled World and `bootstrap`
  entry points. Bootstrap now applies missing migrations in journal order
  under a database lock. Migration `0034` corrects invocation and snapshot
  timestamp column types on older databases. The Helm web UI is optional
  and is not part of either Eden target.
- On Node `24.22.3`, `npx eve@1.7.0 init my-agent --non-interactive`
  succeeded. The generated project still pins `engines.node` to `26.x`.
- On macOS with Node `24.22.3` and pnpm `11.21.0`, the workspace frozen
  install, build, typecheck, lint, and 312 focused CLI tests passed.
  The latest fixture also passed a frozen install, typecheck, and production
  build. Its `.output/server/index.mjs` passed `node --check`.

## Cloudflare check for release 0.17.0 (2026-12-03)

`pnpm run check:live` passed all 18 steps on
[`be161821`](https://github.com/moinulmoin/eden/commit/be1618218a3c027b2f22970035952e13be6e6256).
The run used macOS, Docker `29.8.2`, Node `24.22.3`, `cf` `1.0.0-rc.6`
with an OAuth login, and the workspace Cloudflare World (`0.16.0`).
`CLOUDFLARE_API_TOKEN` was not set and telemetry was off. It ran from
`12:23:04Z` to `12:52:12Z` on `eden-live-20261203-561ff1a8`, from Eve
`0.91.0` to `1.6.1`.

- Preflight passed 14 checks without warnings in 395.1 seconds. The
  fresh deploy took 270.9 seconds. `cf deploy` exited 1 after six refused
  reads injected by the harness; Eden finished the deploy.
- The same-Eve update took 269.3 seconds and passed `VAL-LIFE-007`:
  the superseded image was deleted by its tag after promotion. The
  deploy on Eve `1.6.1` took 410.3 seconds. The first session kept its
  earlier turns and file through both deploys, and a new session ran
  bash on Eve `1.6.1`. Eve logged no `queueAuthMode` warning.
- The first session kept its file after sleep and wake. After 165 seconds
  idle, health returned in 8.4 seconds and the server was 5 seconds old.
- Destroy took 42.5 seconds. Independent readback took 27.7 seconds and
  found HTTP 404, no Worker, no secrets, and no Container application.
  The catalog held exactly the 18 reported objects: 15
  `refused-snapshot` and three `refused-singleton-artifact`, with none
  `accepted-still-listed`.

## Eve 1.6.1 and Postgres World 5.5.1 checks (2026-12-03)

Compared the published Eve `1.5.0`, `1.6.0` and `1.6.1` packages and
Postgres World `5.5.0` and `5.5.1`. Eve still bundles Workflow core
`5.8.0` and World `5.4.0`. Postgres World now uses World `5.4.1`; that
patch changes its test helpers, not the production World interface. The
Eve version floor and the World pairing checks are unchanged.

- Eve `1.6.0` adds channel subscriptions and changes the experimental MCP
  event tools. Eve `1.6.1` cuts duplicate reads when a channel sends to a
  resolved session and when a client reads its stream. Neither changes the
  health route or the production server entry point Eden uses.
- On macOS with Node `24.22.3`, `eve init --non-interactive` for
  `1.5.0` and `1.6.1` both generated projects with Node `26.x`. The
  new scaffold pins the newer Eve range and no longer ignores
  `.env.example`.
- On one disposable Postgres 16 database, `bootstrap` from `5.5.0`
  and then `5.5.1` twice all exited 0. The Workflow and Graphile schemas
  did not change between runs. The `bootstrap` entry point is unchanged.

## Cloudflare check for the public Docker target change (2026-12-02)

`pnpm run check:live` passed all 18 steps on
[`85c6745c`](https://github.com/moinulmoin/eden/commit/85c6745c60e5576e429625727b137a6deba15917),
the code under test before this record was added. The run used macOS,
Docker `29.8.2`, Node `24.22.3`, and `cf` `1.0.0-rc.6` with an OAuth login.
`CLOUDFLARE_API_TOKEN` was not set. It ran from `17:16:27Z` to `17:32:26Z`
on target `eden-live-20261202-12c464f5`, from Eve `0.91.0` to `1.5.0`.

- Preflight passed 14 checks with no warnings. The interrupted fresh deploy
  took 197.7 seconds, the same-Eve update 154.4 seconds, and the Eve upgrade
  178.9 seconds. The update passed `VAL-LIFE-007`: the superseded image tag
  was deleted after promotion.
- The session and its file survived both updates and sleep. After 165
  seconds idle, the first health request took 5.3 seconds and the server
  process was 7 seconds old.
- Destroy took 45.2 seconds. The readback took 7.5 seconds and found HTTP
  404, no Worker, no secrets, and no Container application. The registry
  held only the 15 reported objects: 12 `refused-snapshot` and three
  `refused-singleton-artifact`, with none `accepted-still-listed`.

## Live check for release 0.16.0 (2026-11-27)

Run on macOS with Docker `29.8.2`, Node `24.22.3`, against the maintainer's
Cloudflare account, with `cf` `1.0.0-rc.6` and an OAuth login, on main at
`35113bf`. `CLOUDFLARE_API_TOKEN` was not set. The `0.16.0` release commit
differs from `35113bf` only by version numbers, the lockfile, the
changelog, and this record.

Full run of `pnpm run check:live`, target `eden-live-20261127-c9b4c7a2`,
`21:01:02Z` to `21:24:54Z`, Eve `0.91.0` to `1.5.0`, Eden and its runtime
built from this workspace, the World packed from this workspace (version
`0.15.2`), a 90-second idle window, telemetry off. All 18 steps passed on
the first run.

- `eden preflight` passed 14 checks with no warnings in 359 seconds.
- `cf deploy` was interrupted and exited 1 after 6 refused reads of the
  uploaded version. Eden then ran `cf containers applications create` and
  `cf workers triggers deploy`, both exit 0, and the fresh deploy took 295
  seconds.
- The same-version update took 159 seconds and the deploy on Eve `1.5.0`
  255 seconds, on the same URL. Both carried `EVE_UPDATE_IN_FLIGHT`. The
  update reported `VAL-LIFE-007` passed: `The superseded image was deleted
  from the registry by its tag after promotion.`
- The first session answered after each deploy and after the sleep, with its
  earlier turns in its stream and its file intact. A new session started
  after the update, and one ran bash on Eve `1.5.0` after the upgrade.
  After 165 seconds with no requests the first health request took 11.8
  seconds, and the server process was 10 seconds old.
- No `queueAuthMode` line on Eve `1.5.0`. An unauthenticated session request
  got `401`, and the two workflow queue routes answered `404`.
- `eden destroy` passed in 66 seconds and reported 15 kept objects: 12
  `refused-snapshot` and 3 `refused-singleton-artifact`, none of them
  `accepted-still-listed`.
- The check's catalog read found those 15 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

The three packages were packed from the release tree and compared with
`0.15.2` on npm. `@moinulmoin/eden-runtime-cloudflare` and
`@moinulmoin/eden-world-cloudflare` differ only in `package.json`: the
version, and for the runtime the World pin. `@moinulmoin/eden` differs in
its code, `README.md`, `SKILL.md`, and `package.json`, where the runtime
pin and `cf` `1.0.0-rc.6` changed.

## Registry tag deletes from Eden (2026-11-27)

Run on macOS with Docker `29.8.2` and Node `24.22.3`, with `cf`
`1.0.0-rc.6` and an OAuth login; `CLOUDFLARE_API_TOKEN` was not set.

- On a disposable repository with one pushed image (a 2 MB layer of its
  own), Eden's kind of request, `DELETE` of the tag's manifest, got `204`
  in 2 seconds. 22 seconds later the listing was empty, and a `GET` of the
  tag's and the digest's manifest each got `404` `MANIFEST_UNKNOWN`.
- `PUT /v2/gc/layers`, the request `cf containers images delete` sends
  after its tag delete, got no response headers three times: within 90
  seconds on its own, within 5 seconds, and within 300 seconds. A `HEAD` of
  the deleted image's layer blob answered `200` 1, 3, 5, 9 and 13.5 minutes
  after the tag delete, before and after those requests.
- The full `pnpm run check:live` passed all 18 steps at `5dd6c0e`, on
  target `eden-live-20261127-c0ab18df` (`11:41:41Z` to `12:00:43Z`), from
  Eve `0.91.0` to `1.5.0`. The same-version update took 135.3 seconds and
  passed `VAL-LIFE-007` with no warning; the run at `7c44519`, with cf's
  tag delete, took 257 seconds. Destroy took 47.4 seconds, against 299
  seconds at `c2320ea`. Destroy reported 15 kept objects (12
  `refused-snapshot`, 3 `refused-singleton-artifact`, none
  `accepted-still-listed`), and the registry listed nothing else for the
  target.

## cf 1.0.0-rc.6 (2026-11-27)

Run on macOS with Docker `29.8.2` and Node `24.22.3`, with `cf`
`1.0.0-rc.6` and an OAuth login; `CLOUDFLARE_API_TOKEN` was not set.

- `cf auth whoami` with `CLOUDFLARE_API_BASE_URL` set to a local listener
  sent `GET` requests for `/accounts?page=1`, `/memberships?page=1` and
  `/user`, each with the login's bearer token and the user agent
  `cf-cli/1.0.0-rc.6`, and exited 0. Eden's token capture takes the first.
- The full `pnpm run check:live` passed all 18 steps at `4ef2df0`, on
  target `eden-live-20261127-44f22796` (`10:18:04Z` to `10:40:25Z`), from
  Eve `0.91.0` to `1.5.0`. The interrupted first deploy was finished with
  `containers applications create` and `workers triggers deploy`. The
  same-version update passed `VAL-LIFE-007` with no warning. Destroy
  reported 18 kept objects (15 `refused-snapshot`, 3
  `refused-singleton-artifact`, none `accepted-still-listed`), and the
  registry listed nothing else for the target.
- `eden preflight` with `CLOUDFLARE_ACCOUNT_ID` set to an account the login
  does not have stopped after 1.5 seconds with
  `VAL-CLI-007-CLOUDFLARE-ACCESS` and exit code 1, before it built
  anything.

## Same-version update cleanup fix (2026-11-26)

Run on macOS with Docker `29.8.2` and Node `24.22.3`, with `cf`
`1.0.0-rc.2` and an OAuth login; `CLOUDFLARE_API_TOKEN` was not set.

- With temporary logging of each registry request, a run on Eve `0.91.0`
  (deploy, same-version update, destroy; target
  `eden-live-20261126-7371820d`) showed which step failed. The listing and
  the `HEAD` of the replaced image's tag got `200`, and the tag named the
  recorded digest. `cf containers images delete --force` printed nothing and
  was stopped at its 120 second limit. The next listing no longer had the tag
  or the image's `sha256:` entry.
- After its tag delete, cf sends `PUT /v2/gc/layers` to the registry, with
  no time limit; `1.0.0-rc.6` sends the same request. That request, sent on
  its own with a fresh registry credential, got no response headers within
  301 seconds.
- The full `pnpm run check:live` then passed all 18 steps at `c2320ea`, on
  target `eden-live-20261126-503cec25` (`11:55:24Z` to `12:17:05Z`): the
  same-version update on Eve `0.91.0` passed `VAL-LIFE-007` with no
  warning, then the upgrade to Eve `1.5.0`, the sleep and wake, and
  destroy. Destroy reported 18 kept objects (14 `refused-snapshot`, 4
  `refused-singleton-artifact`, none `accepted-still-listed`), and the
  registry listed nothing else for the target.
- After review, a cf that ran out of time counts only once it has stopped,
  and only with `404` `MANIFEST_UNKNOWN` for a `GET` of the tag's and the
  digest's manifest. A `HEAD` of an unknown tag or digest got `404` with no
  body, and a `GET` got
  `{"errors":[{"code":"MANIFEST_UNKNOWN","message":"manifest unknown","detail":{"Tag":"<entry>"}}]}`.
  A `GET` of a listed manifest got `200`, with the manifest media types or
  `application/json` in `Accept`.
- The full `pnpm run check:live` passed all 18 steps again at `7c44519`, on
  target `eden-live-20261126-88b9a315` (`12:33:59Z` to `12:55:05Z`). The
  same-version update passed `VAL-LIFE-007` with no warning, and ended on
  Eve `1.5.0`. The update took 257 seconds; passing runs before 2026-11-22
  took 99 to 176. The output does not say which branch passed, and the
  added time matches cf's 120 second limit. Destroy reported 15 kept
  objects (12 `refused-snapshot`, 3 `refused-singleton-artifact`, none
  `accepted-still-listed`), and the registry listed nothing else.

## Eve 1.5.0 and Postgres World 5.5.0 checks (2026-11-26)

Run on macOS with Docker `29.8.2`, Postgres `16.16` in Docker, and Node
`24.22.3`, on main at `184ba9d` with the fixture change (commit
`ba4d81f`). That commit changes no Eden code.

What the new versions change for Eden, from the published `eve` `1.3.0`,
`1.4.0`, `1.5.0` and `@workflow/world-postgres` `5.4.1`, `5.4.2`,
`5.5.0` packages, unpacked and compared:

- Eve `1.5.0` bundles `@workflow/core` `5.8.0`, `@workflow/world` `5.4.0`
  and `@workflow/world-local` `5.6.0`; `1.4.0` still bundles `5.7.0`,
  `5.3.0` and `5.5.0`. `@workflow/world-postgres` `5.5.0` pins
  `@workflow/world` `5.4.0`. Eve's runtime dependencies (nitro, rolldown,
  undici) and its World validation are unchanged.
- `@workflow/core` `5.8.0` makes no World call that `5.7.0` did not. It
  creates runs at the World's declared spec version and asks for rate limit
  support only for spec 10. Eve `1.5.0` no longer sets
  `WORKFLOW_SPEC_VERSION=9`. The Cloudflare World declares spec 8.
- Eve `1.4.0` parks a turn and cancels a connection event subscription that
  an earlier Eve started, on a World without deployment affinity. The guard
  returns at once when the World declares `deploymentAffinity`, as the
  Cloudflare World does.
- The Worker reserves `/__eden/` and refuses only
  `/.well-known/workflow/v1/flow` and `/step` from the internet. Nothing
  under `/eve/v1/`, which Eve `1.5.0` reserves, is routed or blocked by
  Eden.
- `5.4.2` changes the executor and queue modules only. `5.5.0` adds
  migration `0033_add_rate_limits` (table `workflow.workflow_rate_limits`)
  and declares spec 10. `bootstrap` is unchanged in both.
- `npx eve@1.5.0 init` writes the same project as `1.3.0` apart from the
  Eve version, with `engines.node` `26.x`.

Checks:

- Frozen install, build, typecheck, lint and test: 14 files, 635 passed, 7
  skipped.
- `pnpm run compat:eve:local` passed both legs on `floor` (`0.91.0` with
  `5.0.5`) and `latest` (`1.5.0` with `5.5.0`), with
  `EVE_WORLD_PAIRING` passed in both. No model key was set, so the model
  and tool eval was skipped.
- On one empty database, `bootstrap` from `5.4.1` then `5.5.0` twice, then
  `5.4.1` again, all exited 0. After `5.4.1` the database had 33 World
  migrations; after `5.5.0` it had 34 and the rate limit table. Graphile
  Worker stayed at 18 migrations.
- On a local Postgres World, a project started on Eve `0.91.0` with
  `5.0.5`, and a session ran bash and wrote a file. The project was upgraded
  in place to Eve `1.5.0` with `5.5.0` and its `bootstrap`. Two messages to
  the old session's ID got HTTP 409
  `{"code":"session_stranded","error":"This session is no longer available.","ok":false,"eveVersion":"0.91.0"}`.
  Eve logged `Skipping replay of stranded session run …`, and a new session
  ran bash. The old session's runs are at spec 8, the new one's at spec 10.

Two runs of `pnpm run check:live` against the maintainer's Cloudflare
account at `ba4d81f`, with `cf` `1.0.0-rc.2` and an OAuth login;
`CLOUDFLARE_API_TOKEN` was not set. Both failed at the same step, before the
upgrade to Eve `1.5.0`:

- Targets `eden-live-20261126-7f5b7a8c` (`10:50:36Z` to `11:03:15Z`) and
  `eden-live-20261126-d6822f30` (`11:04:18Z` to `11:17:31Z`), Eve
  `0.91.0`, the World packed from this workspace (`0.15.2`).
- Preflight, the interrupted fresh deploy, the `401` and `404` checks, and a
  session that ran bash passed in both.
- The same-version update on Eve `0.91.0` was promoted but reported
  `EVE_SUPERSEDED_IMAGE_NOT_DELETED` and no `VAL-LIFE-007`, so the check
  failed it. The last run that passed this step was on 2026-11-22.
- `eden destroy` then ended each target. The URL returned 404, and the
  check found no Worker, no secrets and no Container application. Each kept 8
  registry objects (6 `refused-snapshot`, 2 `refused-singleton-artifact`),
  and the registry listed nothing else.

Not run: the live upgrade to Eve `1.5.0` on Cloudflare, and a project on the
Postgres World deployed to Cloudflare.

## Live check for release 0.15.2 (2026-11-22)

Run on macOS with Docker `29.8.2`, Node `24.22.3`, against the maintainer's
Cloudflare account, with `cf` `1.0.0-rc.2` and an OAuth login, on main at
`0138af6`. `CLOUDFLARE_API_TOKEN` was not set. The `0.15.2` release commit
differs from `0138af6` only by version numbers, the lockfile, the
changelog, and this record.

Full run of `pnpm run check:live`, target `eden-live-20261122-d3e34dc1`,
`23:18:03Z` to `23:34:11Z`, Eve `0.91.0` to `1.3.0`, Eden and its runtime
built from this workspace, the World packed from this workspace (version
`0.15.1`), a 90-second idle window. All 18 steps passed on the first run.

- `eden preflight` passed 14 checks with no warnings in 141 seconds.
- `cf deploy` was interrupted and exited 1 after 5 refused reads of the
  uploaded version. Eden then ran `cf containers applications create` and
  `cf workers triggers deploy`, both exit 0, and the fresh deploy took 164
  seconds.
- The same-version update took 141 seconds and the deploy on Eve `1.3.0`
  172 seconds, on the same URL. Both carried `EVE_UPDATE_IN_FLIGHT`. The
  update reported `VAL-LIFE-007` passed: `The superseded image was deleted
  from the registry by its tag after promotion.`
- The first session answered after each deploy and after the sleep, with its
  earlier turns in its stream and its file intact. A new session started
  after the update, and one ran bash on Eve `1.3.0` after the upgrade.
  After 165 seconds with no requests the first health request took 3.9
  seconds, and the server process was 5 seconds old.
- No `queueAuthMode` line on Eve `1.3.0`. An unauthenticated session request
  got `401`, and the two workflow queue routes answered `404`.
- `eden destroy` ended in 45 seconds and reported 12 objects in
  `EVE_REGISTRY_OBJECTS_KEPT`: 9 `refused-snapshot` and 3
  `refused-singleton-artifact`, none of them `accepted-still-listed`.
- The check's catalog read found those 12 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

The check does not set up what the three runtime fixes in `0.15.2` handle:
a replaced container still running 10 seconds after it was told to stop, a
queued step sent to a Container object on the release before the World
object's, or a Container object woken on the release before. Tests with
stand-ins for Cloudflare show them. The `0.15.2` packages from npm were not
deployed.

The three packages were packed from the release tree and compared with
`0.15.1` on npm. `@moinulmoin/eden` and `@moinulmoin/eden-world-cloudflare`
differ only in `package.json`: the version, and for `@moinulmoin/eden` the
runtime pin. `@moinulmoin/eden-runtime-cloudflare` also differs in
`eden-eve-host-worker.mjs`, `eve-host-runtime.js`, and
`eve-host-runtime.d.ts`.

## Postgres World 5.4.1 checks (2026-11-22)

Run on macOS with Docker `29.8.2`, Postgres `16.16` in Docker, and Node
`24.22.3`, on main at `d33d560` with the fixture change, without
Cloudflare credentials. No live Cloudflare run was made: the Eden leg
removes `@workflow/world-postgres` from the project, so the Cloudflare path
does not load it. No project with the Postgres World was deployed to
Cloudflare.

- The compatibility gate passed both legs for both fixtures: Eve `0.91.0`
  with `@workflow/world-postgres` `5.0.5`, and Eve `1.3.0` with `5.4.1`.
  `EVE_WORLD_PAIRING` passed in both. No model key was set, so the model
  and tool eval was skipped.
- The published `5.4.0` and `5.4.1` packages were unpacked and compared.
  The migrations and the `bootstrap` binary are the same. The code changes
  are in the queue, storage, retention, run lease, job lease, and Kubernetes
  backlog modules. A zero-retention run's data is now deleted after its
  final write commits, and that write also adds a backstop job on a new
  Graphile Worker task, `<jobPrefix>purge`. Queries now use
  `GRAPHILE_WORKER_SCHEMA` everywhere. A new `skipWorkers` option, or
  `WORKFLOW_POSTGRES_SKIP_WORKERS=1`, starts the World without workers.
  Eden sets neither variable.
- `5.4.1` still pins `@workflow/world` `5.3.0`, the version Eve `1.3.0`
  bundles, and `graphile-worker` `0.16.6`. It moves `@workflow/world-local`
  to `5.5.1` and `@workflow/errors` to `5.1.5`. `@workflow/errors` `5.1.5`
  adds `DynamicWorkflowsNotEnabledError`; `@workflow/world-local` `5.5.1`
  changes only that dependency.
- On one empty database, `bootstrap` from `5.4.0`, then from `5.4.1`
  twice, then from `5.4.0` again all exited 0. After each run the database
  had 33 World migrations and 18 Graphile Worker migrations applied, and
  `pg_dump --schema-only` printed the same schema, apart from the random
  key on its `\restrict` line. No run data was in that database.
- Both versions declare `queueAuthMode: "skip"`, and declare deployment
  affinity only when `deploymentId` or `WORKFLOW_POSTGRES_DEPLOYMENT_ID` is
  set. Eden sets neither.

## Eve 1.3.0 checks and live check (2026-11-22)

Run on macOS with Docker `29.8.2` and Node `24.22.3`, on the branch that
moves the latest fixture to Eve `1.3.0`, at `8a98aeb`. That branch changes
no Eden code: it is main at `afd16a5` plus the fixture pin and docs.

What `1.3.0` changes for sessions:

- The published `1.2.0` and `1.3.0` packages were unpacked and compared.
  The only change to session handling is in
  `execution/legacy-session/inbox.js`: before it resumes a pre-1.0 session
  that never moved to a 1.0 inbox, Eve now calls
  `assertRunnableSessionOwner`. That function returns at once when the World
  declares `capabilities.deploymentAffinity` as `true`. The files that
  route session messages, `session-inbox/owner.js`, `session-inbox/resume.js`,
  and `workflow-runtime.js`, are byte-identical. Eve's notes link this fix
  to vercel/eve#6646 and vercel/eve#6653.
- Both versions bundle `@workflow/core` `5.7.0`, `@workflow/world`
  `5.3.0`, and `@workflow/world-local` `5.5.0`. The other changes are a
  Solid binding, a lazily loaded MCP client, custom skill scopes, a build fix
  for nested extension mounts, and version stamps.
- The Cloudflare World declares `deploymentAffinity: true` on its World
  object and in `eden.capabilities` in its `package.json`; the published
  `0.11.2` already has both. The Postgres World declares affinity only with a
  deployment ID, which Eden does not set.
- `npx eve@1.3.0 init` writes the same project as `1.2.0` apart from the Eve
  version.

On a local Postgres World (Postgres 16 in Docker), two projects started on
Eve `0.91.0` with `@workflow/world-postgres` `5.0.5`. In each, a session ran
bash and wrote a file. Each project was then upgraded in place, one to Eve
`1.2.0` and one to `1.3.0`, both with World `5.4.0` and its `bootstrap`.

- On both versions, two messages to the old session's ID got HTTP 409
  `{"code":"session_stranded","error":"This session is no longer available.","ok":false,"eveVersion":"0.91.0"}`.
- On both versions, Eve logged `Skipping replay of stranded session run …
  (owner eve 0.91.0, current …)`, and a new session ran bash.

The local gate, `pnpm run compat:eve:local`, passed both legs on `floor`
(`0.91.0`) and `latest` (`1.3.0`), with `EVE_WORLD_PAIRING` passed in
both.

Full run of `pnpm run check:live` against the maintainer's Cloudflare
account, with `cf` `1.0.0-rc.2` and an OAuth login; `CLOUDFLARE_API_TOKEN`
was not set. Target `eden-live-20261122-604f32c8`, `18:11:12Z` to
`18:27:15Z`, Eve `0.91.0` to `1.3.0`, the World packed from this workspace
(version `0.15.1`), a 90-second idle window. All 18 steps passed on the
first run.

- `eden preflight` passed 14 checks with no warnings in 102 seconds.
- `cf deploy` was interrupted and exited 1 after 5 refused reads of the
  uploaded version. Eden then ran `cf containers applications create` and
  `cf workers triggers deploy`, both exit 0, and the fresh deploy took 178
  seconds.
- The same-version update took 168 seconds and the deploy on Eve `1.3.0`
  191 seconds, on the same URL. Both carried `EVE_UPDATE_IN_FLIGHT`. The
  update reported `VAL-LIFE-007` passed.
- The session started on Eve `0.91.0` answered after each deploy and after
  the sleep, with its earlier turns in its stream and its file intact. A new
  session started after the update, and one ran bash on Eve `1.3.0` after
  the upgrade. After 165 seconds with no requests the first health request
  took 4.8 seconds, and the server process was 7 seconds old.
- No `queueAuthMode` line on Eve `1.3.0`. An unauthenticated session request
  got `401`, and the two workflow queue routes answered `404`.
- `eden destroy` ended in 53 seconds and reported 15 registry objects it
  could not delete: 12 `refused-snapshot` and 3
  `refused-singleton-artifact`, none of them `accepted-still-listed`.
- The check's catalog read found those 15 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

Not run: a message to a pre-1.0 session through a channel address, which is
the path the `1.3.0` fix changes; Eve `1.3.0` with Eve's local World on
Cloudflare; and a project on the Postgres World deployed to Cloudflare.

## Live check with Eve 1.2.0 (2026-11-22)

Run on macOS with Docker `29.8.2`, Node `24.22.3`, against the maintainer's
Cloudflare account, with `cf` `1.0.0-rc.2` and an OAuth login, on the
branch that moves the latest fixture to Eve `1.2.0`, at `8c005d8`.
`CLOUDFLARE_API_TOKEN` was not set. That branch changes no Eden code: it is
main at `9d4cf73` plus the fixture pin and docs.

Full run of `pnpm run check:live`, target `eden-live-20261122-f638f0c3`,
`17:29:34Z` to `17:44:03Z`, Eve `0.91.0` to `1.2.0`, the World packed from
this workspace (version `0.15.1`), a 90-second idle window. All 18 steps
passed on the first run.

- `eden preflight` passed 14 checks with no warnings in 86 seconds.
- `cf deploy` was interrupted and exited 1 after 5 refused reads of the
  uploaded version. Eden then ran `cf containers applications create` and
  `cf workers triggers deploy`, both exit 0, and the fresh deploy took 164
  seconds.
- The same-version update took 105 seconds and the deploy on Eve `1.2.0`
  183 seconds, on the same URL. Both carried `EVE_UPDATE_IN_FLIGHT`. The
  update reported `VAL-LIFE-007` passed: `The superseded image was deleted
  from the registry by its tag after promotion.`
- The first session answered after each deploy and after the sleep, with its
  earlier turns in its stream and its file intact. A new session started
  after the update, and one ran bash on Eve `1.2.0` after the upgrade.
  After 165 seconds with no requests the first health request took 7.3
  seconds, and the server process was 8 seconds old.
- No `queueAuthMode` line on Eve `1.2.0`. An unauthenticated session request
  got `401`, and the two workflow queue routes answered `404`.
- `eden destroy` ended in 50 seconds and reported 12 objects in
  `EVE_REGISTRY_OBJECTS_KEPT`: 9 `refused-snapshot` and 3
  `refused-singleton-artifact`, none of them `accepted-still-listed`.
- The check's catalog read found those 12 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

Eve `1.2.0` with Eve's local World was not run on Cloudflare, and no project
on the Postgres World was deployed to Cloudflare.

## Live check for the eden#28 review follow-ups (2026-11-21)

Run on macOS with Node `24.22.3`, against the maintainer's Cloudflare
account, with `cf` `1.0.0-rc.2` and an OAuth login, at `cccff20`.
`CLOUDFLARE_API_TOKEN` was not set.

Full run of `pnpm run check:live`, target `eden-live-20261121-2ce477cd`,
`16:17:16Z` to `16:32:10Z`, Eve `0.91.0` to `1.1.0`, the World packed
from this workspace. All 18 steps passed on the first run. `eden destroy`
reported 12 objects in `EVE_REGISTRY_OBJECTS_KEPT`, none of them
`accepted-still-listed`, and the check found nothing else of the target.

A second full run at `b8d36a9`, after the change to what an object stops
when it wakes: target `eden-live-20261121-426fe222`, `16:44:28Z` to
`16:58:34Z`, all 18 steps on the first run, 12 objects kept by destroy and
none `accepted-still-listed`.

Neither run reaches any of the three changes. It cannot make a container
slow to stop, and it has no way to hold a Container object on the replaced
release while the World object is on the new one. They show that the
deploy, update, upgrade, sleep and destroy still work with the World object
stamping its deliveries.

## Live check for release 0.15.1 (2026-11-21)

Run on macOS with Docker `29.8.2`, Node `24.22.3`, against the maintainer's
Cloudflare account, with `cf` `1.0.0-rc.2` and an OAuth login, on main at
`a80bd02`. `CLOUDFLARE_API_TOKEN` was not set. The `0.15.1` release commit
differs from `a80bd02` only by version numbers, the lockfile, the
changelog, and docs.

Full run of `pnpm run check:live`, target `eden-live-20261121-f9303b8a`,
`15:15:04Z` to `15:28:51Z`, Eve `0.91.0` to `1.1.0`, the World packed from
this workspace (version `0.15.0`), a 90-second idle window. All 18 steps
passed on the first run.

- `eden preflight` passed 14 checks with no warnings in 81 seconds.
- `cf deploy` was interrupted and exited 1 after 5 refused reads of the
  uploaded version. Eden then ran `cf containers applications create` and
  `cf workers triggers deploy`, both exit 0, and the fresh deploy took 153
  seconds.
- The same-version update took 100 seconds and the deploy on Eve `1.1.0`
  170 seconds, on the same URL. Both carried `EVE_UPDATE_IN_FLIGHT`. The
  update reported `VAL-LIFE-007` passed: `The superseded image was deleted
  from the registry by its tag after promotion.`
- The first session answered after each deploy and after the sleep, with its
  earlier turns in its stream and its file intact. A new session started
  after the update, and one ran bash on Eve `1.1.0` after the upgrade.
  After 165 seconds with no requests the first health request took 5.7
  seconds, and the server process was 7 seconds old.
- No `queueAuthMode` line on Eve `1.1.0`. An unauthenticated session request
  got `401`, and the two workflow queue routes answered `404`.
- `eden destroy` ended in 45 seconds and reported 12 objects in
  `EVE_REGISTRY_OBJECTS_KEPT`: 9 `refused-snapshot` and 3
  `refused-singleton-artifact`, none of them `accepted-still-listed`.
- The check's catalog read found those 12 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

The run did not reach what `0.15.1` changed in refusals: no two commands
ran at once on one name, no name near the 63-character cut was used, and
destroy ran while the Worker existed. The `0.15.1` packages from npm were
not deployed.

## Postgres World 5.4.0 checks (2026-11-21)

Run on macOS with Docker and Postgres 16, Node `24.22.3`, on main at
`4367232` with the fixture change, without Cloudflare credentials. No live
Cloudflare run was made: the Eden leg removes `@workflow/world-postgres`
from the project, so the Cloudflare path does not load it. No project with
the Postgres World was deployed to Cloudflare.

- The compatibility gate passed both legs for both fixtures: Eve `0.91.0`
  with `@workflow/world-postgres` `5.0.5`, and Eve `1.1.0` with `5.4.0`.
  `EVE_WORLD_PAIRING` passed in both.
- The published `5.4.0` and `5.3.0` packages were unpacked and compared.
  Unlike `5.3.0`, `5.4.0` changes code: the queue, storage, streamer,
  retention, and run lease modules, and startup recovery, which now skips
  runs parked on a hook or a wait. It adds migration
  `0032_add_run_wake_pending`, a `./kubernetes` export, a Helm chart, and a
  `workflow-postgres-prune` binary. Eden uses none of the three additions.
- `5.4.0` pins `@workflow/world` `5.3.0`, `@workflow/world-local` `5.5.0`,
  and `@workflow/errors` `5.1.4`. Eve `1.1.0` bundles `@workflow/world`
  `5.2.2`. `@workflow/world` `5.3.0` adds an optional `runs.deleteDataMany`
  method to the World interface.
- The `bootstrap` binary Eden runs before a publish keeps its name. On one
  empty database, `bootstrap` from `5.3.0` and then from `5.4.0` both
  exited 0, and the `wake_pending` column on `workflow.workflow_runs`
  existed only after the second. A second `5.4.0` run and a later `5.3.0`
  run also exited 0. No run data was in that database.
- Both versions declare `queueAuthMode: "skip"`, and declare deployment
  affinity only when `deploymentId` or `WORKFLOW_POSTGRES_DEPLOYMENT_ID` is
  set. Eden sets neither.

## Live check for release 0.15.0 (2026-11-20)

Run on macOS with Docker `29.8.2`, Node `24.22.3`, against the maintainer's
Cloudflare account, with `cf` `1.0.0-rc.2` and an OAuth login, on main at
`0993cb4`. `CLOUDFLARE_API_TOKEN` was not set. The `0.15.0` release commit
differs from `0993cb4` only by version numbers, the lockfile, the
changelog, and docs.

Full run of `pnpm run check:live`, target `eden-live-20261120-8f8a0028`,
`19:20:02Z` to `19:36:06Z`, Eve `0.91.0` to `1.1.0`, the World packed from
this workspace (version `0.14.0`), a 90-second idle window. All 18 steps
passed on the first run.

- `eden preflight` passed 14 checks with no warnings in 119 seconds.
- `cf deploy` was interrupted and exited 1 after 5 refused reads of the
  uploaded version. Eden then ran `cf containers applications create` and
  `cf workers triggers deploy`, both exit 0, and the fresh deploy took 174
  seconds.
- The same-version update took 123 seconds and the deploy on Eve `1.1.0`
  198 seconds, on the same URL. Both carried `EVE_UPDATE_IN_FLIGHT`. The
  update reported `VAL-LIFE-007` passed: `The superseded image was deleted
  from the registry by its tag after promotion.`
- The first session answered after each deploy and after the sleep, with its
  earlier turns in its stream and its file intact. A new session started
  after the update, and one ran bash on Eve `1.1.0` after the upgrade.
  After 165 seconds with no requests the first health request took 9.9
  seconds, and the server process was 5 seconds old.
- No `queueAuthMode` line on Eve `1.1.0`. An unauthenticated session request
  got `401`, and the two workflow queue routes answered `404`.
- `eden destroy` ended in 52 seconds and reported 15 objects in
  `EVE_REGISTRY_OBJECTS_KEPT`: 12 `refused-snapshot` and 3
  `refused-singleton-artifact`, none of them `accepted-still-listed`.
- The check's catalog read found those 15 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

The `0.15.0` packages from npm were not deployed.

## Live check for the move to cf (2026-11-20)

Run on macOS with Docker `29.8.2`, Node `24.22.3`, against the maintainer's
Cloudflare account, with `cf` `1.0.0-rc.2` and an OAuth login, on branch
`eden-19/cf-cli`. From `331ff53` on, Eden reads Cloudflare's API itself and
takes the login's token from `cf`. `CLOUDFLARE_API_TOKEN` was not set, so
every API read in these runs used that token.

At `8612338`, where the listener that takes the token keeps its port until
`cf` has exited, and with Eve `1.1.0` as the latest fixture:

- Full run of `pnpm run check:live`, target `eden-live-20261120-e2e38459`,
  `17:41:53Z` to `17:55:44Z`, Eve `0.91.0` to `1.1.0`. All 18 steps
  passed. Preflight passed 14 checks in 75 seconds. `cf deploy` was
  interrupted and exited 1 after 5 refused reads; Eden ran
  `cf containers applications create` and `cf workers triggers deploy`,
  both exit 0, and the fresh deploy took 170 seconds. The update took 119
  seconds and the deploy on Eve `1.1.0` 170 seconds. `eden destroy` took 52
  seconds and reported 15 kept registry objects; nothing else of the target
  remained.
- The run before it at the same commit failed
  (`eden-live-20261120-a33b677f`, `17:31:34Z` to `17:37:56Z`). The fresh
  deploy passed. The update stopped before the build with
  `VAL-CLI-007-TARGET-CONFLICT` (`did not return a complete exact-target
  result`) and `VAL-HOST-006`, and published nothing. Destroy then passed.
  Which read failed was not recorded. Afterwards 40 rounds of taking the
  token, `cf auth whoami`, and one API read all succeeded, and the rerun
  above passed.
- **A first deploy of a new name** (`eden19-f4`, `17:55Z` to `18:00Z`):
  deploy exited 0 with health 200, a second deploy exited 0, destroy exited
  0, and health was 404. The same sequence passed on `eden19-f3`
  (`17:26Z` to `17:31Z`).

At `331ff53`, full run of `pnpm run check:live`, target `eden-live-20261120-11615232`,
`16:27:03Z` to `16:42:14Z`, Eve `0.91.0` to `1.0.2`, the World packed from
this workspace (version `0.14.0`), a 90-second idle window. All 18 steps
passed on the first run.

- `eden preflight` passed 14 checks with no warnings in 95 seconds.
- The check interrupts its first `cf deploy` after the upload. `cf deploy`
  exited 1 after 5 refused reads of the uploaded version. Eden then ran
  `cf containers applications create` and `cf workers triggers deploy`, both
  exit 0, and the fresh deploy ended in 168 seconds with health ready.
- The same-version update took 123 seconds and the deploy on Eve `1.0.2`
  202 seconds, on the same URL. Both carried `EVE_UPDATE_IN_FLIGHT`. The
  update reported `VAL-LIFE-007` passed: `The superseded image was deleted
  from the registry by its tag after promotion.`
- The first session answered after each deploy and after the sleep, with its
  earlier turns in its stream and its file intact. After 165 seconds with no
  requests the first health request took 5 seconds, and the server process
  was 10 seconds old.
- No `queueAuthMode` line on Eve `1.0.2`. An unauthenticated session request
  got `401`, and the two workflow queue routes answered `404`.
- `eden destroy` ended in 58 seconds and reported 18 objects in
  `EVE_REGISTRY_OBJECTS_KEPT`. The check then read Cloudflare's API as Eden
  does and found the URL at 404, no Worker, no secrets, no Container
  application, and nothing in the registry's listing except those 18.

Other runs at `331ff53`, each on a disposable target that was destroyed
afterwards:

- **A half-published target** (`eden19-m3`, `16:19Z` to `16:21Z`):
  `cf deploy` was interrupted after its upload and Container application
  creation was blocked. The deploy ended `DEPLOY_INDETERMINATE` with the
  Worker present and no Container application. `eden destroy` exited 0,
  and `cf workers get` and `cf workers deployments list` then printed code
  `10007`.
- **Planted files** (`eden19-m3`, `16:21Z` to `16:26Z`): with a `.env` naming
  another account and a token, and a `cloudflare.config.ts` that writes a
  file, in the project and in its parent folder, deploy exited 0 with health
  200. The Worker and the Container application were in the checked account,
  and the planted config had not run. Destroy exited 0 and health was 404.
- **A first deploy of a new name** (`eden19-f3`, `16:12Z` to `16:17Z`, on the
  working tree that was then committed as `331ff53`): deploy exited 0 with
  health 200, a second deploy exited 0, destroy exited 0, and health was
  404.

Earlier the same day, before Eden read the API itself:

- The full check passed at `874c228` (`14:14:49Z` to `14:41:37Z`, target
  `eden-live-20261120-2f9fbb2c`) and at `8afaf17` (`13:48:13Z` to
  `14:03:26Z`, target `eden-live-20261120-218e40a3`).
- **Cloudflare was slow to show new Workers.** Its reads answered `This
  Worker does not exist` for up to about 25 seconds after `cf` had uploaded
  one. `cf deploy` itself failed that way without the check's interruption,
  and so did `cf workers triggers deploy`. At `19a0723` and `8afaf17` Eden
  got waits for these reads and steps; before them, deploys of
  `eden19-m2` and `eden19-m3` ended `DEPLOY_INDETERMINATE`.
- **API token login** (`eden19-tok`, at `0c3710e`): with
  `CLOUDFLARE_API_TOKEN` set, `cf auth whoami` reported the token as its
  source and the saved login as overridden. Preflight, a first
  deploy, an update, and destroy exited 0. The token came from Cloudflare's
  "Edit Cloudflare Workers" template, unchanged. At that commit `cf` made
  the reads. The token was revoked afterwards, so this was not run again at
  `331ff53`.
- **A deployment made by Eden 0.14.0** (`eden19-m1`, before the merge of
  `0.14.0` into the branch): this build updated it (health 200) and later
  destroyed it (health 404). Eden `0.14.0` run on the target after this
  build had deployed it exited 1 with `DEPLOY_INDETERMINATE`; health stayed
  200.

Not run: an API token against Eden's own API reads, an account that has no
`workers.dev` subdomain, and an account that has no Worker.
## Live check with Eve 1.1.0 (2026-11-20)

Run on macOS with Docker `29.8.2`, against the maintainer's Cloudflare
account, with Wrangler `4.147.0` and an OAuth login, on the branch that
moves the latest fixture to Eve `1.1.0`, at `ddfb87f`. That branch changes
no Eden code: it is main at `9d82312` (release `0.14.0`) plus the fixture
pin and docs.

Full run of `pnpm run check:live`, target `eden-live-20261120-0decf250`,
`16:31:14Z` to `16:48:33Z`, Eve `0.91.0` to `1.1.0`, the World packed from
this workspace (version `0.14.0`), a 90-second idle window. All 18 steps
passed.

- `eden preflight` passed 14 checks with no warnings in 87 seconds. The
  fresh deploy took 200 seconds, the same-version update 124 seconds, and
  the deploy on Eve `1.1.0` 301 seconds, all on the same URL. Both updates
  carried the warning `EVE_UPDATE_IN_FLIGHT`.
- The same-version update reported `VAL-LIFE-007` passed: `The superseded
  image was deleted from the registry by its tag after promotion.`
- Session `wrun_01M7WX1MPW0ASJK5HK4K4HSA4X` answered after each deploy and
  after the sleep, with its earlier turns in its stream and its file
  intact. A new session started after the update, and one ran bash on Eve
  `1.1.0` after the upgrade. After 165 seconds with no requests the first
  health request took 7.3 seconds, and the server process was 8 seconds old.
- A session on Eve `1.1.0` asked its server process: no `queueAuthMode`
  line. An unauthenticated session request got `401`, and the two workflow
  queue routes answered `404`.
- `eden destroy` ended in 59 seconds and reported 18 objects in
  `EVE_REGISTRY_OBJECTS_KEPT`: 15 `refused-snapshot` and 3
  `refused-singleton-artifact`, none of them `accepted-still-listed`.
- The check's catalog read found those 18 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

Three earlier runs the same day, from the same commit, stopped at the fresh
deploy on Eve `0.91.0`, before any Eve `1.1.0` step:

- `eden-live-20261120-45afe43f`, `12:38:10Z` to `12:42:39Z`:
  `DEPLOY_INDETERMINATE`, `Wrangler uploaded the Worker version but did not
  finish applying its Container application settings.` `eden destroy`
  answered `EVE_DESTROY_OWNERSHIP_UNPROVEN` once and ended `destroyed` 30
  seconds later.
- `eden-live-20261120-18d81a3d`, `12:43:53Z` to `12:47:29Z`, and
  `eden-live-20261120-793d9c96`, `13:23:34Z` to `13:27:01Z`:
  `DEPLOY_INDETERMINATE`, `The exact Cloudflare publication did not return a
  terminal success result.` Wrangler's own log shows the cause. Writing the
  first secret created the Worker. About 2 seconds later `wrangler deploy`
  read `/workers/services/<name>`, got `200`, and stopped with `TypeError:
  Cannot read properties of null (reading 'tag')` before it uploaded
  anything. Wrangler reads `default_environment.script.tag` there. The log
  does not hold the response body.
- Each of those two Workers had three deployments, all made by the failed
  deploy within 4 seconds, and no Container application. `eden destroy`
  answered `EVE_DESTROY_OWNERSHIP_UNPROVEN` 8 times over 9 minutes for the
  first and was tried twice for the second. Each Worker was then deleted
  with `wrangler delete` from an empty folder with `CLOUDFLARE_ACCOUNT_ID`
  set, and `eden destroy` ended `destroyed` about a minute later with
  nothing kept.

Eve `1.1.0` with Eve's local World was not run on Cloudflare.

## Live check for release 0.14.0 (2026-11-20)

Run on macOS with Docker `29.8.2`, against the maintainer's Cloudflare
account, with Wrangler `4.147.0` and an OAuth login, on main at `4bb7f98`.
The `0.14.0` release commit differs from `4bb7f98` only by version numbers,
the lockfile, the changelog, and docs.

Full run of `pnpm run check:live`, target `eden-live-20261120-8e4742bc`,
`11:27:24Z` to `11:44:27Z`, Eve `0.91.0` to `1.0.2`, the World packed from
this workspace (version `0.13.0`), a 90-second idle window. All 18 steps
passed on the first run.

- `eden preflight` passed 14 checks with no warnings in 130 seconds. The
  fresh deploy took 181 seconds, the same-version update 176 seconds, and
  the deploy on Eve `1.0.2` 202 seconds, all on the same URL. Both updates
  carried the warning `EVE_UPDATE_IN_FLIGHT`.
- The same-version update reported `VAL-LIFE-007` passed: `The superseded
  image was deleted from the registry by its tag after promotion.`
- Session `wrun_01M7WBPD49J8MXZFEJTKG9DJM2` answered after each deploy and
  after the sleep, with its earlier turns in its stream and its file
  intact. A new session started after the update, and one on Eve `1.0.2`
  after the upgrade. After 165 seconds with no requests the first health
  request took 6.4 seconds, and the server process was 8 seconds old.
- A session on Eve `1.0.2` asked its server process: no `queueAuthMode`
  line. An unauthenticated session request got `401`, and the two workflow
  queue routes answered `404`.
- `eden destroy` ended in 53 seconds and reported 15 objects in
  `EVE_REGISTRY_OBJECTS_KEPT`: 12 `refused-snapshot` and 3
  `refused-singleton-artifact`, none of them `accepted-still-listed`.
- The check's catalog read found those 15 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

The run sent no requests while a deploy was switching versions, so it does
not test the version switch. The `0.14.0` packages from npm were not
deployed.

## Postgres World 5.3.0 checks (2026-11-20)

Run on macOS with Docker, without Cloudflare credentials. No live Cloudflare
run was made: the Eden leg removes `@workflow/world-postgres` from the
project, so the Cloudflare path does not load it.

- The compatibility gate passed both legs for both fixtures: Eve `0.91.0`
  with `@workflow/world-postgres` `5.0.5`, and Eve `1.0.2` with `5.3.0`.
- The published `5.3.0` and `5.2.1` packages were unpacked and compared.
  Only `package.json` differs: the version, and the pins of
  `@workflow/errors` (`5.1.3`), `@workflow/utils` (`5.1.1`),
  `@workflow/world` (`5.2.2`), and `@workflow/world-local` (`5.4.1`). The
  `deploymentId` option and migration `0031` that the `5.3.0` release notes
  name are already in the `5.2.1` package.
- Both versions declare `queueAuthMode: "skip"`, and declare deployment
  affinity only when `deploymentId` or `WORKFLOW_POSTGRES_DEPLOYMENT_ID` is
  set. Eden sets neither. Eden reads deployment affinity from
  `eden.capabilities` in the World's `package.json`, which the Postgres World
  does not have, so an update still replaces the running Container.

## Requests through the version switch, run on Cloudflare (2026-11-20)

Run on macOS with Docker `29.8.2`, against the maintainer's Cloudflare
account, with Wrangler `4.147.0` and an OAuth login, at `544c4ee`. From
this change on, an object resets only for the release that names it as the
one it replaced. A Container object serves a Worker of the release it
replaced as the version that Worker names, and answers `503` to any other
release. A Worker repeats only a read while an object is still on the old
release, for at most 30 seconds, and a write is sent once.

Full run of `pnpm run check:live`, target `eden-live-20261120-3346ecd0`,
`10:24:25Z` to `10:39:13Z`, Eve `0.91.0` to `1.0.2`, the World packed from
this workspace (version `0.13.0`), a 90-second idle window. All 18 steps
passed. `eden destroy` reported 18 objects in `EVE_REGISTRY_OBJECTS_KEPT`,
15 `refused-snapshot` and 3 `refused-singleton-artifact`, and the check
found nothing else of the target.

A copy of the check that also sent a request every 250 ms (a health GET, a
session POST without a token and a stream GET) while each deploy ran and
for two minutes after it returned, with `wrangler tail` recording, target
`eden-live-20261120-ea8b1c4d`, `10:03Z` to `10:24Z`:

- Through two same-version updates and the upgrade to Eve `1.0.2`, about
  3,150 requests were sent while a deploy ran, and about 2,500 more in
  the two minutes after the three deploys. None got HTTP 500 or `503`. The session from before
  each deploy answered after it, and a new session started, six session
  steps in all.
- The tail shows three resets of a Container object, all at `10:20:30Z`
  in the upgrade, and no Worker that threw. The longest request took 9.3
  seconds in an update and 36.1 seconds in the upgrade, where the new
  version's Container also starts.

Two earlier runs of the same loop on earlier commits of this change each
had requests that got HTTP 500 with Cloudflare's `Internal error in Durable
Object storage caused object to be reset`, which Eden does not retry: 2 of
about 2,700 at `36db4fa` (`08:17:31Z`) and 4 of about 3,150 at `8fb17fa`
(`09:27:06Z` to `09:27:08Z`). Each time they came in the seconds a
Container object was resetting itself for the new release, nine resets in
both runs. Whether the resets cause that error is not known. One run
without it does not show it is gone.

The same loop on `main` at `68e1289`, target
`eden-live-20261120-5f4ae4aa`, `05:44Z` to `06:10Z`: 5 of about 1,400
requests through two same-version updates got Cloudflare's error 1101 page
(HTTP 500), each within half a second of the version switch, and the tail
shows `stale Worker version` in the Worker.

## A tag for each pushed image, run on Cloudflare (2026-11-20)

Run on macOS with Docker `29.8.2`, against the maintainer's Cloudflare
account, with Wrangler `4.147.0` and an OAuth login, on the branch of
[#27](https://github.com/moinulmoin/eden/pull/27) at `ccefc74`. From this
change on, Eden tags each pushed image with the release ID of its deploy
and, after a same-version update is promoted, deletes the image it replaced
by that tag, once the registry resolves the tag to the replaced image. That
tag delete is the only delete it sends. It never deletes `candidate`.

Full run of `pnpm run check:live`, target `eden-live-20261120-f5608a5d`,
`05:22:13Z` to `05:35:57Z`, Eve `0.91.0` to `1.0.2`, the World packed from
this workspace (version `0.13.0`), a 90-second idle window. All 18 steps
passed.

- The same-version update took 101 seconds and reported `VAL-LIFE-007`
  passed: `The superseded image was deleted from the registry by its tag
  after promotion.` It kept nothing and carried no
  `EVE_SUPERSEDED_IMAGE_NOT_DELETED` warning. The session from before the
  update answered after it with its file intact.
- `eden destroy` ended with `destroyed` in 48 seconds and reported 12
  objects in `EVE_REGISTRY_OBJECTS_KEPT`: snapshot tags, snapshot manifests
  and chain artifacts, none of them `accepted-still-listed`. The run before
  this change, below, left 13, one of them an `accepted-still-listed` image
  manifest.
- The check's catalog read found those 12 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

A target made by the released `0.13.0` CLI, then updated and destroyed by
this build two code commits earlier, at `e4b7bdd`, which also sent a delete
by digest after the tag delete: `eden-live-20261120-m227a793`, Eve `1.0.2`, World
`0.13.0` from npm, no `--env-file` and no session.

- `npx @moinulmoin/eden@0.13.0 deploy` twice. After the second, the
  registry listed `candidate` and four `sha256:` entries: the first image
  had lost its tag.
- This build's first `eden deploy` pushed under the tag
  `eve-deploy-f812f5f6-…` and deleted nothing: `VAL-LIFE-007` was
  `skipped` with `Nothing was deleted: the registry lists no release tag
  that names the superseded image.` The registry still listed `candidate`
  and the image `0.13.0` had pushed second.
- Its second `eden deploy` pushed under `eve-deploy-42cbdaf2-…` and passed
  `VAL-LIFE-007` with the message of the full run. The registry no longer
  listed the first release tag or its image, and still listed `candidate`.
- This build's `eden destroy` ended with `destroyed` and reported five kept
  objects: four chain artifacts, one per push, and one
  `accepted-still-listed` image manifest, the one `0.13.0` had left
  untagged. A listing after it showed those five entries and no tag: the
  image under `candidate` and the last pushed image were gone.

Not shown by these runs: a failed delete of the replaced image, an update
interrupted between promotion and the delete, and a session asleep across a
same-version update.

Earlier runs on this branch, with other rules for the tag and for what to
delete (`5ea4473`, `fbc96d2`, `0f418bc` and `e4b7bdd`), and one at
`95c2ae5` with the tag-only delete: four full checks passed 18 of 18 with
the same result, and the `0.13.0` scenario, which then deleted
`candidate` on the first update, ended with the same five kept objects.
Two tries of that scenario stopped inside the `0.13.0` CLI: one first
deploy ended `DEPLOY_INDETERMINATE` at the publish, and one second deploy,
started right after the first, failed `VAL-CLI-007-TARGET-CONFLICT`. One
full check passed every step up to destroy; its `eden destroy` ended
`EVE_DESTROY_ABSENCE_UNPROVEN` once, as did one destroy of the scenario,
and a rerun of each ended `destroyed`. Every one of these targets was
destroyed by this build.

## Live check for the account binding (2026-11-20)

Run on macOS with Docker `29.8.2`, against the maintainer's Cloudflare
account, with Wrangler `4.147.0` and an OAuth login, on the branch of
[#26](https://github.com/moinulmoin/eden/pull/26) at `f1760f2`. From this
change on, Eden runs every Wrangler command after `wrangler whoami` with
`CLOUDFLARE_ACCOUNT_ID` set to the account it checked. The login did not
change during the run, so the run shows the bound commands work on a real
account. It does not show a changed login being refused.

Full run of `pnpm run check:live`, target `eden-live-20261120-9c6e4e78`,
`02:09:22Z` to `02:23:52Z`, Eve `0.91.0` to `1.0.2`, the World packed from
this workspace (version `0.13.0`), a 90-second idle window. All 18 steps
passed.

- `eden preflight` passed 14 checks with no warnings in 78 seconds. The
  fresh deploy took 163 seconds, the same-version update 99 seconds, and
  the deploy on Eve `1.0.2` 179 seconds, all on the same URL. The fresh deploy
  pushed its image and uploaded the model key as a Worker secret, and the
  session's model reply used that key.
- Session `wrun_01M7VBPKQC9ZNFFPF01JD2CGZM` answered after each deploy and
  after the sleep, with its earlier turns in its stream and its file
  intact. After 165 seconds with no requests the first health request took
  5 seconds, and the server process was 6 seconds old.
- An unauthenticated session request got `401`, and the two workflow queue
  routes answered `404`. A session on Eve `1.0.2` asked its server
  process: no `queueAuthMode` line.
- `eden destroy` ended with `destroyed` in 79 seconds and reported 13
  objects in `EVE_REGISTRY_OBJECTS_KEPT`. In one repository: four snapshot
  tags, two snapshot manifests, two chain artifacts, and one image
  manifest (`accepted-still-listed`). In the other: two snapshot tags, one
  snapshot manifest, and one chain artifact.
- The check's catalog read found those 13 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

An earlier full run the same day, on the same branch at `bde1d48` (before
the second account check was tied to the first), target
`eden-live-20261120-13e6e784`, `01:49:42Z` to `02:05:47Z`, also passed all 18
steps. Its `eden destroy` ended with `destroyed` and 13 kept objects, and
the check found nothing else of the target.

## Live check for the Container settings message (2026-11-20)

Run on macOS with Docker `29.8.2`, against the maintainer's Cloudflare
account, with Wrangler `4.147.0` and an OAuth login, on the branch of
[#24](https://github.com/moinulmoin/eden/pull/24) at `ca83a0a`. That
branch holds main at `50528b5`, so this is also the first full run with
the destroy evidence change of
[#21](https://github.com/moinulmoin/eden/pull/21) merged.

Full run of `pnpm run check:live`, target `eden-live-20261120-3f6652c1`,
`01:11:53Z` to `01:26:22Z`, Eve `0.91.0` to `1.0.2`, the World packed from
this workspace (version `0.13.0`), a 90-second idle window. All 18 steps
passed.

- `eden preflight` passed 14 checks with no warnings in 74 seconds. The
  fresh deploy took 156 seconds, the same-version update 104 seconds, and
  the deploy on Eve `1.0.2` 181 seconds, all on the same URL. Each
  `wrangler deploy` ran once and succeeded.
- Session `wrun_01M7V8D7S39K2VD4W3JN339EZQ` answered after each deploy and
  after the sleep, with its earlier turns in its stream and its file
  intact. After 165 seconds with no requests the first health request took
  5.5 seconds, and the server process was 6 seconds old.
- An unauthenticated session request got `401`, and the two workflow queue
  routes answered `404`. A session on Eve `1.0.2` asked its server
  process: no `queueAuthMode` line.
- `eden destroy` ended with `destroyed` in 76 seconds and reported 13
  objects in `EVE_REGISTRY_OBJECTS_KEPT`. In one repository: four snapshot
  tags, two snapshot manifests, two chain artifacts, and one image
  manifest (`accepted-still-listed`). In the other: two snapshot tags, one
  snapshot manifest, and one chain artifact.
- The check's catalog read found those 13 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.

An earlier run the same day, on the same branch at `3f07e59` (before the
last two commits), target `eden-live-20261120-baa4014a`, started at
`00:42:52Z` and failed at the fresh deploy. Wrangler exited with its
Container settings error. Eden ran `wrangler deploy` once and ended with
`DEPLOY_INDETERMINATE` and the reason "Wrangler uploaded the Worker version
but did not finish applying its Container application settings." The
check's own `eden destroy` ended with `EVE_DESTROY_ABSENCE_UNPROVEN`. The
same `eden destroy` at `00:47:42Z` ended with `destroyed` and one kept
object. No `eden deploy` was run on that target afterwards.

## Live check for the destroy evidence change (2026-11-20)

Run on macOS with Docker `29.8.2`, against the maintainer's Cloudflare
account, with Wrangler `4.147.0` and an OAuth login, on the branch of
[#21](https://github.com/moinulmoin/eden/pull/21) at `2773d92`, which is
main at `0dada03` with that change.

Full run of `pnpm run check:live`, target `eden-live-20261120-59142d5b`,
`00:18:50Z` to `00:33:42Z`, Eve `0.91.0` to `1.0.2`, the World packed from
this workspace (version `0.13.0`), a 90-second idle window. All 18 steps
passed.

- `eden preflight` passed 14 checks with no warnings in 78 seconds. The
  fresh deploy took 153 seconds, the same-version update 111 seconds, and
  the deploy on Eve `1.0.2` 196 seconds, all on the same URL. After each
  publish Eden read the Worker's deployments and the Container application
  from Cloudflare's API before it moved `CURRENT`.
- Session `wrun_01M7V5BWTWT1PY6GKN83EV64X2` answered after each deploy and
  after the sleep, with its earlier turns in its stream and its file
  intact. After 165 seconds with no requests the first health request took
  7.3 seconds, and the server process was 7 seconds old.
- An unauthenticated session request got `401`, and the two workflow queue
  routes answered `404`. A session on Eve `1.0.2` asked its server
  process: no `queueAuthMode` line.
- `eden destroy` ended with `destroyed` in 80 seconds and reported 16
  objects in `EVE_REGISTRY_OBJECTS_KEPT`. In the repository of the Eve
  `0.91.0` version: six snapshot tags, three snapshot manifests, two chain
  artifacts, and the first image, which lost its tag to the second push
  (`accepted-still-listed`). In the repository of the Eve `1.0.2` version:
  two snapshot tags, one snapshot manifest, and one chain artifact.
- The check's catalog read found those 16 refs and no others. The URL
  returned 404, and the check found no Worker, no secrets, and no Container
  application.
- Read on the same account without creating anything. The Container
  application list for a name that does not exist answered `200` with
  `{"success":true,"result":[],"errors":[],"messages":[],"result_info":{}}`.
  The deployments list of three Workers answered `200` with `success`
  true, an empty `errors` list, and a string `id` on every deployment. A
  `destroy` whose record named the destroyed Worker and Container
  application, and no image, ended with `absent`. The same `destroy` with a
  login Cloudflare refuses ended with `EVE_DESTROY_INDETERMINATE`.

Earlier runs, 2026-11-19 `21:33Z` to `23:52Z`:

- On the branch at `db3101f`, one run failed one step: after the deploy on
  Eve `1.0.2` reported healthy, the session stream answered `500` with a
  Cloudflare HTML error page. The cause was not investigated.
- On the branch at `01a01aa`, one run passed all 18 steps.
- On the branch at `2773d92`, three runs failed at `eden deploy`, and on
  main at `0dada03`, two runs failed the same way. In each, `wrangler deploy`
  exited with an error after it uploaded the Worker. In three of them
  Wrangler read the new Worker version five times and Cloudflare answered
  `404` each time. One followed a `400`, and in one Wrangler stopped with
  `Cannot read properties of null (reading 'tag')`.
- After those failures `eden destroy` removed four of the five targets,
  two of them only on a second or third run. The fifth kept answering
  `EVE_DESTROY_OWNERSHIP_UNPROVEN`; its Worker was deleted with
  `wrangler delete`.

## Live check for release 0.13.0 (2026-11-19)

Run on macOS with Docker `29.8.2`, against the maintainer's Cloudflare
account, with Wrangler `4.147.0`, on main at `bd8ae1f`. The `0.13.0` release
commit differs from `bd8ae1f` only by version numbers, the lockfile, the
changelog, and docs.

Full run of `pnpm run check:live`, target `eden-live-20261119-235b3b7b`,
`10:24:17Z` to `10:42:01Z`, Eve `0.91.0` to `1.0.2`, the World packed from
this workspace (version `0.12.0`), a 90-second idle window. All 18 steps
passed.

- `eden preflight` passed 14 checks with no warnings in 108 seconds. The
  fresh deploy took 198 seconds, the same-version update 126 seconds, and
  the deploy on Eve `1.0.2` 253 seconds, all on the same URL.
- Session `wrun_01M7SNP1NGQVV0T6SZRR6DHVWE` answered after each deploy and
  after the sleep, with its earlier turns in its stream and its file
  intact. After 165 seconds with no requests the first health request took
  2.8 seconds, and the server process was 4 seconds old.
- A session on Eve `1.0.2` asked its server process: no `queueAuthMode`
  line. An unauthenticated session request got `401`, and the two workflow
  queue routes answered `404`.
- `eden destroy` ended with `destroyed` in 117 seconds and reported 19
  objects in `EVE_REGISTRY_OBJECTS_KEPT`. In the repository of the Eve
  `0.91.0` version: eight snapshot tags, four snapshot manifests, two chain
  artifacts, and the first image, which lost its tag to the second push
  (`accepted-still-listed`). In the repository of the Eve `1.0.2` version:
  two snapshot tags, one snapshot manifest, and one chain artifact.
- The check's catalog read found those 19 refs and no others. The URL
  returned 404, and Wrangler showed no Worker, no secrets, and no Container
  application. `wrangler containers images list` showed the ten snapshot
  tags and nothing else for the target.

## Registry cleanup, run on Cloudflare (2026-11-19)

Run on macOS with Docker, against the maintainer's Cloudflare account, with
Wrangler `4.147.0`, from 2026-11-18 `23:13Z` to 2026-11-19 `01:02Z`. The
CLI and the Cloudflare World were built from the branch of
[#13](https://github.com/moinulmoin/eden/pull/13) at `921b741`, which is
main at `2789345` with this change. The full check ran on the same source
files just before they were committed.

What the registry sends, read with a credential that can only pull:

- `tags/list` on an 18-entry repository, with `n=1000` and with `n=7`,
  and on a repository the registry does not know. Each page's body was
  exactly `{"name":"<account>/<repository>","tags":[…]}`, in ascending
  order. Each `Link` header was the full URL of the request, path and
  query, then `?n=<n>&last=<cursor>; rel=next`. The cursor was the page's
  last entry as listed, and empty only on the empty last page. A request
  whose own cursor was written `sha256%3A…` came back with `%3A` in the
  header. The unknown repository answered `200` with no entries and an
  empty cursor. Eden's page parser accepted every page as it was.
- `GET /v2/_catalog` for the whole account no longer answered: `500`
  after 16 seconds with `tags=true`, no answer in 150 seconds without it,
  and `500` with `tags=true&n=1000`. With `tags=true`, pages of 5 and 25
  entries answered `200`. Pages of 100 answered three times and then
  failed. A page holds `n`
  entries in the order of the registry's storage keys, so one repository
  can span pages. The `Link` header was
  `https://registry.cloudflare.com/v2/_catalog?n=<n>&last=<account>/<account>/<repository>/manifests/<entry>&tags=true; rel=next`.
  A start key past the last repository got no answer in 60 seconds. The
  same request answered `500` and then `200` a few seconds later. The
  catalog's last page was never seen.
- So the live check no longer reads the whole catalog. It starts at the
  key just before the target's repositories, reads pages of 25, tries a
  page up to four times, and stops at the first repository after the
  target's. For sets of repositories that held from 0 to 137 refs it gave
  the same refs as `tags/list` on each repository. One early comparison
  differed, 122 refs against 137, and matched when it was repeated; the
  cause was not found.

Full run of `pnpm run check:live`, target `eden-live-20261119-174c653b`,
`00:10:06Z` to `00:25:56Z`, Eve `0.91.0` to `1.0.2`, the World packed
from this workspace (version `0.12.0`), a 90-second idle window. All 18
steps passed.

- `eden preflight` passed 14 checks with no warnings in 96 seconds. The
  fresh deploy took 175 seconds, the same-version update 117 seconds, and
  the deploy on Eve `1.0.2` 179 seconds, all on the same URL.
- Session `wrun_01M7RJG9XMBDBCK56EWRX301EN` answered after each deploy and
  after the sleep, with its earlier turns in its stream and its file
  intact. After 165 seconds with no requests the first health request took
  5.2 seconds, and the server process was 6 seconds old.
- `eden destroy` ended with `destroyed` in 108 seconds and reported 16
  objects in `EVE_REGISTRY_OBJECTS_KEPT`. In the repository of the Eve
  `0.91.0` version: six snapshot tags, three snapshot manifests, two chain
  artifacts, and the first image, which lost its tag to the second push
  (`accepted-still-listed`). In the repository of the Eve `1.0.2`
  version: two snapshot tags, one snapshot manifest, and one chain
  artifact.
- The check's catalog read found those 16 refs and no others. A separate
  `tags/list` read of both repositories gave the same 16. The URL returned
  404, and Wrangler showed no Worker, no secrets, and no Container
  application.

Two more runs used a copy of the check's script with extra steps. Each kept
a copy of a deployed image in a repository of its own, under a tag, with the
same digest. Each compared what the registry listed with what Eden
reported, entry by entry.

Affinity retirement, target `eden-live-20261119-4aa8f322`, `00:26:58Z` to
`00:49:32Z`, all 28 steps passed.

- The Eve `0.91.0` version slept once, got a second image from a
  same-version update, and stayed alive beside the Eve `1.0.2` version
  until its one session was ended with `POST /eve/v1/session/<id>/end`
  (`202`).
- The script's own deletes in that version's repository: a snapshot tag
  and a snapshot manifest each answered `403`, content type
  `application/json`, body
  `{"errors":[{"code":"DENIED","message":"snapshot manifests cannot be deleted through this API","detail":null}]}`.
  A chain artifact answered `409`, content type `application/json`, body
  `{"code":"SINGLETON_ARTIFACT_EXISTS","subjectDigest":"sha256:…","artifactType":"application/vnd.cloudchamber.btrfs-chain.v1","committedDigest":"sha256:…"}`.
  In it `committedDigest` was the digest in the delete request and
  `subjectDigest` was the image the artifact names as its subject, as for
  two other chain artifacts deleted the evening before. Eden reads neither
  field. The listing was unchanged afterwards.
- The next `eden deploy` retired the version in 265 seconds. `VAL-LIFE-007`
  passed and the result reported 15 kept objects: 12 `refused-snapshot`,
  2 `refused-singleton-artifact`, and the first image as
  `accepted-still-listed`. The repository listed those 15 entries and no
  others, and `HEAD` on each answered `200`. The `candidate` tag and the
  second image were gone.
- The copy of the first image, same digest, in the script's repository was
  still listed, `HEAD` answered `200`, and `docker pull` by digest
  succeeded. The session on Eve `1.0.2` ran bash again.
- `eden destroy` ended with `destroyed` in 150 seconds and reported 24
  kept objects: 18 `refused-snapshot`, 4 `refused-singleton-artifact`,
  and 2 `accepted-still-listed`. The two repositories listed those 24
  entries and no others. Both copies were intact in the same way.

Superseded repository, target `eden-live-20261119-07476f99`, `00:50:45Z`
to `01:01:49Z`, Eve `1.0.2` with Eve's local World in an npm project, all
17 steps passed.

- The first repository listed the `candidate` tag, the image, and its
  chain artifact. The update pushed to a new repository and cleaned up the
  first one: `VAL-LIFE-007` passed and the result reported the chain
  artifact as `refused-singleton-artifact`. The first repository listed
  only that artifact. The image and its tag were gone.
- The copy of that image, same digest, in the script's repository was
  still listed. `HEAD` on the manifest and on each of its 20 blobs
  answered `200`, and `docker pull` by digest succeeded. The target's
  health answered ready.
- `eden destroy` ended with `destroyed` in 38 seconds and reported the two
  chain artifacts, one in each repository. The repositories listed those
  two entries and no others. Both copies were intact in the same way.

The script removed its four copies with
`wrangler containers images delete`. Each repository then listed nothing.

Tags and untagged images, in a repository made for the test:

- Two images under two tags. `wrangler containers images delete` on one
  tag removed the tag and its image from the listing at once, and `HEAD`
  on the digest answered `404`.
- A third image pushed under the other tag left the second image listed
  with no tag. `DELETE` of that image by digest answered `204` with no
  body. It was still listed 35 seconds later and `HEAD` answered `200`.
  After the tag and the third image were deleted, a second `DELETE` of it
  answered `204` again and it stayed.

So in these runs an image went away when its tag was deleted, and stayed
when it had lost its tag to a later push.

Before the full run passed, two runs failed at the fresh deploy with
`DEPLOY_INDETERMINATE` after 223 and 236 seconds: `eden deploy` stopped
waiting for the image push after 120 seconds. The registry was slow that
evening. One new 64 MB layer took 35 seconds to push and its manifest 39
seconds more, on an uplink that measured about 70 Mbit/s. The second
upload finished after Eden stopped waiting: the repository held a
`candidate` tag and its image, with no Worker and no deployment record.
After the first, every layer was already in the registry when the push
was repeated by hand. `eden destroy` answered `EVE_DESTROY_RECORD_UNPROVEN`
both times, and the two images were removed with
`wrangler containers images delete`. The push now gets ten minutes
([#16](https://github.com/moinulmoin/eden/pull/16)).

Left in the account by these runs: the 42 objects that the three destroys
reported, and the one untagged 36-byte image from the tag test.

Not known: the catalog's last page and how the reader ends for a target
whose repositories sort last, when Cloudflare removes chain artifacts and
untagged manifests, whether kept objects count toward the 50 GB of image
storage, and what `subjectDigest` and `committedDigest` mean beyond what
was seen.

## What the registry lists after destroy (2026-11-18)

Read on macOS against the maintainer's Cloudflare account, with a registry
credential from Wrangler `4.147.0`, between `14:33Z` and `15:13Z`. These
observations are why destroy now reads the registry's own listing and
deletes entries by digest.

- `GET /v2/_catalog?tags=true` and `GET /v2/<account>/<repository>/tags/list`
  list each tag and one `sha256:<digest>` entry for each manifest.
  `wrangler containers images list` leaves the `sha256:` entries out: the
  catalog had 142 repositories, Wrangler listed 15. `tags/list` pages with
  `n` and `last`, in sorted order, and a page after the last entry is
  empty. A repository the registry does not know lists as `200` with no
  entries.
- Each `tags/list` page answered `{"name":"<account>/<repository>","tags":[…]}`,
  for an unknown repository too. Each carried a `Link` header that ended in
  `&last=<cursor>; rel=next`. The cursor was the page's last entry, and
  empty on an empty page. The header's URL was the request's URL with
  `?n=<n>&last=<cursor>` appended, even when the request already had a
  query. A 29-entry repository read with `n=7` and with `n=1000` gave the
  same 29 entries as the catalog.
- The two live-check targets destroyed earlier that day each still listed
  twelve entries in the repository of their Eve `0.91.0` version: six
  snapshot tags, three snapshot manifests, two artifacts of type
  `application/vnd.cloudchamber.btrfs-chain.v1`, and one image manifest
  with no tag. The untagged image was the first one pushed to a repository
  that later got a second push.
- `DELETE` of a snapshot manifest by digest answered `403` with
  `{"errors":[{"code":"DENIED","message":"snapshot manifests cannot be deleted through this API","detail":null}]}`,
  as for a snapshot tag.
- `DELETE` of a chain artifact by digest answered `409` with
  `{"code":"SINGLETON_ARTIFACT_EXISTS","subjectDigest":"sha256:…","artifactType":"application/vnd.cloudchamber.btrfs-chain.v1","committedDigest":"sha256:…"}`.
  The answer was the same right after the registry accepted the delete of
  the image the artifact names as its subject.
- `DELETE` of an untagged image manifest by digest answered `204`, and the
  manifest stayed. One was deleted at `14:55:23Z`; at `15:13:19Z` `HEAD` on
  its digest still answered `200` and the listing still had it. A second
  one, deleted at `15:11:56Z`, was still listed at `15:13:19Z`.
  `PUT /v2/gc/layers` afterwards answered `200` with an empty `deleted`
  list. Putting a new tag on such a manifest and deleting that tag with
  `wrangler containers images delete` printed `Deleted` and left the
  manifest listed.
- During the run on target `eden-live-20261118-17bac346`, the image that
  held the `candidate` tag left the listing about 15 seconds after destroy
  deleted the tag.
- Dated from their configs at `14:58Z`, the account's untagged entries were
  34 image manifests (oldest 2026-10-07), 188 chain artifacts (oldest
  2026-10-06), and 99 snapshot manifests (oldest 2026-10-06). 18 of the
  snapshot manifests were created more than 30 days earlier; when a
  snapshot was last restored cannot be read.

Not known: when Cloudflare removes chain artifacts and untagged manifests,
and whether kept objects count toward the 50 GB of image storage per
account in Cloudflare's limits. Cloudflare's image-management and limits
pages do not say.

Destroy with this change ran on Cloudflare the next day; see the entry
above. Before that it was checked with a stand-in for Wrangler and the
registry: each of the three kept answers, an
accepted delete that leaves the listing, any other answer, an entry that
appears during cleanup, entries that keep appearing, a listing in several
pages, a listing that cannot be read at the start or at the end, an answer
for another account or repository, a page whose cursor contradicts it, a
second accepted delete late in the wait, a repository that holds a deployed
image, and an image reference in another spelling.

## Destroy with a bounded wait on the registry (2026-11-18)

Run on macOS with Docker, against the maintainer's Cloudflare account, with
the CLI built from main at `c325eec` plus the follow-up change: Eden's own
registry request follows only a delete that the registry refused Wrangler
with `403`, requests that get no answer share 60 seconds per command, and
only a `403` answer has its body read.

Full run of `pnpm run check:live` with the final code, target
`eden-live-20261118-0150f230`, `14:05:47Z` to `14:23:41Z`, all 18 steps
passed. The project came from `npx eve@0.91.0 init`, converted to pnpm, with
`just-bash` `3.6.1` and the World `0.12.0` packed from
`packages/world-cloudflare`. The idle window was 90 seconds.

- `eden preflight` passed 14 checks with no warnings in 98 seconds. The
  fresh deploy took 189 seconds.
- Session `wrun_01M7QFY71MFQHSSPKZMJPQQ2QA` started on Eve `0.91.0`, and
  bash wrote a file. It answered again after the same-version update (140
  seconds), after the deploy on Eve `1.0.2` (206 seconds), and after the
  sleep, each time with its earlier turns in its stream and the file intact.
  New sessions ran bash after the update and on Eve `1.0.2`.
- After 165 seconds with no requests, the first health request took 5.6
  seconds. The server process was 10 seconds old when the session asked.
- `eden destroy` took 121 seconds and succeeded. Wrangler was asked to
  delete every tag. For each of the eight that the registry refused it,
  Eden's own request got the snapshot refusal. Destroy reported those eight
  tags, six in the repository of the Eve `0.91.0` version and two in the
  repository of the Eve `1.0.2` version, with the estimated removal date
  2026-12-18.
- The last step found no Worker, no secret, no Container application, and
  no registry tag except those eight.

A later commit changed only what a failed deploy reports: it now lists the
snapshot tags it confirmed. A full run on that code, target
`eden-live-20261118-17bac346`, `14:33:34Z` to `14:50:03Z`, passed all 18
steps. Destroy took 109 seconds and reported eight snapshot tags. During
that run `wrangler containers list --json` showed the Container application
with an empty `image`, and `wrangler containers info` showed an empty
`configuration`. The configuration of a snapshot in the target's registry
repository named the application's ID as `application_id`.

Two earlier runs the same day did not pass.

- Target `eden-live-20261118-a43120e3`, `13:27:59Z` to `13:44:58Z`, with
  an earlier draft of the change. The first 17 steps passed. `eden destroy`
  started at about `13:42:52Z` and failed with
  `EVE_DESTROY_IMAGES_RETAINED` for the repository of the Eve `0.91.0`
  version. That repository then held five snapshots. The newest one's
  config says it was created at `13:44:20Z`, during the destroy and about
  90 seconds after the last request, so its two tags appeared after destroy
  had listed the repository. Destroy fails on a tag it did not attempt, as
  designed. `eden destroy` run again with the final code, `13:51:05Z` to
  `13:52:51Z`, succeeded and reported all 12 tags, each one refused by the
  registry itself.
- Target `eden-live-20261118-f567b159`, `13:55:51Z` to `14:05:21Z`, with
  the final code. After the same-version update the old session answered,
  then the request that starts a new session got `HTTP 500` with
  Cloudflare's "Worker threw exception" page, and the run stopped there.
  `eden destroy` took 76 seconds, succeeded, and reported two snapshot
  tags. The same step passed in the run before this one and in the run
  above; the cause was not found.

Not run on Cloudflare: a registry that does not answer, a rejected
credential, and a deploy that retires a version with snapshot tags. Those
were checked with a stand-in for Wrangler and the registry.

Left in the account after these runs: 30 snapshot tags from the four
targets (12, 2, 8, and 8), and no other tag, Worker, secret, or Container
application of theirs.

## Destroy when Cloudflare's registry refuses snapshot tags (2026-11-18)

Run on macOS with Docker, against the maintainer's Cloudflare account, with
the CLI built from main at `47e94c7` plus the change that makes
`eden destroy` report the snapshot tags Cloudflare's registry refuses to
delete.

What the registry did. Checked at `11:15Z` with the registry credentials
Wrangler uses:

- `DELETE` of a `rootfs-set-*` tag answered `403` with
  `{"errors":[{"code":"DENIED","message":"snapshot manifests cannot be
  deleted through this API","detail":null}]}`, as it had since `10:24Z`.
  `OPTIONS` on the same manifest allowed `GET, HEAD, OPTIONS`. The same
  credentials had deleted `candidate` tags.
- The registry has no route that deletes a repository: `DELETE` on the
  repository, with and without a trailing slash, and on `tags/<tag>` and
  `tags/list`, answered `404`.
- Cloudflare's API answered `No route for that URI` for
  `/accounts/<id>/containers/snapshots` and `/containers/images`. Its
  reference lists no snapshot or image method, and Wrangler `4.147.0` has no
  snapshot command. Wrangler prints only `403 Forbidden` for the refused
  delete; its source drops the response body.
- Cloudflare's snapshot guide says the Container binding "does not provide
  methods to list or delete them", and that a snapshot has a 30-day
  time-to-live that each restore refreshes. Its Containers changelog had no
  entry about the refusal; the newest entry was dated 2026-09-30.

The answer names snapshot manifests, it was the same for every snapshot tag
tried over these hours, and the same credentials deleted other tags. That
points to a rule of Cloudflare's registry and not to a missing permission.
Cloudflare has not announced one, and these checks cannot rule out a fault
on its side. The run on 2026-11-17, with an upgrade and a sleep, ended with
no registry tag for its target.

Full run of `pnpm run check:live` with the final code, target
`eden-live-20261118-cde8001a`, `12:49:13Z` to `13:04:54Z`, all 18 steps
passed. The project came from `npx eve@0.91.0 init`, converted to pnpm, with
`just-bash` `3.6.1` and the World `0.12.0` packed from
`packages/world-cloudflare`. The idle window was 90 seconds.

- `eden preflight` passed 14 checks with no warnings in 86 seconds. The
  fresh deploy took 164 seconds.
- Session `wrun_01M7QBGVDP3B7R54W12QR5Y4JE` started on Eve `0.91.0`, and
  bash wrote a file. It answered again after the same-version update (118
  seconds), after the deploy on Eve `1.0.2` (200 seconds), and after the
  sleep, each time with its earlier turns in its stream and the file intact.
  A new session reported Eve `1.0.2` and ran bash.
- After 165 seconds with no requests, the first health request took 2.7
  seconds. The server process was 3 seconds old when the session asked.
- `eden destroy` took 122 seconds and succeeded. Wrangler was asked to
  delete every tag. For each of the ten that it could not delete, Eden's own
  request to the registry got the snapshot refusal. Destroy reported those
  ten tags, eight in the repository of the Eve `0.91.0` version and two in
  the repository of the Eve `1.0.2` version, with the estimated removal date
  2026-12-18.
- The last step found the URL returning 404, no Worker, no secrets, no
  Container application, and no registry tag other than those ten.

Afterwards `wrangler containers list` showed no Container application.
`wrangler containers images list` showed nine `eden-live-20261118-*`
repositories holding 36 `rootfs-snapshot-*` and `rootfs-set-*` tags and no
other tag, from this target and the four earlier ones below.

Checked with a stubbed Wrangler and a stubbed registry, through the destroy
and deploy commands:

- Two repositories, where the registry refused one tag as a snapshot and
  the other repository held a deletable tag named `rootfs-set-custom`:
  every tag was attempted, the deletable tag was deleted, and only the
  refused tag was reported. When that other tag got a different `403`,
  destroy ended `EVE_DESTROY_IMAGES_RETAINED`.
- A tag that appeared after cleanup, named like a snapshot: destroy ended
  `EVE_DESTROY_IMAGES_RETAINED`.
- Only the exact refusal counted. A `403` page containing the message, a
  longer message, another code, a second error, a `401`, a `500`, a `307`,
  a body over 4 KiB, a failed connection, and a credential for another
  account each ended `EVE_DESTROY_IMAGES_RETAINED`.
- 200 refused tags in text output: 200 `kept:` lines, 201 Wrangler deletes,
  200 registry requests, one credential.
- A deploy that removed a superseded repository: `VAL-LIFE-007` passed with
  the warning when the registry refused its snapshot tag, and failed when
  another tag got a different `403`.

A real `wrangler containers images delete` of a snapshot tag took 1.8 to
2.2 seconds (three calls). With process-wide proxy settings and certificate
verification turned off in the environment, a request on the registry
check's own connection still went straight to the registry and still
rejected a self-signed certificate.

Earlier drafts of the change, same day. Each of these runs passed and left
snapshot tags, and its code differed from the final code:

- `eden destroy` on the two targets the runs below had left behind:
  `eden-live-20261118-58beade5` at `11:09Z` (two tags reported) and
  `eden-live-20261118-aea2c928` at `11:23Z` (eight tags reported), both
  exit code 0. That draft took Wrangler's `403 Forbidden` on a tag named
  like a snapshot as enough.
- A full run with that draft, target `eden-live-20261118-09054fc8`,
  `11:25:14Z` to `11:43:15Z`: 18 steps passed, eight tags reported.
- A full run with a draft that stopped asking after the first refusal,
  target `eden-live-20261118-4224c172`, `12:01:36Z` to `12:19:08Z`: 18
  steps passed, eight tags reported. That shortcut was removed: it reported
  tags that were never tried.

Not run live: a deploy that removes a superseded version's registry
repository, in either of its two code paths. The live check has no such
step. The stubbed deploy check above covers the in-place path only.

## Live check with the workspace World (2026-11-18)

Runs of `pnpm run check:live` on macOS with Docker, against the
maintainer's Cloudflare account. The CLI and the Cloudflare World were
built from main at `59d388f` plus the change that makes the World declare
`queueAuthMode: "skip"`. No run ended clean: the checks of Eden's behavior
passed, and `eden destroy` could not remove snapshot tags from Cloudflare's
registry.

Full run, target `eden-live-20261118-aea2c928`, `10:02:35Z` to `10:21:40Z`.
The project came from `npx eve@0.91.0 init`, converted to pnpm `11.21.0`,
with `just-bash` `3.6.1` and the World packed from `packages/world-cloudflare`
(version `0.12.0` plus the change). The idle window was 90 seconds.

- `eden preflight` passed 14 checks with no warnings in 109 seconds.
- The fresh deploy took 310 seconds. An unauthenticated session request
  returned HTTP 401. `POST /.well-known/workflow/v1/flow` and `/step` with
  the bearer token returned HTTP 404.
- Session `wrun_01M7Q24X947WQPK5TV2F5BYFX3` started on Eve `0.91.0`. Bash
  wrote a file and read it back with exit code 0.
- The same-version update took 167 seconds, on the same URL. The same
  session answered and bash read the file back. A new session ran bash.
- After the project moved to Eve `1.0.2`, the deploy took 183 seconds, on
  the same URL. The same session answered with the same ID, its two earlier
  turns were still in its stream, and bash read the file back. A new session
  reported Eve `1.0.2` and ran bash.
- The server process, 39 seconds old, had written no line about
  `queueAuthMode` since 0.7 seconds after its start.
- After 165 seconds with no requests, the first health request took 4.7
  seconds. The server process was 8 seconds old when the session asked. Bash
  read the file back again.
- `eden destroy` removed the Worker and the Container application, then
  failed with `EVE_DESTROY_IMAGES_RETAINED` after 113 seconds.

A second run, target `eden-live-20261118-58beade5`, `10:39:20Z` to
`10:52:18Z`, used the final script and no sleep step. Every step up to
destroy passed again, from Eve `0.91.0` to `1.0.2`. For the `queueAuthMode`
step a new session that reported Eve `1.0.2` asked its server process: it
was 27 seconds old and had written no such line since 1.1 seconds after its
start. `eden destroy` failed the same way after 88 seconds.

A control run on the published World `0.12.0` from npm, started on Eve
`1.0.2` with no upgrade and no sleep step (target
`eden-live-20261118-387497fe`, `09:43:47Z` to `09:55:33Z`), failed the
`queueAuthMode` step as intended. The server process had written
`[workflow-sdk] This World declares no queueAuthMode, …`. So the step sees
the warning on Cloudflare when it is there. `eden destroy` took 67 seconds
and left nothing: the URL returned 404, and Wrangler showed no Worker, no
secrets, no Container application, and no registry image.

What was left behind. Cloudflare's registry answered `403 Forbidden`, with
the message `snapshot manifests cannot be deleted through this API`, to
every delete of a `rootfs-snapshot-*` or `rootfs-set-*` tag, from
`eden destroy`, from a second `eden destroy`, and from
`wrangler containers images delete` with Wrangler `4.147.0` and `4.164.0`,
for 30 minutes after the first run. No `candidate` tag was left. The run
on 2026-11-17 ended with no registry image after an upgrade and a sleep, so
this was not seen then. Three repositories with ten such tags stayed in the
account: two from the first target and one from the second. The second
target had the default one hour idle window; its two tags are in the
repository of its Eve `0.91.0` version. Cloudflare's snapshot guide says
snapshots expire 30 days after their last restore and that the Container
binding has no method to delete them.

Two attempts before these runs stopped at `eden preflight`, before any
deploy:

- With the workspace World in an npm project, `VAL-BUILD-001` rejected the
  lockfile. Eden takes npm packages only from the public registry, so the
  script now makes a pnpm project for the workspace World.
- The pnpm project had no policy for dependency build scripts
  (`ERR_PNPM_IGNORED_BUILDS`). The script now writes the floor fixture's
  `pnpm-workspace.yaml`.

## Scripted live check, Eve 0.91.0 to 1.0.2 (2026-11-17)

The first passing run of `pnpm run check:live`, on macOS with Docker,
against the maintainer's Cloudflare account. Three earlier attempts the same
day failed: a script bug, an unavailable model, and a loaded machine. They
are listed below. The CLI was built from main at `7899dc9`.
The project came from `npx eve@0.91.0 init` with `just-bash` `3.6.1` and
`@moinulmoin/eden-world-cloudflare` `0.12.0` from npm. The idle window was
`EDEN_EVE_CONTAINER_SLEEP_AFTER=90s`. The run took 27 minutes, from
`21:50:18Z` to `22:17:13Z`. Other builds were running on the machine, so
the times below are slow ones.

- `eden preflight` passed 14 checks with no warnings in 231 seconds.
- The fresh deploy took 333 seconds. Health was ready on the first request.
  An unauthenticated session request returned HTTP 401.
- Session `wrun_01M7NRCAPX2GMMG5SK2AB3E1ZK` started on Eve `0.91.0`. Bash
  wrote a file and read it back with exit code 0.
- The same-version update took 235 seconds, on the same URL, and printed the
  `EVE_UPDATE_IN_FLIGHT` warning. The same session answered and bash read
  the file back. A new session ran bash.
- After the project moved to Eve `1.0.2`, the deploy took 322 seconds, on
  the same URL. The same session answered with the same ID, its two earlier
  turns were still in its stream, and bash read the file back. A new session
  reported Eve `1.0.2` and ran bash.
- After 165 seconds with no requests, the first health request took 6.4
  seconds. The server process was 7 seconds old when the session asked, so
  the container had stopped and started. Bash read the file back again.
- `eden destroy` took 196 seconds. The URL returned 404. Wrangler showed no
  Worker, no secrets, no Container application, and no registry image for
  the target.

This is the first passing live run on Eve `1.0.2`, and the first dated run
of a session moving across an Eve upgrade.

A second run started on Eve `1.0.2` with no upgrade: preflight took 126
seconds and the fresh deploy 220 seconds. It was then interrupted with
SIGINT on purpose. The script ran `eden destroy` (61 seconds) and nothing
of that target was left.

The three earlier attempts on the same day failed before the full run
passed:

- `pnpm run` exports `npm_*` settings that pointed the project's
  `npm install` at the Eden repository. The script now removes them.
- The free model was not available (`MODEL_CALL_FAILED`), which ended the
  session. The script now uses the fixtures' fallback models. Destroy ran
  after that failure and left nothing behind.
- Under heavy machine load, preflight's local boot did not become healthy
  in time (`EVE_HEALTH_FAILED`). The next run passed unchanged.

On another temporary target the `.eden/` folder was moved aside. `eden
destroy` stopped with `EVE_DESTROY_RECORD_UNPROVEN`. The manual steps in
[The `.eden/` folder is lost](./troubleshooting.md#the-eden-folder-is-lost)
then removed the Worker, the Container application, and the registry image.
The URL returned 404 and nothing with the name was left. That target had not
slept, so it had no `rootfs-snapshot-*` tags to delete.

## Eve 1.0.2 checks (2026-11-17)

Run on macOS with Docker, without Cloudflare credentials. No live Cloudflare
run was made for Eve `1.0.2`.

- The compatibility gate passed for both fixtures: Eve `0.91.0` with
  `@workflow/world-postgres` `5.0.5`, and Eve `1.0.2` with `5.2.1`.
- A project from `npx eve@1.0.2 init`, set up with the README's fresh-project
  steps, passed every build and boot check of `eden preflight`
  (`VAL-BUILD-001` to `VAL-BUILD-007`). The two Cloudflare access checks did
  not run.
- Eve `1.0.2` with `@moinulmoin/eden-world-cloudflare` `0.12.0`, against the
  World's core served over RPC on the same machine: a session was admitted
  with HTTP 202 and its first turn ran up to the model call, which had no
  model key.
- Once a session has started, Eve `1.0.2` with the Postgres World takes about
  five seconds to exit after SIGTERM. Eve `1.0.0-rc.6` exited within a second.

## Eve 0.83.0 sandbox selection

Eve `0.83.0` removed microsandbox and changed `DefaultSandbox`: production no
longer falls back to `just-bash`; that fallback is only for development and
evaluation. Eden has no nested Docker daemon, so install `just-bash` as a
production dependency and explicitly select it in `agent/sandbox.ts`, or in
`agent/sandbox/sandbox.ts` when an `agent/sandbox/` folder exists:

```ts
import { defineSandbox } from 'eve/sandbox';
import { JustBashSandbox } from 'eve/sandbox/just-bash';

export const environment = JustBashSandbox.environment();
export default defineSandbox(() => environment.open());
```

Eden accepts this explicit provider and rejects other providers. With Eve
`0.83.0` and later, leaving the production default selected fails early with
`EVE_SANDBOX_PROVIDER` and setup instructions; do not enable `EVE_DEV` to bypass
production selection. Older Eve releases keep their existing default behavior.

The `0.83.0` sessions directory remains
`/workspace/.eve/sandbox-cache/just-bash/sessions`. Eden carries that same
directory across image updates, but Eve's state protocol changed. Source-level
fallback to fresh sandbox state for incompatible older state is separate from
whether Eve permits the old session to execute; the live upgrade below was
rejected before sandbox access.

## Eve 0.82.0 to 0.83.0 live upgrade (2026-10-23)

A project using Cloudflare World `0.8.0` deployed Eve `0.82.0`; session
`wrun_01M5M1RCHS9F5CPA22J7XRMJG9` ran bash and wrote `upgrade-proof.txt`.
After upgrading to Eve `0.83.0` with an explicit `JustBashSandbox` module,
Eden deployed the update successfully. A POST to the same session returned:

```json
{"code":"session_stranded","error":"This session is no longer available.","ok":false,"eveVersion":"0.82.0"}
```

The response was HTTP 409, before sandbox access. Eve only continues a
session on the Eve version that started it unless its World declares
`deploymentAffinity`. The World in this run did not. Carrying sandbox files
alone did not keep these sessions working. With an older World, start new
sessions after an Eve upgrade.

A new `0.83.0` Cloudflare World session ran bash successfully. A separate live
local World `0.83.0` run passed multi-step queue execution with two bash tools.
The same-version update below separately proved that sandbox files and a
queued task survived. It did not test an Eve upgrade.

## Eve 0.83.0 skill-update carry and queued task (2026-10-23)

With Eve `0.83.0`, explicit `JustBashSandbox`, and Cloudflare World `0.8.0`,
session `wrun_01M5M2HC2S9PDVHRGVD6HGM221` wrote `/workspace/carry-proof.txt`
containing `eden083-carry-marker`. At `09:47:55.770Z` it queued a durable
`delayed_marker` task with a `900000` ms delay. A skill was then added at
`agent/skills/carry-proof/SKILL.md`, and Eden redeployed the same target with
`ok: true`.

After the update, bash in the same session returned exit code 0 at
`10:02:57.283Z` with:

```text
eden083-carry-marker
post-update-bash-ok
```

The delayed task completed at `10:03:00.116Z`, after the update. A subsequent
bash call read `delayed-marker.txt`, returning `eden083-queued-across-update`
with exit code 0. This establishes same-version sandbox-file carry and
continuation of a pending durable queued task across a skill update for this
Cloudflare World setup.

The separate local World `0.83.0` run passed multi-step queue execution with
two bash tools. Postgres was not checked on `0.83.0`; the earlier proof
database expired and its environment file was deleted.

## Eve 0.91.0 and 1.0.0-rc.3 (2026-11-04)

Fresh `eve init` projects on both releases, with `just-bash`, an explicit
`JustBashSandbox` module, a bearer authenticator, and Cloudflare World `0.8.0`,
passed preflight, deployed, and ran a bash tool call in a live session
(`EDEN_RC3_BASH_OK` and `EDEN_091_BASH_OK`, exit code 0, turn completed). The
`0.91.0` env file also held `WORKFLOW_SPEC_VERSION=8` and a one-character value,
which failed deploys before 0.9.0.

Eve `1.0.0-rc.3` creates Workflow spec 9 runs by default, which need a World
capability Eden's Cloudflare World does not declare. That did not break the
live run: Eve creates runs at the World's declared spec version (8). Eve
`0.90.0` and later answer `GET /eve/v1/info` with 403 for non-operator
principals; Eden does not call it. Without a sandbox module, released Eden 0.8.0
deployed a `1.0.0-rc.3` project whose bash call then failed with
`DefaultSandbox has no sandbox provider for this build`.

## Compaction handoff on the Cloudflare World (2026-11-04)

After a compaction, Eve moves a session to a fresh workflow run so a long
session's run history stays bounded. Eve does this only when the World declares
`hookForceClaim` and `hookRetention`; Cloudflare World `0.9.0` and earlier
declare neither, so Eve logs `session handoff unavailable` and keeps one
growing run. Cloudflare World `0.10.0` declares both. It is built on
`@workflow/world` `5.1.0` and still creates spec 8 runs.

Live on Eve `1.0.0-rc.3`, both Worlds deployed, ran bash, compacted (HTTP 202),
and ran bash again (exit code 0):

| World | Owner run after compaction | Container log |
| --- | --- | --- |
| `0.9.0` | Unchanged (`wrun_01M6K7B2J727T8E8WAKFD854K3`) | `session handoff unavailable` |
| `0.10.0` | `wrun_01M6K7K2DTM3WT6JBDGM5M1DRF` → `wrun_01M6K7MAFH9E2274AGBN7F12MP` | No handoff warning |

The session ID (`wrun_01M6K7JEFSB77SZFHTN570S5ZP`), its stream, and its
channel address stayed the same, and the stream kept the earlier history. A
local `eve build` + `eve start` run on Eve `0.91.0` and `1.0.0-rc.3` against the
updated World also ran bash. Eve `0.68.0`–`0.82.0` were not run against it.
This run proved compaction handoff on one Eve version, not a move between
Eve versions. See [session behavior across Eve upgrades](./eve-compatibility.md#session-behavior-across-eve-upgrades).

## Eve 1.0.0-rc.6 atomic start Hooks (2026-11-06)

Eve `1.0.0-rc.6` claims a new session's channel address in the same step that
creates its workflow run, and refuses to start a session unless the World
declares `atomicStartHook`. Released Eden `0.11.0` with Cloudflare World
`0.11.0` passed preflight with no warnings and deployed a fresh `rc.6` project,
but `POST /eve/v1/session` returned HTTP 500 and the container logged:

```text
Error: The configured Workflow world does not support atomic start hooks, which eve needs to start a session. Use the local world, Vercel Workflow, or @workflow/world-postgres 5.1.1 or later.
```

The same release with the local World ran a session on `rc.6`: bash, Eve's new
default `edit_file` tool, and a non-zero exit reported to the model as
`[exit code: 7]`. After an in-place update the old session returned HTTP 409
`session_not_active` (the local World resets on update) and a new session ran
bash.

The updated Cloudflare World admits a session's run and its start Hook in one
Durable Object transaction and declares `atomicStartHook`. Through the client
RPC path it passes 27 cases of `@workflow/world` `5.1.0`'s atomic start hook
conformance suite; the 5 orphan-bound cases are skipped because they need a
candidate admitted without its run, which one transaction cannot leave behind.
Live on a fresh `rc.6` project with that World, a new session returned HTTP
202 and ran bash and `edit_file`; after a same-version update the session
continued (HTTP 202, same session ID, file intact) and a new session ran bash.
The container log had no atomic start hook error. Racing first messages to one
channel address were not tested: Eve's HTTP channel only addresses sessions by
ID.

Eve also says sessions from Eve before `0.83.0` can't move to `rc.6`, and
the Postgres World needs `@workflow/world-postgres` `5.1.1` or later.

## Eve 1.0.0-rc.6 with the Postgres World (2026-11-07)

Released Eden `0.11.4` passed preflight on a fresh `rc.6` project with
`@workflow/world-postgres` `5.0.5` and a Neon database, and the deployment
answered health checks, but `POST /eve/v1/session` returned HTTP 500. The
same image run locally logged the atomic start hook error above. Eden now
fails `EVE_WORLD_PAIRING` before deploying when Eve needs atomic start hooks
and the Postgres World is older than `5.1.1`. `5.1.0` declares the capability
but reads `start({ hook })`, while Eve passes `experimental_hook`, which
`5.1.1` reads.

With `5.1.1`, live on Cloudflare: a new session replied and ran bash, which
wrote a file; after a same-version in-place update the same session (same
ID) read the file back; a new session ran after the update; destroy left the
URL returning 404.

## Sandbox resume compatibility

Eden's temporary [eve#4440](https://github.com/vercel/eve/issues/4440) patch
recognizes the exact published binding hashes for Eve `0.68.0`, `0.71.2`,
`0.72.1`, and `0.79.1`; Eve `0.80.1`, `0.81.0`, and `0.82.0` ship the same
binding as `0.79.1`. Recognizing a hash is not a claim that every release
passed the complete live gate.

- `0.68.0`, `0.71.2`, and `0.72.1` expose a prepared `templateRootPath`;
  session creation accepts the prepared artifact.
- `0.79.1` exposes a prepared `templateKey`; session creation accepts the
  template directory resolved with Eve's own `resolveTemplateRootPath`.
  Its original `resume()` still has the upstream generation-mismatch bug.

Both replacements enforce the original sessions-directory containment,
recreate a missing root from the current template, and refresh authored
`$HOME/.agents/skills` on a template-generation change without overwriting
user workspace files. The prepared cache and session directory remain
`.eve/sandbox-cache/just-bash/{templates,sessions}` in Eve `0.79.1`, so no
runtime storage-path migration is necessary. An unknown binding hash remains
unpatched and prints `! EVE_SANDBOX_RESUME_PATCH`; recognized bindings print
`✓ EVE_SANDBOX_RESUME_PATCH`.

Eve `0.83.0` and later stable releases include the upstream fix
(vercel/eve#5132). Eden leaves those bindings unchanged and reports
`✓ EVE_SANDBOX_RESUME_PATCH — not needed`. A prerelease of `0.83.0` still
uses the older checksum-based decision.

## Fresh Eve 0.79.1 launch gate (2026-10-15)

The fresh initializer project used Eve `0.79.1`, AI SDK `7.0.140`,
just-bash `3.6.0`, pnpm `11.21.0`, Node `24.17.0`,
`alibaba/qwen3.7-flash` with a 32,000-token logical model window, and a bearer
authenticator backed by an owner-readable environment file outside the repo.
The full persistence proof uses `@moinulmoin/eden-world-cloudflare@0.7.0`:
the default local World cannot preserve the conversation itself across an
image update.

The published Eden `0.7.0` baseline deployed Eve `0.79.1` but printed
`! EVE_SANDBOX_RESUME_PATCH`. Its real bash call wrote and read `base-1`;
`ls ~/.agents/skills` returned exit code 2 because the untouched scaffold
has no authored skills directory. The local CLI's recognized patch instead
prints `✓ EVE_SANDBOX_RESUME_PATCH`.

An update exposed a separate native-container runtime issue: a resident
Durable Object can keep its old Worker code/environment while its container
monitor remains active. New outer-Worker generation headers alone are not
proof of a new image. The deployment health gate correctly refused promotion
(`DEPLOY_INDETERMINATE`), and even a brand-new conversation still saw the
old skill. The fixed runtime rejects a mismatched deployment before
forwarding, resets the stale object, and retries the bodyless request once.
Body-bearing requests synchronize through the same bodyless health path
before forwarding the original stream exactly once, without cloning it.
The existing image reconciliation, sandbox carry, and
`x-eden-eve-started-deployment` health gate then prove the new image.

The awake update printed `✓ updated`; the original conversation read its
preserved `launch-proof-file` and skill marker `EDEN_LAUNCH_SKILL_V2`
(exit code 0, empty stderr). A new conversation independently read V2.

The next update started with zero Container instances at `09:33:00Z`, and
the read-only inventory still showed zero at `09:34:00Z` during the build.
It also printed `✓ updated`. At `09:36:24Z`, the same conversation read
`launch-proof-file` and `EDEN_LAUNCH_SKILL_V3` with exit code 0 and empty
stderr; a new conversation independently read V3.

The sleep/schedule fixture uses `EDEN_EVE_CONTAINER_SLEEP_AFTER=90s` and
`*/10 * * * *`, not every three minutes: Eden's four-minute wake lead
intentionally keeps a three-minute schedule continuously awake. The first
multi-update attempt observed delayed Cron propagation and no ticks yet;
the original conversation nevertheless read its file and V3 skill again
after sleep at `09:51:33Z` (exit code 0).

A separate fresh initializer project was then deployed once, without further
updates, as `eden-launch-sched-proof`. Deployment completed at
`10:08:58.092Z`; the first Cron invocation was observed at `10:25:46.003Z`
(16 minutes 47.911 seconds later). Only read-only Container inventory was
queried while waiting; there were no external HTTP requests to the agent
between deployment and the final evidence read at `10:41:10Z`.

The persisted schedule records contain exactly one tick at `10:30:00.019Z`
and exactly one at `10:40:00.011Z`. Between them:

- The native host's idle-sleep alarm ran at `10:33:15Z`, 90 seconds after the
  preceding Cron health wake.
- `wrangler containers list --json` showed zero instances at
  `10:33:57.246Z`, `10:34:59.690Z`, and `10:36:02.476Z`.
- The next due Cron wake ran at `10:36:45Z`. At `10:41:14.994Z` the evidence
  tool reported process uptime `266.471219656` seconds, placing the new
  server process start at approximately `10:36:48.523Z`, before the next tick.

The inventory command also reported zero instances during active execution
with `durable_object` scheduling, so its count alone is not a reliable wake
signal. The sleep alarm, restarted-process uptime, and persisted consecutive
tick records provide the additional sleep/wake evidence. The disposable
observer's stricter `instances > 0` wake assertion therefore failed despite
these verified behavior criteria; no runtime change was needed.

This fresh proof also exposed a publication deadline problem: Cloudflare
image preparation consumed almost all of Wrangler's former 120-second
budget, leaving a placeholder Worker. Publication now gets 600 seconds;
other Wrangler operations retain their previous deadlines. Retrying that
partial target failed closed with `VAL-CLI-007-TARGET-CONFLICT`; it was
destroyed before the successful fresh-target proof.

Cloudflare reported an active
[Western Europe Durable Objects incident](https://www.cloudflarestatus.com/incidents/wvzqdm21spz0);
its relation to the observed propagation and image-preparation delays is
unproven.

All five disposable targets (`eden-launch-base`, `eden-launch-latest`,
`eden-launch-proof`, `eden-launch-sched`, and `eden-launch-sched-proof`) were
removed with `eden destroy`, including the incomplete placeholder
publication and both repositories retained by the earlier indeterminate
update. All former origins returned HTTP 404; the final
`wrangler containers list --json` and registry image query filtered by
`eden-launch` both returned `[]`. The final build, typecheck, ESLint with
zero warnings, and all 284 tests passed.

## Fresh Eve 0.81.0 launch run (2026-10-19)

Eve `0.80.1` and `0.81.0` shipped after Eden `0.7.1`. Both releases' just-bash
binding has the same sha256 as `0.79.1`
(`ab8b1ad7398af8f6fd2a1e91eb0d1ff8d2b9b9afe1836234f36ce0e896791c45`), so the
temporary eve#4440 fix applies unchanged. Fresh initializer projects for both
passed `eden preflight` (published `0.7.1` for `0.80.1`, the `0.7.2` build for
`0.81.0`).

The live run used the published `@moinulmoin/eden@0.7.2` on a fresh
`npx eve@0.81.0 init my-eve-agent --non-interactive` project: AI SDK
`7.0.143`, just-bash `3.6.0`, pnpm `11.21.0`, Node `24.17.0`,
`alibaba/qwen3.7-flash` with a 32,000-token logical model window, and a bearer
authenticator backed by an owner-readable environment file outside the repo,
on the default local Workflow World.

- `eden deploy` printed `✓ EVE_SANDBOX_RESUME_PATCH` and
  `✓ deployed my-eve-agent-9e510242 (preview) · eve 0.81.0` in 215 seconds.
- `/eve/v1/health` returned `ready`; unauthenticated `/eve/v1/info` returned
  401.
- `eve remote invoke` with the bearer returned a completed model reply in
  about 6 seconds, and a second turn's `bash` tool call returned
  `launch-day`.
- After adding a sign-off rule to `agent/instructions.md`, the same
  `eden deploy` printed `✓ updated` in 194 seconds on the same URL, and the
  next reply followed the new instruction.
- `eden destroy` removed the Worker, Container application, and registry
  repository in 31 seconds; the origin returned 404 and
  `wrangler containers list` reported no containers.

The run's captured output is the source of the landing-page terminal and
`docs/assets/eden-deploy.gif`.

## Fresh Eve 0.82.0 preflight (2026-10-22)

Eve `0.82.0`'s just-bash binding has the same sha256 as `0.79.1`–`0.81.0`
(`ab8b1ad7398af8f6fd2a1e91eb0d1ff8d2b9b9afe1836234f36ce0e896791c45`), so the
temporary eve#4440 fix applies unchanged. A fresh
`npx eve@0.82.0 init my-agent --non-interactive` project, converted to pnpm
`11.21.0` with `just-bash` `3.6.0` using the setup documented at that time, passed
`eden preflight` with the published `@moinulmoin/eden@0.7.3` in 74 seconds:
frozen install, Eve build, `✓ EVE_SANDBOX_RESUME_PATCH`, linux/amd64 image
boot and health, and read-only Cloudflare access. This pnpm run did not include
a live deploy; the later npm launch run below did.

The upstream fix for eve#4440 (vercel/eve#5132) merged after `0.82.0` and
shipped in Eve `0.83.0`.

## Fresh Eve 0.82.0 npm launch run (2026-10-22)

A fresh `npx eve@0.82.0 init <name> --non-interactive` project retained its
generated v3 `package-lock.json` and no `packageManager` declaration. No
conversion to pnpm was performed.

- Pristine preflight failed after 16 seconds, reporting
  `EVE_JUST_BASH_MISSING`, `EVE_AUTH_SCAFFOLD`, and `EVE_WORLD_LOCAL`, plus the
  missing-`just-bash` build remediation.
- After `npm install just-bash@3.6.0`, bearer authentication, and model
  `alibaba/qwen3.7-flash` with `modelContextWindowTokens: 32000`, preflight
  passed in 74 seconds and deployment completed in 174 seconds.
- The deployed `eden-npm-1022.moinulislammoin2019.workers.dev` returned health
  HTTP 200 and unauthenticated info HTTP 401. An authenticated session returned
  HTTP 202 and streamed a real model reply: `message.completed` containing
  `EDEN_NPM_LIVE_OK`, followed by `turn.completed`.

This run used the default local Workflow World. `eden destroy` completed in
42 seconds and verified deletion of the Worker, Container application, and
registry repository. Independent checks returned HTTP 404 from the former
health URL, `No containers found.` from `wrangler containers list`, and
Cloudflare code `10007` (Worker does not exist) from `wrangler deployments list`.

The unchanged pnpm compatibility fixture (Eve `0.68.0`, pnpm `11.21.0`) also
passed preflight in 65 seconds, including frozen install, Linux/amd64 runtime
boot and health, and read-only Cloudflare target checks.
