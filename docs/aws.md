# Deploy to AWS

`--target aws` runs your Eve agent on one small server in your AWS account.
This guide is everything the target needs: what you get, what it costs, the
first deploy, a domain, updates, backup and restore, removal, and what can
go wrong. Commands run from your Eve project's root.

## What you get

One Lightsail instance in your AWS account. It runs three containers: Eve,
Postgres 16 and Caddy. Caddy answers HTTPS with a publicly trusted
certificate it issues and renews itself. Eve and Postgres have no public
port.

The database is included. You do not create one and you do not pay for one.
There is no load balancer, no subnets, no AWS certificate, no instance role,
no config file and nothing extra to install: the AWS SDK is part of the Eden
package.

The server never sleeps.

## What it costs

- **$12 a month** for the server. That is the Lightsail `small_3_0` bundle:
  2 GB memory, 2 vCPUs, 60 GB SSD, 3 TB transfer.
- **Automatic daily snapshots**: $0.05 per GB-month of stored snapshot data,
  about $0.50 a month for 10 GB. Lightsail keeps the newest seven, and later
  snapshots are charged only for the data that changed
  ([AWS's billing FAQ](https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-frequently-asked-questions-faq-billing-and-account-management.html)).
- **Manual snapshots**: if anyone in the account creates one, it bills at
  $0.05 per GB-month until someone deletes it. Eden never deletes them.
- **Transfer beyond 3 TB a month**: AWS's published per-GB price.

Eden prints the price before the first create, every time:

```text
This creates a Lightsail server (2 GB memory, 60 GB disk) for $12/month in
your AWS account, plus automatic daily snapshots at $0.05 per GB-month of
stored snapshot data (about $0.50/month for 10 GB; the newest seven are
kept, and later ones are charged only for changed data). The static IP is
free while attached and is released on destroy.
```

There is no Eden fee and nothing billed by anyone but AWS.

## What you need

1. **macOS or Linux, Node `^24.22.0 || ^26.12.0`, Docker** on the machine
   that deploys, and the system ssh client. ssh is already there on macOS
   and Linux.
2. **An Eve project** set up for the Postgres World. The project needs
   `@workflow/world-postgres` at the version paired with its Eve version,
   selected in the project — see
   [Postgres World setup](./deploy.md#durable-state-postgres-world). The
   project also needs everything the other targets need: one npm or
   exact-pinned pnpm lockfile, `just-bash` selected in the sandbox module,
   and a real Eve authenticator. `eve init`'s placeholder auth rejects every
   caller; preflight and deploy warn about it with `EVE_AUTH_SCAFFOLD`. Make those edits
   before the first deploy.
3. **An env file** outside the project, holding the model key, the agent's
   auth token and whatever the agent reads. It must not define
   `WORKFLOW_POSTGRES_URL`: the database is included and Eden refuses a file
   that points elsewhere (`EVE_SERVER_EXTERNAL_DATABASE`).
4. **AWS credentials** for the account the server belongs in: access keys in
   the environment, or a named profile passed with `--profile`. An ambient
   `AWS_PROFILE` in the environment is refused, never honored silently. The
   identity needs the deploy policy in
   [aws-policy/lightsail.json](./aws-policy/lightsail.json), attached by an
   administrator of the account. Before attaching it, replace
   `AWS_ACCOUNT_ID` in the file with the account's 12-digit id and
   `AWS_REGION` with the region you deploy to. The policy scopes the server
   and address mutations to instance and static-IP ARNs where AWS allows
   it, and binds the actions AWS cannot scope — `GetInstance`, `GetStaticIp`
   and `EnableAddOn` — to that one region with an `aws:RequestedRegion`
   condition, so the substitution must be the region you actually deploy to.
5. **A region.** Pass `--region`, set `AWS_REGION` or `AWS_DEFAULT_REGION`,
   or set `region` in the AWS config file for the selected profile. There is
   never a silent default; with none of them the command refuses with
   `EVE_AWS_REGION_MISSING` before anything else.

### Know before the first deploy

- **It is one server. There is no failover.** If the server or its
  availability zone is down, the agent is down. The database lives and dies
  with the server. OS security updates apply themselves and the containers
  restart on boot, but neither ever updates the Eve, Postgres or Caddy
  images. A new `eden deploy` updates the Eve image only. Postgres
  (`postgres:16`) and Caddy (`caddy:2`) stay at the images pulled by the
  first deploy, and Eden has no command that refreshes them.
- **Every deploy ships the whole image.** There is no registry, so every
  deploy uploads the compressed image again, changed or not. The old version
  keeps serving throughout the upload; the agent is offline only for the few
  seconds of the swap. See [Measured figures](#measured-figures) for the numbers and
  where they were measured.
- **A new server starts with port 22 open to every address.** That is AWS's
  default firewall. Eden closes it as soon as the server is running, within
  the first deploy. A deploy killed in that window leaves port 22 open to
  every address until the next command: run the deploy again at once, or
  close the port in the Lightsail console.
- **The deploying machine's port 22 opens during every command.** The
  server's firewall opens ssh for your current public IPv4 only, for the
  duration of the command, and the closure is read back before the command
  ends. Port 22's rule also carries the `lightsail-connect` source — AWS's
  own ssh infrastructure, never a cidr — right after the server is first
  created and during every command's connection cycle. Lightsail collects
  the host keys over port 22 itself, so without that source no session
  could ever verify the server. If the laptop dies or loses its network
  mid-command,
  port 22 can stay open for that IPv4 until the next command — or close it
  in the Lightsail console at once (instance → Networking: ports 80 and 443
  open to the world, everything else closed).
- **Secrets sit on the server.** The env file's values travel over the
  verified ssh session into root-only files the containers read. Whoever can
  administer Docker on the server can read them. Whoever can make or read a
  disk snapshot in the account can read them. Do not deploy secrets the
  account's administrators must not see.
- **Eden touches nothing it cannot prove it created.** The proof is a random
  birth value recorded before the first write and carried in the server's
  tags, then the resource ARNs. A record of it lives in the project's
  `.eden` folder. Lose that folder and Eden changes nothing: it names what
  exists under the target's fixed names, says it may still bill, and points
  at the folder, another `--name`, or the Lightsail console. Keep `.eden`
  out of git and never delete it; updates, backup, restore and destroy all
  need it.
- **You can move or rename the project folder, or take it to a new
  machine.** Move its whole `.eden` folder with it, leave no `.eden` at the
  old path, and keep the same `--name` and `--env`. Without `--name`, a
  project whose `package.json` has no name takes it from the folder, so pass
  the old name.
- **Never update, back up or restore from a copy. Eden does not always
  refuse one.** It checks one thing: whether the folder the server was last
  deployed from still has its `.eden` on this machine. While it does, a copy
  is refused with `EVE_SERVER_OCCUPIED`. A copy passes on another machine,
  and after you move the project and have not deployed from its new folder.
  A `deploy` from a copy replaces the running agent, and a `restore` replaces
  its database. Give a copy its own `--name`. **`destroy` is never refused:**
  from a copy that includes `.eden`, with the same `--name` and `--env`, it
  deletes the original's server.

## Preflight

```sh
eden preflight --target aws --name my-agent --env-file ~/agent.env --region us-east-1
```

Preflight builds the image with the same build process a deploy uses and
proves it boots in a disposable container with a probe database. It verifies
the AWS credentials against STS and reads what exists in the account for
this target: a foreign resource occupying the fixed names is reported,
never adopted. It prints the price of a first deploy. It writes nothing to
AWS: no instance, no static IP, nothing. Run it until it passes before the
first deploy.

## First deploy

```sh
eden deploy --target aws --name my-agent --env-file ~/agent.env --region us-east-1
```

Eden checks every input — the env file, the project, the build, the domain,
the AWS selection — and builds the image before anything paid exists. Then
it prints the price, creates one instance and one static IP, installs
Docker, the three containers and your agent, and verifies HTTPS health.
Without `--domain` the site is `https://<ip>.sslip.io`, for trying out only.
Let's Encrypt limits how many certificates all `sslip.io` users get together,
so a new server can be without one for a while. The command then fails with
`EVE_SERVER_PUBLIC_UNVERIFIED` and Caddy's reason. The deploy is done, and
Caddy keeps asking for the certificate by itself: open the address again in
some minutes. For a name that does not share that limit, use `--domain` on
your next deploy.
Certificate issuance for it was measured at about 14 seconds; see
[Measured figures](#measured-figures).

The first run takes minutes: the image uploads whole. Later runs reuse the
server and skip the create.

Resource names are fixed per target: `eden-<name>-<env>` for the instance
and `eden-<name>-<env>-ip` for the static IP. Lightsail names are unique per
account and region, so the create is the claim: two folders cannot make two
servers under one name, and a foreign resource occupying a name is refused,
never adopted.

## A domain

With `--domain`, pass it on the command that creates the server; the target
remembers it, and every later deploy keeps serving the same address — an
update without `--domain` never moves the agent to the sslip.io address.
Pass `--domain` with another name only when the address should change.

```sh
eden deploy --target aws --name my-agent --env-file ~/agent.env --region us-east-1 --domain agent.example.com
```

The first run builds everything and creates the server, then ends in the
waiting state: exit 0, not a failure. It prints the server's static IP and
the one DNS record to add:

```text
eden deploy: the server is ready at <static-ip>.
Add one DNS record, then run the same command again: agent.example.com A <static-ip>
```

Add the A record at your DNS provider, then run the same command again. It
resumes; the server is not recreated. Nothing is installed before the name
points at the server, because the certificate cannot issue before then. A
wait for DNS never rebuilds the server and never costs extra. While it
waits, ssh is open only to Lightsail itself — never to any address — so the
service can witness the host keys the resumed command pins; the closure is
read back once that command connects, and only then is port 22 closed.

## Update

Ship a change by running the same deploy again, with the same selectors.
The address stays what the target already serves — `--domain` is needed
only to change it:

```sh
eden deploy --target aws --name my-agent --env-file ~/agent.env --region us-east-1
```

The image streams to the server while the old version keeps serving.
Then one server-side transaction stops Eve, writes a verified backup pair,
migrates, starts the new version, proves health and promotes it. The agent
is offline for seconds during the swap. An interrupted update is never
half-finished: a lost ssh connection does not stop a step, and the next
deploy finishes from the server's own record. Always rerun the same command;
never repair steps on the server by hand.

Before an Eve version upgrade, know this: sessions on the Postgres World do
not survive it. After the upgrade, messages to old sessions return HTTP 409
`session_stranded` and users start new sessions. Tell the users before you
upgrade Eve. On AWS only deploy warns, with
[`EVE_VERSION_CHANGE_ENDS_SESSIONS`](./troubleshooting.md#eve_version_change_ends_sessions-warning)
before it changes the server, and only when it can read the running version.
See
[the troubleshooting entry](./troubleshooting.md#old-sessions-return-session_stranded-after-an-eve-upgrade).

## Later, in a new terminal

The agent stays at your domain, or `https://<ip>.sslip.io` (the static IP is
in the Lightsail console). Check `curl -sS https://<address>/eve/v1/health`,
then send the [test message](./docker.md#deploy) with your AWS env file's
token. To change a key, edit the env file and deploy again. For logs, add an
SSH rule for Lightsail browser SSH under the instance's Networking tab (port 22
is closed between commands), connect, run `sudo docker logs --tail 30 eden-eve`
and remove the rule. These console steps were not run for this guide.

## Backup and restore

```sh
eden backup --target aws --name my-agent --region us-east-1
```

A backup writes one verified pair on the server: the database dump plus the
session files, and it takes the agent offline for seconds while the pair is
written. Verification means `pg_restore --list` and a full tar listing pass
before the pair is marked complete. The server keeps the newest three
complete pairs; writing a new pair can prune the oldest one. Every update and
secrets change also writes a pair, so after three of them a backup you made by
hand is gone.

Lightsail's automatic daily snapshots complement the pairs. They die with
the instance. They are a rollback of the whole server, never a backup of the
data alone.

**A restore takes the agent offline while it runs, and everything written
after the pair was taken is gone.** Restore recreates the whole database
from the dump and replaces the session files. Keep the pair paths `eden
backup` prints: they are the only listing.

**Restore brings back the old code and data, not the old settings:** the
agent starts with the env values of your latest deploy, even a failed one. If
the old code needs a variable you since removed, add it and deploy first, then
pass `--pair`: that deploy writes a new pair and can prune the oldest.

```sh
eden restore --target aws --name my-agent --region us-east-1
```

The default pair is the newest one whose version served healthily. An
update writes its pair before the migration, while the old version still
serves healthily, so that pair can be the default even when the update
itself failed — it is the rollback point. `--pair` takes the full path
exactly as `eden backup` prints it, for an older one. The `pairs` list is
complete in the `--json` output; copy one entry into a shell variable, then
restore:

```sh
PAIR=/srv/eden/backups/20261223T040000-1798219200123   # one entry of the pairs list in the backup's --json output
eden restore --target aws --name my-agent --region us-east-1 --pair "$PAIR"
```

### If the server itself is lost

If the instance is deleted or its disk dies, the database and every backup
pair die with it. The copies that survive are manual snapshots in the
account, including manual copies of automatic snapshots. A server created from a snapshot boots with ssh open to the world
and new host keys: close port 22 or restrict it in the Lightsail console
(instance → Networking) before doing anything else, and do not trust the
old server's identity. There is no automatic repair.

## Remove

**This deletes the server, everything on its disk — the database, the
session files, the backup pairs — and its automatic snapshots, permanently.
There is no undo.**

```sh
eden destroy --target aws --name my-agent --region us-east-1 --delete-data
```

`--delete-data` is required; without it the command refuses. Destroy deletes
by verified identity, never by name alone, releases the static IP, and
proves each recorded resource gone before it answers. A repeated destroy
answers `absent`. Manual snapshots, if any exist, are listed with their
size: they survive the server, keep billing at $0.05 per GB-month, and are
never deleted — delete them in the Lightsail console when they are no longer
needed.

## What can go wrong

- **A failure after the price is printed.** Every input is checked and the
  image is built before anything paid exists, so most failures cost nothing.
  After creation has begun, a failed command says what may still bill —
  the instance, the static IP — and prints the exact `eden destroy` command
  that removes it. Run that command; do not delete resources in the console
  by hand while `.eden` still records them.
- **The `.eden` folder is gone.** Eden changes nothing. It names what exists
  under the target's fixed names and says it may still bill. Recover the
  folder if you can. Otherwise inspect the named resources in the Lightsail
  console and remove by hand only what you do not need. The database is on
  the server either way.
- **Something already uses the name.** Lightsail names are unique per
  account and region. A resource at the target's fixed name that Eden cannot
  prove it created is refused with `EVE_LS_CANDIDATE_UNRESOLVED` — never
  adopted, never deleted, and it may be billing. Choose another `--name`, or
  inspect it in the console first.
- **A command dies mid-way.** Rerun the same command. A terminal close or
  Ctrl-C mid-create leaves the operation lock behind; since its process is
  gone, the next command reclaims it on its own — only a lock whose command
  is still running, here or on another machine sharing the folder, refuses
  with `EVE_DEPLOY_BUSY`. The server keeps its own operation record; every
  interrupted update, backup or restore is finished forward from it. One
  caveat: after a crash, port 22 can stay open for your IPv4 until the next
  command repairs it — or close it in the console.
- **AWS denies an action.** The error names the exact Lightsail action
  (`EVE_LS_ACCESS_DENIED`). Compare it with
  [aws-policy/lightsail.json](./aws-policy/lightsail.json): the identity is
  missing that permission, or the policy's region and account placeholders
  were not substituted.

Every failure code and its fix is in
[AWS codes](./troubleshooting.md#aws-codes).

## Limits

- One server, no failover. The database lives and dies with it.
- One target per server. `--env preview` and `--env production` are separate
  targets and need separate servers.
- No external database. `WORKFLOW_POSTGRES_URL` in the env file is refused.
- No registry and no layer reuse: every deploy uploads the whole image.
- Every update and restore takes the agent offline for seconds.
- Sessions on the Postgres World do not survive an Eve upgrade.
- The sandbox limits are the same as on Cloudflare: `just-bash` is a
  simulated shell; `git` and `npm` do not run in it.
  [Python and JavaScript](./deploy.md#python-and-javascript) are off unless you
  turn them on.

## Measured figures

The numbers below are everything the docs quote. None is a promise: the
end-to-end figures are ranges over the validation runs of the full agent
on real Lightsail, the smaller Lightsail figures come from a live test of
the cloud operations, and the interrupted-run and memory figures from an
emulation of the exact server-side order on a machine of the server's
size. Deploy and update times depend on the uplink, because every deploy
ships the whole image; upload time is not measured separately.

| Figure | Value | Where measured |
| --- | --- | --- |
| First deploy, end to end | 235–434 s | Live runs on Lightsail |
| Update, end to end | 154–380 s | Live runs on Lightsail |
| Agent offline during an update | 5.7–9.1 s | Live runs on Lightsail; the outage is the stop-and-swap only |
| Agent offline during a backup | 2.3–4.6 s, two measurements | Live runs on Lightsail; two measurements, an observation and not a promise |
| Agent offline during a restore | 4.6–5.7 s | Live runs on Lightsail |
| Reboot to HTTPS back | 23–26 s | Live runs on Lightsail; both containers return on their restart policies |
| Destroy, end to end | 16–18 s | Live runs on Lightsail |
| Compressed image size | 156.9 MB | Emulation of the update order on a 2 GB machine (design experiment 1) |
| Same update with the image already uploaded | about 13 s end to end | Same emulation |
| Interrupted update recovered by the next deploy | 2.0–8.6 s once the image was on the server | Same emulation, 14 interrupted runs including a reboot mid-migration; no conversation lost |
| Memory headroom | peak 477 MB of 2 GB anonymous in the emulation, plus 382 MB measured on the real host; no out-of-memory kill in either | Emulation over 73 minutes; live test of an empty server |
| Server ready for ssh | about 50 s after the create call | Live Lightsail test |
| Certificate issuance for `<ip>.sslip.io` | about 14 s after Caddy starts | Live Lightsail test; the certificate persists across restarts and reboots |
| Instance rebuilt from a manual snapshot | 14 s to running, static IP moved in 5.8 s | Live Lightsail test |

## The retired Fargate target

Before the small server, `--target aws` built a Fargate service behind a
load balancer with EFS, Secrets Manager and an external database, driven by
an `--aws-config` file, in Eden 0.18.0 and older. That target is retired.
This version refuses `--aws-config`, and any project that still carries its
state in `.eden/eve-deploy/providers/aws`, before anything is built or
created, with `EVE_AWS_LEGACY_TARGET`. The refusal is deliberate: its
resources may still be billing, and missing local files do not prove
otherwise.

Only Eden **0.18.0** can still manage that deployment. Its syntax differs
from today's in three ways: every option except `--json` is required, it has
no `--region`, `--profile` or `--delete-data`, and it has no backup or
restore at all. Run it with the original project's `.eden` folder in place,
and replace all four placeholders with the values the original deploy used:

```sh
npx @moinulmoin/eden@0.18.0 destroy --target aws --aws-config <aws-config> --project <project> --env <env> --name <name>
```

Its `deploy` and `preflight` take the same required options plus
`--env-file`. The refusal prints this command with the placeholders and lists
the folders in `.eden/eve-deploy/providers/aws/targets`, which 0.18.0 named
`<env>-<name>`. Eden does not pick a deployment for you.

Eden 0.18.0's destroy keeps the EFS file system and the log group and lists
them in `retained`: they still hold the conversations and still bill. Its
AWS target also needs the 12 AWS SDK packages installed where 0.18.0 runs
and the account setup its own docs describe — read them at the 0.18.0 tag:
[Deploy to AWS (0.18.0)](https://github.com/moinulmoin/eden/blob/v0.18.0/docs/aws.md),
in particular its
[Permissions section](https://github.com/moinulmoin/eden/blob/v0.18.0/docs/aws.md#permissions).
Never delete `.eden/eve-deploy/providers/aws` to get past the refusal: it is
the only local proof of what the old deployment was.

## State

The project keeps a small record in `.eden/eve-deploy/providers/lightsail/`
and `.eden/eve-deploy/providers/server/`: the birth value, the ARNs, the
static IP, and the operation locks. The record carries no secrets. Add
`.eden` to the project's `.gitignore` and never delete it.

Return to the [documentation index](./README.md).
