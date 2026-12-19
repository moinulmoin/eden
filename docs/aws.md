# Deploy to AWS

> **Not available yet.** The AWS target is in development. The released
> CLI refuses `--target aws` with `EVE_TARGET_INVALID`. This page describes
> the target as Eden's live checks run it. It applies once a release turns the
> target on.

The AWS target runs one Eve service on ECS Fargate behind an Application
Load Balancer, in your AWS account. Conversation files live on EFS, the
runtime environment in Secrets Manager, and workflows in your own Postgres
database. Eden creates everything in one CloudFormation stack.

## Before you start

You need:

- Eden on Node 24.22 or later on the 24 line, or 26.12 or later on the 26
  line, with the 14 AWS SDK packages it was tested with. Eden does not
  depend on them; install them next to a global Eden with npm or Bun
  ([AWS SDK](./install.md#aws-sdk-internal)). When one is missing, older
  than tested, or on another major version, the AWS target answers
  `EVE_AWS_SDK_MISSING` with the install command. A newer one still runs,
  with the warning `EVE_AWS_SDK_UNTESTED`. An SDK added with `pnpm add
  --global` cannot be loaded. An Eden installed in a project loads that
  project's SDK.
- Docker running on the machine that deploys. Eden builds the linux/amd64
  image there and uploads it to ECR itself.
- An Eve project that uses the compiled Postgres World,
  `@workflow/world-postgres`, paired with its Eve version.
- A Postgres database for this target alone. The URL must be direct, not a
  transaction pooler, use TLS with `sslmode=verify-full`, and be reachable
  over IPv4 from both subnets. The World needs `LISTEN` and `NOTIFY`.
- An AWS account and region with the [account setup](#one-time-account-setup)
  done, and an identity with the [deploy policy](#deploy-policy).
- A VPC with two public subnets in different availability zones. Each needs
  an active `0.0.0.0/0` route to the VPC's internet gateway. Routes to S3 or
  DynamoDB gateway endpoints are fine.
- A hostname you control DNS for. Use a subdomain, such as
  `agent.example.com`: Eden returns a CNAME record, and a CNAME cannot sit at
  a zone apex.
- A public ACM certificate that Amazon issued for that hostname, in the same
  account and region. Imported and private-CA certificates are refused.

Eden does not create or change the VPC, the subnets, the database, the
certificate or DNS.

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

- `profile` is optional. Without it, Eden uses the environment or role
  credentials and refuses `AWS_PROFILE`. Eden always refuses AWS endpoint
  and proxy overrides in the environment.
- `dbSecurityGroup` is optional: a security group with no inbound rules that
  your database already allows. Eden attaches it to the tasks.
- `cfnRoleArn` selects a CloudFormation service role. The deploy policy on
  this page does not cover it.

## Deploy, update and destroy

```sh
eden preflight --target aws --project . --aws-config aws.json --env-file .env.aws --env preview --name agent
eden deploy --target aws --project . --aws-config aws.json --env-file .env.aws --env preview --name agent
eden destroy --target aws --project . --aws-config aws.json --env preview --name agent
```

Run them in the project directory. `--project`, `--env` and `--name` are
required; Eden keeps the target's journal under the project, so destroy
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
the new one, so the agent is down during the update. Destroy needs the same
`--project`, `--env` and `--name`, and no env file.

## Permissions

Eden deploys with the AWS identity your config selects: the named `profile`,
or the environment or role credentials when no profile is set. That identity
needs two things:

- the one-time account setup below, done once per account by an administrator;
- the deploy policy in [`docs/aws-policy/`](./aws-policy/), attached to the
  identity.

### Get the policy files

A global install of Eden does not include `docs/aws-policy/`. Download the
four files for your Eden version from GitHub into an empty directory, and run
the commands in this section from that directory, with the AWS CLI signed in
as an account administrator:

```sh
base="https://raw.githubusercontent.com/moinulmoin/eden/v$(eden --version)/docs/aws-policy"
for name in eden-account-setup eden-deploy-1 eden-deploy-2 eden-deploy-3; do
  curl -fsSLO "$base/$name.json"
done
```

Versions without the AWS target have no such files, and `curl` stops with a
404. The commands below write the account-specific copies under `aws-*`
names next to them.

### One-time account setup

A fresh account has no service-linked roles for the services Eden uses.
CloudFormation does not create them for an identity without
`iam:CreateServiceLinkedRole`, and the deploy policy does not grant it. An
account administrator creates them once. They are free, managed by AWS, and
stay in the account.

```sh
aws iam create-service-linked-role --aws-service-name ecs.amazonaws.com
aws iam create-service-linked-role --aws-service-name elasticloadbalancing.amazonaws.com
aws iam create-service-linked-role --aws-service-name elasticfilesystem.amazonaws.com
aws iam create-service-linked-role --aws-service-name ecs.application-autoscaling.amazonaws.com
```

If your database is Amazon RDS, the account also needs the RDS role:

```sh
aws iam create-service-linked-role --aws-service-name rds.amazonaws.com
```

If a role already exists, AWS refuses the command, and nothing more is
needed for that role. The administrator can instead give a person only
[`eden-account-setup.json`](./aws-policy/eden-account-setup.json), which
allows creating these five roles and nothing else. Replace `AWS_ACCOUNT_ID`
in it first:

```sh
account=123456789012
sed -e "s/AWS_ACCOUNT_ID/$account/g" eden-account-setup.json > aws-eden-account-setup.json
aws iam create-policy --policy-name eden-account-setup \
  --policy-document file://aws-eden-account-setup.json
```

Eden's live checks created these five roles once, in a fresh account, before
the first deploy. The runs did not test which step needs which role.

### Deploy policy

The deploy policy is split into three managed policies, because one managed
policy holds at most 6,144 characters. Attach all three. Replace
`AWS_ACCOUNT_ID` and `AWS_REGION` first:

```sh
account=123456789012
region=us-east-1
for part in 1 2 3; do
  sed -e "s/AWS_ACCOUNT_ID/$account/g" -e "s/AWS_REGION/$region/g" \
    "eden-deploy-$part.json" > "aws-eden-deploy-$part.json"
  aws iam create-policy --policy-name "eden-deploy-$part" \
    --policy-document "file://aws-eden-deploy-$part.json"
done
```

Then attach `eden-deploy-1`, `eden-deploy-2` and `eden-deploy-3` to the role,
user or permission set that runs Eden. The ARNs use the `aws` partition.

What the policy allows, and how it is scoped:

- **What Eden sends itself.** The CloudFormation stack, the ECS reads and the
  one-shot jobs, the ECR image upload, the runtime secret's value, and the
  reads that check the network, certificate, roles, file system and load
  balancer. Each statement is limited to Eden's names: stacks, clusters,
  services, task definitions and repositories named `eden-*`, the roles
  `eden-*-execution` and `eden-*-task`, the secret `eden/aws/eden-*` and log
  groups under `/eden/aws/`. Reads that AWS cannot scope to a resource are
  limited to the selected region.
- **What CloudFormation sends for the stack.** Eden does not pass a
  CloudFormation service role, so CloudFormation creates, updates and deletes
  the stack's resources with your credentials. These statements require
  `aws:CalledVia` to be CloudFormation, so the identity cannot make those
  calls directly. Resources without an Eden name (security groups, the file
  system and access point, mount target interfaces) are limited by the
  `dev.eden.manager=eden` and `dev.eden.provider=aws` tags Eden puts on them.
  CloudFormation may create a security group or file system first and tag it
  after, so creation does not require the tags. Tagging requires Eden's tags
  in the request, and later changes and deletes require them on the resource.
- **CloudFormation's own checks.** Before it creates the stack's resources,
  CloudFormation reads the account summary from IAM, the VPC security group
  quota from Service Quotas and the VPC's network ACLs. A live run's
  CloudTrail on 2026-12-19 showed these three reads made with the deploy
  identity's credentials. The policy allows them only through CloudFormation,
  and the Service Quotas and network ACL reads only in the selected region.
- **Writes are limited to Eden's names and tags.** Stack creation must carry
  Eden's tags and no service role. Image upload, the secret value and stack
  updates require those tags on the existing resource. Names and tags are
  patterns any caller can choose; they do not prove a resource is Eden's.
  Some writes are not scoped to an Eden resource: mount-target network
  interfaces, task-definition deregistration, security group creation, adding
  security group rules, removing outbound rules, the file system policy and
  file system creation (which must be encrypted). The policy allows them only
  through CloudFormation, in the selected region. A stack template could use
  them to add an inbound rule to any security group in that region.
- **Retained data cannot be deleted.** The policy has no
  `elasticfilesystem:DeleteFileSystem` and no `logs:DeleteLogGroup`.
  CloudFormation keeps the file system and the log group on destroy, so it
  never needs them.

The CloudFormation permissions come from each resource type's registry schema
(the handler permissions for create, read, update and delete). Left out are
the ones only template properties that Eden never sets would use:

- `kms:*`: the file system and the secret use AWS-managed keys.
- `cognito-idp:DescribeUserPoolClient`: no listener uses Cognito.
- Log group deliveries, data protection, index, resource and bearer-token
  policies, KMS association and deletion protection; `firehose` and `s3`.
- File system replication, backup, lifecycle and protection settings.
- Repository lifecycle, scanning, tag-mutability and repository policies.
- Cluster settings, capacity providers and account settings.
- Role managed policies, permissions boundaries, trust-policy, description
  and session updates.
- Secret replication, random passwords and `UpdateSecret`.
- Target registration (ECS registers the task), listener-rule priority
  changes, capacity reservations and IPAM pools on the load balancer.
- Security group attribute and rule-description changes.
- `iam:CreateServiceLinkedRole`: the account setup above covers it.

A test in `packages/cli/test/eve-aws-artifacts.test.ts` fails when Eden can
send an action the policy does not allow, when the template gains a resource
type whose handler permissions are not listed, and when the policy allows an
action nothing needs. It checks action names and resource ARNs only. It does
not evaluate conditions, so it cannot show that AWS grants a request under
them.

### What the policy does not limit

The deploy identity can create a stack named `eden-*` whose template writes
any inline policy on the two task roles, and can then run a task with them. Treat it as an administrator of the account. The
role names do not limit what those roles can be given. The identity can also
read the runtime secret indirectly by deploying code that prints it.

The policy covers the default mode only. With `cfnRoleArn` set, Eden passes a
CloudFormation service role, and these policies refuse it.

### What was not checked on AWS

Every live run so far used an identity with `AdministratorAccess` and a region
lock. This policy has not run on AWS. Offline, each action, resource ARN and
condition key was checked against AWS's Service Authorization Reference, and
the handler permissions against the CloudFormation registry schemas
(downloaded 2026-12-19). Not checked:

- that CloudFormation's handlers carry `aws:CalledVia` for every call;
- that CloudFormation's tag calls carry Eden's tags, and that a security
  group, file system or access point is tagged before CloudFormation changes
  or deletes it, which the tag conditions need;
- that a handler calls nothing outside its schema's list, and that the
  left-out permissions above are never called for this template;
- that EFS creates and deletes the mount-target network interfaces with the
  caller's credentials.

An `AccessDenied` names the missing action. Report it with the command that
failed.

## What Eden creates

One CloudFormation stack named `eden-` and a digest, with:

- a private ECR repository with immutable tags;
- an ECS cluster, one service at one task, and three task definitions: the
  service, a database connectivity check and a database migration;
- two IAM roles: one for ECS to pull the image, write logs and read the
  secret, one for the task to mount its file system;
- one Secrets Manager secret holding the env file;
- an encrypted EFS file system, one access point and two mount targets, for
  the conversation files in
  `/workspace/.eve/sandbox-cache/just-bash/sessions`;
- a CloudWatch log group with seven-day retention;
- three security groups, an internet-facing load balancer, an HTTPS
  listener, one routing rule for the hostname and `/eve/v1/*`, and one target
  group.

The serving task is Fargate Linux x86_64, platform 1.4.0, 0.25 vCPU and
1 GiB, with a public IPv4 address for egress. The connectivity and
migration jobs run on 0.25 vCPU and 512 MiB. No NAT gateway is created.

## What destroy keeps

Destroy deletes the stack and lists what is left in `retained`, with the
warning `EVE_AWS_DATA_RETAINED`:

- **The EFS file system** holds the conversation files. AWS bills it by the
  GiB stored, about $0.30 per GiB-month in us-east-1. In Eden's last live
  run it held 67 KB after destroy.
- **The log group** keeps its seven-day retention, so its events expire.
  Stored log data is billed by the GB.
- Inactive task definitions and stopped task records. AWS does not bill
  them.
- Everything Eden never changed: the VPC, subnets, client security group,
  certificate, DNS record and database.

The list covers the birth the warning names and every rolled-back first
create a fresh read still finds. Storage an earlier destroy listed for an
earlier birth of the same environment and name is not listed again, so keep
that earlier output until you remove it.

Remove the file system and the log group when you no longer need them:

```sh
aws efs delete-file-system --file-system-id fs-0123456789abcdef0
aws logs delete-log-group --log-group-name /eden/aws/eden-0123456789abcdef01234567/11111111-2222-4333-8444-555555555555
```

Use the IDs destroy listed. A later deploy with the same `--env` and `--name`
creates a new file system and log group; it does not reuse these.

## How long it takes

Measured in Eden's live runs on 2026-12-19, in us-east-1, including the
local build and the image upload:

- A first deploy took about 18 minutes (1,090 and 1,109 seconds).
- An update took about 22 to 24 minutes (1,322 to 1,437 seconds). The agent
  was down for 14 to 16 minutes of it, from the stop request to the new
  task's steady state.
- Stopping the serving task took about 6 minutes. The load balancer drains
  connections for 300 seconds, then ECS sends `SIGTERM`. ECS waits up to 30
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
[troubleshooting guide](./troubleshooting.md#aws-codes-internal) has the
details.

| Code | Next step |
| --- | --- |
| `EVE_TARGET_INVALID` | The released CLI does not offer `--target aws` yet. |
| `EVE_AWS_SDK_MISSING` | Run the printed install command, then rerun the same command. |
| `EVE_AWS_SDK_UNTESTED` | A warning: an SDK package is newer than tested. The command runs; a newer SDK can lead to `EVE_AWS_DRIFT`. To use the tested versions, run the printed install command. |
| `EVE_AWS_CONFIG_INVALID` | Correct the named field in the AWS config and retry. |
| `EVE_AWS_ACCESS_FAILED` | Restore the selected AWS credentials and local Docker access, then rerun preflight. Unset any proxy variables Eden names. |
| `EVE_AWS_SCOPE_MISMATCH` | Select the recorded AWS account, region and role before retrying. |
| `EVE_AWS_CERTIFICATE_UNSUPPORTED` | Request a public Amazon-issued ACM certificate for the hostname in the same account and region, set `certificateArn`, and rerun preflight. |
| `EVE_AWS_NETWORK_INVALID` | Correct the VPC, public subnets, client security group or certificate, then rerun preflight. |
| `EVE_AWS_PUBLIC_ACCESS_BLOCKED` | VPC Block Public Access blocks internet ingress to the VPC or subnets. Eden never changes it. The account owner turns the region's block off or adds an `allow-bidirectional` exclusion for the VPC or both subnets; then rerun preflight. |
| `EVE_AWS_WORLD_REQUIRED` | Configure the compiled `@workflow/world-postgres` paired with Eve and rerun preflight. |
| `EVE_AWS_POSTGRES_UNAVAILABLE` | Supply a direct TLS Postgres URL reachable from both subnets, then deploy again. |
| `EVE_AWS_IMAGE_TOO_LARGE` | The image could need more AWS upload calls than one deploy can record. Deploy checks this before any AWS write; preflight does not. Remove large files from the project or its dependencies, then deploy again. |
| `EVE_AWS_OWNERSHIP_UNPROVEN` | Keep the AWS journal and follow the exact-resource checks in the troubleshooting guide before retrying. |
| `EVE_AWS_DRIFT` | Restore the recorded resource configuration or reconcile the listed IDs before retrying. |
| `EVE_AWS_UPDATE_ROLLED_BACK` | CloudFormation rolled the update back. Deploy again, or destroy. |
| `EVE_AWS_CREATE_ROLLED_BACK` | CloudFormation rolled the first create back and kept the file system and log group. Delete a retained resource only when it holds a name the next deploy needs. The log group does: delete it unless you want its logs; until then deploy answers `EVE_AWS_OWNERSHIP_UNPROVEN`. The file system holds the agent's sandbox data and has no name; do not delete it as a step to deploy again. Then deploy again. |
| `EVE_AWS_FENCE_FAILED`, `EVE_AWS_FENCE_REFUSED`, `EVE_AWS_FENCE_LOST` | The task could not hold its database lock. Keep the service down, check the named task and the direct Postgres endpoint, then deploy or destroy. |
| `EVE_AWS_DATABASE_SHARED` | Give this target its own database. |
| `EVE_HEALTH_FAILED` | The new task did not become the healthy backend in time. Eden stopped it (desired 0) before answering, so it is not serving; `CURRENT` keeps the previous release. Check the ECS task, target health and the HTTPS endpoint, then deploy again or destroy. |
| `DEPLOY_INDETERMINATE` | AWS did not prove the outcome. Keep the journal and run the same command again; it reconciles from reads. |
| `EVE_DEPLOY_BUSY` | Another command holds the target. Wait for it; never remove its lock while it runs. |
| `EVE_AWS_DNS_PENDING` (warning) | Add the returned DNS-only CNAME and check the hostname. |
| `EVE_AWS_DATA_RETAINED` (warning) | Review the listed file system, logs and external resources; remove them separately when no longer needed. |
| `EVE_AWS_FOREIGN_OCCUPANT` (warning) | A resource holds the target's name or tag without proof it is Eden's. Check its owner before deploying again. |
