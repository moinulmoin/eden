interface ProbeResult {
  readonly rows: readonly { readonly pid: number; readonly ssl: boolean }[];
}

interface ProbeClient {
  connect(): Promise<void>;
  query(text: string, args?: readonly string[]): Promise<ProbeResult>;
  end(): Promise<void>;
  on(event: "error", handler: () => void): void;
  on(event: "notification", handler: (event: { readonly channel: string; readonly payload?: string; readonly processId: number }) => void): void;
}

async function probeAwsPostgres(): Promise<void> {
  const stop = setTimeout(() => process.exit(1), 25_000);
  try {
    const connectionString = process.env.WORKFLOW_POSTGRES_URL;
    if (process.argv[1] !== "probe" || connectionString === undefined) throw new Error();
    const url = new URL(connectionString);
    const modes = url.searchParams.getAll("sslmode");
    if (modes.length !== 1 || modes[0] !== "verify-full" || process.env.NODE_TLS_REJECT_UNAUTHORIZED === "0") throw new Error();
    const { realpathSync } = process.getBuiltinModule("node:fs")!;
    const { createRequire } = process.getBuiltinModule("node:module")!;
    const { randomBytes } = process.getBuiltinModule("node:crypto")!;
    const { Client } = createRequire(realpathSync("/workspace/node_modules/@workflow/world-postgres/package.json"))("pg") as {
      Client: new (config: { readonly connectionString: string; readonly connectionTimeoutMillis: number }) => ProbeClient;
    };
    const a = new Client({ connectionString, connectionTimeoutMillis: 6000 });
    const b = new Client({ connectionString, connectionTimeoutMillis: 6000 });
    a.on("error", () => process.exit(1));
    b.on("error", () => process.exit(1));
    await Promise.all([a.connect(), b.connect()]);
    const proof = "SELECT pg_catalog.pg_backend_pid() AS pid, ssl FROM pg_catalog.pg_stat_ssl WHERE pid = pg_catalog.pg_backend_pid()";
    const [left, right] = await Promise.all([a.query(proof), b.query(proof)]);
    const leftPid = left.rows[0]?.pid;
    const rightPid = right.rows[0]?.pid;
    if (!Number.isSafeInteger(leftPid) || !Number.isSafeInteger(rightPid) || leftPid === rightPid ||
        left.rows.length !== 1 || right.rows.length !== 1 || left.rows[0]?.ssl !== true || right.rows[0]?.ssl !== true) throw new Error();
    const channel = `eden_${randomBytes(16).toString("hex")}`;
    const sentLeft = randomBytes(16).toString("hex");
    const sentRight = randomBytes(16).toString("hex");
    const delivered = (client: ProbeClient, payload: string, from: number | undefined) => new Promise<void>((resolve) => {
      client.on("notification", (event) => {
        if (event.channel === channel && event.payload === payload && event.processId === from) resolve();
      });
    });
    const roundTrip = Promise.all([delivered(a, sentRight, rightPid), delivered(b, sentLeft, leftPid)]);
    await Promise.all([a.query(`LISTEN "${channel}"`), b.query(`LISTEN "${channel}"`)]);
    await Promise.all([a.query("SELECT pg_catalog.pg_notify($1, $2)", [channel, sentLeft]),
      b.query("SELECT pg_catalog.pg_notify($1, $2)", [channel, sentRight]), roundTrip]);
    await Promise.all([a.end(), b.end()]);
  } catch {
    process.exit(1);
  } finally {
    clearTimeout(stop);
  }
}

export const EVE_AWS_CONNECTIVITY_SOURCE = `void (${probeAwsPostgres.toString()})();`;
