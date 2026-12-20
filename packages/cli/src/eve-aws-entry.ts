import type { ChildProcess } from "node:child_process";
import type { ConnectionOptions } from "node:tls";
import { EVE_START_COMMAND } from "./eve-runtime-config.js";

export const EVE_AWS_REFUSED_ENV_KEYS = Object.freeze([
  "NODE_OPTIONS", "NODE_PATH", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "SSL_CERT_FILE", "SSL_CERT_DIR",
] as const);

type LockRow = { pid: number; held: boolean | null };
type LockClient = {
  connect(): Promise<void>;
  query<Row>(text: string, values?: string[]): Promise<{ rows: Row[] }>;
  end(): Promise<void>;
  on(event: "end" | "error", listener: () => void): void;
  on(event: "notification", listener: (event: { channel: string; payload?: string; processId: number }) => void): void;
};
type LockClientClass = new (config: {
  connectionString: string; ssl: ConnectionOptions; keepAlive: boolean; keepAliveInitialDelayMillis: number;
}) => LockClient;

function runEveAwsEntry(startArgs: readonly string[], refusedKeys: readonly string[]): void {
  // Guard against accidental preloads, such as a tracer that patches pg or child_process.
  // This is not a boundary against code that already ran before the wrapper.
  for (const name of Object.keys(process.env)) {
    if (!refusedKeys.includes(name) && !name.startsWith("LD_") && !name.startsWith("DYLD_")) continue;
    try {
      process.getBuiltinModule("node:fs")!.writeSync(2, `EDEN_AWS_FENCE_ENV ${encodeURIComponent(name)}\n`);
    } finally {
      process.exit(75);
    }
  }

  const { spawn } = process.getBuiltinModule("node:child_process")!;
  const { randomBytes } = process.getBuiltinModule("node:crypto")!;
  const { constants: { O_NONBLOCK, O_NOFOLLOW, O_RDONLY }, readFileSync, realpathSync, writeSync } =
    process.getBuiltinModule("node:fs")!;
  const { open } = process.getBuiltinModule("node:fs/promises")!;
  const { createRequire } = process.getBuiltinModule("node:module")!;
  const { isIP } = process.getBuiltinModule("node:net")!;
  const { constants: { signals } } = process.getBuiltinModule("node:os")!;
  const { dirname, isAbsolute, join } = process.getBuiltinModule("node:path")!;
  const { setTimeout: delay } = process.getBuiltinModule("node:timers/promises")!;
  const { checkServerIdentity } = process.getBuiltinModule("node:tls")!;

  const key = (0x4544454e00000001n).toString();
  const keepaliveValues = ["5", "2", "5", "15000"];
  const pid = "pg_catalog.pg_backend_pid()";
  const selectBackend = "SELECT " + pid + " AS pid, ";
  const sessionNonce = "pg_catalog.current_setting('eden.aws_fence_nonce', true)";
  const sessionLock = "SELECT FROM pg_catalog.pg_locks WHERE locktype = 'advisory' AND pid = " + pid + " " +
    "AND classid = ($1::bigint >> 32)::oid AND objid = ($1::bigint & 4294967295)::oid AND objsubid = 1 " +
    "AND granted";
  const prepare = selectBackend + "CASE WHEN NULLIF(" + sessionNonce + ", '') IS NULL AND NOT EXISTS (" +
    sessionLock + ") THEN ARRAY[" +
    "pg_catalog.set_config('eden.aws_fence_nonce', $2, false), " +
    "pg_catalog.set_config('tcp_keepalives_idle', $3, false), " +
    "pg_catalog.set_config('tcp_keepalives_interval', $4, false), " +
    "pg_catalog.set_config('tcp_keepalives_count', $5, false), " +
    "CASE WHEN pg_catalog.current_setting('tcp_user_timeout', true) IS NOT NULL " +
    "THEN pg_catalog.set_config('tcp_user_timeout', $6, false) END] END AS settings";
  const acquire = selectBackend + "CASE WHEN " + pid + " = $2::int AND " + sessionNonce + " = $3 " +
    "AND NOT EXISTS (" + sessionLock + ") THEN pg_catalog.pg_try_advisory_lock($1::bigint) END AS held";
  const heartbeat = selectBackend + "(" + sessionNonce + " = $2 AND EXISTS (" + sessionLock +
    " AND mode = 'ExclusiveLock')) AS held";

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

  function drain(): void {
    const group = child?.pid;
    if (group === undefined) process.exit(outcome?.code ?? 143);
    if (draining) return;
    draining = true;
    const check = () => {
      if (!outcome?.kill && performance.now() >= stopBy) outcome = { code: 137, kill: true };
      if (outcome?.kill) signal(-group, "SIGKILL");
      if (outcome !== undefined && !signal(-group, 0)) process.exit(outcome.code);
      setTimeout(check, 25);
    };
    check();
  }

  function fenceFailed(refusal: "CONFIG" | "CONNECT" | "KEEPALIVE" | "POOLED" | "BUSY" | "INIT" = "CONNECT"): void {
    if (failed) return;
    failed = true;
    outcome = { code: acquired ? 76 : 75, kill: true };
    if (child?.pid !== undefined) signal(-child.pid, "SIGKILL");
    try {
      writeSync(2, `EDEN_AWS_FENCE_${acquired ? "LOST" : refusal}\n`);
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

  async function proveReaper(deadline: number): Promise<void> {
    if (process.pid === 1) throw new Error();
    const probe = spawn("/bin/sh", ["-c", "/bin/sleep 30 </dev/null >/dev/null 2>&1 & printf '%s' \"$!\""], {
      detached: true, env: {}, stdio: ["ignore", "pipe", "ignore"],
    });
    const exited = new Promise<string>((resolve, reject) => {
      let output = "";
      probe.stdout.on("data", (bytes: Buffer) => { output += bytes.toString(); });
      probe.once("error", reject);
      probe.once("close", (code) => code === 0 ? resolve(output) : reject(new Error()));
    });
    const group = probe.pid;
    try {
      const pid = await before(deadline, () => exited);
      if (group === undefined || !/^[1-9]\d*$/u.test(pid)) throw new Error();
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const [state, parent, pgid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
      if (parent !== "1" || Number(pgid) !== group || !state || ["Z", "X", "x"].includes(state)) throw new Error();
    } finally {
      if (group !== undefined) signal(-group, "SIGKILL");
    }
    while (group !== undefined && signal(-group, 0)) {
      await before(deadline, () => delay(25));
    }
  }

  async function postgresConfig(connectionString: string, deadline: number) {
    if (/[^!-~]|%(?![a-f0-9]{2})/iu.test(connectionString)) throw new Error();
    const url = new URL(connectionString);
    const sslModes = url.searchParams.getAll("sslmode");
    const roots = url.searchParams.getAll("sslrootcert");
    if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.hostname || url.hostname.includes("%") ||
        isIP(url.hostname.replace(/^\[|\]$/gu, "")) !== 0 || !url.username || !url.password ||
        url.pathname.length <= 1 || url.hash ||
        ["host", "port", "ssl", "sslkey", "sslcert", "sslnegotiation", "keepAlive", "keepAliveInitialDelayMillis"]
          .some((name) => url.searchParams.has(name)) ||
        sslModes.length !== 1 || sslModes[0] !== "verify-full" ||
        roots.length > 1 ||
        Object.keys(process.env).some((name) =>
          /^(?:PG(?:HOST(?:ADDR)?|PORT|DATABASE|USER|PASS(?:WORD|FILE)|SERVICE(?:FILE)?|SSL.*|OPTIONS|REPLICATION|BINARY|CLIENT_ENCODING|APPNAME|CONNECT_TIMEOUT)|NODE_PG_FORCE_NATIVE)$/u.test(name),
        )) throw new Error();
    url.port ||= "5432";
    const worldUrl = url.href;
    const host = url.hostname;
    const ssl: ConnectionOptions = {
      rejectUnauthorized: true,
      checkServerIdentity: (_name, certificate) => checkServerIdentity(host, certificate),
    };
    const root = roots[0];
    if (root !== undefined) {
      if (!isAbsolute(root)) throw new Error();
      const file = await before(deadline, () => open(root, O_RDONLY | O_NONBLOCK | O_NOFOLLOW));
      try {
        const stat = await before(deadline, () => file.stat());
        if (!stat.isFile() || stat.size <= 0 || stat.size > 1024 ** 2) throw new Error();
        const buffer = Buffer.alloc(stat.size + 1);
        const { bytesRead } = await before(deadline, () => file.read(buffer, 0, buffer.length, 0));
        if (bytesRead !== stat.size) throw new Error();
        ssl.ca = buffer.subarray(0, bytesRead);
      } finally {
        await before(deadline, () => file.close());
      }
    }
    url.searchParams.delete("sslmode");
    url.searchParams.delete("sslrootcert");
    return { connectionString: url.href, worldUrl, ssl };
  }

  async function run(): Promise<void> {
    const deadline = performance.now() + 60_000;
    const mode = process.argv[1];
    const connectionString = process.env.WORKFLOW_POSTGRES_URL;
    if (process.platform !== "linux" || process.argv.length !== 2 ||
        (mode !== "serve" && mode !== "migrate") || connectionString === undefined) return fenceFailed("CONFIG");
    const config = await postgresConfig(connectionString, deadline).catch(() => undefined);
    if (config === undefined) return fenceFailed("CONFIG");
    try {
      await proveReaper(Math.min(deadline, performance.now() + 5000));
    } catch {
      return fenceFailed("INIT");
    }

    let childArgs: string[];
    let client: LockClient;
    let clientClass: LockClientClass;
    try {
      const world = realpathSync("/workspace/node_modules/@workflow/world-postgres/package.json");
      if (mode === "serve") {
        const eve = realpathSync("/workspace/node_modules/eve/package.json");
        const { bin } = JSON.parse(readFileSync(eve, "utf8")) as { bin?: { eve?: unknown } };
        if (typeof bin?.eve !== "string" || !bin.eve) return fenceFailed("CONFIG");
        childArgs = [realpathSync(join(dirname(eve), bin.eve)), ...startArgs];
      } else {
        childArgs = [realpathSync(join(dirname(world), "bin", "setup.js"))];
      }
      clientClass = (createRequire(world)("pg") as { Client: LockClientClass }).Client;
      client = new clientClass({
        connectionString: config.connectionString, ssl: config.ssl, keepAlive: true, keepAliveInitialDelayMillis: 5_000,
      });
    } catch {
      return fenceFailed("CONFIG");
    }
    client.on("error", () => fenceFailed());
    client.on("end", () => fenceFailed());
    await before(Math.min(deadline, performance.now() + 5000), () => client.connect());
    const nonce = randomBytes(16).toString("hex");
    let backend: number;
    try {
      const { rows: [row] } = await before(Math.min(deadline, performance.now() + 5000),
        () => client.query<{ pid: number; settings: (string | null)[] | null }>(prepare, [key, nonce, ...keepaliveValues]));
      if (row === undefined || !Number.isInteger(row.pid)) return fenceFailed("KEEPALIVE");
      if (row.settings === null) return fenceFailed("POOLED");
      if (!Array.isArray(row.settings)) return fenceFailed("KEEPALIVE");
      const [owner, ...settings] = row.settings;
      if (owner !== nonce) return fenceFailed("POOLED");
      if (settings.length !== keepaliveValues.length ||
          settings.some((value, i) => value !== keepaliveValues[i] && !(i === 3 && value === null))) {
        return fenceFailed("KEEPALIVE");
      }
      backend = row.pid;
    } catch {
      return fenceFailed("KEEPALIVE");
    }
    for (;;) {
      const { rows: [row] } = await before(Math.min(deadline, performance.now() + 5000),
        () => client.query<LockRow>(acquire, [key, String(backend), nonce]));
      if (row === undefined) throw new Error();
      if (row.pid !== backend || row.held === null) return fenceFailed("POOLED");
      if (row.held === true) break;
      if (row.held !== false) throw new Error();
      const remaining = Math.ceil(deadline - performance.now());
      await delay(Math.min(250, remaining));
      if (remaining <= 250 || performance.now() >= deadline) return fenceFailed("BUSY");
    }

    if (mode === "migrate") {
      // Before any migration runs, prove on a second connection that both sessions speak TLS to
      // distinct PostgreSQL backends and that LISTEN/NOTIFY round-trips in both directions.
      const peer = new clientClass({
        connectionString: config.connectionString, ssl: config.ssl, keepAlive: true, keepAliveInitialDelayMillis: 5_000,
      });
      try {
        await before(Math.min(deadline, performance.now() + 15_000), async () => {
          let fail: () => void = () => undefined;
          const broken = new Promise<never>((_, reject) => {
            fail = () => reject(new Error());
          });
          peer.on("error", () => fail());
          const guard = <T,>(step: Promise<T>): Promise<T> => Promise.race([step, broken]);
          const proof = "SELECT pg_catalog.pg_backend_pid() AS pid, ssl FROM pg_catalog.pg_stat_ssl " +
            "WHERE pid = pg_catalog.pg_backend_pid()";
          await guard(peer.connect());
          const [own, other] = await guard(Promise.all([
            client.query<{ pid: number; ssl: boolean }>(proof),
            peer.query<{ pid: number; ssl: boolean }>(proof),
          ]));
          const left = own.rows[0];
          const right = other.rows[0];
          if (own.rows.length !== 1 || other.rows.length !== 1 || left === undefined || right === undefined ||
              !Number.isSafeInteger(left.pid) || !Number.isSafeInteger(right.pid) || left.pid !== backend ||
              left.pid === right.pid || left.ssl !== true || right.ssl !== true) throw new Error();
          const channel = `eden_${randomBytes(16).toString("hex")}`;
          const sentOwn = randomBytes(16).toString("hex");
          const sentPeer = randomBytes(16).toString("hex");
          const delivered = (target: LockClient, payload: string, from: number) => new Promise<void>((resolve) => {
            target.on("notification", (event) => {
              if (event.channel === channel && event.payload === payload && event.processId === from) resolve();
            });
          });
          const roundTrip = guard(Promise.all([delivered(client, sentPeer, right.pid), delivered(peer, sentOwn, left.pid)]));
          await guard(Promise.all([client.query(`LISTEN "${channel}"`), peer.query(`LISTEN "${channel}"`)]));
          await guard(Promise.all([
            client.query("SELECT pg_catalog.pg_notify($1, $2)", [channel, sentOwn]),
            peer.query("SELECT pg_catalog.pg_notify($1, $2)", [channel, sentPeer]),
            roundTrip,
          ]));
        });
      } catch {
        return fenceFailed("CONNECT");
      } finally {
        void peer.end().catch(() => undefined);
      }
    }

    acquired = true;
    const startAt = performance.now() + (mode === "migrate" ? 5_000 : 15_000);
    while (!failed) {
      const sent = performance.now();
      const { rows: [row] } = await before(sent + 5000, () => client.query<LockRow>(heartbeat, [key, nonce]));
      if (row?.pid !== backend || row?.held !== true) throw new Error();
      if (sent >= startAt && child === undefined) {
        child = spawn(process.execPath, childArgs, {
          cwd: "/workspace", detached: true, env: { ...process.env, WORKFLOW_POSTGRES_URL: config.worldUrl },
          stdio: mode === "serve" ? ["ignore", "inherit", "inherit"] : "ignore",
        });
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

  void run().catch(() => fenceFailed());
}

export const EVE_AWS_ENTRY_SOURCE =
  `(${runEveAwsEntry.toString()})(${JSON.stringify(EVE_START_COMMAND.slice(1))},${JSON.stringify(EVE_AWS_REFUSED_ENV_KEYS)});`;
