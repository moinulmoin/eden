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
    command: `npx @moinulmoin/eden deploy ${selectors}`,
    shortCommand: "npx @moinulmoin/eden deploy …",
    destroyCommand: `eden destroy ${selectors}`,
    destroyDetail: "Deletes the Worker, containers and Cloudflare World state. Keeps your Postgres and local records.",
    caption: "Naps when idle. Wakes on request.",
    urlShape: "https://<name>.<you>.workers.dev",
    bestFor: "A public URL with no server to run.",
    firstNeed: "Workers Paid ($5/month) and a cf sign-in or CLOUDFLARE_API_TOKEN.",
    cost: "$5 a month plus usage",
    update: "Same URL, conversation files carried over. A measured end-to-end update took 254–295s; downtime not measured.",
    data: "Container disk snapshots and Durable Object storage. Workflows: local disk, Durable Objects or your Postgres.",
    sleep: "Sleeps after 1 hour idle. Wakes in about 10–15 seconds.",
  },
  {
    id: "docker",
    name: "Docker",
    command: `npx @moinulmoin/eden deploy --target docker ${selectors} --env-file ~/.config/my-agent/docker.env`,
    shortCommand: "npx @moinulmoin/eden deploy --target docker …",
    destroyCommand: `eden destroy --target docker ${selectors}`,
    destroyDetail: "Deletes the container and its conversation volume. Your Postgres is not touched.",
    caption: "A container on your machine.",
    urlShape: "http://127.0.0.1:<port>",
    bestFor: "One always-on machine you own: a laptop, a homelab box, a VPS.",
    firstNeed: "Docker Engine 28 or later, and a Postgres database for the target alone.",
    cost: "Your machine and your database; Eden adds no hosting fee.",
    update: "Same loopback origin and conversation volume. The container is replaced, so the service can be interrupted.",
    data: "Sandbox session files in a named volume; chats and workflow state in your Postgres.",
    sleep: "Never sleeps. Restarts with Docker's unless-stopped policy.",
  },
  {
    id: "aws",
    name: "AWS",
    command: `eden deploy ${awsSelectors} --env-file ~/.config/my-agent/aws.env`,
    shortCommand: "eden deploy --target aws …",
    destroyCommand: `eden destroy ${awsSelectors}`,
    destroyDetail: "Deletes the stack and every image in its ECR repository. Keeps EFS, the log group and your Postgres — destroy lists them.",
    caption: "Set it up once. No idle sleep.",
    urlShape: "https://<hostname you control>",
    bestFor: "A public HTTPS hostname in your own AWS account.",
    firstNeed: "AWS SDKs beside Eden, one-time account setup, two public subnets, a classic public Amazon-issued ACM certificate, TLS Postgres.",
    cost: "About $39 a month at list prices, before the database.",
    update: "Offline for minutes — 203s in the one measured update. Every stream ends; clients reconnect.",
    data: "EFS for conversation files, Secrets Manager for the env file, your Postgres for workflow state.",
    sleep: "Always on. No idle sleep.",
  },
] as const satisfies readonly Target[];
