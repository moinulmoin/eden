import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { test } from "vitest";

test("the socket-free sandbox build stages its reviewed pair independently of latest", async () => {
  const root = await mkdtemp(join(tmpdir(), "eden-sandbox-build-fixture-"));
  try {
    execFileSync(process.execPath, [fileURLToPath(new URL("../validation/docker-sandbox/real-build.mjs", import.meta.url)), "stage", root]);
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
    assert.equal(manifest.name, "eden-docker-sandbox-build-fixture");
    assert.equal(manifest.dependencies.eve, "1.7.0");
    assert.equal(manifest.dependencies["@workflow/world-postgres"], "5.5.2");
    assert.equal(manifest.dependencies["just-bash"], "3.6.1");
    assert.match(await readFile(join(root, "agent/sandbox/sandbox.ts"), "utf8"), /EdenDockerSandbox.environment\(\)/u);
    assert.equal(await readFile(join(root, "agent/sandbox/workspace/hello.txt"), "utf8"), "hello\n");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
