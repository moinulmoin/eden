export type TargetId = "cloudflare" | "docker" | "aws";

export type Target = {
  id: TargetId;
  name: string;
  command: string;
  shortCommand: string;
  destroyCommand: string;
  destroyDetail: string;
  caption: string;
  urlShape: string;
  bestFor: string;
  firstNeed: string;
  cost: string;
  update: string;
  data: string;
  sleep: string;
};

const targetName = "--env preview --name my-agent";
const selectors = `--project . ${targetName}`;
const awsSelectors = `--target aws --project . --aws-config aws.json ${targetName}`;

export const cloudflarePreflight = `eden preflight ${selectors}`;

export const targets = [
  {
    id: "cloudflare",
    name: "Cloudflare",
    command: `eden deploy ${selectors}`,
    shortCommand: "eden deploy …",
    destroyCommand: `eden destroy ${selectors}`,
    destroyDetail: "Deletes the Worker, containers and Cloudflare World state. Keeps your Postgres and local records.",
    caption: "Naps when idle. Wakes on request.",
    urlShape: "https://<name>.<you>.workers.dev",
    bestFor: "A public URL with no server to run.",
    firstNeed: "Workers Paid and a cf login or CLOUDFLARE_API_TOKEN.",
    cost: "$5 a month plus usage",
    update: "Keeps the same URL and conversation files. Downtime has not been measured.",
    data: "Conversation files: container and Durable Object storage. Workflows: local disk, Durable Objects or your Postgres.",
    sleep: "Sleeps after 1 hour idle. Wakes in about 10–15 seconds.",
  },
  {
    id: "docker",
    name: "Docker",
    command: `eden deploy --target docker ${selectors} --env-file ~/.config/my-agent/docker.env`,
    shortCommand: "eden deploy --target docker …",
    destroyCommand: `eden destroy --target docker ${selectors}`,
    destroyDetail: "Deletes the service and its conversation volume. Keeps your Postgres.",
    caption: "A container on your machine.",
    urlShape: "http://127.0.0.1:<port>",
    bestFor: "One always-on machine you own: a laptop, a homelab box, a VPS.",
    firstNeed: "Docker Engine 28 or later and a Postgres database.",
    cost: "Your machine, plus your database",
    update: "The container is replaced, so the service is interrupted. How long is not measured.",
    data: "A named Docker volume and your own Postgres.",
    sleep: "Never sleeps. Restarts with Docker's unless-stopped policy.",
  },
  {
    id: "aws",
    name: "AWS",
    command: `eden deploy ${awsSelectors} --env-file ~/.config/my-agent/aws.env`,
    shortCommand: "eden deploy --target aws …",
    destroyCommand: `eden destroy ${awsSelectors}`,
    destroyDetail: "Deletes the stack and empties its ECR repository. Keeps Postgres, EFS and logs; EFS and logs can still cost money.",
    caption: "Set it up once. No idle sleep.",
    urlShape: "https://<hostname you control>",
    bestFor: "A public HTTPS hostname in your own AWS account.",
    firstNeed: "Account setup, two public subnets, a classic public ACM certificate and TLS Postgres.",
    cost: "About $39 a month at list prices, before the database",
    update: "Stops the running task and ends its streams. One small app was offline for 203s.",
    data: "EFS for files, Secrets Manager for the env file, your own Postgres for workflows.",
    sleep: "Always on. No idle sleep.",
  },
] as const satisfies readonly Target[];
