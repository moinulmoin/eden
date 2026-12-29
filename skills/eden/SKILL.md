---
name: eden
description: Deploy, update, check, or remove a Vercel Eve agent on Cloudflare, a local Docker engine or AWS with the Eden CLI. Use when someone wants to run Eve off Vercel, check if an Eve project is ready to deploy, ship a change, upgrade Eve, or tear a deployment down.
---

# Eden: run an Eve agent on Cloudflare, Docker or AWS

Eden (`@moinulmoin/eden`) builds an existing Eve project as-is. It never
rewrites the project; use preflight to find any changes it needs. The notes
`eve init` prints are for Vercel, so use this guide for Eden deployments.

`npx @moinulmoin/eden skill` prints this guide for the installed CLI version.
Docs: https://github.com/moinulmoin/eden (failure and warning codes:
`docs/troubleshooting.md`).

Pick the section for the target before reading anything else:

- **Docker**: [Docker target](#docker-target).
- **AWS**: [AWS target](#aws-target).
- **Cloudflare** (the default, omit `--target` or pass `--target cloudflare`):
  start at [The loop](#the-loop), then read
  [Project setup](#project-setup), then
  [Machine and account](#machine-and-account).

The three sections share no commands. Each names the shared sections its
target needs. [Env file and secrets](#env-file-and-secrets) and
[When something fails](#when-something-fails) apply on every target. Every
target accepts `--target=value` as well as `--target value`.

## Docker target

1. Use one trusted local Docker Engine (stable 28 or later) via a Unix socket, with
   Linux/amd64 support. Use the Node, lockfile, `JustBashSandbox` (or
   [DockerSandbox](#a-real-linux-shell-docker-target-only)), real
   authenticator and model-key setup in [Project setup](#project-setup); its
   setup warnings print on Cloudflare only, so make those edits yourself.
   There is no Cloudflare login or `cf` version check.
2. Install the [Postgres World paired with Eve](https://github.com/moinulmoin/eden/blob/main/docs/deploy.md#durable-state-postgres-world)
   and set `experimental.workflow.world` to `"@workflow/world-postgres"` in
   the project before building. Give each target its own database. The
   same-engine endpoint check ignores credentials and query parameters.
   It cannot detect address aliases or guarantee exclusivity for concurrent
   first deploys or different engines.
3. Put a direct, unpooled `WORKFLOW_POSTGRES_URL` in a private env file,
   together with model and Eve auth values. The URL must work from the
   container; its `127.0.0.1` is not the Docker host. Use a fixed Postgres
   address and port: a randomly published port changed after an OrbStack
   restart and the agent kept trying the old port. Do not rely on shell
   variables or `DATABASE_URL`.

   For a local Postgres on Docker Engine on Linux, publish it on the bridge
   gateway, never on `0.0.0.0` (on OrbStack use `127.0.0.1`), and check it
   from a container:

   ```sh
   BIND="$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')"
   docker run -d --name my-agent-postgres --env-file ~/.config/my-agent/postgres.env \
     --restart unless-stopped --stop-signal SIGTERM --stop-timeout 60 \
     --volume my-agent-pgdata:/var/lib/postgresql/data \
     --publish "$BIND:32797:5432" postgres:16
   docker run --rm --add-host host.docker.internal:host-gateway postgres:16 \
     pg_isready -h host.docker.internal -p 32797   # expect "accepting connections"
   ```

   `postgres.env` holds `POSTGRES_PASSWORD`; the URL's host is then
   `host.docker.internal:32797`. Get the user's confirmation before a
   production deploy, then deploy (a few minutes; allow a long shell timeout):

   ```sh
   npx -- @moinulmoin/eden deploy --target docker --name my-agent \
     --env-file ~/.config/my-agent/docker.env --json
   ```

   Fix failed checks using their `remediation`. To check without deploying,
   run `preflight` with the same options: it does the same build, so do not
   run both by habit. It does not migrate the supplied database.
4. Set `ORIGIN` to the exact `deployment.origin` from a successful deploy
   (`http://127.0.0.1:<port>`). Load the channel's bearer token into
   `AGENT_AUTH_TOKEN` without printing it. Check health and send a message:

   ```sh
   curl -sS "$ORIGIN/eve/v1/health"   # expect "status":"ready"
   printf 'Authorization: Bearer %s\n' "$AGENT_AUTH_TOKEN" |
     curl -sS "$ORIGIN/eve/v1/session" -H @- \
       -H 'Content-Type: application/json' \
       -d '{"message":"Reply with one word: ready"}'
   ```

   Set `SESSION_ID` to the returned `sessionId`, then read the reply:

   ```sh
   printf 'Authorization: Bearer %s\n' "$AGENT_AUTH_TOKEN" |
     curl -sSN "$ORIGIN/eve/v1/session/$SESSION_ID/stream" -H @-
   ```

   Stop at `turn.settled`. See [Verify](#verify) for the stream format.
   Deploy again with the same selectors to update. The origin, network,
   and conversation volume stay; the container is replaced.
   Updates can interrupt service. Docker has no kept-version routing.
   An Eve upgrade can strand existing Postgres World sessions, which then
   return HTTP 409 `session_stranded`. Preflight and deploy warn with
   `EVE_VERSION_CHANGE_ENDS_SESSIONS`; tell the user before deploying. Read the
   [troubleshooting section](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md#old-sessions-return-session_stranded-after-an-eve-upgrade)
   before upgrading.
5. Get the user's go-ahead before destroy. Use the same project,
   environment, and name as deploy: without `--env` the command means
   `preview`, so add `--env production` for a production target, and add
   `--project <dir>` when outside its project. It deletes the exact
   conversation volume and leaves Postgres alone. It rejects `--env-file`:

   ```sh
   npx -- @moinulmoin/eden destroy --target docker --env preview --name my-agent --json
   ```

   A second destroy reports `status: "absent"` after verified removal.

There is no idle sleep. The service uses Docker's `unless-stopped` restart
policy. There is no Worker secret store or route filtering. Docker
administrators can read the container environment. Application stdout and
stderr go to engine logs outside Eden's redaction, so do not log secrets.
Use real Eve authentication. If the user wants remote access, they must
configure their own [reverse proxy](https://github.com/moinulmoin/eden/blob/main/docs/security.md#docker-security-boundary).

Without `--json`, Docker writes failures to stderr.
`--json` prints exactly one object to stdout with `target: "docker"` and no Cloudflare
fields. Check the exit code and `ok`, then `checks` and `warnings`. On a
refusal, read `error.code` and `error.remediation`. Keep any `deployment`
evidence: deploy can report the proved promotion even when cleanup fails.
Destroy can report `"failed"` or `"indeterminate"` on refusal. See the
[Docker JSON contract](https://github.com/moinulmoin/eden/blob/main/docs/reference.md#docker-results).

If a Docker deploy was interrupted or left the agent offline, run the same
`eden deploy` again. Never run `destroy` to get past it: destroy deletes the
conversation volume. See
[Interrupted Docker deploys](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md#interrupted-docker-deploys).

For `EVE_DOCKER_DATABASE_SHARED`, give this target its own database or
destroy the other target first with the user's permission. For
`EVE_DOCKER_PORT_UNAVAILABLE`, free the recorded loopback port and retry.
`EVE_DEPLOY_BUSY` may name a lock left by a dead run that Eden cannot check
(another container or machine, or Eden `0.19.1`). Only after you have checked
that no `eden` is running there, run the `rm` command in the message and rerun.

For `EVE_DOCKER_OWNERSHIP_UNPROVEN` or `DEPLOY_INDETERMINATE`, run the same
command once more first, with the same selectors. If it refuses again, or for `CLEANUP_UNVERIFIED`,
keep `.eden/eve-deploy/providers/docker/` and inspect
only the exact recorded resources. Do not steal a reservation, restart an
unproved service, or prune Docker. If `EVE_DOCKER_IMAGES_RETAINED` appears,
inspect `retainedImages` and remove those IDs only if no longer needed. If
`EVE_DOCKER_PROBES_RETAINED` appears, check each named resource's
`dev.eden.probe` label against a `probe-*-intent.json` under that directory,
then remove it by the ID `docker inspect` shows.
See [Docker troubleshooting](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md#docker-target).

## AWS target

The AWS target is one small server in the user's AWS account: a Lightsail
instance (2 GB, 60 GB, $12 a month) running Eve, Postgres and Caddy in
Docker, database included. There is no config file and nothing extra to
install beyond AWS credentials, Docker and the system ssh.

1. Follow [Deploy to AWS](https://github.com/moinulmoin/eden/blob/main/docs/aws.md)
   for what to know before deploying: one server with no failover, updates
   offline for seconds, secrets readable by whoever controls the server or
   its disk snapshots. Tell the user these facts. The credentials need the
   small deploy policy in `docs/aws-policy/lightsail.json` — the file's ARN
   fields carry the literal placeholders `AWS_ACCOUNT_ID` and `AWS_REGION`,
   which the administrator substitutes before attaching; an administrator
   attaches it — ask the user, never do it yourself.
   For the project itself, follow the shared setup in
   [Project setup](#project-setup): the Node and lockfile rules, the
   `JustBashSandbox` module, a real Eve authenticator, the model key, and
   the Postgres World the guide pairs with the project's Eve version.
   Preflight and deploy warn with `EVE_AUTH_SCAFFOLD` when the generated
   auth is unchanged: make the real-authenticator edit and keep the auth
   token in the env file. The env file must NOT define
   `WORKFLOW_POSTGRES_URL` — the database is included; a file that does is
   refused with `EVE_SERVER_EXTERNAL_DATABASE`.
2. AWS selection is explicit. The region comes from `--region`, or
   `AWS_REGION`/`AWS_DEFAULT_REGION`, or the selected profile's region key
   in the AWS config files — there is never a silent default, and without
   one the command refuses with `EVE_AWS_REGION_MISSING`. `--profile` names
   the profile; without it, an ambient `AWS_PROFILE` in the environment is
   refused rather than honored. Ask the user which profile or credentials to
   use and pass them explicitly.
3. Preflight writes nothing to AWS — no instance, no static IP — and prints
   what a first deploy costs. Run it until it passes:

   ```sh
   npx -- @moinulmoin/eden preflight --target aws --project . --env preview --name my-agent --env-file ~/agent.env --region us-east-1 --json
   ```

4. Deploy. Get the user's explicit go-ahead before a production deploy.
   Eden checks every input and builds the image before anything paid exists,
   prints the server price before the first create, and installs nothing
   until DNS is ready. After a failure it says what may still bill and
   prints the exact `eden destroy` command that removes it — tell the user
   both, and never delete AWS resources by hand while `.eden` records them.
   A static IP is tied to the target only by the allocate reply confirmed in
   the command itself: `EVE_LS_CANDIDATE_UNRESOLVED` naming an address means
   an allocate reply was lost or someone else holds the fixed name. Retries
   refuse on purpose; the fix is the Lightsail console step the failure
   prints — the user releases the address there, then the same command
   allocates a fresh one:

   ```sh
   npx -- @moinulmoin/eden deploy --target aws --project . --env preview --name my-agent --env-file ~/agent.env --region us-east-1 --json
   ```

   With `--domain agent.example.com`, the first run can end in the waiting
   state — exit 0, `deployment.status` `waiting-dns`, printing the server's
   address and the one A record to add. That is not a failure: the user adds
   the record, you run the same command again, and it resumes. The target
   remembers the domain, so updates never need it again and never lose the
   address; `--domain` with another name changes it. Without any `--domain`
   the site is `<ip>.sslip.io`, for trying out only.
5. Prove the agent works with a real authenticated message over the origin,
   exactly as [Verify](#verify) shows: health,
   session create with the bearer token on stdin, stream to `turn.settled`.
6. Deploy again to update. The agent is offline for seconds while the new
   version swaps in; a changed image ships whole while the old
   version serves, so an update over a slow link takes minutes overall.
   An Eve version upgrade strands existing Postgres-World sessions: they
   return HTTP 409 `session_stranded` and users start new ones. Tell the
   user before upgrading. `deploy` warns with
   `EVE_VERSION_CHANGE_ENDS_SESSIONS` when it can read the running version;
   AWS `preflight` does not warn.
7. Backup and restore are theirs to ask for:

   ```sh
   npx -- @moinulmoin/eden backup --target aws --project . --env preview --name my-agent --region us-east-1 --json
   npx -- @moinulmoin/eden restore --target aws --project . --env preview --name my-agent --region us-east-1 --json
   ```

   Restore brings back the old code and data, not the old settings: the agent
   starts with the env values of the latest deploy. A backup writes one
   verified pair on the server, which keeps the newest
   three — writing a new pair can prune the oldest one, possibly the only
   pre-corruption pair, so never run `eden backup` just to list pairs. The
   `pairs` list in the backup output is the only listing; keep it. A backup
   takes the agent offline for seconds while the pair is written. A restore
   takes the agent offline; `--pair` takes the full path exactly as the
   output printed it — the same directory spelled any other way, a trailing
   slash included, is refused — and the default is the newest pair whose
   version served healthily. A restore refuses itself when this exact
   pair's data was already extracted and recorded — running it again
   would discard everything since, and the fence survives a crash or a
   reboot of the server. If the data is restored but the agent does not
   answer, `--again` is the override; a deploy or a backup clears the
   fence. Backup, restore and destroy need the exact `--name`;
   they never derive one.
8. Destroy is its own step, only on the user's explicit go-ahead, and it
   requires `--delete-data`: the server, its whole disk — database, session
   files, backup pairs — and its automatic snapshots are deleted
   permanently. Confirm `--project`, `--env` and `--name` with the user as
   on the other targets. Manual snapshots, if any, are listed in
   `retainedSnapshots`; they keep billing and are never deleted — tell the
   user:

   ```sh
   npx -- @moinulmoin/eden destroy --target aws --project . --env preview --name my-agent --region us-east-1 --delete-data --json
   ```

9. The retired Fargate target: `--aws-config` and any project with state in
   `.eden/eve-deploy/providers/aws` are refused before anything is built or
   created with `EVE_AWS_LEGACY_TARGET`. Its resources may still be billing.
   Only Eden 0.18.0 manages that deployment, and its syntax differs from
   today's: every option except `--json` is required, there is no
   `--region`, `--profile` or `--delete-data`, and there is no backup or
   restore at all. The destroy form is:

   ```sh
   npx @moinulmoin/eden@0.18.0 destroy --target aws --aws-config <aws-config> --project <project> --env <env> --name <name>
   ```

   with the project's `.eden` folder in place. Fill in all four from the
   original deploy. The folders in `.eden/eve-deploy/providers/aws/targets`
   are named `<env>-<name>`; ask the user which one is meant and never pick
   one yourself. 0.18.0 also needs the 12 AWS SDK packages installed
   where it runs; its own docs at the `v0.18.0` tag explain that. Never work
   around the refusal by deleting the state directory.



## The loop

1. Check the machine and account (below).
2. Write the env file (below).
3. Run preflight and read the JSON. It changes nothing on Cloudflare, but
   with the Postgres World it runs the World's schema migration on the
   supplied database, so have the user back the database up first:

   ```sh
   npx @moinulmoin/eden preflight --env-file ~/.config/<agent>/preview.env --json
   ```

   Preflight builds and boots the agent locally and checks Cloudflare
   access. Before it builds, it reports every
   setup problem it can see (env file, Eve version, sandbox, Cloudflare
   login, and the warnings) in one run. It prints one JSON object:
   `ok`, `checks[]` (`id`, `status`, `message`, `remediation`) and
   `warnings[]` (`id`, `message`, `remediation`).
4. Fix every failed check, then every warning, using its `remediation`. Re-run
   until `ok` is `true` and no warning applies. A warning does not block a
   deploy, but each one names something that breaks or loses data on
   Cloudflare; only leave one if the user accepts that.
5. A clean preflight means the project can run on Cloudflare. It does not
   check that keys are real: before deploying, make sure the user has replaced
   every placeholder secret in the env file.
6. Deploy, then verify with a real message (below). Confirm with the user
   first for production.

## Machine and account

- macOS or Linux, Node `^24.22.0 || ^26.12.0` (any other
  stops with `EVE_NODE_UNSUPPORTED`)
- Docker or OrbStack running, with linux/amd64 support
- Cloudflare Workers Paid plan (Containers need it), and Cloudflare's `cf`
  CLI signed in: `npx cf@1.4.0 auth login` (the user must do this in a
  browser), or `CLOUDFLARE_API_TOKEN` set. `cf` does not read a Wrangler
  login, which Eden 0.14 and earlier used. A new `cf` login also asks for
  billing read and write access, which Eden never uses; an existing login
  keeps its scopes.
- Eden sends one anonymous usage event when preflight, deploy, destroy,
  backup or restore ends, and prints a three-line notice about it on stderr the first time.
  The notice is not an error, and `--json` stdout is unchanged. If the user
  wants it off, set `EDEN_TELEMETRY=0` or `DO_NOT_TRACK=1`. The README's
  Telemetry section lists every field.

## Project setup

These are what preflight checks most often. `EVE_AUTH_SCAFFOLD` is printed
on every target. The other warnings named below
(`EVE_AI_GATEWAY_KEY_MISSING`, `EVE_VERCEL_CONNECT`, `EVE_WORLD_LOCAL`) are
printed by Cloudflare preflight only, so on Docker and AWS make those edits
yourself. Fix them before the first run to save a build. For a fresh `eve init` project, run
`npm install just-bash@3.6.5 @moinulmoin/eden-world-cloudflare` (on Docker or
AWS install `@workflow/world-postgres` at the version paired with the Eve
version instead), then make the
sandbox, channel auth, and durable state edits below.

- **Node.** Node `^24.22.0 || ^26.12.0` on macOS or Linux, on every target;
  any other stops with `EVE_NODE_UNSUPPORTED`.
- **Eve floor.** `preflight` and `deploy` require Eve `>=0.91.0`; older
  projects fail with `EVE_VERSION_UNSUPPORTED`. Existing deployments keep
  running, and `destroy` still works. To redeploy an older project unchanged,
  use `npx @moinulmoin/eden@0.11.5 deploy` with the same `--project`, `--env`,
  `--name`, and `.eden` folder. That CLI is frozen and unmaintained.
  Upgrading Eve instead may strand Postgres-World sessions; see
  [session_stranded](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md#old-sessions-return-session_stranded-after-an-eve-upgrade).
  The latest tested public-target pair is Eve `1.28.0` with Postgres World
  `5.9.0`, `ai` `7.1.20` and `just-bash` `3.6.5`, which npm, pnpm and bun
  all install on Eve `1.28.0`. Eve `1.21.0`'s peer range
  stops below `5.9.0`, so a project that stays on it installs Postgres
  World `5.8.1`, or `5.9.0` only with pnpm or npm's `--legacy-peer-deps`.
  Eve `1.11.0` to `1.27.0`
  are accepted; Eve `1.14.0` to `1.16.0` need Postgres World `5.6.3`, and
`5.7.0` or later fail `EVE_WORLD_PAIRING` there. An Eve
  newer than `1.28.0` warns `EVE_VERSION_UNTESTED`. When Eden cannot read
  what Eve built, it fails with `EVE_COMPILED_AGENT_UNREADABLE` and never
  assumes a local World or no schedules: pin Eve to `1.28.0` or update Eden.
- **One lockfile.** Either a root `package-lock.json`, or an exact
  `"packageManager": "pnpm@x.y.z"` with a root `pnpm-lock.yaml`. Not both, not
  Bun. Dependency install scripts do not run.
- **Sandbox.** Add `just-bash` as a production dependency and select it
  explicitly in `agent/sandbox.ts` (or `agent/sandbox/sandbox.ts` if an
  `agent/sandbox/` folder exists):

  ```ts
  import { defineSandbox } from 'eve/sandbox';
  import { JustBashSandbox } from 'eve/sandbox/just-bash';

  export const environment = JustBashSandbox.environment();
  export default defineSandbox(() => environment.open());
  ```

  Vercel Sandbox is not supported. Eve's `DockerSandbox` works only on
  `--target docker` (see below).

  `JustBashSandbox.environment({ python: true, javascript: true })` (Eve
  `1.10.0` or later; older versions ignore it) adds
  `python3` (standard library without `sqlite3`, `ssl` or `ctypes`; use the
  `sqlite3` shell command; no network) and `js-exec`. There is no
  `pip` or `npm`, one command stops after 30 seconds, and files over a few MB
  fail. The sandbox's `curl` and `fetch` reach the public internet even when
  nobody asked for it; private addresses are refused. Eve has no setting to
  turn this off. Tell the user.
- **Channel auth (`EVE_AUTH_SCAFFOLD`).** The `eve init` auth in
  `agent/channels/eve.ts` (`vercelOidc()`, `localDev()`, `placeholderAuth()`)
  is not authentication for a deployed agent: it rejects every caller with
  401. Replace it with a real
  authenticator, for example a bearer token read from the env file. Keep
  `localDev()` so `eve dev` still works locally. Never set `EVE_DEV`,
  `VERCEL`, `VERCEL_ENV`, or `VERCEL_TARGET_ENV` in the deployment env file:
  they switch Eve into development mode and can let unauthenticated callers
  in. Eden rejects these names with `EVE_ENV_RESERVED_VARIABLE`:

  ```ts
  import { localDev, type AuthFn } from "eve/channels/auth";
  import { eveChannel } from "eve/channels/eve";

  const authenticate: AuthFn<Request> = (request) => {
    const expected = process.env.AGENT_AUTH_TOKEN;
    if (!expected || request.headers.get("authorization") !== `Bearer ${expected}`) {
      return null;
    }
    return {
      attributes: {},
      authenticator: "bearer-token",
      principalId: "app-client",
      principalType: "app",
    };
  };

  export default eveChannel({ auth: [authenticate, localDev()] });
  ```

- **Model key (`EVE_AI_GATEWAY_KEY_MISSING`).** A string model such as
  `"openai/gpt-5"` goes through Vercel AI Gateway. On Vercel that
  authenticates automatically; on every Eden target it needs
  `AI_GATEWAY_API_KEY` in the env file. A direct provider such as
  `openai("…")` from `@ai-sdk/openai`
  needs that provider's key instead.
- **Vercel Connect (`EVE_VERCEL_CONNECT`).** `connect()` from
  `@vercel/connect/eve` gets credentials using an identity only Vercel
  provides, so those connections fail on every Eden target. Put the
  service's own key
  or bot token in the env file and replace `connect(...)` in the connection
  with `auth: { getToken: async () => ({ token: process.env.SERVICE_TOKEN! }) }`.
  For per-user sign-in, use `defineInteractiveAuthorization` from
  `eve/connections` with your own OAuth app. Having `@vercel/connect` in
  `package.json` without importing it is fine.
- **Durable state (`EVE_WORLD_LOCAL`).** The default local Workflow World loses
  sessions and pending approvals on every update. Docker and AWS targets
  require the Postgres World. Use one of:
  - `@moinulmoin/eden-world-cloudflare` (Cloudflare only, **recommended
    there**): no database; conversations carry on across Eden updates and Eve
    upgrades. Use Eden `0.21.1` or newer. Add it as a production dependency (in
    a project that already has it, update it to its current version) and
    set in `agent/agent.ts` (`experimental` is Eve's name for the setting):

    ```ts
    experimental: { workflow: { world: "@moinulmoin/eden-world-cloudflare" } },
    ```

    If the agent is already deployed with the default World, tell the user
    first: switching ends its current conversations and their files, once.
    The deploy does not ask; it reports `EVE_UPDATE_WORLD_SWITCH` afterwards.

  - `@workflow/world-postgres` with a direct, unpooled Postgres URL in the env
    file (required on Docker and AWS).

## Env file and secrets

- Lives **outside the project**, mode 600, for example
  `~/.config/<agent>/preview.env`. Passed with `--env-file`.
- Do not hard-link it into project source. If `EVE_ENV_FILE_SOURCE_ALIAS`
  appears: Move the env file out of the project, or remove hard links to it
  from the project source, then rerun the same command.
- Exactly `KEY=value` per line: no quotes (they become part of the value), no
  spaces around the name, `#` comment lines allowed.
- Holds the model key and every secret the agent reads (auth token, service
  keys, database URL).
- Never print, log, or commit it, and never pass a secret as a command
  argument. Ask the user to fill in values you do not have.

## Commands

These examples use the default Cloudflare target. Get the user's explicit
go-ahead before any `destroy` or production deploy; a request that already
says to tear the agent down counts. Destroy deletes the agent immediately,
even mid-conversation, and with the Cloudflare World also its stored
sessions. An external Postgres database is not touched.

```sh
# deploy to preview; the name is derived from package.json plus a short
# suffix, so keep the exact `name` the result prints
npx @moinulmoin/eden deploy --env-file ~/.config/<agent>/preview.env --json

# ship a change: the same command updates in place, on the same URL
npx @moinulmoin/eden deploy --env-file ~/.config/<agent>/preview.env --json

# production always needs an explicit --name
npx @moinulmoin/eden deploy --env production --name <name> --env-file <file> --json

# remove one target: the exact --name deploy printed and the --env it was
# deployed with (preview here; without --env the command means preview)
npx @moinulmoin/eden destroy --env preview --name <name> --json
```

- `--project <dir>` selects a project other than the current directory.
- A fresh deploy takes a few minutes, mostly building the container. Read
  `ok`, `warnings`, `name`, and `deployment.stableWorkersDevOrigin` (the live
  URL) from the result.
- An `eve init` project's `npm run deploy` script still deploys to Vercel, not
  Eden.
- Eden writes build output and deployment records to `.eden/` in the project.
  Do not commit it (one build was 245 MB in a test, and it records absolute
  local paths): add `.eden` to the project's `.gitignore`. Never delete it.
  Updates and `destroy` need this folder. Run them from the project root
  that holds it, or select that root with `--project`. If it is lost, follow
  "The `.eden/` folder is lost" in
  `docs/troubleshooting.md`.
- A successful `destroy` may carry `warnings` with
  [`EVE_REGISTRY_OBJECTS_KEPT`](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md#eve_registry_objects_kept).
  Cloudflare's registry keeps some objects
  after Eden tries to delete everything it lists. `registryObjectsKept` has one
  `{ ref, class }` per object. `refused-snapshot`: a container snapshot,
  which still holds the agent's files; Cloudflare documents that it removes
  one 30 days after it was created or last restored. `refused-singleton-artifact`:
  an artifact Cloudflare makes for each image. `accepted-still-listed`: a
  manifest whose delete Cloudflare's registry accepted and which it still
  listed at least 120 seconds later. Tell the user what is listed and that
  Eden does not know when Cloudflare removes the last two kinds. Destroy
  has finished; do not rerun it for these.
  `deploy` can carry the same warning and field after it removes a
  superseded version. A same-version update deletes the image it
  replaced by its tag; if that cannot be shown, deploy still succeeds with
  the warning `EVE_SUPERSEDED_IMAGE_NOT_DELETED`. Do not redeploy for it:
  a later deploy does not try again; destroy tries to remove the image
  and reports anything Cloudflare keeps. Cleanup needs direct access to `registry.cloudflare.com`;
  Eden's own registry requests never use a proxy. If destroy fails to verify
  registry cleanup, it may already have removed the Worker and Container.

## Verify

Health only proves the server started; it needs no auth:

```sh
curl -s https://<url>/eve/v1/health   # expect "status":"ready"
```

Then prove auth, the model key, and the agent work with a real message, using
the channel's credential (the bearer token from the env file). Load it into
the shell without printing it:

```sh
AGENT_AUTH_TOKEN="$(sed -n 's/^AGENT_AUTH_TOKEN=//p' ~/.config/<agent>/preview.env)"
printf 'Authorization: Bearer %s\n' "$AGENT_AUTH_TOKEN" |
  curl -s https://<url>/eve/v1/session -H @- \
    -H "Content-Type: application/json" \
    -d '{"message":"Reply with one word: ready"}'
# {"ok":true,"sessionId":"wrun_…",…}; then read the reply:
printf 'Authorization: Bearer %s\n' "$AGENT_AUTH_TOKEN" |
  curl -sN --max-time 120 https://<url>/eve/v1/session/<sessionId>/stream -H @- |
  sed '/"type":"turn.settled"/q'
```

The token goes on stdin (`-H @-`), never as a command argument: arguments
are visible in process listings.

Each stream line is JSON. Events are in a line's `facts` array (seen on Eve
`0.91.0` and `1.28.0`); other lines are heartbeats and progress. The answer is
`data.value` of the `content.completed` fact whose `data.phase` is `"reply"`.
The agent works only if the `turn.settled` fact has `data.outcome`
`"completed"`; on `"failed"`, `data.error`, when present, says why. The stream stays
open after that, so the command stops there (or after 120 seconds). The first
request after the agent sleeps takes about 10–15 seconds.

## Already deployed

Health and the test message work at any later time. Change a key by editing the
env file and deploying again. Logs: Docker,
`docker logs --tail 30 <deployment.container.id>`; AWS, the user runs
`sudo docker logs --tail 30 eden-eve` over Lightsail browser SSH (allow it in
Networking, then remove the rule); Cloudflare keeps none. Any request wakes a
Cloudflare agent, a rejected one too, so never poll it: about $6 a month mostly
asleep, $32 always awake (AWS is $12 plus snapshots).

## A real Linux shell (Docker target only)

`DockerSandbox.environment()` from `eve/sandbox/docker` gives each session a
Linux container with python, git, node and npm. Eve `1.27.0` or later, stock
image and seeds only; no Dockerfile, `image`, `env` or `prepare`. Every deploy
needs `--allow-docker-socket`. Before you add it, tell the user, in these words:

> This gives your project, its dependencies and Eve control of this Docker
> engine during setup and while serving. They can read or erase other containers,
> databases and host files Docker can access. Use a dedicated machine. The
> agent's shell gets no socket.

Set `networkPolicy: "deny-all"` in `open()` unless the agent needs the network.
Files in a sandbox are scratch: pruning Docker deletes them. One such target
per engine. Switching a deployed target to or from it is refused. Destroy needs
`--delete-data`; ask the user first. It keeps a template that a container Eden
did not start still uses (`removedSandbox.keptTemplates`).

## Upgrading Eve

- Bump `eve`, then reinstall so the lockfile matches. Keep
  `@moinulmoin/eden-world-cloudflare` on its latest version.
- Moving an `eve init` project to Eve `1.0` also needs `@vercel/connect`
  `2.7.0` or later; otherwise npm fails with `ERESOLVE`.
- Then deploy as usual. With the current Cloudflare World, existing sessions
  continue on the new version. With the Postgres World or an older Cloudflare
  World they return HTTP 409 `session_stranded` and users start new ones.

## Limits to tell the user

On every target, unless you use DockerSandbox: the sandbox is `just-bash`, a simulated shell — files, grep,
sed, jq, sqlite3, and curl work; git and npm do not. Python works only with
`python: true`. `curl` reaches the public internet.

On Cloudflare:

- With the default local World, every update ends open conversations.
- The Cloudflare World holds 10 GB per agent. Replies get slower with many
  conversations at once (about 5 s at 25 and 19 s at 100, without model time)
  and with long ones (0.6 s to 2.7 s over 200 messages). After a crash the
  interrupted step runs again, so a tool may run twice. Very large histories
  were not tested live.
- One container per kept version, `workers.dev` URL only, no custom domains yet.
- The container sleeps after 1 hour idle and wakes on the next request.
  Standard 5-field cron schedules in UTC still fire while it sleeps; other
  cron forms and schedules with a time zone other than UTC (or a name for it,
  such as `Etc/UTC`) only fire while it is awake (`EVE_SCHEDULE_UNSUPPORTED`).

On Docker:

- The URL is loopback, `http://127.0.0.1:<port>`: remote access needs a
  reverse proxy the user runs. There is no idle sleep.
- An update replaces the container and can interrupt service; its downtime
  was not measured.
- After an Eve upgrade, existing sessions return HTTP 409 `session_stranded`;
  users start new ones. A message to a channel address starts a new session by
  itself. Preflight and deploy warn with `EVE_VERSION_CHANGE_ENDS_SESSIONS`.

On AWS:

- It is one server with no failover, and the database lives and dies with
  it. An update takes the agent offline for seconds; every deploy ships the
  whole image (measured 156.9 MB compressed) while the old version keeps
  serving.
- Secrets in the env file land in root-only files on the server: Docker
  administrators there and anyone who can snapshot its disk in the AWS
  account can read them.
- Destroy requires `--delete-data` and deletes the database and backup
  pairs with the server. Manual snapshots keep billing at $0.05 per
  GB-month and are never deleted; destroy lists them.

## When something fails

- `--json` prints one object even when the command fails. Read `error.code`
  and `error.remediation`, or the first failed check's `remediation`.
  Keep any `deployment` evidence. Resolve the reported cause before retrying;
  a failed run may already have changed remote resources.
- `EVE_TARGET_INVALID` or `EVE_TARGET_REPEATED`: run `eden --help` to see
  supported commands and options. Pass only one `--target` value.
- `VAL-CLI-007-TARGET-CONFLICT`: a resource with that name exists that Eden
  cannot prove it owns. For a brand-new agent, pick another `--name`; never
  delete the resource to make room.
- `VAL-CLI-007-CLOUDFLARE-ACCESS`: `cf` is not signed in, its sign-in does
  not show exactly one account, or the account lacks Workers
  Paid/Containers. It is checked before the build. The user has to fix this
  (`npx cf@1.4.0 auth login`, then
  `npx cf@1.4.0 auth whoami --profile default`; when `CLOUDFLARE_AUTH_PROFILE`
  names a profile, `auth create <name>` and `--profile <name>`), or set
  `CLOUDFLARE_API_TOKEN`.
- `EVE_NODE_UNSUPPORTED`: Node is not 24.22.0 or newer on the 24 line, or
  26.12.0 or newer on the 26 line. Install Node 24 (for example
  `nvm install 24`), then run the command again.
- `EVE_CF_UNAVAILABLE`: the `cf` installed beside Eden is missing or is not
  1.4.0. Install `@moinulmoin/eden` again; do not install another `cf`
  over it.
- `VAL-CLI-007-CLOUDFLARE-ACCESS` with `CLOUDFLARE_API_TOKEN` or
  `CLOUDFLARE_ACCOUNT_ID` in its remediation: signing in again does not
  help. Correct or unset the variable it names.
- `VAL-CLI-007-CLOUDFLARE-ACCESS` saying Eden `could not take its login's
  token`, or `EVE_CF_LOGIN_TOKEN_UNAVAILABLE` from destroy: Eden reads
  Cloudflare's API with the token of the `cf` login, which it takes from
  `cf` on `127.0.0.1` for one command. Confirm the login with
  `npx cf@1.4.0 auth whoami` and retry, or have the user set
  `CLOUDFLARE_API_TOKEN`, which Eden then uses and asks `cf` for nothing.
- `node: <path>: not found` with exit status 9 and no JSON: the `--env-file`
  path does not exist. `npx` stopped before Eden started. Correct the path.
  With `--` before the package name (`npx -- @moinulmoin/eden preflight
  --env-file <path> --json`), Eden runs and reports `EVE_ENV_FILE_NOT_FOUND`
  in the JSON instead. Under `npx`, a `NODE_OPTIONS` line in the env file is
  also applied to npm's own Node process; one that only works in the
  container stops `npx` with `Cannot find module` unless `--` is used.
- Cloudflare `DEPLOY_INDETERMINATE`: Eden could not prove the result; the
  old version usually keeps serving. Check the URL's health, then retry with the exact
  same `--project`, `--env`, and `--name`. Never switch to a new name to get
  past it, never delete resources by prefix, and never delete the project's
  `.eden/` folder: it is the ownership proof `destroy` needs.
  When the message says Cloudflare has this publish's Worker version but
  its Container application or triggers could not be set up, run
  `eden deploy` again with the same selectors, as the printed remediation
  says. For a target's first deploy the remediation also names
  `eden destroy` as the way to remove it instead. Never delete a Worker
  yourself.
- On AWS, every interrupted operation is finished forward by rerunning the
  same command with the same `--project`, `--env` and `--name`: the server
  keeps its own record, a lost ssh connection never interrupts a step, and a
  killed script or a server reboot is resumed, never restarted. Never
  replay a step by hand on the server, and never delete the `.eden/` folder:
  it is the ownership proof.
- On AWS, never run `deploy`, `backup` or `restore` from a copy of the project
  folder. Eden refuses a copy only while the folder the server was last
  deployed from still has its `.eden` on this machine, so a copy on another
  machine, or one made after a move, can replace the running agent or its
  database. `destroy` from a copy deletes the original's server.
- `EVE_AWS_REGION_MISSING`: pass `--region`, set `AWS_REGION`, or set
  `region` in the AWS config file for the selected profile.
- `EVE_LS_ACCESS_FAILED` after naming `AWS_PROFILE`: the ambient profile is
  never honored silently. Unset it or pass `--profile` explicitly.
- `EVE_LS_ACCESS_DENIED` names the exact Lightsail action: check it against
  `docs/aws-policy/lightsail.json` and restore that permission, then rerun.
- `EVE_LS_CANDIDATE_UNRESOLVED`: a resource with the target's fixed name
  exists that Eden cannot prove it created, and it may be billing. Eden
  changes nothing. Use the folder that holds the target's `.eden` directory,
  choose another `--name`, or have the user remove the resource in the
  Lightsail console. Never delete it yourself to make room.
- `EVE_LS_SERVER_GONE`: the recorded server is gone from the account.
  Destroy with the same selectors to remove what remains, or deploy under a
  new name.
- `EVE_LS_FIREWALL_UNPROVEN` or `EVE_LS_SESSION_FAILED`: rerun the same
  command — it repairs the firewall and fetches fresh credentials. If it
  repeats, close port 22 in the Lightsail console and check the instance.
- `EVE_SERVER_BUSY`: another operation is in progress or crashed. Rerun the
  same command; it finishes or resumes the interrupted one first. Never run
  two commands for one target in parallel.
- `EVE_SERVER_UPDATE_FAILED`, `EVE_SERVER_MIGRATION_FAILED` or
  `EVE_SERVER_HEALTH_FAILED`: rerun the same deploy after fixing the cause
  the message names. After the migration intent is recorded the update only
  goes forward; the old version never restarts.
- `EVE_SERVER_LOW_DISK`: the disk cannot hold the staged image. Rerun the
  same command — it removes only unused images Eden owns — or resize the
  server in the Lightsail console.
- `EVE_SERVER_NOT_DEPLOYED` on backup or restore: the record is absent, not
  necessarily the server — one may still bill. Without the `.eden` folder
  Eden changes nothing; it names what exists. Use the folder that holds the
  target's `.eden`, or have the user inspect the named resources in the
  Lightsail console. Deploy first only when nothing was ever deployed.
- `EVE_SERVER_EXTERNAL_DATABASE`: remove `WORKFLOW_POSTGRES_URL` from the
  env file; the database is included.
- A deploy stuck in `waiting-dns` is not a failure: the A record is missing
  or wrong. Print the server's address and the expected record from the
  result, have the user fix DNS, and run the same command again.
- `EVE_AWS_LEGACY_TARGET`: the retired Fargate target's flag or state. Its
  resources may still be billing. Only Eden 0.18.0 manages that deployment —
  with its own required `--aws-config`, `--project`, `--env` and `--name`, not this
  version's flags; see step 9 of the AWS target section for the exact form —
  and you never work around the refusal by deleting state.

- Look up any other code in `docs/troubleshooting.md`.
