# Choose a target

Eden deploys the same Eve project, unchanged, to one of three targets. Pass
`--target cloudflare`, `--target docker` or `--target aws`; cloudflare is the
default. Every target needs macOS or Linux, Node `^24.22.0 || ^26.12.0`, an
Eve project on `0.91.0` or later, and Docker or OrbStack on the machine that
deploys. This page compares what differs.

| | Cloudflare | Docker | AWS |
| --- | --- | --- | --- |
| Best for | a public URL with no server to run | one always-on machine you own | a public HTTPS endpoint inside your own AWS account, database included |
| Needed first | Workers Paid plan ($5/month) and a `cf` sign-in or `CLOUDFLARE_API_TOKEN` | a Postgres database for the target alone, reachable from containers | AWS credentials with the small Lightsail deploy policy, Docker for the build, and the system ssh — nothing else to install, no config file |
| Cost | about $6 a month mostly asleep, $32 always awake, see [what it costs](./faq.md#what-does-it-cost-to-run-on-cloudflare) | your machine and your database; Eden adds no hosting fee | $12 a month for the server, database included, plus snapshots, see [What it costs](./aws.md#what-it-costs) |
| Idle | sleeps after 1 hour without requests; any request wakes it, a rejected one too, in about 10–15 seconds | never sleeps | never sleeps |
| An update | same URL, conversation files carried over; a measured end-to-end update took 254–295 seconds, and its downtime was not measured | same loopback origin and conversation volume; the container is replaced, so the service can be interrupted — downtime was not measured | the agent is offline 5.7–9.1 seconds measured while the new version swaps in; every deploy ships the whole image (measured 156.9 MB compressed) while the old one serves |
| Where data lives | container disk snapshots and Durable Object storage | a Docker volume for conversation files, and your Postgres for workflow state | Postgres and conversation files on the server's disk, backup pairs on the server, manual snapshots in the account |
| Limits | one 1/2 vCPU, 4 GiB container per kept version, at most 10 versions; `workers.dev` URL only; up to 1 GiB of conversation files carried | loopback only, one host; no public URL or route filtering without your own reverse proxy | one server, no failover; secrets readable by whoever controls the server or its disk snapshots; no external database |

On Docker alone you can choose a real Linux shell instead
([DockerSandbox](./docker.md#a-real-linux-shell-dockersandbox)).
Otherwise the sandbox limits are the same on all three: `just-bash` is a simulated
shell, not a Linux VM; files, `grep`/`sed`/`jq`/`sqlite3` and `curl` work,
`git` and `npm` do not.
[Python and JavaScript](./deploy.md#python-and-javascript) are off unless you
turn them on.

## Picking one

- **You want the agent on a public URL without running a server:** Cloudflare.
  It is the default and the simplest target. Sleeping stops the metered
  container time, and standard cron schedules still fire while it sleeps.
- **You have a machine that stays on:** Docker. Eden adds no hosting fee,
  but the URL is loopback, so remote access is a reverse proxy you run
  yourself.
- **The agent belongs in your AWS account:** AWS. One small server, database
  included, at $12 a month. It never sleeps, and an update takes the agent
  offline only for seconds. It is one server with no failover.

## Where each target is documented

- [Deploy to Cloudflare](./deploy.md)
- [Deploy to Docker](./docker.md)
- [Deploy to AWS](./aws.md)

Return to the [documentation index](./README.md).
