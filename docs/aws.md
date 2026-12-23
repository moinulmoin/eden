# Deploy to AWS

## What you get

One server in your AWS account: a Lightsail instance (2 GB memory, 60 GB
disk, $12 a month) running Eve, Postgres and Caddy in Docker. The database is
included — you do not create or pay for a separate one. HTTPS comes from
Caddy, either at a domain you point at the server or at a
`<ip>.sslip.io` address for trying out.

There is no load balancer, no subnets, no AWS certificate, no instance role
and no separate database. One command deploys, and the same command updates:

```sh
npx @moinulmoin/eden deploy --target aws --name my-agent --env-file ~/agent.env
```

What you need, nothing more: AWS credentials, Docker on the machine that
deploys, ssh (your operating system's, already there on macOS and Linux), and
the env file. There is no config file and nothing else to install.

## What to know before you deploy

- **It is one server. There is no failover.** If the server or its
  availability zone is down, the agent is down. OS security updates apply
  themselves, but that never updates the Eve, Postgres or Caddy images — only
  a new `eden deploy` does.
- **An update takes the agent offline for seconds.** Measured in the
  emulation of the exact update order (reports behind the design): HTTP down
  4.8–5.5 seconds, once 7.9. The live end-to-end run will replace these
  figures; treat them as the order of magnitude, not a promise.
- **Every deploy ships the whole image.** Without a registry no layer is
  reused: the compressed image measured 156.9 MB, about 135–142 seconds at
  10 Mb/s. The old version keeps serving throughout the upload; only the
  stop-and-swap is offline. An env-file-only change can skip the transfer
  when the image is unchanged.
- **Backups and restores are yours to run.** `eden backup` keeps the newest
  three verified pairs on the server; `eden restore` takes the agent offline
  while it restores. Lightsail's automatic daily snapshots are on; they die
  with the server, and they are not a backup you can restore a single file
  from. Manual snapshots survive the server and keep billing at $0.05 per
  GB-month — destroy lists them and never deletes them.
- **The machine that deploys holds nothing after the command ends.** The ssh
  credentials are Lightsail-issued key-and-certificate material valid 13
  minutes, deleted once the session stands. The server's firewall opens port
  22 for your current public IPv4 only, for the duration of a command, and
  closes it before the command ends. If a command is killed mid-way, port 22
  can stay open for the IPv4 it named until the next command — or you close
  it in the Lightsail console (instance → Networking).
- **Secrets are on the server, visible to whoever controls it.** The env
  file's values are written to root-only files the containers read. Anybody
  who can administer Docker on the server, and anybody who can make a disk
  snapshot in your AWS account, can read them. Do not use the AWS target for
  secrets the account's administrators must not see.

## AWS access: region, profile, account

Eden selects AWS exactly once per command and pins it:

- **Region:** `--region`, or `AWS_REGION` / `AWS_DEFAULT_REGION`, or the
  `region` key of the selected profile in the AWS config files — in that
  order. There is never a silent default: with none of them set the command
  refuses with `EVE_AWS_REGION_MISSING` before anything else.
- **Profile:** `--profile`, or no profile at all. Without `--profile` Eden
  uses the environment and workload credential chain and never the `[default]`
  profile implicitly — an ambient `AWS_PROFILE` in the environment is refused
  with `EVE_LS_ACCESS_FAILED` rather than honored, so nobody's default
  profile is ever picked up silently.
- **Account:** STS `GetCallerIdentity` proves which account the credentials
  belong to, once, and the account and region are pinned for the rest of the
  command. A target already recorded for another account or region is refused
  (`EVE_LS_SCOPE_MISMATCH`).

The credentials need the actions in
[the deploy policy](./aws-policy/lightsail.json) — STS plus Lightsail only.
Attach it to the identity you use, in the account the server belongs in. A
denied action is `EVE_LS_ACCESS_DENIED`, naming the exact action.

Because the project is copied into the image, no file the AWS SDK can read
for credentials may live inside the project: the shared credentials and
config files, any `web_identity_token_file` or `credential_process` file the
profile reaches, and the SDK's token caches. The refusal is
`EVE_AWS_CREDENTIALS_IN_PROJECT`.

## Preflight: proof without a single AWS write

```sh
npx @moinulmoin/eden preflight --target aws --name my-agent --env-file ~/agent.env
```

Preflight builds the exact image a deploy would ship, proves it boots in a
disposable container with a probe database, verifies the AWS credentials
against STS, and prints what a first deploy costs. It writes nothing to AWS —
no instance, no static IP, nothing. Run it until it passes before the first
deploy.

## Deploy

```sh
npx @moinulmoin/eden deploy --target aws --name my-agent --env-file ~/agent.env
```

The first deploy creates exactly one instance and one static IP, named
`eden-<name>-<env>` and `eden-<name>-<env>-ip`, and prints the price before
creating anything. Lightsail names are unique per account and region, so the
create is the shared claim: two folders cannot make two servers under one
name, and a name that already exists in the account — whoever made it — is
refused, never adopted (`EVE_LS_CANDIDATE_UNRESOLVED`). Eden changes nothing
it cannot prove it created: the proof is a random birth value recorded first
and carried in the server's tags, then the resource ARNs.

With `--domain agent.example.com`, the first run prints the server's address
and the one DNS record to add — an A record pointing at the static IP — and
exits in a waiting state that is not a failure. Nothing is installed before
the name points at the server, because the certificate cannot issue before
then. Add the record, then run the same command again; it resumes without
rebuilding anything. Without `--domain` the site is `<ip>.sslip.io`, for
trying out only.

The same command updates: a code or secrets change deploys again onto the
same server. The update transaction is server-side and resumable: a lost ssh
connection or a server reboot mid-update does not break it, and the next
deploy finishes from the server's own record.

## Backup and restore

```sh
npx @moinulmoin/eden backup --target aws --name my-agent
npx @moinulmoin/eden restore --target aws --name my-agent [--pair <pair>]
```

A backup is one verified pair on the server: the database dump (`pg_dump
-Fc`, owning all three schemas) plus the session files. Verification means
`pg_restore --list` and a full tar listing pass before the pair is marked
complete. The server keeps the newest three complete pairs; older ones are
pruned.

A restore recreates the whole database from the dump
(`pg_restore --exit-on-error`), then the session files. The agent is offline
during the restore. `--pair` names the pair; the default is the newest
complete one.

Lightsail's automatic daily snapshots complement the pairs, at their published
price. They die with the instance: they are a rollback of the whole server,
never a backup of the data alone.

## Destroy

```sh
npx @moinulmoin/eden destroy --target aws --name my-agent --delete-data
```

`--delete-data` is required: the server, everything on its disk — the
database, the session files, the backup pairs — and its automatic snapshots
are deleted permanently. The static IP is released. Destroy deletes by
verified identity only, never by name alone, and proves each recorded
resource gone before it answers. Manual snapshots, if any exist, are listed
with their size: they survive the server, keep billing at $0.05 per GB-month,
and are never deleted. A repeated destroy answers `absent`.

## The retired Fargate target

Before the small server, `--target aws` built a Fargate service behind a load
balancer with EFS, Secrets Manager and an external database, driven by an
`--aws-config` file. That target is retired: any use of `--aws-config`, and
any project that still carries its state in `.eden/eve-deploy/providers/aws`,
is refused before anything is built or created with `EVE_AWS_LEGACY_TARGET`.
Its resources may still be billing — missing local files do not prove
otherwise. To manage or destroy them, run the same command with the last
version that supports it:

```sh
npx @moinulmoin/eden@0.18.0 <the same arguments>
```

## What it costs

At list prices, in a region where the bundle costs $12:

- **Server:** $12 a month (2 GB memory, 2 vCPUs, 60 GB SSD, 3 TB transfer).
- **Automatic daily snapshots:** a few dollars a month at $0.05 per GB-month,
  growing with the disk's used size; the seven most recent are kept.
- **Manual snapshots** you or someone in the account creates: $0.05 per
  GB-month each, forever, until deleted. Destroy lists them.
- **Data transfer beyond the bundle's 3 TB:** AWS's published per-GB price.

Eden prints the server price before it creates anything.

## State

The project keeps a small record in `.eden/eve-deploy/providers/lightsail/`
and `.eden/eve-deploy/providers/server/`: the birth value, the ARNs, the
static IP, and the operation locks. Lose the `.eden` folder and Eden cannot
prove the server is its own — it names what exists under the fixed names,
says it bills, and changes nothing (`EVE_LS_CANDIDATE_UNRESOLVED`). The
record carries no secrets.

Return to the [documentation index](./README.md).
