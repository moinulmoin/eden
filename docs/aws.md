# Deploy to AWS

The AWS target runs one Eve service on ECS Fargate behind an Application
Load Balancer, in your AWS account. Conversation files live on EFS, the
runtime environment in Secrets Manager, and workflows in your own Postgres
database. Eden creates everything in one CloudFormation stack.

Know before you start: an update or a secrets change takes the agent
offline for minutes — measured 3.2 to 3.6 minutes of downtime in updates of
6.6 to 10.5 minutes, see [How long it takes](#how-long-it-takes) — and every
stream the agent serves ends, so clients reconnect. The always-on parts cost
about $39 a month at list prices before the database, see
[What it costs](#what-it-costs).

## Who can deploy

The deploy identity is equivalent to an administrator of the AWS account.
Through CloudFormation it can create the roles `eden-*-execution` and
`eden-*-task` with any inline policy, and it can run ECS tasks with those
roles. Such a task can do whatever its inline policy allows, such as delete
the retained file system and log group, or change resources Eden never
created. The deploy policy is not a security boundary.

Use the AWS target v1 only with trusted administrators, in an AWS account
dedicated to Eden. The deploy policy does limit these things:

- Eden's own calls go only to Eden's names (`eden-*`) in the selected
  account. Regional resources, and reads AWS cannot scope to a resource, are
  limited to the selected region. Stack creation must carry Eden's tags;
  stack changes, the image upload and the secret value need them on the
  resource.
- The writes CloudFormation makes for the stack are allowed only through
  CloudFormation (`aws:CalledVia`), so the identity cannot make them
  directly.
- IAM writes go only to the two role name patterns, as inline policies. The
  policy has no managed-policy attach, no permissions boundary change and no
  service-linked role creation.
- It has no direct delete of the retained file system or log group.
- It allows no CloudFormation service role.

[Deploy policy](#deploy-policy) has the details, and
[What the policy does not limit](#what-the-policy-does-not-limit) the gaps.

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
eden destroy --target aws --project . --aws-config aws.json --env preview --name my-agent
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
serves ends — clients reconnect when the new task is serving. Destroy needs
the same `--project`, `--env` and `--name`, and no env file.

Run one deploy at a time per target. The lock serializes commands in one
project folder, not across machines or checkouts; a deploy that detects a
newer one mid-flight stops without writing and answers `EVE_AWS_SUPERSEDED`,
but the small gap between its check and its write is not closable without it.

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

## Permissions

Eden deploys with the AWS identity your config selects: the named `profile`,
or the environment or workload-role credentials when no profile is set. That identity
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
- **CloudFormation's stabilization reads.** After it creates or changes a
  resource, each of CloudFormation's resource handlers reads the resource
  back with the deploy identity's credentials, and denies for these reads
  roll the deployment back. A live run's CloudTrail on 2026-12-21 showed the
  handlers reading roles, clusters, repositories, target groups and secrets
  this way. The policy allows these reads on Eden's names, or on `*` in the
  selected region where AWS scopes nothing narrower, with no `aws:CalledVia`
  condition because a read discloses nothing beyond the identity's own
  resources: `GetTemplate` and `GetStackPolicy` on the stack, the ECS, ECR,
  IAM, log-group and secret reads named by the `Read` statements, the load
  balancer's describe reads, and the file system's describe reads. A test
  fails when a resource kind the template renders loses one of these reads.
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
- **No direct delete of retained data.** The policy has no
  `elasticfilesystem:DeleteFileSystem` and no `logs:DeleteLogGroup`.
  CloudFormation keeps the file system and the log group on destroy, so it
  never needs them. This does not protect the data: a task that runs with a
  role the identity wrote can still delete them.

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

Tests in `packages/cli/test/eve-aws-artifacts.test.ts` fail when an action
Eden sends is missing from the policy, or when a resource kind the template
renders loses one of the stabilization reads CloudFormation's handlers make
for it. They check action names only: they
cannot show that AWS grants a request under the policy's resources and
conditions.

### What the policy does not limit

The deploy identity can create a stack named `eden-*` whose template writes
any inline policy on the two task roles, and can then run a task with them.
That makes it equivalent to an administrator of the account, as
[Who can deploy](#who-can-deploy) says. The role names, the `aws:CalledVia`
conditions and the pass-to-ECS condition on `iam:PassRole` do not limit what
those roles can be given. The policy needs no managed-policy attach for this.
The identity can also read the runtime secret indirectly by deploying code
that prints it. The security group writes are region-wide, as listed above.


### What a live run checked

One live run on 2026-12-19 and 2026-12-20, on Eden's test account in
us-east-1, ran Eden's internal provider entry through the live harness
(`validation/live-aws/run.mjs`), not the public `eden` CLI. Its identity had
only `eden-deploy-1` to `eden-deploy-3` (as of commit 08ab7a0) and a region
lock. It deployed, updated, restarted the task,
destroyed, and ran destroy again; every step passed. Its CloudTrail showed:

- CloudFormation's three checks were allowed through `aws:CalledVia`.
- The load balancer's calls to EC2 for CloudFormation were allowed under the
  same `aws:CalledVia` condition.
- The writes that need Eden's tags on the resource were allowed: stack
  updates and deletion, the image upload, the secret value, and the security
  group and file system changes.
- The KMS calls made through ACM, EFS and Secrets Manager used AWS-managed
  keys and needed no grant.

Two requests in the run were denied. Neither failed a step:

- ECS asked for `iam:CreateServiceLinkedRole` on `AWSServiceRoleForECS`
  while CloudFormation created the cluster. The policy leaves it out. The
  role already existed from the account setup, and ECS created the cluster.
- CloudFormation asked for `servicequotas:GetServiceQuota` while it created
  the test harness's own fixture stack. That was the harness's identity,
  not Eden's, and the fixture stack was created.

### What was not checked on AWS

The run used 124 distinct actions. 43 of the policy's 161 actions at commit
`08ab7a0` never
appeared as their own CloudTrail event, in that run or in an earlier run
with administrator access. A live run has not proved them:

- Authorization-only checks, which AWS makes as part of another request and
  does not log on their own: `iam:PassRole`, `cloudformation:TagResource`,
  and the tag-on-create checks such as `ec2:CreateTags` and
  `ecs:TagResource`.
- Calls on paths these runs did not take: changes to an existing load
  balancer, listener or target group (`elasticloadbalancing:Modify*` and
  `Set*`), `elasticfilesystem:ModifyMountTargetSecurityGroups`,
  `ecs:StopServiceDeployment`, and reads a handler makes only in other cases.

The 43: `cloudformation:SetStackPolicy`, `cloudformation:TagResource`,
`ec2:CreateNetworkInterface`, `ec2:CreateTags`, `ec2:DeleteNetworkInterface`,
`ec2:DeleteTags`, `ec2:DescribeAvailabilityZones`, `ec2:DescribeInstances`,
`ec2:DescribeIpamPools`, `ec2:DescribeNetworkInterfaceAttribute`,
`ec2:DescribeVpcAttribute`, `ec2:DescribeVpcBlockPublicAccessExclusions`,
`ec2:ModifyNetworkInterfaceAttribute`, `ecr:TagResource`,
`ecr:UntagResource`, `ecs:ListTagsForResource`, `ecs:StopServiceDeployment`,
`ecs:TagResource`, `ecs:UntagResource`,
`elasticfilesystem:ListTagsForResource`,
`elasticfilesystem:ModifyMountTargetSecurityGroups`,
`elasticfilesystem:TagResource`, `elasticfilesystem:UntagResource`,
`elasticloadbalancing:ModifyListener`,
`elasticloadbalancing:ModifyListenerAttributes`,
`elasticloadbalancing:ModifyRule`, `elasticloadbalancing:ModifyTargetGroup`,
`elasticloadbalancing:ModifyTargetGroupAttributes`,
`elasticloadbalancing:RemoveTags`, `elasticloadbalancing:SetIpAddressType`,
`elasticloadbalancing:SetSecurityGroups`, `elasticloadbalancing:SetSubnets`,
`iam:PassRole`, `iam:TagRole`, `iam:UntagRole`,
`logs:GetDataProtectionPolicy`, `logs:ListTagsLogGroup`, `logs:TagLogGroup`,
`logs:TagResource`, `logs:UntagResource`, `secretsmanager:GetSecretValue`,
`secretsmanager:TagResource` and `secretsmanager:UntagResource`.

If one of them is missing when AWS needs it, AWS denies the request: Eden's
own read is refused, Eden's own write stays `DEPLOY_INDETERMINATE` until
reads prove its outcome, and a call CloudFormation makes fails the stack
change, which Eden reports as rolled back or, for a delete, as not proved. Offline, each action, resource ARN and
condition key was checked against AWS's Service Authorization Reference,
and the handler permissions against the CloudFormation registry schemas
(downloaded 2026-12-19).

No live run covered these cases either. In each one Eden refuses or stays
`DEPLOY_INDETERMINATE`:

- **A job that fails to start.** Every migration job the live runs recorded
  started and exited 0. Eden counts a job only with the exact
  task's image digest and container exit code; a stopped task without them
  is refused or left indeterminate, never promoted.
- **ECS forgetting a stopped task.** No run saw ECS answer `MISSING` for a
  task it had listed. Eden accepts that answer only for a task the stopped
  inventory itself listed. A stack at desired 0 must still read drained; a
  stack left at desired 1 is quiesced and drained from fresh reads before
  any other write. Anywhere else it refuses.
- **How long a stopped task stays readable.** AWS documents at least one
  hour; no run measured it. Once a task can no longer be read, the command
  that needs it stays `DEPLOY_INDETERMINATE`. A job still pending when ECS
  forgets it stays indeterminate; Eden never infers that it succeeded. A
  migration the interruption left unproved runs again on the rerun, as a
  fresh task.
- **How long stack events stay readable.** Eden needs the events of its own
  request to report a rollback or an unproved one. Without them the answer
  stays indeterminate; it never decides from missing events that a request
  did not land.
- **AWS refusing Eden's own request.** None did in a live run. A structured
  CloudFormation refusal — validation or missing capabilities — answers
  before the request could land, yet still reports `DEPLOY_INDETERMINATE`;
  the rerun re-reads the live state either way. A permission denial is the
  definitive failure `EVE_AWS_ACCESS_DENIED` instead, naming the denied
  action.
- **How IAM, EC2 and the load balancer return a refusal.** These services
  use the AWS query protocol, which can omit the request ID header. Eden
  reads such a refusal as unknown until its reads prove no effect.
- **A second writer in the image repository.** Eden's ECR repository is for
  Eden alone — treat exclusive use as a hard prerequisite. Destroy relies on
  the repository's `EmptyOnDelete` behavior: CloudFormation deletes every
  image in it when the stack goes, images another writer pushed included.

A permission denial fails with `EVE_AWS_ACCESS_DENIED`, which names the
denied action. The documented deploy policy grants every action Eden calls;
report the denial with the command that failed.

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
both match. Set `id` or `name` and `created` from the destroy output:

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

The check and the delete are two requests. AWS deletes a log group by name
only, so a writer that deletes the log group and creates it again between
them loses the new one. Run this only while you are the only writer of
Eden's resources in the account, the same rule as for the
[image repository](#what-was-not-checked-on-aws).

A later deploy with the same `--env` and `--name` creates a new file system
and log group; it does not reuse these.

## How long it takes

Measured on 2026-12-21 in us-east-1, with the current template, in a live
validation session and a start-to-finish harness run of one small
application (warm image cache, both runs including the local build and the
image upload):

- An update after the health-check fix took 394 seconds end to end, and the
  agent was down for 190 seconds of it, from the running task's drain to the
  replacement serving again. The earlier 628-second update was measured
  before the health-check fix: the replacement answered first at 214
  seconds — a first answer, not downtime — and served stably at 350.
- A secrets change — the same sequence with a new secret version — took 893
  seconds end to end: 227 seconds to the new task's first answer and 652
  seconds until serving was stable. It was measured before the health-check
  fix, on slower start-ups.
- A first deploy's task answered 377 seconds after the load balancer
  appeared: most of that is the load balancer's DNS name propagating. The
  task itself listened within about 90 seconds of starting.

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
