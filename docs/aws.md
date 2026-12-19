# Deploy to AWS

> **Not available yet.** The AWS target is in development. The released
> CLI refuses `--target aws` with `EVE_TARGET_INVALID`. This page describes
> the target as Eden's live checks run it. It applies once a release turns the
> target on.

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
