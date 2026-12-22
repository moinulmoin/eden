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
   Linux/amd64 support. Use the Node, lockfile, `JustBashSandbox`, real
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
   variables or `DATABASE_URL`. Get the user's confirmation before a
   production deploy, then pass the file on both commands:

   ```sh
   npx -- @moinulmoin/eden preflight --target docker --name my-agent \
     --env-file ~/.config/my-agent/docker.env --json
   npx -- @moinulmoin/eden deploy --target docker --name my-agent \
     --env-file ~/.config/my-agent/docker.env --json
   ```

   Fix failed checks using their `remediation`. Preflight boots against
   disposable Postgres and checks the supplied database separately. It
   does not deploy or migrate the supplied database.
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
   return HTTP 409 `session_stranded`. Read the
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

For `EVE_DOCKER_DATABASE_SHARED`, give this target its own database or
destroy the other target first with the user's permission. For
`EVE_DOCKER_PORT_UNAVAILABLE`, free the recorded loopback port and retry.
For `EVE_DOCKER_OWNERSHIP_UNPROVEN`, `DEPLOY_INDETERMINATE`, or
`CLEANUP_UNVERIFIED`, keep `.eden/eve-deploy/providers/docker/` and inspect
only the exact recorded resources. Do not steal a reservation, restart an
unproved service, or prune Docker. If `EVE_DOCKER_IMAGES_RETAINED` appears,
inspect `retainedImages` and remove those IDs only if no longer needed.
See [Docker troubleshooting](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md#docker-target).

## AWS target

1. Follow [Deploy to AWS](https://github.com/moinulmoin/eden/blob/main/docs/aws.md)
   for the prerequisites: the 12 AWS SDK packages next to Eden, Docker, the
   compiled Postgres World paired with Eve, a direct TLS Postgres database
   for this target alone, a VPC with two public subnets, and a classic public
   ACM certificate that Amazon issued for the hostname. An administrator does
   the one-time account setup and attaches the deploy policy; ask the user,
   never do it yourself.
   For the project itself, follow the shared setup in
   [Project setup](#project-setup): the Node and lockfile rules, the
   `JustBashSandbox` module, a real Eve authenticator, the model key, and
   the Postgres World the guide pairs with the project's Eve version. The
   `EVE_AUTH_SCAFFOLD` warning is Cloudflare-specific: AWS preflight does
   not catch generated auth, so make the real-authenticator edit and keep
   the auth token in the env file.
2. Write the nonsecret AWS config file the user gives you. Do not add
   `cfnRoleArn`: Eden refuses it, whatever the value, with
   `EVE_AWS_CONFIG_INVALID`; remove it.
3. Install Eden in the project with its package manager: `npm install
   --save-dev --save-exact @moinulmoin/eden`, or `pnpm add -D --save-exact
   @moinulmoin/eden` in a pnpm project. The first AWS command answers
   `EVE_AWS_SDK_MISSING` with the same manager's line and the tested
   versions of the missing packages. Run it as printed in the project. For a
   package the project already declares in `dependencies`,
   `optionalDependencies` or `peerDependencies`, do the step it names for
   that section instead. Then rerun the same command. A global `eden` prints a global line
   instead; rerun with the global `eden`.
4. Pass every option explicitly. Keep the env file outside the project.
   Get the user's explicit go-ahead before a production deploy. Preflight
   makes no AWS change and no connection to the database:

   ```sh
   npx -- @moinulmoin/eden preflight --target aws --aws-config aws.json \
     --project . --env preview --name my-agent --env-file ~/.config/my-agent/aws.env --json
   npx -- @moinulmoin/eden deploy --target aws --aws-config aws.json \
     --project . --env preview --name my-agent --env-file ~/.config/my-agent/aws.env --json
   ```

5. Deploy prints the origin and a CNAME record. The user adds the CNAME as
   DNS only. `EVE_AWS_DNS_PENDING` is a warning until the name resolves.
   Then prove the agent works with a real authenticated message over the
   origin. Load the channel's bearer token without printing it:

   ```sh
   ORIGIN="https://<hostname>"
   curl -sS "$ORIGIN/eve/v1/health"   # expect "status":"ready"
   printf 'Authorization: Bearer %s\n' "$AGENT_AUTH_TOKEN" |
     curl -sS "$ORIGIN/eve/v1/session" -H @- \
       -H 'Content-Type: application/json' \
       -d '{"message":"Reply with one word: ready"}'
   ```

   Set `SESSION_ID` to the returned `sessionId`, then read the reply with
   the token on stdin again, and stop at `turn.settled`:

   ```sh
   printf 'Authorization: Bearer %s\n' "$AGENT_AUTH_TOKEN" |
     curl -sSN "$ORIGIN/eve/v1/session/$SESSION_ID/stream" -H @-
   ```

   See [Verify](#verify) for the stream format.
6. Deploy again to update. The agent is down during an update. An Eve
   version upgrade strands existing Postgres-World sessions: they return
   HTTP 409 `session_stranded` and users start new ones. Tell the user
   before upgrading.
7. Destroy is its own step, only on the user's explicit go-ahead. Use the
   same `--project`, `--env` and `--name` as the deploy that created the
   target, taken from its record, and confirm the three with the user:
   without `--env` the command means `preview`, and another environment or
   name is another target. It deletes the agent immediately and every
   image in its ECR repository, keeps the EFS file system and the log
   group, and lists them in `retained`. Tell the user they keep billing
   until they delete them. A later destroy lists storage an earlier
   destroy kept until a read shows it gone:

   ```sh
   npx -- @moinulmoin/eden destroy --target aws --aws-config aws.json \
     --project . --env preview --name my-agent --json
   ```

`--json` prints exactly one object with `target: "aws"`. Check the exit code
and `ok`, then `checks`, `warnings` and `error`. See the
[AWS JSON contract](https://github.com/moinulmoin/eden/blob/main/docs/reference.md#aws-results)
and the AWS notes under [When something fails](#when-something-fails).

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
  CLI signed in: `npx cf@1.0.0-rc.9 auth login` (the user must do this in a
  browser), or `CLOUDFLARE_API_TOKEN` set. `cf` does not read a Wrangler
  login, which Eden 0.14 and earlier used. A new `cf` login also asks for
  billing read and write access, which Eden never uses; an existing login
  keeps its scopes.
- Eden sends one anonymous usage event when preflight, deploy, or destroy
  ends, and prints a three-line notice about it on stderr the first time.
  The notice is not an error, and `--json` stdout is unchanged. If the user
  wants it off, set `EDEN_TELEMETRY=0` or `DO_NOT_TRACK=1`. The README's
  Telemetry section lists every field.

## Project setup

These are what preflight checks most often. The warnings named below
(`EVE_AUTH_SCAFFOLD`, `EVE_AI_GATEWAY_KEY_MISSING`, `EVE_VERCEL_CONNECT`,
`EVE_WORLD_LOCAL`) are printed by Cloudflare preflight only, so on Docker and
AWS make those edits yourself. Fix them before the first run to
save a build. For a fresh `eve init` project, run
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
  The latest tested public-target pair is Eve `1.24.0` with Postgres World
  `5.9.0`, `ai` `7.1.4` and `just-bash` `3.6.5`, which npm, pnpm and bun
  all install on Eve `1.24.0`. Eve `1.21.0`'s peer range
  stops below `5.9.0`, so a project that stays on it installs Postgres
  World `5.8.1`, or `5.9.0` only with pnpm or npm's `--legacy-peer-deps`.
  Eve `1.11.0` to `1.23.0`
  are accepted; Eve `1.14.0` to `1.16.0` need Postgres World `5.6.3`, and
`5.7.0` or later fail `EVE_WORLD_PAIRING` there. An Eve
  newer than `1.24.0` warns `EVE_VERSION_UNTESTED`. When Eden cannot read
  what Eve built, it fails with `EVE_COMPILED_AGENT_UNREADABLE` and never
  assumes a local World or no schedules: pin Eve to `1.24.0` or update Eden.
  The in-development Docker Linux sandbox stays on its own Eve `1.7.0` /
  Postgres World `5.5.2` pair.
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

  Vercel Sandbox and Docker are not supported as sandbox providers.
- **Channel auth (`EVE_AUTH_SCAFFOLD`).** The `eve init` auth in
  `agent/channels/eve.ts` (`vercelOidc()`, `localDev()`, `placeholderAuth()`)
  is not authentication for a deployed agent: it rejects every Cloudflare
  caller with 401. Replace it with a real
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
  - `@moinulmoin/eden-world-cloudflare` (Cloudflare only): no database;
    sessions also survive Eve upgrades. Add it as a production dependency and
    set in `agent/agent.ts`:

    ```ts
    experimental: { workflow: { world: "@moinulmoin/eden-world-cloudflare" } },
    ```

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
# {"ok":true,"sessionId":"wrun_…"}; then read the reply:
printf 'Authorization: Bearer %s\n' "$AGENT_AUTH_TOKEN" |
  curl -sN https://<url>/eve/v1/session/<sessionId>/stream -H @-
```

The token goes on stdin (`-H @-`), never as a command argument: arguments
are visible in process listings.

The stream is one JSON event per line. The answer is the
`content.completed` event whose `data` has `"phase":"reply"`; its `value` is
the text. Reasoning events come first. Stop reading at the `turn.settled`
event: the stream keeps sending heartbeats after it. The first request after
the agent sleeps takes about 10–15 seconds.

## Upgrading Eve

- Bump `eve`, then reinstall so the lockfile matches. Keep
  `@moinulmoin/eden-world-cloudflare` on its latest version.
- Moving an `eve init` project to Eve `1.0` also needs `@vercel/connect`
  `2.7.0` or later; otherwise npm fails with `ERESOLVE`.
- Then deploy as usual. With the current Cloudflare World, existing sessions
  continue on the new version. With the Postgres World or an older Cloudflare
  World they return HTTP 409 `session_stranded` and users start new ones.

## Limits to tell the user

On every target: the sandbox is `just-bash`, a simulated shell — files, grep,
sed, jq, sqlite3, and curl work; python, git, and npm do not.

On Cloudflare:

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
  users start new ones.

On AWS:

- The agent never sleeps, but an update or secrets change takes it offline
  for minutes — measured about 3.5 minutes down — and ends every stream it
  serves. Clients reconnect.
- The deploy identity is equivalent to an administrator of the AWS account;
  use a dedicated account. Only a classic public Amazon Trust Services server
  certificate issued by ACM works; Amazon N2, imported and private-CA
  certificates are not supported.
- Destroy keeps the EFS file system and the log group; they keep billing
  until the user deletes them. It deletes every image in the ECR
  repository, including images other writers pushed, so that repository is
  for Eden alone.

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
  (`npx cf@1.0.0-rc.9 auth login --profile default`, then
  `npx cf@1.0.0-rc.9 auth whoami --profile default`; name the profile in
  `CLOUDFLARE_AUTH_PROFILE` in place of `default` when one is set), or set
  `CLOUDFLARE_API_TOKEN`.
- `EVE_NODE_UNSUPPORTED`: Node is not 24.22.0 or newer on the 24 line, or
  26.12.0 or newer on the 26 line. Install Node 24 (for example
  `nvm install 24`), then run the command again.
- `EVE_CF_UNAVAILABLE`: the `cf` installed beside Eden is missing or is not
  1.0.0-rc.9. Install `@moinulmoin/eden` again; do not install another `cf`
  over it.
- `VAL-CLI-007-CLOUDFLARE-ACCESS` with `CLOUDFLARE_API_TOKEN` or
  `CLOUDFLARE_ACCOUNT_ID` in its remediation: signing in again does not
  help. Correct or unset the variable it names.
- `VAL-CLI-007-CLOUDFLARE-ACCESS` saying Eden `could not take its login's
  token`, or `EVE_CF_LOGIN_TOKEN_UNAVAILABLE` from destroy: Eden reads
  Cloudflare's API with the token of the `cf` login, which it takes from
  `cf` on `127.0.0.1` for one command. Confirm the login with
  `npx cf@1.0.0-rc.9 auth whoami` and retry, or have the user set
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
- For an AWS `DEPLOY_INDETERMINATE`, keep the
  target state file and run the same command again with the same config and
  selectors: the rerun re-reads the live stack, secret, image and task state
  and continues from whatever the interruption left. Use the steps in
  [AWS troubleshooting](https://github.com/moinulmoin/eden/blob/main/docs/troubleshooting.md#recover-an-interrupted-aws-operation).
  A lost reply is not a refusal. Do not replay a request yourself or start
  the old task. For the
  diagnostic `AWS-READ-FAILED`, a native read failed; the diagnostic names
  the read and the error kind with its HTTP status. A transport error or
  throttling was retried twice first; a 4xx refusal was not. Check the
  host's reachability to AWS for the former and the exact-resource checks
  for the latter, then rerun the same command.
- `EVE_AWS_UPDATE_ROLLED_BACK` means CloudFormation rolled the update back:
  the events for the request's own token carry both the update's start and
  the rollback's completion, and the stack is back on its previous committed
  state: after a candidate update the previous committed revision is
  restored as it was — at desired 1 when the deploy started serving, where
  it may still serve and bill, or at desired 0 on a stack already quiesced —
  after the first deploy's candidate the stack is back on its first create
  at desired 0, and after an activation the candidate is back
  quiesced at desired 0; whenever the rollback ends at desired 0 Eden proves
  the task network drained before it says nothing serves, and when the drain
  is not proved the answer is `DEPLOY_INDETERMINATE` saying the candidate
  may still serve and bill. Run deploy again
  or destroy; do not resend or send
  `ContinueUpdateRollback`. `EVE_AWS_CREATE_ROLLED_BACK` means a rolled-back
  first create was deleted under its ownership proof; remove the resources
  the `AWS-RETAINED` diagnostics name when they hold the next deploy's
  names, only as docs/aws.md "Delete retained storage" shows (destroy lists
  each with its `createdAt`; a fresh read must match the account, the ID and
  that creation time before the delete) (deploy answers `EVE_AWS_CREATE_ROLLED_BACK` until then; once
  promoted, deploy's result, and destroy and its rerun, list the retained
  storage until a read shows it gone), then run deploy again.
  For `DEPLOY_INDETERMINATE` with
  `AWS-STACK-STATUS`, the rollback failed, was still running, or its events
  do not carry the request's token (`AWS-STACK-EVENT` lists what was seen);
  run the same command again and keep the target state.
- An AWS `DEPLOY_INDETERMINATE` with `AWS-WRITE-FAILED` means an AWS write
  got no AWS answer; the diagnostic names the action and the failure's kind,
  and the message carries the request's client token in parentheses.
  Eden resends only an `UpdateStack` or `PutSecretValue`, at most once under
  the same token, and only when reads prove the first send did not land. If
  the message names a later failure's code (a refused guard, credentials, a
  failing read), fix that as its remediation says; the write may still land.
  Keep the target state and run the same command again; it reads the live
  state and never assumes a write did not land.
  For other actions, follow that action's row in docs/troubleshooting.md.
- An AWS `EVE_HEALTH_FAILED` quiesces the candidate to desired 0 before it
  answers; the target state keeps naming the previous serving deployment,
  when there was one. Inspect the named task and
  target health, then deploy again or destroy. Any other failure after
  activation also quiesces first and adds `AWS-QUIESCED`. A
  `DEPLOY_INDETERMINATE` that says the service may still serve and bill
  means Eden could not stop it; run destroy or deploy with the same config
  and selectors soon.
- AWS destroy keeps proved `destroyed` or `absent` status when
  local cleanup fails. It still reports `ok: false`, exit 1 and
  `CLEANUP_UNVERIFIED`. Recover the exact local artifact or operation lock;
  do not repeat an AWS write to clean it up.
- AWS v1 accepts only classic public
  Amazon-issued ACM server certificates on the Amazon Trust Services chain.
  Imported certificates, even publicly trusted ones, private-CA certificates,
  Amazon N2 and unproved metadata are unsupported. For
  `EVE_AWS_CERTIFICATE_UNSUPPORTED`, request a public Amazon-issued ACM
  certificate for the configured hostname in the selected account and region,
  set `certificateArn` to its ARN, then rerun `eden preflight --target aws`.
  Preflight and the pre-quiesce recheck enforce this accepted v1 limit.
  Add no custom roots, trust settings or grants. Explicit destroy remains
  available after this refusal.
- If AWS reports `EVE_AWS_ACCESS_FAILED` and names ambient proxy
  variables, unset them and rerun preflight with direct AWS access.
  If the read could not complete, retry the same preflight; check service
  availability and the selected credentials if it still fails. Do not
  change the network based on an unreadable response. A permission denial
  is instead the definitive `EVE_AWS_ACCESS_DENIED`, naming the exact IAM
  action: check it against the documented deploy policy in docs/aws-policy
  and restore that permission, then rerun the same command. For the diagnostic
  `AWS-CREDENTIALS-REJECTED`, refresh the selected credentials and allow
  `sts:GetCallerIdentity`. For `AWS-CREDENTIALS-UNAVAILABLE`, restore them.
  For `AWS-STS-UNREACHABLE`, check that this host reaches AWS STS over
  HTTPS. For `AWS-STS-REFUSED`, check AWS STS service health for the
  selected region. Then rerun preflight.
- If AWS reports `EVE_ENV_RESERVED_VARIABLE` for a Postgres override
  such as `PGAPPNAME` or `PGSSLNEGOTIATION`, remove it from `--env-file` and
  use only `WORKFLOW_POSTGRES_URL` for the database. Remove the wrapper's
  reserved Node.js, trust store and loader settings from that file too.
- For AWS `EVE_AWS_SUPERSEDED`, a newer deploy took over the exact stack
  while this command ran, and this command wrote nothing more. Run one
  deploy at a time per target: never start a second deploy of the same
  `--project`, `--env` and `--name` from another machine or checkout while
  one is running. Check the newer deploy's outcome before doing anything
  else; if it is still finishing, let it end.
- For AWS `EVE_AWS_POSTGRES_UNAVAILABLE`, use a direct DNS Postgres
  URL with `sslmode=verify-full`. Give `sslrootcert` as an absolute path or
  omit it. Write `sslmode` and `sslrootcert` in lower case and encode a
  literal `%` as `%25`. Remove `sslnegotiation`, `keepAlive` and
  `keepAliveInitialDelayMillis` URL options, then rerun preflight.
- For AWS `EVE_AWS_PUBLIC_ACCESS_BLOCKED`, VPC Block Public Access
  blocks or cannot prove internet ingress to the configured VPC or subnets.
  Do not change the block or add an exclusion yourself: the account owner
  decides. Report the message to them, then rerun preflight. Nothing was
  written to AWS.
- For AWS `EVE_AWS_FENCE_REFUSED` (exit 75) or `EVE_AWS_FENCE_LOST` (exit 76),
  keep the service down. For exit 75, check the named task's wrapper log for
  the env, config, init, connect, keepalive, pooled or busy marker in the
  remediation. A pooled marker needs the direct Postgres endpoint. A pooler
  can end a holder with lost-fence exit 76 and keep its old session locked;
  a direct retry can then report busy until that session closes. Wait for
  its configured server lifetime or arrange a safe pooler restart. Then run
  deploy again or destroy with the same selectors. Do not steal the lock.
- Look up any other code in `docs/troubleshooting.md`.
