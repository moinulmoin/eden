import { execFile } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { expect, test } from "vitest";

const exec = promisify(execFile);

test("the admin client distinguishes an absent listener from an answered broker failure", async () => {
  const root = await mkdtemp(join(tmpdir(), "eden-admin-"));
  const socket = join(root, "a.sock");
  const server = createServer((_request, response) => {
    response.writeHead(503, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ error: { code: "EVE_DOCKER_SANDBOX_INDETERMINATE", message: "The broker answered a failure.", remediation: "Inspect the exact broker." } }));
  });
  try {
    await copyFile(fileURLToPath(new URL("../sandbox-docker/admin.mjs", import.meta.url)), join(root, "admin.mjs"));
    const protocol = await readFile(new URL("../sandbox-docker/protocol.mjs", import.meta.url), "utf8");
    await writeFile(join(root, "protocol.mjs"), protocol.replace('export const ADMIN = "/tmp/eden-broker/admin.sock";', `export const ADMIN = ${JSON.stringify(socket)};`));
    const invoke = () => exec(process.execPath, [join(root, "admin.mjs"), "status"]).catch((error: { code: number; stdout: string }) => error);
    expect(await invoke()).toMatchObject({ code: 75, stdout: expect.stringContaining("EVE_DOCKER_SANDBOX_INDETERMINATE") });
    await new Promise<void>((resolve) => server.listen(socket, resolve));
    expect(await invoke()).toMatchObject({ code: 1, stdout: expect.stringContaining("The broker answered a failure.") });
  } finally {
    if (server.listening) await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(root, { recursive: true, force: true });
  }
});
