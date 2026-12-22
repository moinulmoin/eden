/** One record per deploy target, shared by the hero plots, the comparison
 *  table and the per-target cards. Every figure quotes docs/ — nothing here
 *  is invented. `href` is filled in from links.ts where they are used. */
export type TargetId = "cloudflare" | "docker" | "aws";

export type Target = {
  id: TargetId;
  name: string;
  /** Deploy command exactly as a user copies it for that target. */
  command: string;
  /** One-line caption under the hero command for this plot. */
  caption: string;
  /** The target's URL as Eden prints it. */
  urlShape: string;
  bestFor: string;
  firstNeed: string;
  cost: string;
  update: string;
  data: string;
  sleep: string;
};

export const targets: Target[] = [
  {
    id: "cloudflare",
    name: "Cloudflare",
    command: "npx @moinulmoin/eden deploy",
    caption: "The default plot. Public URL included.",
    urlShape: "https://<name>.<you>.workers.dev",
    bestFor: "A public URL with no server to run.",
    firstNeed: "Workers Paid ($5 a month) and a cf login.",
    cost: "$5 a month, plus container time while awake. A sleeping container is not billed.",
    update: "The URL and conversation files survive. Cloudflare and Docker downtime are not measured; the docs state none.",
    data: "Container disk and Durable Object storage, on your account.",
    sleep: "Sleeps after 1 hour idle. Wakes in about 10–15 seconds.",
  },
  {
    id: "docker",
    name: "Docker",
    command: "npx @moinulmoin/eden deploy --target docker",
    caption: "Your own machine. It never sleeps on you.",
    urlShape: "http://127.0.0.1:<port>",
    bestFor: "One always-on machine you own: a laptop, a homelab box, a VPS.",
    firstNeed: "Docker Engine 28 or later and a Postgres database.",
    cost: "Whatever the machine already costs you.",
    update: "The container is replaced, so the service is interrupted. How long is not measured.",
    data: "A named Docker volume and your own Postgres.",
    sleep: "Never sleeps. Restarts with Docker's unless-stopped policy.",
  },
  {
    id: "aws",
    name: "AWS",
    command: "npx @moinulmoin/eden deploy --target aws",
    caption: "Your own cloud inside someone else's cloud.",
    urlShape: "https://<hostname you control>",
    bestFor: "A public HTTPS hostname in your own AWS account.",
    firstNeed: "A one-time account setup, two public subnets, an ACM certificate and a TLS Postgres database.",
    cost: "About $39 a month at list prices before the database. An estimate, not a measured bill.",
    update: "Offline about 3.5 minutes, measured. Every stream it serves ends.",
    data: "EFS for files, Secrets Manager for the env file, your own Postgres for workflows.",
    sleep: "Never sleeps. That is what the $39 buys.",
  },
];
