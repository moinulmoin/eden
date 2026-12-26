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

export const targets = [
  {
    id: "cloudflare",
    name: "Cloudflare",
    command: "npx @moinulmoin/eden deploy --name my-agent --env-file ~/agent.env",
    destroyCommand: "npx @moinulmoin/eden destroy --name my-agent",
    destroyDetail: "Deletes the Worker, containers and Cloudflare World state. Keeps your Postgres and local records.",
    caption: "Naps when idle. Wakes on request.",
    urlShape: "https://<name>.<you>.workers.dev",
    price: "$6–32/mo",
    priceNote: "asleep to always awake",
    bestFor: "A public URL with no server to run.",
    firstNeed: "Workers Paid ($5/month), a cf sign-in or CLOUDFLARE_API_TOKEN, and Docker for the build.",
    cost: "Estimate: about $6 a month mostly asleep, $32 always awake, plus CPU and traffic.",
    update: "Same URL, conversation files carried over. A measured end-to-end update took 254–295s; downtime not measured.",
    data: "Container disk snapshots and Durable Object storage. Workflows: local disk, Durable Objects or your Postgres.",
    sleep: "Sleeps after 1 hour idle. Any request wakes it, a rejected one too, so an uptime monitor keeps it paid.",
  },
  {
    id: "docker",
    name: "Docker",
    command: "npx @moinulmoin/eden deploy --target docker --name my-agent --env-file ~/agent.env",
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
    command: "npx @moinulmoin/eden deploy --target aws --name my-agent --env-file ~/agent.env",
    destroyCommand: "npx @moinulmoin/eden destroy --target aws --name my-agent --delete-data",
    destroyDetail: "Deletes the server, its disk and its automatic snapshots permanently. Lists manual snapshots, which keep billing.",
    caption: "One small server. No idle sleep.",
    urlShape: "https://<your-domain> or https://<ip>.sslip.io",
    price: "$12/mo",
    priceNote: "database included, plus snapshots",
    bestFor: "A public HTTPS endpoint in your own AWS account, database included.",
    firstNeed: "AWS credentials, Docker for the build, and ssh — nothing else to install, no config file.",
    cost: "$12 a month for the server, plus $0.05 per GB-month of stored automatic snapshot data.",
    update: "Offline 5.7–9.1 s measured while the new version swaps in; every deploy ships the whole image while the old one serves.",
    data: "Postgres and conversation files on the server's disk; backup pairs on the server; manual snapshots in the account.",
    sleep: "Always on. No idle sleep.",
  },
] as const satisfies readonly Target[];
