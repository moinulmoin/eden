# Deploy to AWS

## What you get

One Eve service on ECS Fargate behind an Application Load Balancer, in your
AWS account. Conversation files live on EFS, the runtime environment in
Secrets Manager, and workflows in your own Postgres database. Eden creates
everything in one CloudFormation stack. The endpoint is your own hostname
over HTTPS, and the service never sleeps.

An update or a secrets change takes the agent offline for minutes — measured
about 3.5 minutes of downtime in updates of 6.3 to 6.8 minutes, see
[How long it takes](#how-long-it-takes) — and every stream the agent serves
ends, so clients reconnect. The always-on parts cost about $39 a month at
list prices before the database, see [What it costs](#what-it-costs).

## Who can deploy

The deploy identity is equivalent to an administrator of the AWS account.
Through CloudFormation it can create the two ECS roles with any inline policy
and run tasks with them, so it is not a security boundary. Use the AWS target
v1 only with trusted administrators, in an AWS account dedicated to Eden.
[AWS permissions](./aws-permissions.md) has the deploy policy, the one-time
account setup, what the policy does not limit, and the evidence behind this.

## Before you start

You need:

- Eden on Node 24.22 or later on the 24 line, or 26.12 or later on the 26
  line, with the 12 AWS SDK packages it was tested with. Eden does not
  depend on them; install them where Eden runs from
  ([AWS SDK](./install.md#aws-sdk)). An Eden installed in a project loads
  that project's SDK; a global Eden loads the global one, installed with npm
  or Bun. When one is missing, older than tested, or on another major
  version, the AWS target answers `EVE_AWS_SDK_MISSING` with the install
  line for where Eden runs from: the project's npm or pnpm, or the global
  npm. A newer one still runs, with the warning
  `EVE_AWS_SDK_UNTESTED`. An SDK added with `pnpm add --global` cannot be
  loaded.
- Docker running on the machine that deploys. Eden builds the linux/amd64
  image there and has that same daemon push it to ECR.
- An Eve project that uses the compiled Postgres World,
  `@workflow/world-postgres`, paired with its Eve version.
- A Postgres database for this target alone. The URL must be direct, not a
  transaction pooler, use TLS with `sslmode=verify-full`, and be reachable
  over IPv4 from both subnets. The World needs `LISTEN` and `NOTIFY`. Each
  deploy runs the World schema setup on it, which can create and change the
  World's tables. Back the database up before you deploy.
- An AWS account and region with the
  [one-time account setup](./aws-permissions.md#one-time-account-setup) done,
  and an identity with the
  [deploy policy](./aws-permissions.md#deploy-policy) attached.
- A VPC with two public subnets in different availability zones. Each needs
  an active `0.0.0.0/0` route to the VPC's internet gateway. Routes to S3 or
  DynamoDB gateway endpoints are fine.
- A hostname you control DNS for. Use a subdomain, such as
  `agent.example.com`: Eden returns a CNAME record, and a CNAME cannot sit at
  a zone apex.
- A classic public Amazon Trust Services server certificate that ACM issued
  for that hostname, in the same account and region. Amazon N2, imported and
  private-CA certificates are refused.

Eden does not create or change the VPC, the subnets, the certificate or
DNS. It does not create the database, and destroy does not delete it; deploy
runs the World schema setup on it.

## The AWS config

Eden reads the account details from a JSON file passed with `--aws-config`.
It holds no secrets.

```json
{
  "profile": "eden-deploy",
  "account": "123456789012",
  "region": "us-east-1",
  "vpc": "vpc-0abc1234",
  "subnets": ["subnet-0aaa1111", "subnet-0bbb2222"],
  "hostname": "agent.example.com",
  "certificateArn": "arn:aws:acm:us-east-1:123456789012:certificate/11111111-2222-4333-8444-555555555555"
}
```

- `profile` names the AWS profile Eden uses. Without it, Eden uses only
  credentials from the environment or a workload role (ECS, EC2 or web
  identity) and refuses `AWS_PROFILE`. It never picks the `[default]`
  profile of your AWS files on its own; to use that profile, set
  `"profile": "default"`. Eden always refuses AWS endpoint and proxy
  overrides in the environment.
- The AWS credential, config and web-identity files must be outside the
  project, which Eden copies into the image. With a `profile` Eden resolves
  the same chain the AWS SDK resolves: the shared credentials file, the
  config file, and every `web_identity_token_file` and `credential_process`
  file the profile reaches through `source_profile` entries, in either file.
  When the chain uses SSO or `login_session`, the SDK's token cache
  directory joins the set (`~/.aws/sso/cache`, or
  `AWS_LOGIN_CACHE_DIRECTORY` if set, otherwise `~/.aws/login/cache`):
  the directory itself must resolve outside the project and every file in
  it is protected. Preflight and deploy stop with
  `EVE_AWS_CREDENTIALS_IN_PROJECT` when one of
  them, `AWS_WEB_IDENTITY_TOKEN_FILE` or
  `AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE` resolves inside the project, and
  again at capture time when a project file is the same file as one of them —
  a hard link or a link through a symlinked path. A file in the set that is
  missing or unreadable stops the run with `EVE_AWS_CREDENTIALS_UNREADABLE`.
  Destroy still runs. Eden never copies a `.aws/credentials` or
  `.aws/config` file into the image, whatever the target.
- `dbSecurityGroup` is optional: a security group with no inbound rules that
  your database already allows. Eden attaches it to the tasks.

AWS v1 passes no CloudFormation service role: the config has no field for
one. A `cfnRoleArn` set in the JSON file is refused, whatever its value and
before any other field is checked, with `EVE_AWS_CONFIG_INVALID`. Only a
config that cannot be read, is over 16 KiB or is not one JSON object fails
first, with its own message. Remove the field; CloudFormation always uses
the selected credentials.

## Deploy, update and destroy

```sh
eden preflight --target aws --project . --aws-config aws.json --env-file ~/.config/my-agent/aws.env --env preview --name my-agent
eden deploy --target aws --project . --aws-config aws.json --env-file ~/.config/my-agent/aws.env --env preview --name my-agent
```

Run them in the project directory, with a global `eden` or with
`npx -- @moinulmoin/eden` in a project that has Eden installed. Keep the env
file outside the project. `--project`, `--env` and `--name` are
required; Eden keeps the target's state file under the project, so destroy
must name the same project.

The env file must set `WORKFLOW_POSTGRES_URL`. Eden stores the whole file as
one Secrets Manager secret, and the tasks read it from there. Preflight makes
no AWS change and no connection to your database.

A successful deploy prints the origin, `https://<hostname>`, and a CNAME
record for the hostname whose value is the load balancer's DNS name. Add
that record as DNS only (not proxied). Until the hostname resolves to the
load balancer, deploy answers with the warning `EVE_AWS_DNS_PENDING`. The
deployment still works through the load balancer.

Deploy again to update. An update stops the running release before it starts
the new one: the agent is offline for minutes during an update or a secrets
change (see [How long it takes](#how-long-it-takes)), and every stream it
serves ends — clients reconnect when the new task is serving. An Eve version
upgrade strands existing sessions: they return HTTP 409 `session_stranded`,
and users start new ones.

Run one deploy at a time per target. The lock serializes commands in one
project folder, not across machines or checkouts; a deploy that detects a
newer one mid-flight stops without writing and answers `EVE_AWS_SUPERSEDED`,
but the small gap between its check and its write is not closable without it.

### Destroy

Use the image repository only for Eden. Destroy deletes every image in it,
including images other writers pushed.

Destroy needs the same `--project`, `--env` and `--name` as the deploy, and
no env file. Run it from the project directory, like the two above:

```sh
eden destroy --target aws --project . --aws-config aws.json --env preview --name my-agent
```

### The target state file

Eden keeps one file per target at
`.eden/eve-deploy/providers/aws/targets/<env>-<name>/target.json`, written
atomically and validated on every command. It pins what live AWS reads cannot
prove on their own: the birth instance the resource names embed, the network,
certificate and hostname the deployment was created with, the database
fingerprint, the live stack's id, the retained storage with its creation
times, and the last proved serving deployment. There is no journal of
in-flight writes; the one exception is a first create whose answer never
arrived, which the file marks pending. The mark never expires: age is no
proof a create did not land. While it stands, destroy never certifies
absence — it refuses with `DEPLOY_INDETERMINATE` and names the two ways
out. Run deploy again: it finds or creates the stack and pins its ARN at
the first read, whatever phase the create is in, after which destroy works
on the pinned identity. Or check the stack yourself with the
`aws cloudformation describe-stacks` command the refusal prints, and when
the stack is genuinely not there, remove the target file the refusal
names. A command interrupted at any point —
network loss, a killed process, a write AWS never answered — is continued by
running the same command again, which re-reads the live AWS state and picks
up from what it finds. Keep the file. A file that does not parse or does not
validate stops every AWS command with `EVE_AWS_TARGET_STATE_INVALID` before
the target's own stack is read or anything written. A changed network, hostname, certificate or database
in the config is refused against the pins before any write; to change them,
destroy first. [Recover an interrupted AWS
operation](./troubleshooting.md#recover-an-interrupted-aws-operation) has the
recovery steps.

## What Eden creates

One CloudFormation stack named `eden-` and a digest, with:

- a private ECR repository with immutable tags;
- an ECS cluster, one service at one task, and two task definitions: the
  service and a database migration;
- two IAM roles: one for ECS to pull the image, write logs and read the
  secret, one for the task to mount its file system;
- one Secrets Manager secret holding the env file;
- an encrypted EFS file system, one access point and two mount targets, for
  the conversation files in
  `/workspace/.eve/sandbox-cache/just-bash/sessions`;
- a CloudWatch log group, created with seven-day retention;
- three security groups, an internet-facing load balancer, an HTTPS
  listener, one routing rule for the hostname and `/eve/v1/*`, and one target
  group.

The serving task is Fargate Linux x86_64, platform 1.4.0, 0.25 vCPU and
1 GiB, with a public IPv4 address for egress. The migration job runs on
0.25 vCPU and 512 MiB. No NAT gateway is created.

Use the image repository only for Eden. Destroy deletes every image in it,
including images other writers pushed: the template sets `EmptyOnDelete`, so
CloudFormation empties the repository when the stack goes.

## What destroy keeps

Destroy deletes the stack and lists what is left in `retained`, with the
warning `EVE_AWS_DATA_RETAINED`:

- **The EFS file system** holds the conversation files. AWS bills it by the
  GiB stored, about $0.30 per GiB-month in us-east-1. In Eden's live run 11
  on 2026-12-19 it held 67 KB after destroy. That is one measurement, not a
  typical size: it grows with the files your agent writes.
- **The log group** holds the task logs. Stored log data is billed by the
  GB. The template gives it seven-day retention when it creates it. Destroy
  does not check the current setting, so if someone changed or removed it,
  the events can stay longer and keep billing. Read it with the name destroy
  listed; `None` means the events never expire:

  ```sh
  aws logs describe-log-groups --log-group-name-prefix /eden/aws/eden-0123456789abcdef01234567/11111111-2222-4333-8444-555555555555 --query 'logGroups[].[logGroupName,retentionInDays]' --output text
  ```

- Inactive task definitions and stopped task records. AWS does not bill
  them.
- The database. Eden does not provision or delete it; each deploy ran the
  World schema setup on it.
- Everything Eden never changed: the VPC, subnets, client security group,
  certificate and DNS record.

Destroy lists the file system and the log group with `createdAt`, the
creation time AWS reported for them, in UTC. When the log group's name
resolves to a group whose creation time is not the one destroy recorded, a
same-name replacement, the entry still names it but says Eden cannot verify
it is the one Eden created, and prints no `createdAt`.

The list covers every member the target state still records, across births:
each destroy merges its own inventory into the entries the state carried,
and an entry leaves the state when a read shows the member gone. Storage you
never delete stays listed on every later destroy. It stays, and the file
system keeps billing, until you delete it.

### Delete retained storage

Run these commands with an identity that may call `tag:GetResources` and
delete the resources, such as an administrator; the deploy policy grants
neither. They need the AWS CLI v2 and Node.js. Name the profile and region
on every command, and check the account first. Set them to the account and
region in your AWS config:

```sh
profile=eden-admin
region=us-east-1
account=123456789012
test "$(aws sts get-caller-identity --profile "$profile" --region "$region" --query Account --output text)" = "$account" && echo "account ok"
```

Stop if it does not print `account ok`. To list every file system and log
group in the region that carries Eden's tags:

```sh
aws resourcegroupstaggingapi get-resources --profile "$profile" --region "$region" --tag-filters Key=dev.eden.manager,Values=eden Key=dev.eden.provider,Values=aws --resource-type-filters elasticfilesystem:file-system logs:log-group --query 'ResourceTagMappingList[].ResourceARN' --output text
```

Tags do not prove ownership: anyone can set them. A name does not either:
a log group deleted and created again keeps its name. Delete only a file
system or log group that a destroy listed in `retained`, and only when a
fresh read shows the same ID and the same `createdAt`. Keep that destroy
output until you are done. A resource deleted recently can still be listed
for a while.

Each command below checks the account, reads the resource again, compares
its creation time with the `createdAt` destroy printed, and deletes only if
both match. The check and the delete are two requests. AWS deletes a log
group by name only, so a writer that deletes the log group and creates it
again between them loses the new one. Run these only while you are the only
writer of Eden's resources in the account, the same rule as for the
[image repository](./aws-permissions.md#what-was-not-checked-on-aws). Set
`id` or `name` and `created` from the destroy output:

```sh
id=fs-0123456789abcdef0
created=2026-12-19T10:00:00.000Z
test "$(aws sts get-caller-identity --profile "$profile" --region "$region" --query Account --output text)" = "$account" &&
  seen=$(aws efs describe-file-systems --profile "$profile" --region "$region" --file-system-id "$id" --query 'FileSystems[0].CreationTime' --output text) &&
  test "$(node -e 'console.log(new Date(process.argv[1]).toISOString())' "$seen")" = "$created" &&
  aws efs delete-file-system --profile "$profile" --region "$region" --file-system-id "$id"
```

```sh
name=/eden/aws/eden-0123456789abcdef01234567/11111111-2222-4333-8444-555555555555
created=2026-12-19T10:00:00.000Z
test "$(aws sts get-caller-identity --profile "$profile" --region "$region" --query Account --output text)" = "$account" &&
  seen=$(aws logs describe-log-groups --profile "$profile" --region "$region" --log-group-name-prefix "$name" --query "logGroups[?logGroupName=='$name'].creationTime" --output text) &&
  test "$(node -e 'console.log(new Date(Number(process.argv[1])).toISOString())' "$seen")" = "$created" &&
  aws logs delete-log-group --profile "$profile" --region "$region" --log-group-name "$name"
```

Stop if a command deletes nothing. Then the account, the ID or the creation
time did not match, or AWS could not be read; that resource is not proved
to be the one destroy listed. If destroy printed no `createdAt` for it,
identity cannot be proved this way; do not delete it.

A later deploy with the same `--env` and `--name` creates a new file system
and log group; it does not reuse these.

## How long it takes

Measured on 2026-12-22 in us-east-1, in one start-to-finish harness run of
one small application through the public CLI. Each deploy duration includes
the local build and the image upload:

- A first deploy took 567 seconds end to end.
- An update took 406 seconds end to end, and the agent was down for 203
  seconds of it, from the running task's drain to the replacement serving
  again.
- A secrets change — the same sequence with a new secret version — took 379
  seconds end to end, with the agent down for 208 seconds of it.
- A destroy took 277 seconds; run again right after, it answered `absent`
  in 3 seconds.
- A first deploy's task answered 408 seconds after the load balancer
  appeared: 259 seconds while the load balancer's DNS name still did not
  resolve, then 149 seconds of 503 and 502 answers until the registered
  target passed health. Every task in the run became healthy 20 seconds
  after its registration.

An update or a secrets change takes the agent offline for minutes; every
stream it serves ends when the running task stops, and clients reconnect
when the new task is serving.

Measured in Eden's live runs on 2026-12-19, in us-east-1, including the
local build and the image upload. Those runs still ran a separate
connectivity job, drained for 300 seconds and used slower target-group
health checks than the current template:

- A first deploy took about 18 minutes (1,090 and 1,109 seconds).
- An update took about 22 to 24 minutes (1,322 to 1,437 seconds). The agent
  was down for 14 to 16 minutes of it, from the stop request to the new
  task's steady state.
- Stopping the serving task took about 6 minutes. Those runs drained
  connections for 300 seconds, then ECS sent `SIGTERM`. The target group now
  drains for 15 seconds. ECS waits up to 30
  seconds; Eve closes its server within 25, and the wrapper keeps the
  database lock until Eve has exited. Each stop the live runs recorded ended
  with exit code 0.
- A new task became ready 150 to 227 seconds after its image was pulled.
  Eden waits up to 300 seconds for it.

Eden waits up to 15 minutes for each stack operation and up to 300 seconds
for the new task to serve. These limits bound how long Eden waits for proof,
not the command's total time: a read already in flight finishes within its
own request timeout.

## What it costs

AWS list prices in us-east-1 for 730 hours, at the default size:

| Item | Monthly |
| --- | --- |
| Fargate task, 0.25 vCPU and 1 GiB | about $10.63 |
| Task public IPv4 address | $3.65 |
| Load balancer | about $16.43, plus $0.008 per LCU-hour |
| Load balancer's two public IPv4 addresses | about $7.30 |
| Secrets Manager secret | about $0.40 |
| EFS and ECR, 1 GiB each | about $0.30 and $0.10 |
| **Total** | **about $38.81** |

The database, log data, data transfer, DNS and backups are extra. These are
estimates from the price lists, not a measured bill.

## AWS failure codes

Each failure prints a code and the next step. The
[troubleshooting guide](./troubleshooting.md#aws-codes) has the
details.

| Code | Next step |
| --- | --- |
| `EVE_AWS_SDK_MISSING` | Run the printed install command, then rerun the same command. When Eden runs from the project's `node_modules`, it prints the project's `npm install --save-dev --save-exact` or `pnpm add -D --save-exact` line, and says to set any package the project declares in `dependencies`, `optionalDependencies` or `peerDependencies` in that section; otherwise the global line. |
| `EVE_AWS_SDK_UNTESTED` | A warning: an SDK package is newer than tested. The command runs; a newer SDK can lead to `EVE_AWS_OWNERSHIP_UNPROVEN`. To use the tested versions, run the printed install line. |
| `EVE_AWS_CONFIG_INVALID` | Correct the named field in the AWS config and retry. For `cfnRoleArn`, remove the field: a CloudFormation service role is not supported. |
| `EVE_AWS_ACCESS_FAILED` | Restore the selected AWS credentials and local Docker access, then rerun preflight. Unset any proxy variables Eden names. A permission denial is `EVE_AWS_ACCESS_DENIED`, not this failure. |
| `EVE_AWS_ACCESS_DENIED` | AWS denied the exact action the message names. Grant it to the selected identity as the documented deploy policy allows, then run the same command again. |
| `EVE_AWS_TARGET_STATE_INVALID` | The target state file is not one Eden wrote. Restore it, or remove it only when the live stack is gone. |
| `EVE_AWS_SCOPE_MISMATCH` | Select the account and region the target state file records before retrying. |
| `EVE_AWS_CERTIFICATE_UNSUPPORTED` | Request a public Amazon-issued ACM certificate for the hostname in the same account and region, set `certificateArn`, and rerun preflight. |
| `EVE_AWS_NETWORK_INVALID` | Correct the VPC, public subnets, client security group or certificate, then rerun preflight. |
| `EVE_AWS_PUBLIC_ACCESS_BLOCKED` | VPC Block Public Access blocks internet ingress to the VPC or subnets. Eden never changes it. The account owner turns the region's block off or adds an `allow-bidirectional` exclusion for the VPC or both subnets; then rerun preflight. |
| `EVE_AWS_WORLD_REQUIRED` | Configure the compiled `@workflow/world-postgres` paired with Eve and rerun preflight. |
| `EVE_AWS_POSTGRES_UNAVAILABLE` | Supply a direct TLS Postgres URL reachable from both subnets, then deploy again. |
| `EVE_AWS_OWNERSHIP_UNPROVEN` | Keep the AWS target state and follow the exact-resource checks in the troubleshooting guide before retrying. |
| `EVE_AWS_UPDATE_ROLLED_BACK` | CloudFormation rolled the update back. Deploy again, or destroy. |
| `EVE_AWS_CREATE_ROLLED_BACK` | CloudFormation rolled the first create back and kept the file system and log group. Delete a retained resource only when it holds a name the next deploy needs. The log group does: unless you want its logs, run destroy to list it with its `createdAt`, then delete it as [Delete retained storage](#delete-retained-storage) shows; until then deploy answers `EVE_AWS_CREATE_ROLLED_BACK` for the occupied name. The file system holds the agent's sandbox data and has no name; do not delete it as a step to deploy again. Then deploy again. |
| `EVE_AWS_FENCE_FAILED`, `EVE_AWS_FENCE_REFUSED`, `EVE_AWS_FENCE_LOST` | The task could not hold its database lock. For a serving task, Eden quiesced the candidate to desired 0 before answering (diagnostic `AWS-QUIESCED`). Keep the service down, check the named task and the direct Postgres endpoint, then deploy or destroy. |
| `EVE_HEALTH_FAILED` | The new task did not become the healthy backend in time, or ECS no longer meant to keep it running. Eden stopped it (desired 0) before answering, so it is not serving; the target state file keeps naming the previous serving deployment, when there was one. The load balancer and storage remain and can still cost money. Check the ECS task, target health and the HTTPS endpoint, then deploy again or destroy. |
| `DEPLOY_INDETERMINATE` | AWS did not prove the outcome. Keep the target state and run the same command again; the rerun re-reads the live state and continues. When the message says the service may still serve and bill, a deploy stopped after its activation was sent and Eden could not prove the new task stopped: the activation's outcome was not proved, the quiesce failed, or the drain never settled. Run deploy, or destroy, with the same config and selectors soon; either stops the exact candidate first. |
| `EVE_DEPLOY_BUSY` | Another command holds the target. Wait for it; never remove its lock while it runs. |
| `EVE_AWS_DNS_PENDING` (warning) | Add the returned DNS-only CNAME and check the hostname. |
| `EVE_AWS_DATA_RETAINED` (warning) | Review the listed file system, logs and external resources; remove them separately when no longer needed. |

Return to the [documentation index](./README.md).
