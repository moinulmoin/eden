# AWS live validation

The live runner and sweeper are opt-in. Neither runs in CI or from the public
Eden CLI. The live runner needs the built internal AWS provider from PR D.
Do not run against AWS until the destructive paths have had independent review
and the maintainer has approved the sandbox, budget alarm, and exact run.

## Offline checks

From the repository root with Node 24:

```sh
node --test validation/live-aws/offline.test.mjs
```

The separate AWS harness workflow runs only this command on PRs and pushes
to `main` that touch `validation/live-aws/`. It runs in parallel with the
normal gate and compatibility jobs. It needs no dependency install, AWS
credentials, Docker, or network requests from the tests. The simulator covers
what sweep refuses, the exact writes it makes, and the harness's teardown
after a simulated deploy. It preserves retentions when native absence can't
be proved. The real Eve fixture can also be typechecked and built offline
once its pinned npm packages are installed. Neither check proves live AWS
responses, IAM permissions, network wiring, task metadata, or a memory size.

## Approved sandbox only

Save a nonsecret JSON config outside the repo. The account and region are the
run's explicit allowlist, not auto-detected values. Replace every example ID:

```json
{
  "account": "123456789012",
  "region": "us-east-1",
  "profile": "eden-sandbox-deploy",
  "fixtureProfile": "eden-sandbox-fixture",
  "vpc": "vpc-0123456789abcdef0",
  "subnets": ["subnet-0123456789abcdef1", "subnet-0123456789abcdef2"],
  "hostname": "eve-sandbox.example.com",
  "certificateArn": "arn:aws:acm:us-east-1:123456789012:certificate/11111111-2222-4444-8888-555555555555"
}
```

- Use a dedicated commercial AWS sandbox and distinct non-root principals
  configured by profile name. The SDK verifies both principals with STS. Don't
  put AWS keys, an env file, a DB URL, or auth tokens in the config. Use the
  standard AWS profile files and service endpoints. Credentials need to remain
  valid through cleanup; the harness SDK pins each resolved credential set for
  its lifetime. An optional `cfnRoleArn` pins the provider's approved
  CloudFormation role in the same account; the fixture doesn't use it.
- Verify the VPC, two public subnets in different AZs, regional capacity and
  quotas before running. Use an issued ACM cert for the hostname in the selected
  region. Eden doesn't own the VPC, subnets, certificate, or DNS. Probes connect
  to the ALB DNS name with the configured hostname as TLS SNI and HTTP Host, so
  a routing CNAME isn't needed and the harness never writes DNS.
- The deploy profile needs only the approved provider grants in
  `docs/aws-policy/`. The harness's own IAM absence reads under it name roles
  inside those grants. The fixture profile needs exact stack, RDS, SG, and
  log-group provisioning/deletion; scoped native inventory and exact reads for
  the provider proof; `ecs:StopTask` for the one confirmed serving task; and
  the image pull's ECR reads on `eden-*` repositories. Two of them a deploy
  does not need: `ecr:GetAuthorizationToken` for the registry login and
  `ecr:GetDownloadUrlForLayer` for the layers. The third, `ecr:BatchGetImage`,
  the deploy policy also grants, because the provider reads the pushed image
  with it. Only the fixture profile
  reads the RDS-managed password. Neither profile needs a Cloudflare token.
- Use a local Docker context and Python 3 for image-layer scanning. Run from a
  clean provider build with no ambient Docker endpoint overrides. Use a private
  `TMPDIR` with enough space for two image generations and records. Run one
  harness/sweeper operator at a time.

After approval, build the repository, then use the explicit switch:

```sh
pnpm --dir validation/live-aws install --frozen-lockfile --ignore-scripts
pnpm run build
node validation/live-aws/run.mjs --live --config /private/path/sandbox.json
```

This spends money. It creates a private, encrypted, single-AZ PostgreSQL 16
`db.t4g.micro` with 20 GiB of storage. Only the fixture client SG can reach
port 5432. The RDS-managed password and a fresh application auth token go into
mode-0600 scratch files outside the build tree. The fixture uses `verify-full`
and the pinned regional root at `/workspace/rds-roots.crt`. The fixture DB
must survive Eden destroy; the harness then deletes its own stack without a
final snapshot or retained automated backups.

