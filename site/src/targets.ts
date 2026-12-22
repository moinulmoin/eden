export type TargetId = "cloudflare" | "docker" | "aws";

export type Target = {
  id: TargetId;
  name: string;
  /** Full deploy command exactly as copied and shown. */
  command: string;
  destroyCommand: string;
  destroyDetail: string;
  caption: string;
  urlShape: string;
  /** Monthly price shown large on the card. */
  price: string;
  /** One short line under the price: what the figure leaves out. */
  priceNote: string;
  bestFor: string;
  firstNeed: string;
  cost: string;
  update: string;
  data: string;
  sleep: string;
};

export const cloudflarePreflight = "npx @moinulmoin/eden preflight --name my-agent";

// Cloudflare and Docker omit --project . and --env preview: they are the
// CLI's defaults for every target. AWS deploy requires every option (CLI
// help), so it spells them all out.
export const targets = [
  {
    id: "cloudflare",
    name: "Cloudflare",
    command: "npx @moinulmoin/eden deploy --name my-agent --env-file ~/.config/my-agent/preview.env",
    destroyCommand: "npx @moinulmoin/eden destroy --name my-agent",
    destroyDetail: "Deletes the Worker, containers and Cloudflare World state. Keeps your Postgres and local records.",
    caption: "Naps when idle. Wakes on request.",
    urlShape: "https://<name>.<you>.workers.dev",
    price: "$5/mo",
    priceNote: "plus usage",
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
    command: "npx @moinulmoin/eden deploy --target docker --name my-agent --env-file ~/.config/my-agent/docker.env",
    destroyCommand: "npx @moinulmoin/eden destroy --target docker --name my-agent",
    destroyDetail: "Deletes the container and its conversation volume. Your Postgres is not touched.",
    caption: "A container on your machine.",
    urlShape: "http://127.0.0.1:<port>",
    price: "No Eden fee",
    priceNote: "you pay for your machine and database",
    bestFor: "One always-on machine you own: a laptop, a homelab box, a VPS.",
    firstNeed: "Docker Engine 28 or later, and a Postgres database for the target alone.",
    cost: "Your machine and your database; Eden adds no hosting fee.",
    update: "Same loopback origin and conversation volume. The container is replaced, so the service can be interrupted.",
    data: "Sandbox session files in a named volume; chats and workflow state in your Postgres.",
    sleep: "Never sleeps. Restarts with Docker's unless-stopped policy.",
  },
  {
    // AWS price, needs and update facts live here together so one edit
    // changes them everywhere (hero, cards, table and mobile stacks).
    id: "aws",
    name: "AWS",
    command: "eden deploy --target aws --project . --aws-config aws.json --env preview --name my-agent --env-file ~/.config/my-agent/aws.env",
    destroyCommand: "eden destroy --target aws --project . --aws-config aws.json --env preview --name my-agent",
    destroyDetail: "Deletes the stack and every image in its ECR repository. Keeps EFS, the log group and your Postgres — destroy lists them.",
    caption: "Set it up once. No idle sleep.",
    urlShape: "https://<hostname you control>",
    price: "About $39/mo",
    priceNote: "list prices, before the database",
    bestFor: "A public HTTPS hostname in your own AWS account.",
    firstNeed: "AWS SDKs beside Eden, one-time account setup, two public subnets, a classic public Amazon-issued ACM certificate, TLS Postgres.",
    cost: "About $39 a month at list prices, before the database.",
    update: "Offline for minutes — 203s in the one measured update. Every stream ends; clients reconnect.",
    data: "EFS for conversation files, Secrets Manager for the env file, your Postgres for workflow state.",
    sleep: "Always on. No idle sleep.",
  },
] as const satisfies readonly Target[];
