import { timingSafeEqual } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { defineChannel, GET, POST } from "eve/channels";

const prefix = "/eve/v1/aws-live";
const sentinel = "/workspace/.eve/sandbox-cache/just-bash/sessions/eden-aws-live-sentinel";
const revision = "eden-aws-live-initial";
type Db = {
  connect(): Promise<void>;
  query(sql: string, values: string[]): Promise<{ rows: { persisted: boolean; tls: boolean }[] }>;
  end(): Promise<void>;
};
const requireProject = createRequire(join(process.cwd(), "package.json"));

function authorized(request: Request) {
  if (!process.env.EVE_COMPAT_AUTH_TOKEN) return false;
  const expected = Buffer.from("Bearer " + process.env.EVE_COMPAT_AUTH_TOKEN);
  const actual = Buffer.from(request.headers.get("authorization") ?? "");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function unauthorized() {
  return new Response(null, { status: 401 });
}

export default defineChannel({
  routes: [
    GET(prefix + "/run/:id", async (request, { params }) => {
      if (!authorized(request)) return unauthorized();
      if (!/^wrun_[a-zA-Z0-9]{1,100}$/u.test(params.id ?? "")) return new Response(null, { status: 400 });
      let db: Db | undefined;
      try {
        const { Client } = requireProject("pg") as { Client: new (options: object) => Db };
        db = new Client({ connectionString: process.env.WORKFLOW_POSTGRES_URL, connectionTimeoutMillis: 3000, query_timeout: 3000 });
        await db.connect();
        const result = await db.query(`
          select exists (select from workflow.workflow_runs where id = $1) as persisted,
                 (select ssl from pg_stat_ssl where pid = pg_backend_pid()) as tls
        `, [params.id]);
        return Response.json(result.rows[0]);
      } catch {
        return new Response(null, { status: 503 });
      } finally {
        await db?.end().catch(() => undefined);
      }
    }),
    POST(prefix + "/sentinel", async (request) => {
      if (!authorized(request)) return unauthorized();
      if (request.headers.get("content-length") !== "32") return new Response(null, { status: 400 });
      const value = await request.text();
      if (!/^[0-9a-f]{32}$/u.test(value)) return new Response(null, { status: 400 });
      await writeFile(sentinel, value, { flag: "wx", mode: 0o600 });
      return new Response(null, { status: 204 });
    }),
    GET(prefix + "/sentinel", async (request) => {
      if (!authorized(request)) return unauthorized();
      return Response.json({ revision, value: await readFile(sentinel, "utf8") });
    }),
    GET(prefix + "/stream", async (request) => {
      if (!authorized(request)) return unauthorized();
      const encoder = new TextEncoder();
      const abort = new AbortController();
      const signal = AbortSignal.any([request.signal, abort.signal]);
      let index = 0;
      return new Response(new ReadableStream({
        async pull(controller) {
          if (index) await delay(5500, undefined, { signal });
          controller.enqueue(encoder.encode(`data: ${index}\n\n`));
          if (++index === 7) controller.close();
        },
        cancel() { abort.abort(); },
      }), {
        headers: { "content-type": "text/event-stream", "cache-control": "no-store" },
      });
    }),
  ],
});
