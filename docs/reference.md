# CLI and configuration reference

This page lists every Eden command, flag, default, file format, environment
variable, and resource name. The Cloudflare walkthrough is in
[Deploy to Cloudflare](./deploy.md); installation is in
[Install Eden](./install.md).

## Commands

Eden has six commands and two top-level switches.

| Command | Purpose |
| --- | --- |
| `eden preflight` | Build and inspect a local Eve candidate without publishing. With the Postgres World, the Cloudflare preflight also runs the World's schema migration on the supplied database |
| `eden deploy` | Deploy the selected Eve project to the exact named target |
| `eden destroy` | Remove the exact owned Eve target |
| `eden backup` | Take one verified paired backup on the AWS small server (`--target aws` only) |
| `eden restore` | Restore one backup pair on the AWS small server (`--target aws` only) |
| `eden skill` | Print the bundled Eden skill verbatim for coding agents |

`eden --help` (or `-h`) prints the top-level usage. `eden --version` (or `-v`)
prints the installed version, such as `1.2.3`. Running `eden` with no
arguments prints the same usage. An unknown command fails with
`COMMAND_UNKNOWN`.

`eden <command> --help` prints the options of that command. Add
`--target docker` or `--target aws` for that target's help.

For `preflight`, `deploy`, and `destroy`, omit `--target` or pass
`--target cloudflare` to use Cloudflare. Both forms use the same behavior
and JSON fields. The next three command sections describe that default.
For `--target docker`, see [Docker target](#docker-target). For
`--target aws`, see [AWS target](#aws-target). You can also write
`--target=cloudflare`, `--target=docker` or `--target=aws`.

Every option that takes a value
accepts both `--option value` and `--option=value` and may be given only once.
With `--option value`, a missing or empty value or one starting with `-`
fails with `EVE_OPTION_VALUE_MISSING`.
`--json` and `--help` are switches and take no
value. A repeated option fails with a `..._REPEATED` code, an unknown option
with `EVE_OPTION_UNKNOWN`, and a positional argument with
`EVE_ARGUMENT_UNKNOWN`.

### `eden preflight`

Builds and inspects an immutable local Eve candidate. It snapshots the project,
runs the project's own `eve build` in an isolated Linux/amd64 builder, boots
the project-local `eve start` supervisor in a disposable local container, and
checks the real health route. Preflight also reads your Cloudflare account to
prove access and to read the exact target's state.

Preflight reads the project tree, the optional environment file, the local
deployment records under `.eden/eve-deploy/`, the Docker daemon, and the
Cloudflare account.

Preflight changes nothing in your Cloudflare account: it runs
`cf auth whoami` and reads Cloudflare's API with `GET` requests (the
Container applications of the target's name, the Worker's deployments and
the version in service, and the `workers.dev` subdomain). It never
uploads, publishes, or deletes. The reads use `CLOUDFLARE_API_TOKEN`, or
the token of the `cf` login, which Eden
[takes from `cf` for the length of the command](./security.md#how-eden-reads-cloudflares-api). The login and Container reads run once before
the build and again with the target reads after it. Locally it writes one generation directory
under `.eden/eve-deploy/generations/` and removes the Docker images it built.

The account is resolved only when `cf auth whoami` reports a valid sign-in
that names exactly one account, so Eden cannot pick between several.

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--target <cloudflare\|docker\|aws>` | where Eden runs the app | `cloudflare` | never; for `aws` see [AWS target](#aws-target) |
| `--project <path>` | Eve project root | current directory | never; must be an existing canonical directory that holds `package.json` |
| `--env <preview\|production>` | environment selector | `preview` | never; `production` also requires `--name` |
| `--name <name>` | exact target name | derived from the project's `package.json` | for `--env production` |
| `--env-file <path>` | runtime environment file | none | for `--target docker` |
| `--json` | print the machine-readable result object | human summary | never |
| `--help`, `-h` | print the command help | — | never |

### `eden deploy`

Deploys the selected Eve project to one exact target after the same checks
`preflight` runs. When the exact target already exists and Eden's immutable
record proves it owns that target, deploy updates the Worker in place and
keeps Durable Object data. A target Eden cannot prove it owns fails the
conflict check instead of being adopted.

Deploy reads the project tree, the optional environment file, the local
deployment records under `.eden/eve-deploy/`, the Docker daemon, and the
Cloudflare account. It changes the Cloudflare account by publishing the
Worker, its Container application, its Durable Object class, its Worker
secrets, and the registry image, and it changes the project directory by
writing a generation directory, the deployment record, and the `CURRENT`
pointer.

#### Eve upgrades and kept versions

The project's installed World package must set
`eden.capabilities.deploymentAffinity` to boolean `true`. Update both the CLI
and the World package. With an older World, deploy keeps single-image
updates and warns that an Eve upgrade ends existing sessions.

The same Eve version updates in place; a new Eve version gets a new image
and container. Eden also separates versions when its runtime/World protocol
changes incompatibly (`EDEN_AFFINITY_CONTRACT`).

Existing sessions move to the new version on their next message, keeping
their ID, history, and sandbox files. Idle sessions move without a message.
Running work finishes on authenticated old versions. The next deploy retires
any kept version whose World RPC was unauthenticated, including the legacy
`eden-cloudflare` version from Eden ≤`0.9.0`, regardless of live sessions or
queued work. Their sessions end; their next message fails, sometimes with Eve's
generic "Failed to send the session message" error. Users must start new
sessions. Deploy warns
with the number of versions retired. Their routes disappear immediately;
queued deliveries stop terminally, and image/container cleanup runs after
the new deployment is healthy. Failed cleanup remains recorded for retry.

A session's first run stays on its original version until the session ends,
so that version is kept even after the session moves. A later deploy removes
old versions once their sessions end and their queued work and transfers
finish. The version replaced by this deploy stays until at least the next
deploy. Inactive Cloudflare instance records can remain until destroy.

The limit is **10 kept versions**, including current and legacy. If cleanup
cannot make room, deploy refuses before image/code publication and lists
blocking deployment IDs and live session counts. There is no override flag.

Deploy rotates the `EDEN_EVE_CONTROL_TOKEN` Worker secret only when local
records contain old versions to query or pending retirement cleanup to retry.
Fresh targets and targets with only the current version and no pending cleanup
do not rotate it. Rotation creates an additional Worker version with unchanged
code, even if the 10-version limit later refuses image/code publication, and
can take seconds to activate. A read-only cleanup query retries HTTP 401 once
per second for up to 60 seconds. Other errors, including a cleanup-operation
401, stop deploy.
The token is not saved locally or included in records, arguments, or logs.

Interrupted sandbox transfers can be retried without overwriting active
files. Each container sleeps independently, but not during running work or
file transfers. Old versions start with schedules disabled. If an old version
is still running work during an upgrade, a scheduled job can fire on both
versions until that work finishes and Eden stops the old version's schedules.

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--target <cloudflare\|docker\|aws>` | where Eden runs the app | `cloudflare` | never; for `aws` see [AWS target](#aws-target) |
| `--project <path>` | Eve project root | current directory | never; must be an existing canonical directory that holds `package.json` |
| `--env <preview\|production>` | environment selector | `preview` | never; `production` also requires `--name` |
| `--name <name>` | exact target name | derived from the project's `package.json` | for `--env production` |
| `--env-file <path>` | runtime environment file | none | for `--target docker` |
| `--json` | print the machine-readable result object | human summary | never |
| `--help`, `-h` | print the command help | — | never |

### `eden destroy`

Removes the exact target Eden owns, not just its newest deployment. Destroy
verifies the immutable ownership record, reads the current remote inventory,
deletes only that Worker and Container application, every retained container
instance (including legacy), and the registry objects in repositories this
target pushed, except for
[objects Cloudflare keeps](./troubleshooting.md#eve_registry_objects_kept).
It verifies cleanup before clearing the target's `CURRENT` pointer and
never deletes by prefix or a broad account search. Registry cleanup needs
direct access to `registry.cloudflare.com`.

Destroy deletes everything Cloudflare's registry lists for those
repositories: every tag, and every `sha256:` entry, which the registry
lists for each manifest. Cloudflare's registry keeps some objects. It
refuses to delete container snapshots and the chain artifact it makes for
each pushed image, and it can accept the delete of a manifest and still
list it at least 30 seconds later. When such objects are all that is left,
destroy still succeeds and adds the warning `EVE_REGISTRY_OBJECTS_KEPT`
with each object and the registry's answer for it. Anything else left
behind, and a final listing that cannot be read in full, fails destroy with
`EVE_DESTROY_IMAGES_RETAINED`.

Each read asks `cf` for the account once and makes every other read and
runs every `cf` command on that account. Destroy reads nothing from an account other than the one in
the record. It takes a Worker as absent only on the API's own answer:
status `404`, `success` false, a null `result`, exactly one error with
code `10007`, and no message beside it. Both the read of the Worker's
deployments and the read of the Worker itself must give that answer. Any
other answer about the Worker that is not a whole list of its deployments
stops destroy with `EVE_DESTROY_INDETERMINATE`. A Container application
list counts only as a whole answer with status `200` and no errors. `cf` runs each delete with the recorded account set. Destroy removes `CURRENT` only if the pointer is still
the file it read at the start; that check is not atomic.

Destroy reads the local deployment records and the Cloudflare account, and
changes both: it deletes the owned resources even when sessions have not
drained, and removes the local `CURRENT` pointer. Local deployment records
are kept; an external Postgres database is not touched.

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--target <cloudflare\|docker\|aws>` | where Eden runs the app | `cloudflare` | never; for `aws` see [AWS target](#aws-target) |
| `--name <name>` | exact target name | none | always |
| `--project <path>` | Eve project root | current directory | never |
| `--env <preview\|production>` | environment selector | `preview` | never |
| `--json` | print the machine-readable result object | human summary | never |
| `--help`, `-h` | print the command help | — | never |

`destroy` rejects `--env-file` with `EVE_ENV_FILE_UNSUPPORTED`; cleanup does
not need application secrets.

### `eden skill`

Prints the bundled Eden skill verbatim to standard output, so coding agents
can read the deployment instructions shipped with the installed CLI.
It does not read an Eve project or access Cloudflare.

```sh
eden skill
```

This command takes no arguments or deployment flags, including `--json`.
`eden skill --help` (or `eden skill -h`) prints `Usage: eden skill` instead
of the skill text.

| Flag | Value | Default | Required |
| --- | --- | --- | --- |
| `--help`, `-h` | print the command usage | — | never |

### Exit codes

| Code | Meaning |
| --- | --- |
| `0` | The command finished with its own result: the checks passed, the deployment is live, or the target was destroyed or was already absent |
| `1` | The command failed or refused to act |

Check the exit code even when the command printed a summary. On failure,
read `error` in [`--json` output](#--json-result-objects).

## Target selection

### Target name pattern

A target name must match `^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$`: one to
63 characters of lowercase letters, digits, and dashes, starting and ending
with a letter or a digit. On Cloudflare, the same pattern is enforced for the
Worker name and the Container application name. A name that does not match
fails with `EVE_NAME_INVALID`.

On Cloudflare, `preflight` and `deploy` refuse a name whose Container
application would be the one a shorter name gets (`EVE_NAME_CONTAINER_SHARED`): a
62-character name that ends in `-container`, or a 63-character name that
ends in `-container` or a cut of it from `-c` to `-containe`. A derived
default name is never one of these. `destroy` accepts them.

### Derived default name

`preflight` and `deploy` derive a deterministic name when `--name` is omitted:

1. The raw name is the project's `package.json` `name` when it is a non-empty
   string; otherwise it is the last segment of the project directory path.
2. The slug is the raw name lowercased, with every run of characters outside
   `a-z`, `0-9`, and `-` replaced by a single `-`, repeated dashes collapsed,
   and leading or trailing dashes removed.
3. The digest is the first eight hexadecimal characters of the SHA-256 hash of
   the raw name.
4. The stem is the slug truncated to 54 characters with trailing dashes
   removed.
5. The target name is `<stem>-<digest>`, at most 63 characters.

| `package.json` name | Derived target name |
| --- | --- |
| `my-eve-app` | `my-eve-app-cfd08731` |
| `@acme/my agent` | `acme-my-agent-0d46d416` |

The digest keeps two package names that sanitize to the same slug apart. When
the slug would be empty, the run fails with `EVE_NAME_DERIVATION_FAILED` and
asks for an explicit `--name`.

### Preview and production

`--env` accepts `preview` or `production`; anything else fails with
`EVE_ENV_INVALID`. All three targets keep separate local ownership records for
each environment. For Cloudflare the environment is also part of the
registry repository name.

The Cloudflare Worker name is exactly `--name` in both environments. Use a
different `--name` for production: a production run that reuses a name a
preview already occupies finds a target it cannot prove it owns and fails with
`VAL-CLI-007-TARGET-CONFLICT` instead of adopting it.

### Why destroy requires --name

`destroy` deletes resources, so it never guesses a target. Without `--name`
it fails with `EVE_NAME_REQUIRED`, exactly as `--env production` does for
`preflight` and `deploy`. The name you pass must match the name used for the
deploy, together with the same `--project` and `--env`, because the ownership
record is looked up by that triple within the selected `--target`.

## Docker target

`--target docker` uses a single trusted local Docker Engine (stable version
28 or later), reached through a local Unix socket. The engine must support
Linux/amd64. Docker operations do not use the Cloudflare account, a `cf`
login, or the pinned `cf` version.

Use the same `--project`, `--env`, and `--name` on preflight, deploy, and
destroy. Preview is the default. An explicit `--name` is required for
production and for every destroy. Always pass `--target docker` to select
the Docker records.

Configure the project to compile with `@workflow/world-postgres` paired with
its Eve version. See [Postgres World setup](./deploy.md#durable-state-postgres-world).
Preflight and deploy need an explicit private `--env-file` with
`WORKFLOW_POSTGRES_URL`, a direct, unpooled URL reachable from the container.
Container loopback is not the Docker host. Eden does not read that value
from your shell or fall back to `DATABASE_URL`.

Give each target its own Postgres database. Before bootstrap, deploy refuses
another Eden service on the selected engine with the same fingerprint of
the normalized host, port, and database name. Usernames, passwords, and
query parameters are not part of the fingerprint. This is not a database
lock. It cannot guarantee exclusivity across address aliases, simultaneous
first deploys, or different engines.

- **Preflight** builds and boots the candidate against disposable Postgres
  on an isolated network. It separately checks connectivity and
  `LISTEN`/`NOTIFY` on the supplied database. It does not migrate that
  database or leave a deployed target.
- **Deploy** runs the same isolated boot checks, verifies the supplied
  database, and runs the World migration there before starting the service.
  The database user needs schema migration privileges.
  The origin is `http://127.0.0.1:<port>`. Check it with unauthenticated
  `GET /eve/v1/health`. The service has no idle sleep and uses Docker's
  `unless-stopped` restart policy.
- **Update** by deploying again with the same selectors. Eden replaces the
  container and keeps the origin, the private network, and the conversation
  volume. Use the same database to keep workflow state and replayable
  session history. After an Eve version upgrade, new messages to old sessions
  on Docker's Postgres World return
  [HTTP 409 `session_stranded`](./troubleshooting.md#old-sessions-return-session_stranded-after-an-eve-upgrade),
  so start new sessions. Preflight and deploy warn first with
  [`EVE_VERSION_CHANGE_ENDS_SESSIONS`](./troubleshooting.md#eve_version_change_ends_sessions-warning),
  with a count of open conversations. A same-version Docker redeploy tested with Eden
  `0.17.1`, Eve `1.7.0`, and Postgres World `5.5.2` kept the session usable
  after an instructions change: history replayed, a new turn returned
  HTTP 202, and the agent recalled the first turn and read its old file.
  Eden stops the old service before migration, so an update can interrupt
  service.
- **Destroy** removes the exact owned resources, including the conversation
  volume. It rejects `--env-file`, does not connect to Postgres, and leaves
  the database in place. A repeat after verified destroy reports `absent`.

### DockerSandbox

A project whose root sandbox module selects Eve's `DockerSandbox`
([guide](./docker.md#a-real-linux-shell-dockersandbox)) changes this:

- `eden deploy` needs `--allow-docker-socket`, on every deploy. Without it the
  deploy stops with `EVE_SANDBOX_PROVIDER` before building.
- Env files must not set `EVE_DOCKER_PATH`, `EVE_SANDBOX_IMAGE_TAG`,
  `EDEN_SANDBOX_ID` or `EDEN_ENGINE_ID`.
- Deploy makes the sandbox template before it stops the old version. A failure
  is `EVE_DOCKER_SANDBOX_TEMPLATE` and switches nothing.
- Preflight and deploy add the warning `EVE_DOCKER_SANDBOX_SCRATCH`.
- `eden destroy` needs `--delete-data`. Its result adds
  `removedSandbox: {containers, templates, keptTemplates}`: the names it
  removed in that run, and the target's templates it kept because a container
  Eden did not start still uses them.
- The service also mounts `/var/run/docker.sock`. A volume named
  `eden-docker-sandbox` records which target owns the engine.
- Sandbox containers and templates carry the label `dev.eden.sandbox`. Docker
  passes a template's labels on to any container started from it, so a session
  container is Eden's only if it also carries `dev.eden.sandbox.session`.
- A template that is already on the engine under the same name is used as it
  is. Eden deletes only templates it made.

Cloudflare and AWS refuse `DockerSandbox`. On a `just-bash` project the
`--allow-docker-socket` flag does nothing and no socket is mounted.

Eden supplies no public endpoint or route filtering on Docker. To expose
the app beyond the host, see the [Docker security boundary](./security.md#docker-security-boundary).
See [Docker results](#docker-results) for the JSON shape and
[Docker troubleshooting](./troubleshooting.md#docker-target) for refusals.

## AWS target

`--target aws` deploys one small server into your AWS account: a Lightsail
instance (2 GB, 60 GB, $12 a month) running Eve, Postgres and Caddy in
Docker, database included, HTTPS in front. [Deploy to AWS](./aws.md) covers
what to know before you deploy, the backup and restore commands, and what it
costs. There is no config file: the credentials are AWS's own chain, the
region comes from `--region` or the AWS configuration — never a silent
default — and STS pins the account.

```sh
eden preflight --target aws --name my-agent --env-file ~/agent.env --region us-east-1
eden deploy    --target aws --name my-agent --env-file ~/agent.env --region us-east-1 --domain agent.example.com
eden backup    --target aws --name my-agent --region us-east-1
eden restore   --target aws --name my-agent --region us-east-1
```

Restore brings back the pair's code and data, not its settings: the agent
starts with the env file values of your latest deploy.

`--pair <pair>` on restore takes the full pair path exactly as the backup
output prints it — the same directory spelled any other way, a trailing
slash included, is refused. The default is the newest pair whose
version served healthily, so the plain form above is the common one.

A restore refuses itself when this exact pair's data was already extracted
and recorded: running it again would discard everything since, and the fence
survives a crash or a reboot of the server. If the data is restored but the
agent does not answer, `--again` overrides the
refusal when discarding everything since that restore is exactly what you
want.

**Destroy is permanent: it deletes the server, everything on its disk — the
database, the session files and the backup pairs — and its automatic
snapshots.**

```sh
eden destroy --target aws --name my-agent --delete-data --region us-east-1
```

| Flag | Value | Where |
| --- | --- | --- |
| `--target aws` | selects AWS | always |
| `--region <region>` | AWS region (default: `AWS_REGION`, `AWS_DEFAULT_REGION`, or the profile's region key in the AWS config files; never a silent default) | all AWS commands |
| `--profile <name>` | AWS profile (default: environment or workload credentials; an ambient `AWS_PROFILE` is refused, never honored silently) | all AWS commands |
| `--env-file <path>` | required runtime environment file, without `WORKFLOW_POSTGRES_URL` — the database is included | preflight and deploy |
| `--domain <domain>` | public HTTPS name for the agent; remembered once set, so updates keep the address (default: `<ip>.sslip.io`, for trying out only) | deploy only |
| `--delete-data` | required consent: the server, its disk and its automatic snapshots are deleted permanently | destroy only, required |
| `--pair <pair>` | the full backup pair path to restore, exactly as backup prints it (default: the newest pair whose version served healthily) | restore only |
| `--again` | restore a pair that was already restored; everything since that restore is discarded | restore only |

`--project`, `--env`, `--name` and `--json` behave as on the other targets;
`--name` is required for backup, restore, destroy and production.

The retired Fargate target's `--aws-config` flag, and any project carrying
its state in `.eden/eve-deploy/providers/aws`, is refused before anything is
built or created with `EVE_AWS_LEGACY_TARGET`; the resources may still be
billing. Only Eden 0.18.0 manages that deployment, with its own required
flags — see [the retired Fargate target](./aws.md#the-retired-fargate-target).

Preflight builds the image with the same build process a deploy uses, proves
it boots in a disposable container against a probe database, verifies the
AWS credentials against STS, and prints what a first deploy costs. It writes
nothing to AWS.

Deploy checks every input and builds the image before anything paid exists,
then prints the price before the first create. It creates exactly one
instance and one static IP, named
`eden-<name>-<env>` and `eden-<name>-<env>-ip`; the fixed names are the
shared claim, and a foreign resource occupying one is refused, never adopted.
With `--domain`, a name that does not yet resolve to the server's static IP
ends in the waiting state: exit 0, the address and the one A record printed,
the same command resuming. An update ships the image while the old version
serves, and the agent is offline for seconds during the swap.

Backup writes one verified pair (database dump plus session files) on the
server, which keeps the newest three complete pairs; the agent is offline
for seconds while the pair is written. Restore recreates the
whole database from a pair and takes the agent offline while it runs. Destroy
requires `--delete-data`, deletes by verified identity, and lists manual
snapshots, which keep billing and are never deleted. See
[AWS results](#aws-results) for the JSON shape and
[AWS codes](./troubleshooting.md#aws-codes) for refusals.

## Environment file

`--env-file` points at a plain text file of runtime values. Eden parses the
file itself; the file path is resolved against the directory where the command
runs, not against `--project`.

### Format

The grammar is exactly `KEY=VALUE` per line:

```text
PROJECT_PROVIDER_KEY=replace-with-the-project-owned-value
PROJECT_WORLD_URL=https://example.invalid
```

- The file must be valid UTF-8. A byte-order mark is ignored.
- Lines are separated by newlines; a trailing carriage return is accepted.
- A blank line, or a line whose first non-whitespace character is `#`, is a
  comment and is skipped.
- Each other line must contain an `=`. The name is everything before the
  first `=`; the value is everything after it, including any further `=`.
- The name must match `^[A-Za-z_][A-Za-z0-9_]*$`. There is no whitespace
  allowed around the name, so ` KEY=value` and `KEY =value` are malformed.
- The value may be empty and is taken literally. Quotes are not stripped and
  there is no escape processing, so `KEY="value"` sets the value to
  `"value"`, and `KEY=value # note` sets the value to `value # note`.
- A name defined twice fails with `EVE_ENV_FILE_DUPLICATE`.
- A line that does not parse fails with `EVE_ENV_FILE_MALFORMED` and reports
  the line number.

The file must exist and be a regular file; a missing file fails with
`EVE_ENV_FILE_NOT_FOUND` and a symbolic link fails with `EVE_ENV_FILE_INVALID`.
Eden reads the file twice and compares both reads, so a file that changes
during the run fails with `EVE_ENV_FILE_RACE`.

### Location

The file may live anywhere Eden can read, including inside the project root.
When it is inside the selected project root, Eden excludes that path from the
snapshot. It does not pass runtime values to the build or write them to
generated manifests or logs. Eden also excludes files whose names start with
`.env`, and any `credentials.json`, `service-account.json`,
`.npmrc`, `.pnpmrc`, `.pypirc`, `.bunfig.toml`, `.yarnrc`, `.yarnrc.yml`,
`.dev.vars`, `.dev.vars.*`, `.netrc`, `.git-credentials`, `id_rsa`,
`id_ecdsa`, `id_ed25519`, `id_dsa`, `*.p12`, `*.pfx`, `.aws/credentials` and `.aws/config` at any depth,
`*.tfvars`, `secrets.json`, `*.pem`, and `*.key` file. Public SSH keys
(`*.pub`) are not excluded.

Keep the env file outside the project and do not hard-link it into source.
On a [file system with stable file identities](./security.md#secrets-and-the-env-file),
if an included source file points to the same file as `--env-file`, packaging
fails with `EVE_ENV_FILE_SOURCE_ALIAS`. A match on the initial pass stops Eden
before it creates the snapshot. When Eden revalidates an already built
candidate before deployment, a new link fails the source-change check.

`SECRET_EXCLUSION_FAILED` is a different failure: it is raised when the
generated runtime closure (installed dependencies and the `eve build` output)
contains such a credential or environment file, or contains a symbolic link
that escapes the immutable snapshot. Fix the closure, not the `--env-file`
path.

### Reserved names

These names are reserved for the host and are rejected in an environment file
with `EVE_ENV_RESERVED_VARIABLE`:

`HOST`, `NITRO_HOST`, `PORT`, `NITRO_PORT`, `NODE_ENV`,
`NODE_EXTRA_CA_CERTS`, `WORKFLOW_LOCAL_BASE_URL`, `EDEN_WORLD_URL`,
`EDEN_WORLD_TOKEN`, `EDEN_EVE_WORLD_RPC_AUTH`, `EDEN_EVE_DEPLOYMENT_ID`,
`EDEN_EVE_GENERATION_ID`, `EDEN_EVE_RELEASE_ID`,
`EDEN_EVE_PREVIOUS_RELEASE_ID`, `EDEN_EVE_DEPLOYMENTS`,
`EDEN_AFFINITY_CONTRACT`, `EVE_SCHEDULES_DISABLED`, `EDEN_EVE_CONTROL_TOKEN`,
`EVE_DEV`, `VERCEL`, `VERCEL_ENV`, `VERCEL_TARGET_ENV`.

Names beginning with `DOCKER_`, `BUILDKIT_`, `BUILDX_`, `COMPOSE_`, `LD_`,
or `DYLD_` are also reserved. These configure the local Docker client or
dynamic loader, not Eve; remove them from `--env-file`. Docker settings
must come from your own shell.

Remove the four development-mode variables rather than setting production
values: they switch Eve into development mode, which can let unauthenticated
callers in. The Worker rejects them too, and its container entrypoint unsets
them before starting Eve.

On Docker, client, shell, and runtime settings such as `HTTP_PROXY`, `PATH`,
and `NODE_OPTIONS` are also reserved. Remove them from `--env-file` if Eden
reports `EVE_ENV_RESERVED_VARIABLE`.

On the AWS small server, `WORKFLOW_POSTGRES_URL` itself is the reserved
one: the database is included, so an env file that defines it is refused
with `EVE_SERVER_EXTERNAL_DATABASE`. External databases are not supported.

On Cloudflare, `EDEN_EVE_RUNTIME_REVISION` passes the environment file parser
but is reserved on the Worker side. A file that defines it fails the
publish step with `EVE_HOST_CONFIG_INVALID`; the Worker-side check is
`HOST_READINESS_UNPROVEN`.

### How values reach the container

On Docker, Eden passes runtime values to Docker through the client process
environment. Only variable names appear in Docker command arguments. There
is no Worker secret store: Docker administrators can read the container
environment. See [Docker security boundary](./security.md#docker-security-boundary).

For Cloudflare, `eden preflight` keeps the values local: they are injected
into the disposable boot container only, and nothing is uploaded.

For Cloudflare, `eden deploy` moves the values through two steps:

1. The values are uploaded as Worker secrets together with the Worker
   version (`cf deploy --prebuilt --secrets-file`), so code and values
   change in one publish and a first deploy needs no Worker beforehand. They
   travel in a file in the private temporary folder `cf` runs in, never in
   the command line, the image, or the logs. Eden deletes the folder when
   the command ends. Secrets the file does not name stay as they are.
2. When the container starts, the Worker's Durable Object reads the secrets
   and passes them in the container's environment.

Only the variable names of the current run are published to the Worker, as
`EVE_RUNTIME_VARIABLE_NAMES`. Pass the same `--env-file` on every deploy: an
update without `--env-file` publishes an empty name list, so the new container
starts without those variables even though the older Worker secrets are still
in the account.

`eden destroy` never reads an environment file.

On the AWS small server, the values travel over the verified ssh session
into root-only files on the server that the containers read at start. They
never enter the image, the server-side operation record, or the command
line. Docker administrators on the server and anyone who can make a disk
snapshot in the AWS account can read them; see
[the AWS security boundary](./security.md#aws-security-boundary).

## Environment variables

### Variables Eden reads

| Variable | Read by | Effect |
| --- | --- | --- |
| `EDEN_EVE_CONTAINER_SLEEP_AFTER` | `eden deploy` | Sets the container idle sleep window. Format: a number with an optional `ms`, `s`, `m`, `h`, or `d` suffix, where a bare number means seconds (`90s`, `3h`). Default `1h`; the maximum is `345m` (5 h 45 min), because Cloudflare stops a container within six hours of its Durable Object going idle and Eden must snapshot before that. A larger value fails the publish step with `EVE_HOST_CONFIG_INVALID`; the Worker-side check is `HOST_READINESS_UNPROVEN` |
| `CLOUDFLARE_API_TOKEN` | `cf` and Eden | `cf` uses it as its login instead of `cf auth login`. Eden sends it to `api.cloudflare.com` for its own reads, and then takes no token from `cf` |
| `CLOUDFLARE_AUTH_PROFILE` | `cf` and Eden | The `cf` login profile. Eden sets it for every `cf` command, to `default` when you set none, so a folder's `cf auth activate` binding is not used |
| `CLOUDFLARE_AUTH_USE_KEYRING` | `cf` | Passed from your shell to `cf` unchanged |
| `WRANGLER_HOME` | Eden | No longer used for credentials. Eden only checks whether a Wrangler login file (`config/default.toml`) exists there, to say so in `VAL-CLI-007-CLOUDFLARE-ACCESS` when `cf` is signed out. Otherwise it looks in `~/.wrangler` when present, then `$XDG_CONFIG_HOME/.wrangler`, or `~/Library/Preferences/.wrangler` on macOS and `~/.config/.wrangler` elsewhere. Eden never reads the file's contents |
| `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG`, `DOCKER_CERT_PATH`, `DOCKER_TLS_VERIFY` | Eden and `cf` on Cloudflare | Passed from your shell to the Docker CLI and the `cf` image push, so both use the same daemon and credentials |
| `AWS_REGION`, `AWS_DEFAULT_REGION` | Eden on AWS | The AWS region when `--region` is absent, before the AWS config file's region key; never a silent default |
| `AWS_PROFILE`, `AWS_DEFAULT_PROFILE` | Eden on AWS | Never honored: either one set in the environment without `--profile` is refused with `EVE_LS_ACCESS_FAILED` |
| `AWS_SHARED_CREDENTIALS_FILE`, `AWS_CONFIG_FILE` | the AWS SDK | Passed through to the credential chain; each must resolve outside the project |
| `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG` | Eden on Docker | Select the local Unix socket and Docker configuration. A set `DOCKER_CONTEXT` takes precedence over `DOCKER_HOST` |
| `HTTP_PROXY`, `HTTPS_PROXY`, `NO_PROXY` (and lowercase variants) | Eden and `cf` on Cloudflare | Passed from your shell to Docker and `cf`. [Eden's own registry requests](./security.md#what-eden-can-change-in-your-cloudflare-account) never use a proxy |
| `WORKFLOW_POSTGRES_URL` | Docker preflight and deploy | Required in the explicit env file, never taken from the shell. A direct, unpooled Postgres URL reachable from the container |
| `NODE_EXTRA_CA_CERTS`, `XDG_CONFIG_HOME`, `CLOUDFLARE_ACCOUNT_ID` | `cf` (configuration/account selection also checked by Eden) | Trusted shell settings for certificate trust, configuration location, and account selection; Eden still requires exactly one authenticated account, matching `CLOUDFLARE_ACCOUNT_ID` when set. After that check Eden sets `CLOUDFLARE_ACCOUNT_ID` to the checked account for every other `cf` command it runs |
| `EDEN_TELEMETRY` | `eden preflight`, `eden deploy`, `eden destroy` | `0`, `false`, or `off` turns off the anonymous usage event: Eden sends nothing and creates no install ID. See [Telemetry](./security.md#telemetry) |
| `DO_NOT_TRACK` | Eden and `cf` | Any value but empty, `0`, or `false` (the standard is `1`) turns off Eden's usage event, as `EDEN_TELEMETRY=0` does. Also passed to `cf` unchanged |
| `EDEN_TELEMETRY_URL` | `eden preflight`, `eden deploy`, `eden destroy` | Where the usage event is posted instead of `https://telemetry.eden.ideaplexa.com/v1/events`, for tests or your own collector. Eden posts the event as JSON once and gives up one second after the command ends. It resolves the host name with DNS, not `/etc/hosts`; `localhost` and IP addresses work as they are |
| `XDG_CONFIG_HOME` | Eden | When it is an absolute path, the usage event's install ID is kept in `$XDG_CONFIG_HOME/eden/telemetry.json`; otherwise in `~/.config/eden/telemetry.json` |
| `PATH`, `HOME`, `TMPDIR`, `LANG`, `LC_ALL`, `CF_SEND_TELEMETRY`, `DO_NOT_TRACK` | `cf` | Passed from your shell to `cf` unchanged. `cf` gets no other variable of yours: Eden also sets `CLOUDFLARE_API_BASE_URL` to `https://api.cloudflare.com/client/v4`, `NO_COLOR=1`, and `CF_QUIET=1` for every `cf` command |

### Variables Eden sets in the container

The Cloudflare container starts with the project's own runtime values from
the `--env-file` plus these host variables:

| Variable | Value |
| --- | --- |
| `HOST` | `0.0.0.0` |
| `NITRO_HOST` | `0.0.0.0` |
| `PORT` | `8080` |
| `NITRO_PORT` | `8080` |
| `NODE_ENV` | `production` |
| `WORKFLOW_LOCAL_BASE_URL` | The public `workers.dev` origin |
| `NODE_EXTRA_CA_CERTS` | The path of the Cloudflare Containers CA certificate |
| `EDEN_EVE_DEPLOYMENT_ID` | The affinity deployment identity |
| `EDEN_EVE_RELEASE_ID` | The per-publish `eve-deploy-<uuid>` release identity |
| `EDEN_EVE_GENERATION_ID` | The generation identity of this publish |
| `EDEN_EVE_RUNTIME_REVISION` | The revision handle of the protected runtime values, when an `--env-file` was supplied |
| `EDEN_WORLD_URL` | `<public origin>/__eden/world/rpc`, only with the Cloudflare Durable Object World |
| `EDEN_WORLD_TOKEN` | Per-container-start World RPC secret, only for Cloudflare World versions declaring `worldRpcAuth`; generated by the host, never supplied by the env file |
| `CBOR_NATIVE_ACCELERATION_DISABLED` | `true`; the runtime image sets it for every deployment |
| `EVE_SCHEDULES_DISABLED` | `true` when an old version's container starts; an already-running old version stops its schedules after running work and file transfers finish |

Eve is started as `./node_modules/.bin/eve start --host 0.0.0.0 --port 8080`.

Docker starts Eve the same way, with the env-file values. It sets
`HOST` and `NITRO_HOST` to `0.0.0.0`, `PORT` and `NITRO_PORT` to `8080`,
`NODE_ENV` to `production`, and `CBOR_NATIVE_ACCELERATION_DISABLED` to
`true`. `WORKFLOW_LOCAL_BASE_URL` is `http://127.0.0.1:8080` inside the
container, not the published host origin.

### Worker variables

The published Worker carries these plain-text variables:

| Variable | Value |
| --- | --- |
| `EVE_PUBLIC_ORIGIN` | The stable `workers.dev` origin of this Worker |
| `EVE_CONTAINER_INSTANCE_NAME` | The base container instance name |
| `EDEN_EVE_DEPLOYMENT_ID` | The newest affinity deployment identity |
| `EDEN_EVE_RELEASE_ID` | The per-publish release identity |
| `EDEN_EVE_PREVIOUS_RELEASE_ID` | The release identity this publish replaced, on an update; its Workers are served while Cloudflare switches versions |
| `EDEN_EVE_DEPLOYMENTS` | JSON map of retained affinity IDs to `image`, `generationId`, and optional `runtimeRevisionHandle`, `eveVersion`, `affinityContract`, `releaseId`, and per-deployment `worldRpcAuth` |
| `EDEN_EVE_GENERATION_ID` | The generation identity |
| `EVE_RUNTIME_VARIABLE_NAMES` | The names of the `--env-file` variables of this run |
| `EDEN_EVE_RUNTIME_REVISION` | The revision handle, when an `--env-file` was supplied |
| `EDEN_EVE_CONTAINER_SLEEP_AFTER` | The sleep override, when `EDEN_EVE_CONTAINER_SLEEP_AFTER` was set |
| `EDEN_EVE_WORLD_CLOUDFLARE` | `true`, only with the Cloudflare Durable Object World |

### Headers the Worker owns

Before a request reaches Eve, the Worker removes the incoming
`forwarded`, `x-real-ip`, `true-client-ip`, `x-original-host`,
`x-original-proto`, `x-envoy-original-host`, `x-envoy-original-proto`,
`x-proxy-host`, `x-host`, `x-eve-public-origin`, and
`x-workflow-local-base-url` headers, and sets `host`, `forwarded`,
`x-forwarded-host`, `x-forwarded-port`, and `x-forwarded-proto` itself.
`x-forwarded-for` is removed with every other incoming `x-forwarded-*`
header, and so are incoming `x-eden-*` and `cf-*` headers. The Worker also
adds `x-eden-eve-*` headers carrying the public origin, deployment identity,
generation identity, and correlation identity.

`x-eden-eve-deployment-id` identifies the kept version;
`x-eden-eve-release-id` identifies this publish. The
`x-eden-eve-started-deployment` health header identifies the running publish,
so health checks can distinguish same-version updates.

## What Eden creates

### In your Cloudflare account

| Resource | Name |
| --- | --- |
| Worker | Exactly the target name |
| Container application | `<name>-container`, truncated to 63 characters |
| Container instance | Base `<name>-instance`, truncated to 63 characters; legacy `eden-cloudflare` uses that unsuffixed base, while new affinity instances use `<base>:<affinity-id>` |
| Durable Object class | `EveHostDurableContainer`, plus `EdenWorldDurableObject` when the project selects the Cloudflare Durable Object World |
| Worker secrets | One secret per `--env-file` variable of this run |
| Cron Trigger | `* * * * *` in UTC, only when the project's compiled schedules contain at least one cron expression the trigger can evaluate |
| Registry repository | `eden-eve-<environment>-<name>-<target-key-digest>-<generation-id>` in `registry.cloudflare.com`; with deployment affinity the last part is the affinity ID. Each pushed image is tagged with the release ID of its deploy, `eve-deploy-<uuid>` (`candidate` up to Eden `0.13.x`) |

The target key digest is the first 24 hexadecimal characters of the SHA-256
hash of the project identity, account identity, environment, and name, so two
projects with the same name in different accounts do not share a repository.
The published image reference is the repository pinned to an immutable
`sha256:` digest.

Cloudflare adds tags to a repository when it stores a snapshot of the
container's disk. The ones seen so far are named `rootfs-snapshot-*` and
`rootfs-set-*`. Its registry refuses to delete them. Cloudflare documents
that it removes a snapshot 30 days after it was created or last restored.
Cloudflare also adds one artifact of type
`application/vnd.cloudchamber.btrfs-chain.v1` for each pushed image, and
its registry refuses to delete that too. The artifact has no tag, so
`cf containers images list` does not show it.

The Worker is published with `compatibility_date` `2026-04-01`, the
`enable_ctx_exports` compatibility flag, and `workers_dev` enabled. The
Container runs on the `standard-1` instance type (1/2 vCPU, 4 GiB) with the
`durable_object` scheduling policy.

The Container image map holds the current and all kept versions. A
same-version update replaces its image; an Eve upgrade adds an image and
instance. Old images and repositories stay until a later deploy removes
them after their sessions end, or until destroy. Unauthenticated kept versions
are the security exception above: their sessions end on the next deploy.

An update republishes the same Worker and the same Container application.
Durable Object classes are append-only: a new migration tag is added for a
new class, and existing classes and their data are kept.

### On disk

In the project, everything Eden writes stays under
`<project root>/.eden/eve-deploy/`. The Cloudflare layout is:

```text
.eden/eve-deploy/
  generations/<generation-id>/
    container/snapshot/          the immutable source snapshot
    container/Dockerfile         the builder definition
    container/runtime.Dockerfile the runtime image definition
    input-manifest.json          the captured project inputs
    runtime-manifest.json        the built runtime metadata
    image-id                     the packaged candidate image identity
    runtime-image-id             the runtime image identity
    worker/.cloudflare/output/v1/   the Build Output that cf deploy publishes
      config.json                   names the checked account
      workers/default/worker.config.json
      workers/default/bundle/worker.js
      workers/default/bundle/eden-eve-host-worker.mjs
      containers/<container application>/container.config.json
    deployment.json              the deployment record (mode 0600)
    deployment-attempt.json      retained evidence of an indeterminate attempt
  targets/<environment>-<name>/
    CURRENT                      a symlink to the promoted generation
  locks/<name>.lock
```

The generation id is the name of the generation directory, and the CLI
creates that directory as `preflight-<uuid>`. Every `preflight` and `deploy`
of the same target therefore writes a new generation directory instead of
overwriting an old one; `destroy` writes none.

`CURRENT` is the promoted pointer: after a healthy deployment it is
re-pointed atomically at the new generation directory. It is the record
`destroy` reads to find what to remove and what to clear, and it is the
record the update path reads to carry the Durable Object history forward.

`deployment.json` holds the version, the status (`deployed`, `failed`, or
`indeterminate`), the deployment identity (project, source digest, generation,
deployment id, environment, name, account, subdomain, origin, Worker,
Container application name and `containerApplicationId` (the application's
ID once a publish has read it back, `null` before that, and no such field
in a record from `0.15.0` or older), instance, image reference,
runtime variable names, and revision handle), the published Worker configuration, the Container
configuration, and the Durable Object bindings and migrations. It is the
immutable ownership proof: `destroy` refuses to act without it.

The lock file keeps one deploy or destroy per name at a time; a second run
fails with `EVE_DEPLOY_BUSY`. The lock has no environment in it, because
`preview` and `production` of one name are the same Worker. It is removed
when the run ends, and local residue is kept if its removal cannot be
proven.

The generation directories are never deleted by Eden. Destroy keeps them and
says so in its summary. Eden does remove the large copies inside them:
`container/snapshot/node_modules`, `.output` and `.eve`, and
`container/runtime-context`. The manifests and records stay.

- A `preflight` removes the copies of its own build when it ends.
- A successful Docker or AWS `deploy` or `destroy` removes them for every
  generation whose Docker record says it was deployed, abandoned or destroyed.
  A generation with a deploy intent and no outcome keeps them. A generation
  with no intent loses them only an hour after its image passed the boot test.
- A Cloudflare deploy keeps them: a later update reads the earlier one.

Docker records are separate, under
`.eden/eve-deploy/providers/docker/targets/<environment>-<name>/`. Keep them
with the project. Eden uses the records to prove ownership of the exact
container, volume, and network on the recorded engine. Docker labels alone
are not proof.

Outside the project, Eden writes one file: `telemetry.json` in
`$XDG_CONFIG_HOME/eden/` (`~/.config/eden/` when `XDG_CONFIG_HOME` is not
set), mode `0600`. It holds only `installId`, the random UUID of the
[usage event](./security.md#telemetry), and is created the first time Eden
sends one. With `EDEN_TELEMETRY=0` or `DO_NOT_TRACK=1` it is not created.
Eden never overwrites it: when it is a symbolic link, unreadable, or not
valid, telemetry is skipped and the file is left as it is.

### Local Docker images

For Cloudflare, Eden builds one packaged candidate image and one runtime
image per run, both `linux/amd64`; the runtime image is labelled
`eden.eve.generation=<generation-id>`. The boot container is named
`eden-eve-boot-<generation-id>`.

`eden preflight` removes both images before it finishes; a retained preflight
image fails the run. `eden deploy` keeps the runtime image until the
deployment is healthy and promoted, then removes that exact image and its
publication tags. A deployment that fails before promotion keeps its exact
local evidence instead of guessing at cleanup. Eden removes only the recorded
image identity and never runs a broad Docker cleanup.

With `--target docker`, deploy keeps the exact serving image on the engine.
Deploy and destroy can report images they could not retire in
`retainedImages`. An empty `retainedImages` on a failed or indeterminate
destroy does not prove no images remain. Inspect the exact resources in the
target's records on the recorded engine before retrying. Eden does not force
removal or run Docker prune.

## Pinned versions and requirements

| Requirement | Value |
| --- | --- |
| Node | 24.22.0 or newer on the 24 line, or 26.12.0 or newer on the 26 line; any other Node stops `preflight`, `deploy`, and `destroy` with `EVE_NODE_UNSUPPORTED` |
| `cf` (Cloudflare target only) | `1.4.0`, pinned exactly and installed as a direct dependency of the CLI |
| Project package manager | npm defaults to `11.13.0` when `packageManager` is absent, or uses an exact `npm@<major>.<minor>.<patch>` pin with major 7 or newer. pnpm requires an exact `pnpm@<major>.<minor>.<patch>` pin; ranges and tags are rejected |
| Project lockfile | Exactly one regular root lockfile for the selected manager; mixed locks are rejected. npm accepts `package-lock.json` v2/v3 and uses `npm ci --ignore-scripts --no-audit --no-fund` (production adds `--omit=dev`); dependency lifecycle scripts do not run. pnpm 9 and newer require `lockfileVersion: '9'`, pnpm 7 and 8 require `lockfileVersion: '6'`, older pnpm requires `lockfileVersion: '5'` |
| Registry configuration | `.npmrc` is excluded from build layers; private registries and installs requiring project `.npmrc` configuration are unsupported |
| `just-bash` | A production dependency of the Eve project. Select `JustBashSandbox` explicitly ([setup](./deploy.md#sandbox-setup)); the production default has no provider in Eden's isolated builder |
| Docker | `linux/amd64` support. The Docker target requires a stable local Docker Engine 28 or later and a Unix socket |
| Builder image | `node:24.17.0-bookworm-slim`, built and run as `linux/amd64` |
| Cloudflare Container instance | `standard-1` (1/2 vCPU, 4 GiB) |

## Output

The human output below describes Cloudflare. Use `--json` for a stable
result on either target.

### Progress lines

Human output starts with one header line, `eden <command> — <name>
(<environment>)`, followed by `... ` stage markers.

`eden preflight`:

```text
... validating environment file                     (only with --env-file)
... checking Cloudflare access
... packaging project — snapshot, frozen install, eve build
... building linux/amd64 runtime image, booting eve, checking health
... checking Cloudflare access and exact target
```

`eden deploy`:

```text
... validating environment file                     (only with --env-file)
... checking Cloudflare access
... packaging project — snapshot, frozen install, eve build
... checking Cloudflare access and exact target
... building linux/amd64 runtime image, booting eve, checking health
... update: Durable Object data is preserved; the running Container restarts on its next request to serve the new image
... pushing container image to the Cloudflare registry
... registering runtime variables                    (only with --env-file)
... publishing Worker and Container application
... verifying health at <public origin>
... deleting superseded registry repository <repository>   (only on an update)
... deleting the superseded image from registry repository <repository>   (only on a same-version update with deployment affinity)
```

When the env file, the Eve version, the sandbox module, or Cloudflare access
fails, the run stops after `checking Cloudflare access` and reports those
problems together with the project setup warnings, without building.

The update and registry-cleanup lines above describe the in-place path.
With affinity, only unneeded images are superseded: a retained image is not
cleanup residue. A same-version update deletes the image it replaced by its
tag, after promotion. When that delete cannot be shown, the deploy still
succeeds and adds the warning `EVE_SUPERSEDED_IMAGE_NOT_DELETED`. Deploy-time retirement removes drained affinity deployments;
destroy removes all retained deployments and their instances and repositories.

`eden destroy`:

```text
... verifying the immutable ownership record
... reading the exact remote inventory
... deleting Worker <name>
... deleting Container application <name>-container
... deleting 1 registry repository
... deleting <n> registry repositories
... verifying the exact target is absent
```

### Check and summary lines

Every check is printed as `<glyph> <id> — <message>`, where the glyph is `✓`
for a passed check, `-` for a skipped one, and `✗` for a failed or blocked
one. A failed or blocked check adds an indented `  → <remediation>` line.
Warnings are printed as `! <id> — <message>`, followed by an indented
`  → <remediation>` line when the warning carries a remediation.

A successful preflight ends with:

```text
✓ <name> (<environment>) — preflight passed in <elapsed>
```

A successful deploy ends with the origin on its own line:

```text
✓ deployed <name> (<environment>) · eve <version>
<public origin>
done in <elapsed>
```

The `· eve <version>` suffix appears only when the build recorded an Eve
version. An update prints `✓ updated <name> (<environment>)` instead of
`✓ deployed`.

A successful destroy ends with:

```text
✓ destroyed <name> (<environment>) in <elapsed>
  retained: local deployment records under .eden/eve-deploy
```

When Cloudflare's registry keeps objects, a
`! EVE_REGISTRY_OBJECTS_KEPT — <message>` warning line and one
`  kept: <ref> (<class>)` line per object come before it. A deploy that
removes a superseded version's registry repository prints the same lines.

A target that was already absent prints `✓ <name> (<environment>) is already
absent — nothing removed`, followed by the same `  retained: local deployment
records under .eden/eve-deploy` line.

A failed run prints `✗ <command> failed — first failing check: <id>` and
`stopped after <elapsed>`. A deploy that reached the publish step instead
prints `✗ deploy <status>`, where the status is `deployed`, `failed`, or
`indeterminate`, followed by a `  → ` line that says what is safe to do next.
A failed destroy prints `✗ destroy <name> <status>`, with
`— first failing check: <id>` appended when a check failed.

The elapsed time is printed in seconds with one decimal below ten seconds and
no decimals above it.

### `--json` result objects

`--json` prints one JSON object on a single line and no progress or summary
lines. Failures also print one object and exit with `1`, including failures
before a normal result exists.

On failure, the object includes `error` with these fields:

| Field | Meaning |
| --- | --- |
| `code` | The failure code |
| `message` | The failure description |
| `remediation` | What to do next |
| `source` | Where the failure was reported |
| `diagnostics` | Additional failure details |

Read `error.code` and `error.remediation` first. If checks are available,
also read the first failed check's `remediation`. Existing result fields,
including `checks` and deploy `deployment` evidence, remain available when
the command produced them.

#### Cloudflare results

Omitting `--target` or passing `--target cloudflare` produces the same
fields. Neither adds a `target` field.

`preflight` and `deploy` print the result object:

| Field | Type | Notes |
| --- | --- | --- |
| `command` | `"eden preflight"` or `"eden deploy"` | |
| `ok` | boolean | |
| `environment` | `"preview"` or `"production"` | |
| `name` | string | The exact target name |
| `checks` | array | `id`, `status` (`passed`, `failed`, `blocked`, `skipped`), `message`, and `remediation` when present |
| `warnings` | array | `id`, `message`, and `remediation` when present |
| `registryObjectsKept` | array of objects, on deploy with the warning `EVE_REGISTRY_OBJECTS_KEPT` | Each object of a superseded version's repository that Cloudflare's registry still lists after Eden's delete, with the same `ref` and `class` as on destroy |
| `candidate` | object or `null` | `generationId`, `sourceDigest`, `outputDigest`, and `imageDigest` when the image was built |
| `deployment` | object, on deploy | `status`, `operation` (`create` or `update`), `targetKey`, `deploymentId`, `workerName`, `containerApplicationName`, `stableContainerInstanceName`, `stableWorkersDevOrigin`, `imageReference`, `supersededGenerationId` and `supersededImageReference` on an update, `runtimeVariableNames`, and `evidenceRetained`. `reason` and `evidenceLocation` explain the outcome and where to find its local evidence; an indeterminate result may omit identity fields |

`destroy` prints the destroy outcome:

| Field | Type | Notes |
| --- | --- | --- |
| `command` | `"eden destroy"` | |
| `ok` | boolean | |
| `status` | `"destroyed"`, `"absent"`, `"failed"`, or `"indeterminate"` | |
| `environment` | `"preview"` or `"production"` | |
| `name` | string | The exact target name |
| `checks` | array | Same shape as the preflight and deploy checks |
| `warnings` | array, only on a successful destroy that leaves registry objects | One `EVE_REGISTRY_OBJECTS_KEPT` entry with `id`, `message`, and `remediation` |
| `registryObjectsKept` | array of objects, with that warning | Each object Cloudflare's registry still lists after Eden's delete. `ref` is `<repository>:<tag>`, or `<repository>@sha256:<digest>` for a manifest's own entry. `class` is the registry's answer for that object: `refused-snapshot`, `refused-singleton-artifact`, or `accepted-still-listed`. Nothing else is left in the registry's listing |
| `error` | object, on failure | `code`, `message`, `remediation`, `source`, and `diagnostics` as described above |

#### Docker results

Without `--json`, Docker writes failures to stderr.
With `--target docker --json`, stdout is exactly one object. Success exits
with `0`; refusal or failure exits with `1`. All results have these fields:

| Field | Value |
| --- | --- |
| `command` | `"eden preflight"`, `"eden deploy"`, or `"eden destroy"` |
| `ok` | `true` on success or `false` on refusal or failure |
| `target` | `"docker"` |
| `environment` | `"preview"` or `"production"` |
| `name` | The exact target name |
| `checks` | Array of `{id,status,message,remediation?}`. Status is `"passed"`, `"failed"`, `"blocked"`, or `"skipped"` |
| `warnings` | Array of `{id,message,remediation?}` |

On success each command adds:

| Command | Additional fields |
| --- | --- |
| Preflight | `candidate: {generationId,sourceDigest,outputDigest,imageDigest?}`. No deployment or persistent target resource |
| Deploy | `candidate` as above, `deployment: {status:"deployed",origin,container:{id,name},volume:{name,mount},network:{id,name},imageId}`, and `retainedImages: [{id,reason}]` |
| Destroy | `status` of `"destroyed"` or `"absent"`, and `retainedImages: [{id,reason}]`. No deployment |

`deployment.origin` is the IPv4 loopback URL. `deployment.imageId` is a
Docker content ID, not a tag. The sole volume mount is
`/workspace/.eve/sandbox-cache/just-bash/sessions`. An update replaces the
container ID, not the origin, volume, or network.

A refusal or failure keeps the common fields and adds
`error: {code,message,remediation,source,diagnostics}`. Each diagnostic is
`{code,message,source?}`. If argument parsing fails before selector
resolution, unresolved `environment` and `name` are `null`.

- Preflight and deploy include `candidate`, which is `null` if not built.
- Deploy includes `deployment` and `retainedImages` if promotion was proved,
  even if cleanup failed. Otherwise there is no `deployment`.
- Destroy includes `status` of `"failed"` or `"indeterminate"`, and
  `retainedImages`, empty if no retained images are known.

Docker output contains no raw Docker inspection or Cloudflare fields.

## AWS results

With `--target aws --json`, stdout is exactly one object. Success exits 0 —
including the DNS waiting state, which is not a failure — and a refusal or
failure exits 1 with `error` carrying `code`, `message`, `remediation` and
`source`.

The full AWS shape — `command`, `target: "aws"`, `environment`, `name`,
`region`, `checks`, `warnings` and `ok` — applies once the command reaches
the AWS target. Two kinds of failure happen before that, and clients must
handle them:

- An argument the parser rejects — an unknown option, a repeated option, a
  `--name` missing where it is required — prints the generic envelope:
  `command`, `ok: false` and `error`, without the AWS fields. The retired
  `--aws-config` flag is refused the same way, before any parsing.
- A refusal inside the AWS command before the selection resolves — the
  legacy state in `.eden/eve-deploy/providers/aws`, a missing region,
  credentials that do not load — has the AWS fields except `region`, which
  is absent whenever no region was resolved.

Past those, the result carries what the command did:

- A first deploy — one with no server record in the project yet — carries
  the `AWS-PRICE` check row with the server's monthly price before anything
  is created.
- Deploy adds `deployment`. Waiting for DNS it is `{ status: "waiting-dns",
  address, dnsRecord }` with the server's static IP and the one A record to
  add. Otherwise it is `{ status: "deployed" | "updated", origin, imageId,
  generationId }`.
- Backup adds `backup: { pair, pairs }` with the fresh pair's name and every
  complete pair the server retains. Restore adds `restore: { pair }`.
- Destroy adds `status` (`"destroyed"` or `"absent"`) and, when the account
  holds manual snapshots of the server, `retainedSnapshots` with each
  snapshot's name and size in GB; the `EVE_LS_SNAPSHOTS_RETAINED` warning
  repeats that they keep billing and are never deleted.

Return to the [documentation index](./README.md).
