import { request } from "node:http";

import { ADMIN, parseJson, readBytes, requireThat, safeError } from "./protocol.mjs";

try {
  const op = process.argv[2];
  requireThat(process.argv.length === 3 && ["status", "reconcile", "canaries", "admit", "fence", "drain"].includes(op));
  const body = op === "canaries" ? await readBytes(process.stdin, 8192) : undefined;
  const response = await new Promise((resolve, reject) => {
    const req = request({
      method: "POST", path: `/${op}`, socketPath: ADMIN, signal: AbortSignal.timeout(180_000),
      headers: body ? { "Content-Type": "application/json", "Content-Length": body.length } : {},
    }, resolve);
    req.on("error", reject);
    req.end(body);
  });
  const result = parseJson(await readBytes(response, 8192, "INDETERMINATE"), "INDETERMINATE");
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exitCode = response.statusCode === 200 ? 0 : 1;
} catch (error) {
  process.stdout.write(`${JSON.stringify({ error: safeError(error).wire })}\n`);
  process.exitCode = 1;
}
