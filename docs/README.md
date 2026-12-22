# Eden documentation

Eden deploys an existing Vercel Eve project, without rewriting it, to one of
three targets: your Cloudflare account, a local Docker engine, or your AWS
account. Start with [installation](./install.md), then
[choose a target](./targets.md) and follow that target's guide.

## Get started

- [Install Eden](./install.md): Node, npm/pnpm/Bun installation, per-target
  account setup, Docker or OrbStack, project requirements, updating and
  uninstalling.
- [Choose a target](./targets.md): one table comparing Cloudflare, Docker and
  AWS on cost, what you need first, idle behavior, updates, where data lives,
  and limits.
- [Deploy to Cloudflare](./deploy.md): the env file, preflight,
  deploy, updates, destroy, preview and production, schedules, and the
  durable Workflow World recipes (Postgres and the experimental Cloudflare
  World).
- [Deploy to Docker](./docker.md): the database, the env file, deploy,
  update, verify and destroy on a local Docker engine.
- [Deploy to AWS](./aws.md): prerequisites, the config file, deploy,
  update and destroy, what Eden creates and keeps, timing, cost and failure
  codes.

## Understand Eden

- [How Eden works](./how-it-works.md): the Worker, Durable Object, and
  Container; what each deploy step does; sleep and wake; schedules; updates;
  where your data lives; limits.
- [Security](./security.md): how secrets travel, what is public, the sandbox,
  and what Eden can change in your Cloudflare or AWS account.
- [AWS permissions](./aws-permissions.md): the deploy policy, what it does
  not limit, and the evidence behind the dedicated-account advice.
- [FAQ](./faq.md): targets, plans and cost, project changes, secrets, deploy
  and wake times, and how Eden compares to other setups.

## Look things up

- [Reference](./reference.md): every command and flag, target names, env-file
  rules, environment variables, what Eden creates, output, and exit codes.
- [Troubleshooting](./troubleshooting.md): failure and warning codes by
  stage, with the fix for each.

## Maintainers

- [Validation and cleanup](./validation.md): the pinned Eve compatibility gate
  and deployed cleanup checks. Not needed for a first run.
- [Eve compatibility](./eve-compatibility.md): supported Eve versions, the
  World each one needs, and how Eden checks them.
- [Eve compatibility history](./eve-compatibility-history.md): dated live runs
  and notes about older Eve versions.
