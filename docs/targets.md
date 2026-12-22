# Choose a target

Eden deploys the same Eve project, unchanged, to one of three targets. Pass
`--target cloudflare`, `--target docker` or `--target aws`; cloudflare is the
default. Every target needs macOS or Linux, Node `^24.22.0 || ^26.12.0`, an
Eve project on `0.91.0` or later, and Docker or OrbStack on the machine that
deploys. This page compares what differs.

| | Cloudflare | Docker | AWS |
| --- | --- | --- | --- |
| Best for | a public URL with no server to run | one always-on machine you own | a public HTTPS endpoint inside your own AWS account |
| Needed first | Workers Paid plan ($5/month) and a `cf` sign-in or `CLOUDFLARE_API_TOKEN` | a Postgres database for the target alone, reachable from containers | the 12 AWS SDK packages beside Eden, a one-time account setup with the deploy policy, two public subnets, a classic public Amazon-issued ACM certificate (Amazon N2, imported and private-CA certificates are not supported), and a direct TLS Postgres database |
| Cost | $5/month plus usage, see [Cloudflare's pricing](https://developers.cloudflare.com/containers/platform/pricing/) | your machine and your database; Eden adds no hosting fee | a list-price estimate before the database and other variable charges, see [What it costs](./aws.md#what-it-costs) |
| Idle | sleeps after 1 hour without requests; the next request wakes it in about 10–15 seconds | never sleeps | never sleeps |
| An update | same URL, conversation files carried over; a measured end-to-end update took 254–295 seconds, and its downtime was not measured | same loopback origin and conversation volume; the container is replaced, so the service can be interrupted — downtime was not measured | the agent is offline for minutes (about 3.5 in the one measured code update), and every stream it serves ends |
| Where data lives | container disk snapshots and Durable Object storage | a Docker volume for conversation files, and your Postgres for workflow state | EFS for conversation files, your Postgres for workflow state, Secrets Manager for the env file |
| Limits | one 1/2 vCPU, 4 GiB container per kept version, at most 10 versions; `workers.dev` URL only; up to 1 GiB of conversation files carried | loopback only, one host; no public URL or route filtering without your own reverse proxy | the deploy identity is equivalent to an account administrator; classic public Amazon Trust Services ACM certificates only |

The sandbox limits are the same on all three: `just-bash` is a simulated
shell, not a Linux VM; files, `grep`/`sed`/`jq`/`sqlite3` and `curl` work,
`python`, `git` and `npm` do not.

## Picking one

- **You want the agent on a public URL without running a server:** Cloudflare.
  It is the default and the simplest target. Sleeping stops the metered
  container time, and standard cron schedules still fire while it sleeps.
- **You have a machine that stays on:** Docker. Eden adds no hosting fee,
  but the URL is loopback, so remote access is a reverse proxy you run
  yourself.
- **The agent belongs in your AWS account:** AWS. It never sleeps and serves
  your own hostname over HTTPS. An update takes the agent offline for
  minutes, and the deploy identity is equivalent to an administrator,
  so use a dedicated account.

## Where each target is documented

- [Deploy to Cloudflare](./deploy.md)
- [Deploy to Docker](./docker.md)
- [Deploy to AWS](./aws.md)

Return to the [documentation index](./README.md).