The runner checks scoped preflight refusals, real Eve 401/202 and the exact
persisted Postgres run over TLS, seven paced SSE frames spanning more than 30
seconds, and a replacement digest at the same origin with the same EFS
sentinel. It stops the exact serving ECS task and checks a healthy same-revision
replacement within a window read from the stack before the stop: the target
group's deregistration delay ECS waits out before SIGTERM, the definition's
stop timeout, the 300 s boot gate, the target group's health checks and a
margin (`restart.window`), never a constant. It scans CLI output, Docker argv and layers, provider records,
native definitions, and application logs for the fixture canaries. It rejects
`NODE_TLS_REJECT_UNAUTHORIZED` and `NODE_OPTIONS` in task environments,
secret names, task overrides, or the image config matched to the
deployed ECR digest. Eden removes the built image once the push is proved,
so the harness pulls the pushed image back from the repository by digest
under the fixture identity and through the validated engine endpoint. It
writes the registry entry by hand into a private Docker config inside
scratch that names no credential helper (it never runs `docker login`),
requires at least 8 GiB free there, inspects and scans the pulled image,
removes its reference again, and proves the engine as it found it on every
path. ECS environment files are refused because their values
aren't visible in those reads. It removes the runtime env files and canary
list before calling destroy twice, records every destroy result in
`destroyResults` (the rerun must answer `absent` with the same retained
ids, compared sorted, none missing and none added), checks native absence and retentions, and verifies both look-alikes
before removing them. IAM reads of the absence proof run under the deploy
identity: the fixture identity carries no IAM permissions and is not widened.
A native resource the absence proof still finds is named on the step and
listed in `cleanup.remaining`. Before anything is created,
`PREFLIGHT_READERS` exercises every absence reader a later step depends on
under the identity that will call it, with resources that cannot exist; each
must answer missing, never denied (`readers`), as must the readers the later
steps use on what will exist: the retained log group's tags and events, the
fixture database, the target group's health, the serving definition, the
fixture secret value and the registry login.

The trial runs at Eden's serving size, 0.25 vCPU with 1 GiB. It requires two
starts within 300 seconds after image pull, a concurrent Eve plus EFS
supervisor sampled peak of at most 80%, and no OOM or unplanned exits. Run 12
measured 82% and 85% at 512 MiB and 35% at 1 GiB, so the harness no longer
deploys 512 MiB. Sampling is every second from Eve's
fixture instrumentation, not before the wrapper starts Eve. Absent or
discontinuous samples don't prove headroom. The runner makes no general
capacity claim.

## Sweep and recover

Standalone sweep only needs `account`, `region`, and `profile`; if
`fixtureProfile` is present, it uses that profile. A dry run **does call AWS**,
but sends no delete requests:

```sh
node validation/live-aws/sweep.mjs --config /private/path/sandbox.json
node validation/live-aws/sweep.mjs --config /private/path/sandbox.json --apply
```

Apply is destructive. The live runner uses it at both start and end. The
sweeper considers paginated CloudFormation stacks and native EFS/log groups,
even when a parent stack is gone. It requires all three reserved tags:

| Tag | Required value |
| --- | --- |
| `dev.eden.harness.manager` | `eden-aws-live` |
| `dev.eden.harness.run` | A valid v4 run UUID |
| `dev.eden.harness.expires` | Canonical UTC timestamp at or before sweep start |

No prefix is a deletion selector. A parseable but non-canonical expiry is
not selected. Sweep re-reads exact IDs, creation identity, all tags, and
stack membership as applicable. Unreadable, incomplete, or
ambiguous responses are failures, not absence. Native attachments or live
stack ownership can block deletion. Before deleting a stack with an ECS
service, sweep must see that service and its deployments at zero desired,
running and pending tasks, with no registered ALB targets. It never scales a
service, deregisters a target, force-deletes a stack, or purges ECR. If an
expired provider stack isn't drained (`AWS_SWEEP_ECS_SERVICE_NOT_DRAINED`
or `AWS_SWEEP_ALB_TARGET_REGISTERED`) or ECR is nonempty, reconcile the exact
provider records via provider destroy before running the harness again.
Don't strip dependencies to make sweep pass.

