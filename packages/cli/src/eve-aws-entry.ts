import type { ChildProcess } from "node:child_process";
import { EVE_START_COMMAND } from "./eve-runtime-config.js";

type LockRow = { pid: number; held: boolean };
type LockClient = {
  connect(): Promise<void>;
  query(text: string, values: string[]): Promise<{ rows: LockRow[] }>;
  on(event: "end" | "error", listener: () => void): void;
};

function runEveAwsEntry(start: readonly [string, ...string[]]): void {
  const { spawn } = process.getBuiltinModule("node:child_process")!;
  const { readFileSync, readdirSync, realpathSync, writeSync } = process.getBuiltinModule("node:fs")!;
  const { createRequire } = process.getBuiltinModule("node:module")!;
  const { constants: { signals } } = process.getBuiltinModule("node:os")!;
  const { dirname, join } = process.getBuiltinModule("node:path")!;
  const { setTimeout: delay } = process.getBuiltinModule("node:timers/promises")!;

  const key = (0x4544454e00000001n).toString();
  const acquire = "SELECT pg_catalog.pg_backend_pid() AS pid, pg_catalog.pg_try_advisory_lock($1::bigint) AS held";
  const heartbeat = "SELECT pg_catalog.pg_backend_pid() AS pid, EXISTS (" +
    "SELECT FROM pg_catalog.pg_locks WHERE locktype = 'advisory' AND pid = pg_catalog.pg_backend_pid() " +
    "AND classid = ($1::bigint >> 32)::oid AND objid = ($1::bigint & 4294967295)::oid AND objsubid = 1 " +
    "AND mode = 'ExclusiveLock' AND granted) AS held";

  let acquired = false;
  let failed = false;
  let child: ChildProcess | undefined;
  let outcome: { code: number; kill: boolean } | undefined;
  let stopBy = Infinity;
  let draining = false;

  function signal(pid: number, how: NodeJS.Signals | 0): boolean {
    try {
      return process.kill(pid, how);
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== "ESRCH";
    }
  }

  function groupAlive(group: number): boolean {
    if (!signal(-group, 0)) return false;
    try {
      return readdirSync("/proc").some((name) => {
        if (!/^\d+$/u.test(name)) return false;
        try {
          const stat = readFileSync(`/proc/${name}/stat`, "utf8");
          const [state, , pgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
          return Number(pgid) === group && state !== "Z" && state !== "X" && state !== "x";
        } catch (error) {
          return !["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "");
        }
      });
    } catch {
      return true;
    }
  }

  function drain(): void {
    const group = child?.pid;
    if (group === undefined) process.exit(outcome?.code ?? 143);
    if (draining) return;
    draining = true;
    const check = () => {
      if (!outcome?.kill && performance.now() >= stopBy) outcome = { code: 137, kill: true };
      if (outcome?.kill) signal(-group, "SIGKILL");
      if (outcome !== undefined && !groupAlive(group)) process.exit(outcome.code);
      setTimeout(check, 25);
    };
    check();
  }

  function fenceFailed(): void {
    if (failed) return;
    failed = true;
    outcome = { code: acquired ? 76 : 75, kill: true };
    if (child?.pid !== undefined) signal(-child.pid, "SIGKILL");
    try {
      writeSync(2, acquired ? "EDEN_AWS_FENCE_LOST\n" : "EDEN_AWS_FENCE_BUSY\n");
    } catch {
      return drain();
    }
    drain();
  }

  process.on("SIGTERM", () => {
    if (stopBy !== Infinity || outcome !== undefined) return;
    stopBy = performance.now() + 30_000;
    if (child?.pid !== undefined) signal(child.pid, "SIGTERM");
    drain();
  });

  async function before<T>(deadline: number, action: () => Promise<T>): Promise<T> {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error();
    let timer: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error()), remaining); }),
        action(),
      ]);
      if (performance.now() >= deadline) throw new Error();
      return result;
    } finally {
      clearTimeout(timer);
    }
  }

  async function run(): Promise<void> {
    const mode = process.argv[1];
    const connectionString = process.env.WORKFLOW_POSTGRES_URL;
    if (process.platform !== "linux" || process.argv.length !== 2 ||
        (mode !== "serve" && mode !== "migrate") || connectionString === undefined) throw new Error();
    const url = new URL(connectionString);
    const sslModes = url.searchParams.getAll("sslmode");
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.hostname.includes("%") ||
        url.pathname.length <= 1 || url.searchParams.has("host") || url.searchParams.has("port") ||
        sslModes.length !== 1 || sslModes[0] !== "verify-full" ||
        process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new Error();

    const world = realpathSync("/workspace/node_modules/@workflow/world-postgres/package.json");
    const { Client } = createRequire(world)("pg") as {
      Client: new (config: { connectionString: string }) => LockClient;
    };
    const client = new Client({ connectionString });
    client.on("error", fenceFailed);
    client.on("end", fenceFailed);
    const deadline = performance.now() + 60_000;
    await before(Math.min(deadline, performance.now() + 5000), () => client.connect());
    let backend: number | undefined;
    for (;;) {
      const { rows: [row] } = await before(Math.min(deadline, performance.now() + 5000),
        () => client.query(acquire, [key]));
      if (row === undefined || !Number.isInteger(row.pid) || (backend !== undefined && row.pid !== backend)) {
        throw new Error();
      }
      backend = row.pid;
      if (row.held === true) break;
      if (row.held !== false) throw new Error();
      await delay(Math.min(250, Math.max(0, deadline - performance.now())));
    }

    acquired = true;
    const startAt = performance.now() + 15_000;
    while (!failed) {
      const sent = performance.now();
      const { rows: [row] } = await before(sent + 5000, () => client.query(heartbeat, [key]));
      if (row?.pid !== backend || row?.held !== true) throw new Error();
      if (sent >= startAt && child === undefined) {
        const [file, ...args] = mode === "serve" ? start : [process.execPath, join(dirname(world), "bin", "setup.js")] as const;
        child = spawn(file, args, { cwd: "/workspace", detached: true, stdio: mode === "serve"
          ? ["ignore", "inherit", "inherit"] : "ignore" });
        const exited = (code: number) => {
          outcome ??= { code: code === 75 || code === 76 ? 1 : code, kill: stopBy === Infinity };
          drain();
        };
        child.once("error", () => exited(1));
        child.once("exit", (code, signal) => exited(code ?? (signal === null ? 1 : 128 + signals[signal])));
      }
      const next = sent < startAt ? Math.min(startAt, sent + 2000) : sent + 2000;
      await delay(Math.max(0, next - performance.now()));
    }
  }

  void run().catch(fenceFailed);
}

export const EVE_AWS_ENTRY_SOURCE = `(${runEveAwsEntry.toString()})(${JSON.stringify(EVE_START_COMMAND)});`;
