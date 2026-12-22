# AWS permissions

This page holds the deploy policy, its gaps, and the evidence behind the
warning in [Deploy to AWS](./aws.md#who-can-deploy): the deploy identity is
equivalent to an administrator of the AWS account. Read
[Deploy to AWS](./aws.md) first; come here when you set the account up or
when you need to know exactly what the policy allows.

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

Eden deploys with the AWS identity your config selects: the named
`profile`, or the environment or workload-role credentials when no profile
is set. That identity needs two things, both on this page: the one-time
account setup, done once per account by an administrator, and the deploy
policy attached to it.

## Get the policy files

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

## One-time account setup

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

## Deploy policy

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

## What the policy does not limit

The deploy identity can create a stack named `eden-*` whose template writes
any inline policy on the two task roles, and can then run a task with them.
That makes it equivalent to an administrator of the account, as
[Who can deploy](#who-can-deploy) says. The role names, the `aws:CalledVia`
conditions and the pass-to-ECS condition on `iam:PassRole` do not limit what
those roles can be given. The policy needs no managed-policy attach for this.
The identity can also read the runtime secret indirectly by deploying code
that prints it. The security group writes are region-wide, as listed above.

## What a live run checked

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

A second run, on 2026-12-22 on commit `0904f1d`, validated the AWS target of
release 0.18.0 through the public CLI exactly as a user runs it; see
[AWS validation of 0.18.0](./eve-compatibility-history.md#aws-validation-of-0180-2026-12-22).

## What was not checked on AWS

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

Return to the [documentation index](./README.md).