[CloudWatch Logs deletes by name only](https://docs.aws.amazon.com/AmazonCloudWatchLogs/latest/APIReference/API_DeleteLogGroup.html).
The birth and tag re-read catches replacement before the check, but there is
no service-side birth precondition. A same-name replacement between that read
and deletion could lose its logs. Use this only in the dedicated sandbox
with one operator and no other automation or writers changing harness log
groups during sweep or cleanup.

Both programs return one JSON object and exit nonzero on refusal or unproved
cleanup. Sweep reports a specific `error.code`, message and remediation, and
names the AWS operation on SDK or pagination failures without exposing AWS
error text. If sweep stops at a selected resource, its `remaining.reason`
is the same code. Keep the exact IDs in `remaining`, including `potentiallyBillable`
stack members, and verify charges separately. If provider reconciliation is
unproved, the runner keeps the run's scratch directory and reports it as
`cleanup.recovery.directory`. The provider records stay in the project they
were written in (`cleanup.recovery.project`), because Eden's project id is a
hash of that path, and a copy elsewhere is a different target. The runner
removes everything else in scratch (the harness's own secret files go first, in teardown) and keeps only
`project`, the nonsecret `aws.json` and `recovery.json`. It keeps the
journal before it checks anything, and never deletes it while Eden has not
proved the target gone. It then checks the journal under `project/.eden`
and `aws.json` for every canary (`provider-receipts`), and on its own the
disposable build material: the `container`, `node_modules` and `.output`
trees and the project sources (`provider-build-scratch`). A canary in either
fails that cleanup and names it in `step-causes.log`; the journal stays, and
`--recover` still replays from it. If the summary itself carries a canary,
the runner prints only `AWS_LIVE_SECRETS`, plus `cleanup.recovery.directory`
when it kept one. `recovery.json` holds the exact destroy arguments
and the run's harness tags (`args`, `options`); the public `eden destroy`
cannot pass those tags, and Eden refuses to operate a harness stack without
them. Replay destroy from that directory with the internal provider built:

```sh
node validation/live-aws/run.mjs --live --recover /tmp/eden-live-aws-XXXXXX
```

It **calls AWS**. It prints Eden's one JSON destroy result and exits nonzero
unless it is `ok`. Run it again until destroy answers `destroyed` or
`absent`, then run sweep with `--apply`, then remove the directory. A
missing or unreadable `recovery.json` answers `AWS_LIVE_RECOVER`. Without a
recovery directory, the runner removes the secret files and build scratch on
exit.

One case `--recover` cannot converge is a pending first create whose stack
the run's own `provider-stack` cleanup already deleted: the journal then
holds the create request and no delete, so Eden can neither prove the create
landed nor read the deletion it never sent — the stack is gone, its rollback
inventory with it, and any member the rollback skipped is invisible to every
later read. Eden answers `EVE_AWS_OWNERSHIP_UNPROVEN` no matter how often
the replay runs. Reconcile that case by hand: under the deploy profile in
the approved account and region, read the exact ECR, ECS, IAM, log group,
secret, security group, load balancer and EFS names and tags the journal's
intent records (docs/troubleshooting.md's "Reconcile an interrupted AWS
operation" names them). Delete only what those reads prove to be this run's —
a `DELETE_SKIPPED` member still exists and bills — then run sweep with
`--apply` until it is empty. Only when sweep finds nothing does removing the
recovery directory lose no proof; a directory removed earlier strands both
the journal and the operator's only list of exact names. When an
`eden` invocation fails, the runner also keeps an evidence directory per
failure, listed in `evidence` (`command`, `path`) and printed to stderr:
Eden's parsed JSON result, its stdout and stderr, and the project folder
with the journal and receipts, without the container build tree. Every
runtime secret is replaced with `<redacted>` in those files, and the copy is
read back to prove it. The evidence is kept before the runner's own secret
check refuses the output, so a failed call that echoed a secret still leaves
a redacted explanation and its provider code, and the run still fails. Each
failed step and each failed cleanup keeps the redacted cause of its error in
the harness evidence folder's `step-causes.log` (`CLEANUP <name>` for a
cleanup). A provider stack Eden proved destroyed is never listed in
`cleanup.remaining`; what stays listed is what still exists, such as a
retained file system or log group. After an ambiguous deploy the runner
does not call destroy, and Eden's service can still run. Its task
interfaces carry the fixture's client security group, so CloudFormation
cannot delete the fixture stack while that service runs (run 12 answered
`DELETE_FAILED`). In that case cleanup first deletes this run's Eden stack
by its exact id, once its manager and run tags prove it. Every check that
the stack can be deleted (settled, known members, storage attachments,
unchanged identity) passes with its service still running, and the
repository's own run tag is read, before anything is deleted. The load
balancer may hold only the service's own tasks: each registered IP and port
must be the private address of one of the service's tasks at the port the
service registers; any other registration refuses with
`ALB_TARGET_FOREIGN`. CloudFormation does not empty a repository, so the
first DeleteStack ends `DELETE_FAILED` on it. Only when the repository is
the sole member left, the service and task definitions that pull its images
already deleted, are the images deleted by digest and the stack deleted
again. Any other `DELETE_FAILED` keeps the images and refuses with
`STACK_DELETE_FAILED`. Then the file system and log group the delete
retained go, the log group's events exported first. Its ECR and
CloudFormation writes use the deploy identity. The removed members are
listed in `providerStackRemoved`; the provider stays listed in
`cleanup.remaining` because Eden never proved it gone, and its INACTIVE task
definitions stay for the operator. Only then is the fixture stack deleted.
If more than one other stack carries the run's tags, the repository does not
carry them, the load balancer holds a foreign registration, the delete fails
on anything but the repository, or ECR does not confirm an image deleted,
the `provider-stack` cleanup fails with nothing deleted past that point, and
`step-causes.log` names the refusal (`RUN_STACK_AMBIGUOUS`,
`REPOSITORY_UNPROVEN`, `ALB_TARGET_FOREIGN`, `STACK_DELETE_FAILED` or
`IMAGE_DELETE_UNVERIFIED`); reconcile the exact stack and repository by hand.
The final
sweep reports current-run leftovers without deleting them, even when they
have expired. Use the records for manual reconciliation, not blind retries.
The runner reports when it cannot preserve safe receipts. An interrupted last
run can keep billing until manual action or a later sweep. No background
janitor runs, and the sandbox must reserve these tags exclusively for this
harness.

| Sweep code | What to check |
| --- | --- |
| `AWS_SWEEP_ARGS`, `AWS_SWEEP_CONFIG` | Pass `--config` with nonsecret JSON for the approved account, region, and profile. Add `--apply` only to delete. |
| `AWS_SWEEP_CREDENTIALS`, `AWS_SWEEP_CLIENT_OVERRIDE`, `AWS_SWEEP_REGION_OVERRIDE`, `AWS_SWEEP_REGION_MISMATCH`, `AWS_SWEEP_ACCOUNT_MISMATCH`, `AWS_SWEEP_PRINCIPAL_UNSUPPORTED` | Use the approved sandbox profile and remove endpoint, region, or certificate overrides. |
| `AWS_SWEEP_PAGE_ITEMS_MISSING`, `AWS_SWEEP_PAGE_CURSOR_INVALID`, `AWS_SWEEP_ACCESS_DENIED`, `AWS_SWEEP_THROTTLED`, `AWS_SWEEP_REQUEST_FAILED` | Check the named AWS operation before another dry run. Restore permissions or let throttling clear. Check the outcome before retrying a write. |
| `AWS_SWEEP_NOT_FOUND_UNPROVEN`, `AWS_SWEEP_DELETE_REQUEST_UNVERIFIED`, `AWS_SWEEP_STACK_DELETE_UNVERIFIED`, `AWS_SWEEP_NATIVE_DELETE_UNVERIFIED` | Check the exact identity and any deletion event. Don't assume a 404, a failed request, or a deadline proves absence. |
| `AWS_SWEEP_STACK_NOT_SETTLED`, `AWS_SWEEP_STACK_KIND_UNKNOWN`, `AWS_SWEEP_STACK_NESTED`, `AWS_SWEEP_STACK_TERMINATION_PROTECTED` | Wait for a changing stack. Leave unsupported, nested, and protected stacks to their owner. |
| `AWS_SWEEP_ECS_SERVICE_NOT_DRAINED`, `AWS_SWEEP_ALB_TARGET_REGISTERED` | Reconcile and drain the exact provider stack with destroy; sweep won't scale or deregister it. |
| `AWS_SWEEP_EFS_MOUNT_UNPROVEN`, `AWS_SWEEP_EFS_ACCESS_POINT_UNPROVEN`, `AWS_SWEEP_EFS_REPLICATION_PRESENT`, `AWS_SWEEP_LOG_SUBSCRIPTION_PRESENT`, `AWS_SWEEP_LOG_METRIC_FILTER_PRESENT` | Leave the native resource intact. Check the attachment, replica, or filter with its owner. |

Other sweep codes identify the unproved identity, membership, attachment or
deletion receipt. Follow their reported remediation, then dry-run before
applying again.

| Live runner code | What to check |
| --- | --- |
| `AWS_LIVE_CONFIG` | Fix the nonsecret config or invocation. Live requires `--live`. |
| `AWS_LIVE_SCOPE` | Use the approved sandbox profiles and remove endpoint, region or certificate overrides. |
| `AWS_LIVE_SETUP`, `AWS_LIVE_FIXTURE`, `AWS_LIVE_DOCKER` | Check private scratch space, the pinned root, fixture permissions and DB capacity, or the local Docker context. |
| `AWS_LIVE_START_SWEEP` | Read `startSweep.error` and run sweep without `--apply` to reconcile the exact remaining identities. |
| `AWS_LIVE_PREFLIGHT_READERS` | The named read was refused under the named identity. Give that identity the read or stop; the fixture role is not widened. |
| `AWS_LIVE_PREFLIGHT_SCOPE`, `AWS_LIVE_PREFLIGHT_DB`, `AWS_LIVE_PREFLIGHT_ABSENCE` | Compare the refusal and native census with the internal provider contract. |
| `AWS_LIVE_DEPLOY`, `AWS_LIVE_UPDATE` | Build the internal provider if `providerCode` is `INTERNAL_PROVIDER_NOT_BUILT`; otherwise reconcile the provider's stable result and exact resource IDs. |
| `AWS_LIVE_HEALTH`, `AWS_LIVE_SESSION`, `AWS_LIVE_PERSISTENCE`, `AWS_LIVE_SSE` | Check the exact ALB target, certificate, Eve admission, direct TLS Postgres path, or paced stream. |
| `AWS_LIVE_SENTINEL`, `AWS_LIVE_UPDATE_PERSISTENCE`, `AWS_LIVE_MEMORY`, `AWS_LIVE_RESTART` | Use the reported task IDs to check the EFS mount, samples, exit reasons, and same-revision replacement. |
| `AWS_LIVE_SECRETS` | Inspect the affected surface without printing runtime values. Don't share a raw artifact. |
| `AWS_LIVE_DESTROY`, `AWS_LIVE_DESTROY_REPEAT`, `AWS_LIVE_ABSENCE`, `AWS_LIVE_FOREIGN_SURVIVAL`, `AWS_LIVE_CLEANUP` | Preserve checked receipts. Reconcile exact native resources, required retentions, and look-alikes before retrying. |
| `AWS_LIVE_RECOVER` | Pass `--live --recover` with the `cleanup.recovery.directory` a run reported, with the internal provider built. Keep that directory until destroy answers `destroyed` or `absent`. |

The public CA material in [`fixture/rds-roots.crt`](fixture/rds-roots.crt)
contains the commercial-region, self-signed RSA2048 G1 roots from the
[pinned upstream bundle](https://github.com/metabase/metabase/blob/8cda1be2676ed314edb8464db86a8f9ab43574d8/resources/certificates/rds-combined-ca-bundle.pem).
The fixture checks SHA-256
`ededeb143900f5350699f1b1d92a5d5bc0848c5cd6a7f66e46616489ca4f7cfe`
before selecting exactly one region's root. It doesn't download certificates
at runtime.
