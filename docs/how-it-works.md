# How Eden works

Eve is built to run on Vercel. An Eve app is a long-running Node server
(`eve start`), a sandbox where the agent runs shell commands, and a Workflow
World that stores sessions, runs, and steps. A Cloudflare Worker cannot run a
long-running Node server, but a Cloudflare Container can. Eden runs your real
Eve server, unchanged, inside a Cloudflare Container on your own account, and
puts a small Worker in front of it.

Cloudflare is the default. With `--target docker`, Eden runs Eve directly on
a local Docker engine instead. See [Docker target](#docker-target) for that
host. The Worker and Container sections describe Cloudflare. For commands
and flags see the [reference](./reference.md). For a walkthrough see
[Deploy an existing Eve project](./deploy.md).

## The pieces

```mermaid
flowchart LR
  U[Users and channels] --> W[Worker<br/>your workers.dev URL]
  CR[Cron Trigger<br/>every minute, only with schedules] --> W
  W --> D[Durable Object<br/>manages the container]
  D --> C[Container<br/>eve start on port 8080]
  D -.-> S[(Durable Object storage<br/>snapshot id, carried conversation files)]
```

| Piece | What it does |
| --- | --- |
| **Worker** | Owns the public `workers.dev` URL and forwards every request to the Durable Object. It answers `404` for Eve's internal queue routes (`/.well-known/workflow/v1/flow`, `/.well-known/workflow/v1/step`) and `/__eden/world/*`, which only the container itself may call. |
| **Durable Object** | A deployment's container manager. It starts the container, passes in runtime variables, sleeps it independently, takes and restores disk snapshots, and carries conversation files. Affinity-enabled targets can retain several deployment managers. |
| **Container** | Your Eve app built by your own `eve build`, started with `eve start --host 0.0.0.0 --port 8080` on a `standard-1` instance (1/2 vCPU, 4 GiB). It has outbound internet access. |
| **Cron Trigger** | Added only when `eve build` reports schedules. Wakes the container so Eve can run them. |

Eden owns the build, packaging, publishing, deployment records, and cleanup.
Eve stays the application: its providers, models, authentication, channels,
schedules, sandbox, and Workflow World are the ones your project configures.

## What `eden deploy` does

Each step prints a progress line, in this order. Nothing on Cloudflare changes
until the checks in steps 1–4 have passed.

1. **Validate the env file** (only with `--env-file`): format, reserved names,
   and that the file does not change during the run. Eden then checks the
   Eve version, the sandbox module, and your Cloudflare login
   (`checking Cloudflare access`), and stops here with every problem it
   found if one of them fails.
2. **Package the project** (`packaging project — snapshot, frozen install, eve
   build`). Eden copies your project into a throwaway Linux/amd64 Docker
   builder, leaving out `node_modules`, `.git`, build caches, your env file,
   any `.env*` file, and credential files such as `.npmrc`, `*.pem`,
   `*.key`, and `.aws/credentials` or `.aws/config` at any depth. On a
   [file system with stable file identities](./security.md#secrets-and-the-env-file),
   Eden compares each opened source file with the verified `--env-file`
   identity and refuses to copy a match. An AWS run protects the files its
   SDK reads for credentials the same way: a source file that is the same
   file as one of them stops the run with `EVE_AWS_CREDENTIALS_IN_PROJECT`. Inside the builder it runs the
   exact-pinned npm version (default `11.13.0` when undeclared, npm 7 or newer
   when pinned) with frozen `npm ci --ignore-scripts --no-audit --no-fund`
   (no dependency lifecycle scripts), or the exact-pinned
   `pnpm install --frozen-lockfile`, then your project's own `eve build`.
   Private registries and project `.npmrc`-dependent installs are unsupported.
   Eden asks each image build to load its result into Docker
   (`docker build --load`, when Docker Buildx is installed), so the builder
   Docker has selected can use the `docker` or the `docker-container` driver.
   The builder has no Docker daemon. Select `JustBashSandbox` in the project;
   Eden rejects the production default and other providers rather than
   substituting one.
3. **Check Cloudflare** (`checking Cloudflare access and exact target`): your
   login resolves to exactly one account, and the target name is either free
   or already owned by Eden (then this deploy is an update).
4. **Build and boot-check the image** (`building linux/amd64 runtime image,
   booting eve, checking health`). Eden builds the runtime image, starts it on
   your machine on a free local port that Docker picks, and waits for Eve's
   `/eve/v1/health` to report ready. The boot container is removed whether
   the check passes or fails.
   `eden preflight` runs the same checks and stops here, changing nothing on
   Cloudflare.
5. **Push the image** to your account's Cloudflare registry. From here on,
   `cf` runs every command with the account from step 3, so a login
   that changes mid-deploy cannot move a write to another account. Step 3
   itself runs before the build and again after it, and the deploy stops if
   the two name different accounts. `cf containers push` gets ten minutes.
   When they pass, or when Eden is stopped with Ctrl-C or a kill, Eden
   stops `cf` and nothing else. `cf` runs `docker push` as a process in
   a group of its own, so that push may go on and may still finish after
   the deploy has ended `DEPLOY_INDETERMINATE`. Eden says so and names the
   command that shows the push; see
   [Troubleshooting](./troubleshooting.md#deploy_indeterminate--the-image-push-could-not-be-proven).
6. **Stage runtime variables** (only with `--env-file`). The values are
   held for the publish, which uploads them as Worker secrets with the
   Worker version, so code and values change together. Values never go into
   the image, command arguments, or logs. Only the names in this deploy's
   env file reach the container, so pass the same `--env-file` on every
   deploy. See [Security](./security.md).
7. **Publish** the Worker and Container application. Eden writes a Build
   Output folder under the generation's `worker/` folder and runs
   `cf deploy --prebuilt` once, never twice. The Build Output and
   `CLOUDFLARE_ACCOUNT_ID` both name the checked account; `cf` refuses to
   deploy when they differ. `cf` builds nothing from project source in this
   step and refuses to replace an active Worker traffic split without approval.
   Eden does not force the replacement. `cf deploy` uploads the Worker
   version first, then sets up the Container application, then the
   `workers.dev` route and the schedule. When it exits with an error, Eden
   checks whether the Worker version in service carries this publish's
   release ID. If it does not, the deploy ends `DEPLOY_INDETERMINATE` and
   Eden creates nothing. A version Cloudflare holds but does not serve does
   not count. If it does, the version must have exactly one binding for the
   Container class in this Worker. Eden then finishes the publish with `cf`
   steps: it reads from Cloudflare's API the Container applications of the
   target's name and then the one it finds. That application's ID must be the
   binding's namespace, in the listing and in its own read, and it must
   have the name, the `durable_object` policy and that namespace. When the
   account has none of that name, Eden creates it
   (`cf containers applications create`) and reads it back the same way.
   Right before each of its writes Eden reads the release in service again
   and writes nothing when another release has replaced this one. Cloudflare
   has no write that it refuses in that case, so this shortens the gap and
   does not close it.
   Then it runs `cf workers triggers deploy --prebuilt`. If one of these
   steps fails or one of these answers disagrees, Eden writes nothing more,
   the deploy ends `DEPLOY_INDETERMINATE`, and the last promoted deploy
   stays current. After every publish, finished by `cf` or by Eden, Eden
   reads the release in service and its Container application once more,
   together, and promotes only when they still agree. The whole publish has
   one deadline of 15 minutes, from the start of `cf deploy` to the end of
   that last read. Every `cf` command, every read, every wait, and taking
   the token of the `cf` login get what is left of it. Once it has passed Eden starts no other command, and the deploy ends
   `DEPLOY_INDETERMINATE`.
8. **Verify and promote** (`verifying health at <origin>`). Eden calls the
   public `/eve/v1/health` and only treats the deployment as live once it
   reports ready with the expected deployment identity. Then it removes its
   local build images and prints the URL. Registry images needed by retained
   deployments are not deleted merely because a newer release is live.

Eden records what it created under `.eden/eve-deploy/` in the project. That
record is how a later `deploy` proves it may update the target and how
`destroy` knows exactly what to delete.

On later deploys, Eden removes old versions once their sessions end and their
queued work and file transfers finish. The version replaced by this deploy
stays until at least the next deploy. Cloudflare can keep inactive instance
records until destroy.

Eden keeps at most 10 versions, including the current and legacy versions.
If cleanup cannot make room, deploy refuses and lists the blocking versions
and live session counts. There is no override flag.

## A request, end to end

1. A request reaches the Worker. Internal queue and World routes get `404`.
2. The Worker removes headers a client could spoof (`forwarded`, `x-real-ip`,
   `true-client-ip`, every `x-forwarded-*`, `x-eden-*`, and `cf-*` header, and
   similar), sets its own `host`, `forwarded`, and
   `x-forwarded-host`/`-port`/`-proto`, and passes public ingress to the newest
   deployment's Durable Object.
3. If the container is not running, the Durable Object starts it (see
   [Sleep and wake](#sleep-and-wake)) with your runtime variables as
   environment variables.
4. Eve handles the request. Authentication and authorization are Eve's job,
   done by the authenticator in your project.
5. The response goes back through the Worker, which adds `x-eden-eve-*`
   headers naming the deployment and generation.

When Eve calls its own public URL (workflow queue deliveries do this), the
request never leaves Cloudflare: it is intercepted and delivered back into the
same container over the internal port. That is why the public queue routes can
safely return `404`.

With the Cloudflare World, queued work goes to the version that needs to run
it, even after an upgrade. Deliveries run independently, so a long task does
not block another session. Eve does not authenticate these deliveries; the
World says so with `queueAuthMode: "skip"`, because the Worker keeps the
queue routes closed to the internet.

## Sleep and wake

A Cloudflare Container's disk is wiped when it stops, and Cloudflare stops an
idle container within 6 hours of its Durable Object going idle. Eden handles
both:

- **Sleep.** After 1 hour without requests, the Durable Object snapshots the
  container's disk, then stops it. A stopped container is not billed. The
  window is configurable with `EDEN_EVE_CONTAINER_SLEEP_AFTER` up to `345m`, so
  the snapshot always happens before Cloudflare's own stop. If the snapshot
  fails 3 times, Eden stops the container anyway so billing does not run on,
  and the disk changes from that awake period are lost.
- **Wake.** The next request starts the container from the snapshot, so files
  written by the agent are still there. A wake takes about 10–15 seconds,
  mostly Eve's server starting; the container itself starts in about a second.
- Cloudflare deletes a snapshot 30 days after it was created or last
  restored. Every wake, including a scheduled one, restores the snapshot and
  resets those 30 days. If the snapshot is gone, Eden starts the container
  from the image and restores the conversation files it saved at sleep, so
  those files survive; everything else on the disk starts fresh.

With deployment affinity, each retained instance has its own sleep/wake
lifecycle. Eden never sleeps an instance during an in-flight delivery or
file transfer; keeping an image retained does not require keeping it awake.

## Schedules

Eve runs schedules (`agent/schedules/*`) inside its own server, which cannot
fire while the container sleeps. When your build has schedules, Eden adds one
Cron Trigger that runs every minute. Each minute the Worker checks whether any
schedule's next run falls within the next 4 minutes; if so, it sends a wake
request. Eve's own scheduler then runs the job in UTC, as on Vercel.

Old versions start with schedules disabled. If an old version is still
running work when you upgrade, its schedules stop only after that work and
any file transfers finish. A scheduled job can fire on both versions during
that window.

Eden reads the schedule list and each cron from Eve's build: the compiled
manifest up to Eve 1.10.0, and since 1.11.0 the build summary `eve build`
writes next to the server, which names every schedule with its cron.

Only standard 5-field cron expressions in UTC can be checked ahead of time;
the `timezone` may be omitted or be UTC itself (`UTC` or a name for it, such
as `Etc/UTC`). Anything else (a seconds field, `@daily`, another time zone)
only runs while the container happens to be awake, and deploy warns about it.
Cloudflare can take up to about 17 minutes
to start delivering a new Cron Trigger; the default 1-hour sleep keeps the
container awake through that window.

## Updates

Running `eden deploy` again on an owned target keeps the same Worker and URL.
The project's installed World must declare `deploymentAffinity` to preserve
sessions across Eve upgrades. Update both the CLI and the World package;
updating the CLI alone is not enough. Older Worlds keep the previous update
behavior and the warning that an Eve upgrade can strand sessions.

- **The version switch:** Cloudflare does not move the Worker and its
  Durable Objects to the new version at the same instant. On 2026-11-20
  they ran different releases for between half a second and 20 seconds, in
  either order. Each caller stamps its release ID on a request, with the
  release it replaced. `eden deploy` reads the replaced release from the
  live Worker's settings when it starts, not from the local record.
  - An object resets itself only for the release that names it as the one
    it replaced. That proves the caller is newer, and the object restarts
    on the new code. Two releases cannot reset each other.
  - A Container object serves its own release. It serves a Worker of the
    release it replaced only as the version that Worker names. With
    deployment affinity that is the same version after a same-version
    update and the kept old version after an Eve upgrade, so a request
    from an old Worker never reaches a new Eve version. Without affinity,
    or when the version is no longer routed, the answer is `503` with
    `Retry-After: 1`. Any other release gets `503` with
    `Retry-After: 5` and no reset. Such an object changes version when
    Cloudflare moves it.
  - The World object answers every caller as before, apart from that one
    reset.
  - The World object stamps its queue deliveries and file transfers the
    same way. A Container object still on the release that the World
    object's release replaced runs none of them. It would run the step on
    the replaced image, and replace a Container the new release had
    started. The delivery stays queued and the World object sends it
    again. The Container object does not reset for it. Both objects need
    Eden newer than `0.15.1`, so this holds from the second deploy made
    with it.
  - The World object has no limit on sending a refused or failed delivery
    again. It waits 1 second, then twice as long each time up to 60
    seconds, and the message stays pending until a Container object runs
    it. That is what makes the refusal safe: nothing is dropped. A
    deployment with a pending message does not count as drained.
  - A Container object that wakes with a container running stops nothing
    because its release has no route for that container's version. An
    object on the replaced release has no route for a version the new
    release made, so the missing route does not prove the version was
    retired. Only the retirement the World object orders stops a retired
    container.
  - The live check reaches neither this refusal nor the 10-second stop
    below. Both are shown only by tests with stand-ins for Cloudflare.
  - A reset says nothing about whether a request in flight ran. Eden
    repeats only a GET or HEAD, and the health read it sends before any
    other request. It never sends a POST, PUT, PATCH or DELETE twice, and
    never a World call. When a reset loses the answer before the response
    headers, the client or Eve gets `503` with `Retry-After: 1`. The
    request may have run, so check its outcome before sending it again.
  - A reset object can come back on the old code until Cloudflare has the
    new version where the object runs. The Worker starts no new try later
    than 30 seconds after the request arrived, then answers `503` with
    `Retry-After: 5`. This covers every object the request needs,
    including a retained version's object. The wait for a starting
    Container is separate and unchanged.
  - Requests that arrive while the object replaces the Container wait for
    the one new Container. The object waits 10 seconds for the old
    Container to stop. If it is still running then, the requests get `503`
    with `Retry-After: 5` and nothing is served from the old image; the
    next request asks it to stop again.
  - Before a World call, a container sends the World object one read. A
    World object on the replaced release resets for it, and the container
    waits up to 30 seconds for it to come back. The deploy's health check
    does not test the World object. A World object deployed by Eden
    `0.13.0` or earlier has no reset: after the first Eve upgrade made
    with a newer CLI it can keep the old list of versions until Cloudflare
    moves it, 2 minutes 20 seconds when measured, and new sessions get
    Eve's `500` for that time although the deploy reported healthy.

  Two deploys of one target that overlap can both name the same replaced
  release. The Container objects of the one published last then answer
  `503` to the other's Workers until Cloudflare has switched them all.
  A second deploy of the same name from the same project folder, in either
  environment, is refused with `EVE_DEPLOY_BUSY`; that lock does not cover
  another checkout or machine.

  What can still return Cloudflare's error 1101 page (HTTP 500) around a
  switch: Cloudflare's own Durable Object errors, such as "Internal error
  in Durable Object storage caused object to be reset", which Eden does not
  retry. The measurements are in the
  [compatibility history](./eve-compatibility-history.md). Two earlier HTTP
  500 answers, at least 20 seconds after a switch, left no log and are not
  proven to have one of these causes.
- **Same Eve version:** update in place. Eden carries
  `/workspace/.eve/sandbox-cache/just-bash/sessions` through Durable Object
  storage, up to 1 GiB compressed (using the sleep-time copy if asleep).
  Conversation files return before requests are served; other workspace files
  reset to the new image.
- **New Eve version:** start a new container and keep the old version running
  for existing sessions. A session's next message moves it to the new version
  with the same ID, history, and sandbox files. Idle sessions move without a
  message. Running work finishes on the old version.
- **Targets deployed with Eden `0.9.0`:** existing sessions stay on the old
  version until they end. They do not move to the new version.
- **Cleanup:** a session's first run stays on its original version until the
  session ends, so that version is kept even after the session moves. A later
  deploy removes versions no longer needed by sessions, work, or transfers.
- **Registry images:** every image Eden pushes gets a tag of its own, the
  release ID Eden generates for that deploy (`eve-deploy-<uuid>`). A
  same-version update pushes into the repository of the image it replaces.
  Once the new deployment is healthy and promoted, Eden deletes the
  replaced image by its tag, and Cloudflare's registry then removes the
  image. Eden never deletes it earlier. It takes the replaced image's
  repository, digest and release tag from the deployment record, and
  deletes the tag only when the registry resolves it to that digest. Eden
  sends that `DELETE` to the registry itself, once. The delete counts as
  shown when the registry accepts it, and then a listing no longer has the
  tag or the image's `sha256:` entry and the registry answers a `GET` of
  the manifest of each with `404` `MANIFEST_UNKNOWN`. Every one of those
  reads must finish within 30 seconds of the acceptance. Eden does not ask the registry to collect unused
  layers. It deletes nothing when the
  repository also holds the image of a kept version or of a version whose
  retirement the record still names. If the delete cannot be shown, the
  update still succeeds with the warning
  [`EVE_SUPERSEDED_IMAGE_NOT_DELETED`](./troubleshooting.md#eve_superseded_image_not_deleted).
  A later deploy does not try that image again. `eden destroy`, and the
  retirement of that Eve version after an upgrade, try to delete everything
  the repository lists.
- **Targets deployed with Eden `0.13.x` or older:** those versions pushed
  every image under the tag `candidate`, so each same-version update took
  the tag from the image before it. Cloudflare's registry does not remove an
  image that no tag names. This version still updates and destroys such a
  target, and it never deletes or moves `candidate`. Its first same-version
  update pushes under a release tag and leaves the replaced image under
  `candidate`: `VAL-LIFE-007` is `skipped`. That image stays, still tagged,
  until `eden destroy` or the retirement of that Eve version deletes
  everything in the repository. From the second update on, the replaced
  image goes at once. The images that had already lost the tag stay, and
  `eden destroy` reports them as `accepted-still-listed` in
  [`EVE_REGISTRY_OBJECTS_KEPT`](./troubleshooting.md#eve_registry_objects_kept).

If the same-version restart's conversation-file copy fails, the update still
goes ahead and those conversations lose their sandbox files. File transfers
between versions can instead be retried without overwriting active files.

The historical `0.82.0` → `0.83.0` upgrade returned HTTP 409
`session_stranded` with an older World. See
[Eve compatibility history](./eve-compatibility-history.md#eve-0820-to-0830-live-upgrade-2026-10-23).

Same-version updates still resume sessions, pending approvals, and sleeping
steps on new code (`EVE_UPDATE_IN_FLIGHT`). Keep step names and state shapes
backward-compatible until older runs finish. Worlds without affinity have
the same in-place compatibility requirement.

## Where your data lives

| Data | Where | Survives sleep | Survives update | Survives destroy |
| --- | --- | --- | --- | --- |
| Agent files in the container (`/workspace`) | Container disk, saved in Cloudflare snapshots | Yes (snapshot expires after 30 idle days) | Only conversation sandbox files, up to 1 GiB compressed | Not in the container. A snapshot that Cloudflare keeps still holds them for about 30 days |
| Workflow state, default local World | Container disk | Yes | No: it resets, and deploy warns | Not in the container. A snapshot that Cloudflare keeps still holds it for about 30 days |
| Workflow state, Postgres World | Your Postgres database | Yes | Yes | Yes |
| Workflow state, Eden Cloudflare World (experimental) | A Durable Object on your account | Yes | Yes | No |
| Runtime variables | Worker secrets on your account | Yes | Only the names in this deploy's `--env-file` reach the new container | No |
| Deployment records | `.eden/eve-deploy/` in your project, on your machine | n/a | Updated | Kept locally |

For durable state across updates, use the
[Cloudflare World](./deploy.md#durable-state-on-cloudflare-no-database) or
[Postgres World](./deploy.md#durable-state-postgres-world).

## Destroy

`eden destroy --name <target>` reads Eden's record for that exact target,
checks that the live Worker and Container application still match it, deletes
them and every retained container instance the records prove Eden owns.
It cleans up their registry repositories, except for
[objects Cloudflare keeps](./troubleshooting.md#eve_registry_objects_kept).
This includes legacy deployments and does not wait for sessions to drain.
It never matches by name
prefix or searches your account, so similarly named resources are never
touched. Data in the Durable Object (including the experimental Cloudflare
World) is deleted with the Worker; your Postgres database is not touched.

Destroy acts only on evidence it read itself. It asks `cf` which account
is signed in, and reads the Worker and the Container application from
Cloudflare's API under that account. If that is not the account in the
record, it reads nothing. A Worker is absent only on the API's own answer:
status `404`, `success` false, a null `result`, exactly one error with
code `10007`, and no message beside it. Eden asks twice, for the Worker's
deployments and for the Worker itself, because the two can disagree for a
while after a Worker is created or deleted. Both must give that answer. A
Container application list counts only as a whole answer with status
`200` and no errors. A failed or unclear read of either stops destroy
with `EVE_DESTROY_INDETERMINATE` and leaves the record alone. What `cf`
prints decides none of this. `cf`
runs each delete with the recorded account set.

When a Worker exists, destroy proves it from the bindings of the Worker
version in service: the deployment ID and release ID Eden stamped must be
ones the local records name. This also covers a target whose first publish
stopped before its Container application existed: destroy removes that
Worker alone, using the record of the failed attempt.

When the Worker does not exist and a Container application of the recorded
name does, destroy deletes that application only when Cloudflare lists it
under the ID the deploy wrote into the record. With another ID, or with a
record whose ID is `null` because the publish ended before Eden read it,
destroy stops with `EVE_DESTROY_OWNERSHIP_UNPROVEN` and deletes nothing.
Only a record from Eden `0.15.0` or older, which has no such field, lets
the name alone decide, as before, until a deploy by a newer Eden writes
one. See [Security](./security.md).

Destroy Destroy reads everything again after its deletes and clears
the `CURRENT` pointer only if it is the symlink that named the record and
is still the file it read at the start. That check and the removal are two steps, not one atomic step. Destroy
also cannot stop a deploy of the same Worker from another folder or machine,
so absence is proven at the time of the last read.

Destroy tries to delete everything
Cloudflare's registry lists for the target's repositories: every tag, and
every `sha256:` entry, which the registry lists for each manifest.
Eden asks for entries after the last one it read until the registry
returns a valid empty page. A missing `Link` header or a short page does
not end the listing. When a header is present, it must agree with the
page. Eden does not follow it.

Cloudflare keeps three kinds of object (observed on 2026-11-18). Its
registry refuses to delete a container snapshot. It refuses to delete the
chain artifact that Cloudflare makes for each pushed image. And it can
accept the delete of a manifest and still list it at least 30 seconds
later, which was seen for an earlier image with no tag. Destroy lists each
kept object, with the registry's answer, in the warning
`EVE_REGISTRY_OBJECTS_KEPT`. It clears the target's local pointer only
after a final listing, read in full, shows nothing else. Cloudflare
documents that it removes a snapshot 30 days after it was created or last
restored. Until then the snapshot still holds the container's disk,
including the agent's files and the default local World's state. When
Cloudflare removes the other two kinds is not known. A deploy that removes
a superseded version's registry repository cleans up the same way and
reports the same warning. It deletes nothing from a repository that holds
an image that is still deployed.

Updates and `destroy` need the `.eden/` folder the deploy wrote. Run from the
project root that holds it, or select that root with `--project`. Keep it out
of git. Without the records, an update reports a target conflict and destroy
reports `EVE_DESTROY_RECORD_UNPROVEN`. If the folder is lost, see
[The `.eden/` folder is lost](./troubleshooting.md#the-eden-folder-is-lost).

## Docker target

`eden preflight`, `eden deploy`, and `eden destroy` select Docker with
`--target docker`. Eden uses one trusted local Docker Engine 28 or later
via a Unix socket. Docker has its own deployment records under
`.eden/eve-deploy/providers/docker/`; keep them with the project. No
Worker, Cloudflare account, or `cf` check is involved.

Preflight and deploy preparation boot Eve against disposable Postgres on
an isolated Docker network. This boot cannot reach the supplied database.
A separate job checks connectivity and `LISTEN`/`NOTIFY` against that
database. Only deploy runs its migrations. Give each target its own
database. A matching endpoint on the same engine is refused with
[`EVE_DOCKER_DATABASE_SHARED`](./troubleshooting.md#eve_docker_database_shared).
The [endpoint fingerprint check](./reference.md#docker-target) is not a
database lock.

Deploy runs one service container on a private Docker network and publishes
an IPv4 loopback origin, `http://127.0.0.1:<port>`. The service uses Docker's
`unless-stopped` restart policy and has no idle sleep, Cloudflare Cron
Trigger, or kept-version routing. Eden does not filter routes or supply a
public endpoint. See the [Docker security boundary](./security.md#docker-security-boundary)
before exposing it through a reverse proxy.

An update stops the old service before migrating Postgres and starting the
new one. It keeps the loopback origin, network, and conversation volume.
The update can interrupt service. The volume mounts only
`/workspace/.eve/sandbox-cache/just-bash/sessions`; other container files
are not carried to the replacement. Workflow state lives in Postgres.

Eden keeps its records when it cannot prove what happened, rather than
automatically replaying a create or restarting the old service. Destroy
verifies the exact owned resources and their absence before clearing the
current deployment. It deletes the conversation volume and its files but
does not read an env file or connect to Postgres.

### Recovery after an engine restart or crash

An open session resumes by itself after the engine or the service restarts.
The Postgres World locks a session only while a delivery drives it: during
a turn, and for about 5 seconds after it, while the delivery lingers for
more events. The 5 seconds is the default `WORKFLOW_ORCHESTRATOR_LINGER_MS`
and `WORKFLOW_ORCHESTRATOR_HOOK_LINGER_MS` in the workflow runtime bundled
with Eve 1.7.0 and 1.10.0. An idle session holds no lock after that. In the
measurements below, the lock was still held 5 seconds after a message and
was gone about two minutes after a turn.

When the service shuts down cleanly, the World releases the lock and the
next turn starts at once. When the process stops while it holds the lock
and can't release it, `@workflow/world-postgres` 5.1.0 and later keep the
lock until it has gone unrenewed for 300 seconds, so the next turn waits
about five to eight minutes. World 5.0.5, the floor pairing for Eve 0.91.0,
has no such window: Graphile Worker releases the lock after four hours.
Meanwhile Eve still accepts messages with HTTP 202 and runs them once the
lock is released. The measurements below used World 5.5.3.

An engine restart or a host reboot stops every container at once. The
official Postgres image stops on `SIGINT`, a fast shutdown that ends client
connections at once. The World's Graphile worker waits up to 5 seconds for
its running delivery before it releases the lock, so by then Postgres is
gone, the release fails, and the session waits for the 300-second window.
Started with `--stop-signal SIGTERM`, Postgres does a smart shutdown: it
waits for the agent to disconnect, so the release succeeds.
`--stop-timeout 60` gives it that time before Docker kills it.

Eden creates the service container with a 30-second stop timeout, and its
own update and destroy use it. Docker sends `SIGTERM`, then `SIGKILL` once
the timeout passes. Docker 28's daemon applies the same per-container
timeout when the engine shuts down. Eve gives its server 25 seconds to close
before it kills it, so a slow clean stop is not cut short at Docker's default
10 seconds. A service created by an earlier Eden keeps the default until
the next deploy replaces it.

Measured on Docker 28.0.4, with Postgres on the same engine and a message
sent as soon as the service was healthy again:

- After `docker stop` and `docker start`, the turn started after 0.3
  seconds.
- After `systemctl restart docker` with the session's lock held, three
  restarts with Postgres on `--stop-signal SIGTERM --stop-timeout 60` each
  started the turn after 0.2 seconds. In the same job, a restart with the
  image's default `SIGINT` started it after 400.3 seconds. Its log showed
  the failed release and Postgres ending the agent's connections.
- Two earlier engine restarts with the default Postgres stop started the turn
  after 305.5 seconds and after 0.4 seconds.

The World's README says a process killed mid-delivery continues "within
about 8 minutes". See
[Sessions wait minutes after a restart](./troubleshooting.md#sessions-wait-minutes-after-a-restart).

### Docker Linux sandbox build contract (internal)

The Docker Linux sandbox is in development and is not available in a released Eden yet.

The internal Docker build path checks Eve 1.7.0 and Postgres World 5.5.2
against their installed packages. It checks the sandbox provider's exact
production pin and frozen lockfile. Every independent local agent must
select the same literal provider and egress policy. An inheriting agent
shares its parent's template; it does not prepare another one.

The socket-free build proof stages that reviewed pair explicitly. It does
not use the newest Eve and World from the public-target compatibility fixture.

The provider records Eve's workspace and skill files during `eve build`.
It does not run a shell or need a broker or Docker socket to prepare them.
Eden matches the compiled selections and prepared artifacts to the
versioned descriptors under `.eve/sandbox-cache/eden-docker/templates/`.
It checks the file paths, byte counts and hashes before copying the cache
into the runtime image. Mixed providers, extra cache entries and links
are refused.

Sandbox commands can run without producing output. Spawn uses the HTTP
client and dispatcher from the same Undici package. It keeps a five-minute
response-header timeout and a twelve-minute total deadline. Once the
stream opens, silence does not end the request early. Other broker calls,
including file transfers, keep their two-minute deadline.

### Docker Linux sandbox egress

The Docker Linux sandbox is in development and is not available in a released Eden yet.

Workers use Docker's `none` network. When an HTTPS mode is active, a
relay inside each worker listens only on IPv4 loopback. It forwards to
one Unix socket in a read-only worker mount. The separate proxy owns
that socket and its outbound network. It resolves the CONNECT hostname,
checks both address families, then dials a checked IP on port 443. The
proxy can retry a timed-out DNS lookup once within the same ten-second
connection deadline. The relay has no direct connection path. See
[the egress security boundary](./security.md#docker-linux-sandbox-egress)
for what the three policies do and don't stop.

The proxy mounts a fresh local volume at `/run/eden-proxy`. Docker copies
the image directory into it with owner `1000:1000` and mode `0755`.
Do not disable copy-up or mount the new volume in workers first. The
proxy listens at `/run/eden-proxy/proxy.sock` with mode `0600`. Probe the
running proxy with
`node /opt/eden-egress/proxy.mjs --check /run/eden-proxy/proxy.sock`.
The probe allows one second for a bounded Unix round trip. It sends
`OPTIONS * HTTP/1.0` and expects the proxy's fixed `400 Bad Request`
response with the `BAD_CONNECT` code. It does not resolve a name, dial
upstream, or prove volume ownership. A socket file alone does not show
that a proxy is ready.

The packed CLI's `dist/sandbox-docker/` builds the broker and worker.
It carries the same `relay.mjs` and `sockets.mjs` as the proxy context
in `dist/docker-sandbox-egress/`. The worker runs `node relay.mjs`
with no arguments and waits for `ready\n` after the live Unix probe
and bind to `127.0.0.1:17801`. Both proxy environment names point to
`http://127.0.0.1:17801`. The worker does not run a relay or mount
the IPC volume in `none` mode.

The probe spends the proxy's shared connection budget. A relay startup
refusal is retried with increasing delays within a 65-second budget.
The broker waits for readiness before returning a started or resumed
HTTPS session or running its command. This wait does not block other
sessions or admin calls. A fence, drain, reconcile, or session end can
cancel it. The waiting worker still uses a worker slot.
If the relay stays unavailable,
the broker removes the exact worker and returns `BUSY`. It keeps the
workspace so the same session can retry without applying seeds again.

Readiness is checked once per worker, not before every network request.
If the proxy stops later, a command reports its tool's network error and
exit code, without a sandbox error code. The operator must check the
live proxy on the exact IPC volume and restore it before retrying.

On SIGTERM, the proxy closes its listener and connections and removes
its socket. SIGKILL leaves the socket behind. The proxy refuses to start
over that path and does not unlink it. Replace the IPC volume with a
fresh one and configure the broker with that volume's new birth before
reconciling and admitting workers. Reusing the old birth causes
`OWNERSHIP`; admission stays `FENCED` until reconciliation succeeds.
The deployment transaction must verify ownership and consumers before
retiring the old volume; proxy readiness does not do that.

### Docker Linux sandbox transaction (internal)

The Docker Linux sandbox is in development and is not available in a released Eden yet.

The broker tracks worker and workspace births in a target-bound ledger.
Its private admin socket can fence and drain workers without deleting
workspaces. Reconcile checks the pinned engine and its exact receipts.
If a create reply is lost, reconcile reads the exact name. It records a
matching object or its absence. A disputed create stays blocked for that
session. Reconcile does not resume an incomplete workspace.
Before promotion, the broker verifies that both canary births ended and that
their containers and volumes are absent.

Production has four worker slots. The broker reserves two additional slots
for the authorized canary sessions.

Worker file paths have a 255-byte limit per component. Replacing a regular
file keeps its ordinary permission bits. New files use mode `0600`. The
32 KiB command environment limit counts the decoded names and values.
The worker sets `HOME`, `PATH`, `LANG`, `TERM`, `TMPDIR`, and the
proxy environment itself.

The disk preflight checks at least 1 GiB of free space. It also checks for
16,384 free inodes on file systems that report an inode total. It does not
stop workers. The broker's separate pressure sweep may stop workers, but it
does not delete workspaces.

On SIGTERM the broker closes admission and lets its current ledger write
settle. It exits with status 1 if shutdown takes longer than 7.5 seconds.
A replacement starts fenced from validated committed receipts. It does not
apply or delete staged writes left behind by an interrupted broker.

## AWS transaction (internal)

The AWS target is in development and is not available in a released Eden yet.

Eden pins a local instance ID before it renders grants or checks the target's
AWS names. An attempt that sends nothing keeps that ID. Eden records each
request before sending it once. It records the AWS reply separately from
the result: an acknowledgement or an error code is not proof of the effect.
`CURRENT` points to the last proved serving release; it is not a claim that
the service is still up after an interrupted update.

Every journal file — the intent, each receipt and response, and the
terminal records — is written the same way: staged under a dotfile name in
the same directory, which the readers skip, synced, then published by one
exclusive hard link, and the directory is synced. A write interrupted
anywhere leaves either the complete file or nothing at its final path,
plus at most one dotfile; the mutation is sent only after its request
receipt is published this way. A receipt that is truncated, unparseable or
inconsistent with its own name is not proof, and it is not nothing either:
the command answers `EVE_AWS_RECEIPT_CORRUPT` and names the file. The
recovery path preserves the corrupt file outside the scanned names and
reruns the same command, which re-proves the newest mutation from AWS reads
and rewrites its receipt. The exact-resource checks in the troubleshooting
guide cover a corrupt file that is not the newest mutation's.

Before a new deploy or destroy can write to AWS, the provider checks the
interrupted attempt under the target lock. It uses the exact stack ID,
nonce, request events and native resource evidence. Eden closes a no-send
attempt locally. It closes a refused stack write as not landed only when
native reads also prove the new birth absent or the prior stack unchanged.
Query-protocol errors can carry the request ID only in XML, which the
pinned SDK does not copy into response metadata. Eden accepts a structured
error with matching HTTP status, service code and fault as a refusal without
requiring the request-ID header. It does not use raw error text as proof.
Earlier proved writes stay in the journal, including any quiesce or jobs
that finished at count zero. Before quiescing an existing service, deploy
rechecks the exact ACM certificate's status, validity, hostname match and
accepted public-server trust metadata. If that check fails, Eden leaves
the current pointer in place and does not
quiesce the service. A fresh deploy quiesces under a new nonce, verifies that
the tasks and network drained, then runs and activates the new candidate. It
never starts an old revision to recover. The drain check needs zero tasks,
no ECS deployment in progress and no interface in the task security group
that still has an attachment; a deployment that failed earlier does not
block it. Fargate keeps a stopped task's interface in that group for minutes
after the task stops: detached first, then with no attachment, then gone.
Eden waits for the attachment to go and counts what is left as Fargate's to
reclaim only while it is still ECS-managed, of type `interface`, in a
configured subnet, in the exact task and database security groups, and
described by an ECS attachment ARN. Destroy then deletes the stack while
CloudFormation retries the security group deletion until the interface is
gone. If it outlasts the delete observation deadline, destroy reports
`DEPLOY_INDETERMINATE` and the next run reconciles exact absence. A read
that fails on a transport error or throttling is retried twice, never once
the observation deadline has passed. A write is never retried, with one
exception: a stack update that gets no AWS answer. Eden then reads the
stack and its events in the same command. Any event carrying the request's
token, a child resource's included, means the update landed, and Eden
observes it as usual. A stack still settled on its previous committed
state, under the same nonce and desired count, with no event under the
token, allows exactly one resend under the same token, which
[UpdateStack](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_UpdateStack.html)
deduplicates. The full original guard (native refresh, stack policy,
images and certificate) runs again first and must find the state the
request recorded, or nothing is sent and the command ends
`DEPLOY_INDETERMINATE`, naming the guard's refusal and saying the first
write may still land. If the resend also gets no answer, or AWS refuses it,
the command ends `DEPLOY_INDETERMINATE` with one `AWS-WRITE-FAILED`
diagnostic per attempt, naming the action and the failure's kind from a
fixed list (for example `TimeoutError`) or the service code and HTTP status,
never the error text; a refused resend does not show whether the first
send lands. Any other failure after a write that got no AWS answer, before
reads prove its outcome (a credential failure on the resend, a refused
scope check, a failing read), also ends the command `DEPLOY_INDETERMINATE`:
the message says the write may still land and names the later failure's
code, and the first send's diagnostic is kept. The journal keeps the first
send's kind with the resend's answer, or the resend's acknowledgement.
Missing events and quiet
time are never proof that a write did not land: the next command reads
again and stays indeterminate until a read proves the outcome. A first
create is never resent: there is no stack to read. Activation
still needs a successful deployment, so a failed one is never promoted. Once
the activation's stack update returns, Eden gives the new task up to 300
seconds to be the sole healthy backend behind the load balancer and to pass
TLS health through it; a slower start fails as `EVE_HEALTH_FAILED`, whose
remediation names the task, target health and endpoint to inspect. A task
counts as serving only when ECS reports both its desired and last status
`RUNNING`; a task ECS means to stop is not promoted. Any failure after the
activation returns and before promotion, `EVE_HEALTH_FAILED`, a serving
fence exit, a changed env file or any other, first re-proves the exact
candidate, quiesces it to desired 0 and proves its task network drained.
Then Eden returns the original code with the diagnostic `AWS-QUIESCED`, so a
revision that was never promoted does not keep serving. The load balancer
and storage remain until the next deploy or destroy. If Eden cannot
re-prove the candidate, or its quiesce fails, it changes nothing more and
answers `DEPLOY_INDETERMINATE`: the message says the service may still serve
and bill, names the last state it proved (the activation at desired 1), and
the diagnostics name the original failure. Eden says the candidate was
quiesced only after the quiesce is proved. An activation whose outcome is
not proved answers the same way; an activation AWS refused keeps its
`AWS refused` answer, since the service stays at desired 0. A failure while recording the promotion
is quiesced only when this deploy wrote no promotion record and `CURRENT`
does not name the candidate; once the promotion may name it, Eden does not quiesce a
possibly current service and answers `DEPLOY_INDETERMINATE`. Live runs
measured 150 to 227 seconds from the image pull's end to the first admitted
request at 512 MiB and 1 GiB alike. The serving task runs on 0.25 vCPU with
1 GiB of memory; at 512 MiB a live run measured 82% and 85% of the limit
(Eve plus the Fargate EFS supervisor), at 1 GiB 35%. The connectivity and
migration jobs run on 0.25 vCPU with 512 MiB. If an outcome is unknown, Eden
keeps the journal and stops; preflight reports the
interruption instead of taking the lock. If a read finishes after the
observation deadline, Eden leaves that request pending for the next
command to reconcile. These deadlines bound how long Eden waits for proof,
not the command's total time: a read already in flight finishes within its
own request timeout.

Storage that a rolled-back first create retained stays listed until a read
shows it gone: deploy's result once it is promoted, destroy and its rerun
read every file system and log group again and list a member only when the
attempt's own
stack inventory recorded its physical id, or CloudFormation's stack-id tag
and Eden's identity tags on it name the attempt. A resource that merely
holds the name or carries the instance tag is reported as
`EVE_AWS_FOREIGN_OCCUPANT`, never listed as retained and never deleted.

These reads never gate the command's own proof. The rolled-back stack's
delete is already journaled, so the old stack is never re-read, and the
storage reads run before the command writes anything. A read of the
abandoned storage that fails — a region-scoped policy, a throttled
account, an attempt made under another account, region or role — degrades
the old inventory instead of blocking the promotion or the destroy of the
separately proved active stack: the members it could not read are listed
from the journal with an unverified reason and the warning
`EVE_AWS_RETAINED_INCOMPLETE`, never as absent. Restore the read access
and the next command lists them from fresh reads again.

A repeat destroy after the operator removed the retained storage re-proves
the settled tombstone as a survey rather than failing on what it was told
to remove: a retained file system or log group a fresh read proves absent
is dropped, and the answer lists the storage that still exists. A member
that was replaced under the same name, or one the reads cannot confirm,
still fails the proof: neither its absence nor its identity is proved.

Destroy's retained list covers one birth: the one it destroys (or, on a
rerun, the one it destroyed), plus every rolled-back first create a fresh
read still finds. Storage an earlier destroy listed for an earlier birth is
not listed again. The `EVE_AWS_DATA_RETAINED` warning names the covered
birth by its pinned instance ID.

Both lists also name the external Postgres database. Deploy's entry says it
ran the World schema setup there, in the migration job. Destroy's says Eden
does not delete the database.

The first CreateStack of a birth is preceded by a fresh `DescribeSubnets`
read: each configured subnet must be a /27 or larger with at least 8 free
IPv4 addresses, as AWS asks for a load balancer, or Eden answers
`EVE_AWS_NETWORK_INVALID`. The check runs on every path to that create,
including a target reconciled to empty and a refused create proved not
landed, before the deploy's intent is opened, so a refusal leaves nothing
that pins the refused subnets: choose other subnets and run preflight and
deploy again. The refusal sends no CreateStack. One write can come before
it: when the target held a rolled-back first create, reconciliation first
sends its owned recovery DeleteStack.

Eden sends each stack phase as an inline CloudFormation template and
refuses one over CloudFormation's 51,200-byte limit before any write. The
template carries the task entry once, in a mapping that the serving and
migration entry points reference. After an update, Eden resolves the
mapping from the live template and compares the result with each
registered task definition.

Native ownership reads use each service's tag shape. ECR returns its
`tags` list with `Key` and `Value` members. ECS uses `key` and `value`;
CloudWatch Logs uses a string map.
Eden treats ECS's `resourceManagementType: CUSTOMER` and circuit-breaker
threshold `{type: BOUNDED_PERCENT, value: 50}` as the defaults for its
ordinary rolling service. Other values still fail the configuration proof.

For a positive CloudFormation commit, Eden reads back to the exact root
in-progress event for the request. For a recorded refusal on an existing
stack, it checks for conflicting events back to the last proved stack
operation's terminal event. The refused request was sent after that event
was proved. Neither check scans older operations.

During deploy and recovery, Eden polls for the exact ECS job to stop with
an exit code. It refreshes the task lists if a task found only in the
stopped list reads as exactly missing. This does not replace proof for a
task returned by RunTask or listed for its request token. Eden does not
resend the job.

AWS preflight requires a direct Postgres URL with a DNS hostname, nonempty
credentials and `sslmode=verify-full`. It rejects raw non-ASCII characters,
a `%` not followed by two hex digits, `sslmode` or `sslrootcert` keys in any
case but lower case, and SSL negotiation or keepalive URL overrides. It also rejects the fence wrapper's Postgres,
Node.js, trust store and loader environment overrides. If a proved migration
or current serving task stops with a wrapper fence exit, Eden names the task
and exit.
It directs the operator to the wrapper's startup markers for exit 75 without
reading the task log.

A failed network read names the AWS action and asks the operator to retry.
It is not reported as evidence of invalid network configuration.

AWS preflight reads the network before any AWS write; deploy runs the same
checks before it quiesces anything. It reads the region's VPC Block Public
Access options and, when a block is on, its exclusions. It refuses with
`EVE_AWS_PUBLIC_ACCESS_BLOCKED` unless the block is off or a completed
`allow-bidirectional` exclusion covers the VPC or both subnets. It reads the
route table of each subnet, including a main table they share, and the
internet gateway's edge route table if one is associated. A route that could
send replies to public clients anywhere but the internet gateway, or that
redirects the subnets' inbound traffic to an appliance, is refused as
`EVE_AWS_NETWORK_INVALID`; [the troubleshooting guide](./troubleshooting.md#aws-routes-eden-accepts)
lists the rule. When the exact AWS names are proved free, so the deploy
would create the load balancer, each subnet must be a `/27` or larger with at
least 8 free IPv4 addresses, as AWS recommends for a load balancer to scale and
replace its nodes. An existing stack skips that check. A
structured ACM `ResourceNotFoundException` for the configured certificate
asks for a corrected `certificateArn`; other certificate read failures keep
the retry guidance.

After deploy saves the image archive and before its first AWS write, it
counts the journaled mutations the transaction could need: every image blob
as uncached at ECR's smallest 5 MiB upload part, plus the 7 stack, secret and
job mutations. Over the journal's 9,999, it stops with
`EVE_AWS_IMAGE_TOO_LARGE` before the old release is drained. `eden preflight`
does not save the archive and does not run this count.

AWS v1 accepts only classic public ACM server certificates issued by Amazon
on the Amazon Trust Services chain. This is an accepted v1 limit. Imported
certificates, including publicly trusted imports, private-CA certificates,
Amazon N2 certificates and unproved metadata are refused in preflight and
again before quiescing. Eden uses the existing DescribeCertificate read:
`Type` must be `AMAZON_ISSUED`; `CertificateAuthorityArn`,
`RootHierarchyType` and `CertificateUsage` must be absent. Extended key usage
must include `TLS_WEB_SERVER_AUTHENTICATION` with OID
`1.3.6.1.5.5.7.3.1`. N2 also uses
`AMAZON_ISSUED`, so type alone is not enough.
Eden adds no custom roots, trust settings or IAM grants for this check.
Explicit destroy does not require an accepted certificate.

For a settled release, Eden inspects the service's current tasks. An old
serving task can disappear from ECS after the service replaces it. This
does not waive proof of the exact predecessors in a pending quiesce.
A corroborated eligible quiesce refusal uses the unchanged committed
phase's current service tasks. Its recorded predecessor may have expired;
Eden still requires the refused-token event check before closing it.
A connectivity or migration job whose recorded result proved it stopped
with its exit code may also expire. A stopped task never runs again, so Eden
accepts its absence. A stack at desired 0 must still read drained. A stack
left at desired 1, as after a refused quiesce, is quiesced and drained from
fresh reads before deploy or destroy writes anything else. A job without a recorded result is
read again by its request token; if ECS has forgotten it, the command stays
`DEPLOY_INDETERMINATE`.
Before promotion the candidate's image digest identifies the local image.
After promotion the candidate and deployment both report the ECR manifest
digest.

Eden publishes the config and layers from `docker image save` of the exact
image ID. With Docker's classic image store, the image ID is the config
digest. With the containerd image store, it is an image index or manifest
digest, and the archive must contain that blob. An index must name exactly
one linux/amd64 image manifest, not counting attestations, and that
manifest must name the saved config. The journal and ECR reads then use the
config digest.

If Eden cannot prove ownership of a local image staging directory, it
names the path and leaves it in place. If staging and its cleanup both
fail, Eden reports the staging failure and includes a cleanup diagnostic.
If probe cleanup and image cleanup both fail, it keeps the probe recovery
instructions and adds the image cleanup diagnostic.
If boot failed first, its error and remediation stay primary. Probe and
image cleanup failures are appended in text and JSON. A cleanup-only failure
after successful boot remains the primary error.
After a proved destroy, a local lock cleanup failure keeps the terminal
`destroyed` or `absent` status, but reports `ok: false` and exits 1.

Destroy clears `CURRENT` only after it proves the exact deletion and
records what remains. The same environment and name can then be deployed
again with a newly pinned instance. The new instance has a distinct log
group, ECS cluster, service and task families. The former log group and
file system are retained, not adopted by the new stack. Destroy checks
the retained log group's identity, not its current log retention setting.

## Limits

- **Sandbox:** `just-bash`, a simulated shell. Files, `grep`/`sed`/`jq`/
  `sqlite3`, and `curl` work; `python`, `git`, `npm`, and other real programs
  do not. Eve prepares its sandbox during `eve build`. Eden's builder has no
  Docker daemon, so projects must
  [explicitly select `JustBashSandbox`](./deploy.md#sandbox-setup); its
  production default does not fall back. Other providers are unsupported.
  On older Eve releases, Eden hid `/dev/kvm` to avoid selecting
  microsandbox. Historical preparation of microsandbox inside a Cloudflare
  container added about 7 minutes per deploy in testing; Eve `0.83.0` removed
  that provider. The sandbox has unrestricted internet access.
- **Cloudflare scale:** one container instance per kept version (one per
  agent without affinity), up to 10 versions; `workers.dev` URL only. No
  horizontal scaling or custom domains yet.
- **Cloudflare plan:** Containers need the Workers Paid plan.

## AWS container fence (internal)

The AWS target is in development and is not available in a released Eden yet.

The AWS task entry point uses the same verified image as the other targets.
It runs the installed Eve CLI or World setup with the current Node
executable's absolute path. It does not use the image's shell shim or look
up a launcher on `PATH`.
Before it runs Eve or the Postgres World setup script, it takes a fixed
session lock in the target database and holds it for at least 15 seconds.
Use a direct Postgres connection. A transaction pooler can hand a task a
server session that still holds another task's lock.
Before taking the lock, the wrapper claims a fresh session with a random
nonce. It refuses a session that already has a nonce or the lock. It
checks the nonce and backend before every lock attempt.
The wrapper enables client TCP keepalive and sets and checks server-side
keepalive while claiming the session. The server settings target
about 15 seconds to notice a dead connection, so a disconnected holder does
not wait for the server's default timeout. They cannot bound a stopped server.
It checks the backend, nonce, and lock every two seconds in one query. A
failed check or a five-second query timeout kills the child process group.
Both task definitions enable the container init. The wrapper checks that it
reaps an orphaned process before starting Eve or setup. On normal stop it
keeps the lock until the kernel reports that the child process group is gone.
Each task container has a 30-second ECS stop timeout. Eve
gives its server 25 seconds to close, so a clean stop ends before ECS kills
the task.

Ordinary traffic through a transaction pooler can send a running holder's
heartbeat to a different Postgres session. The wrapper then stops the child
and exits 76 with `EDEN_AWS_FENCE_LOST`, even if Postgres is healthy. After you
switch to a direct endpoint, the old pooled session may still hold the lock.
If the lock outlasts the admission window, the replacement reports
`EDEN_AWS_FENCE_BUSY`. Wait for the pooler to close the session at the end of
its configured server lifetime, or arrange a safe pooler restart.

Give each target its own database and conversation storage. This is not a
hard distributed fence: if a task cannot run its wrapper long enough to
notice a lost lock, it may still be writing when another task starts.
Processes outside the wrapper do not participate in the lock.

Return to the [documentation index](./README.md).
