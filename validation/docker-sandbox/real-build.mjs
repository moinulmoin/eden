/* global console, process */

import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, URL } from "node:url";
import { verifyDockerSandboxBuild } from "../../packages/cli/dist/eve-docker-sandbox-build.js";

const [mode, root] = process.argv.slice(2);
assert(root && (mode === "stage" || mode === "verify"), "Use stage or verify with a disposable project directory.");
const sandboxModule = `import { defineSandbox } from "eve/sandbox";
import { EdenDockerSandbox } from "@moinulmoin/eden-sandbox-docker";

export const environment = EdenDockerSandbox.environment();
export default defineSandbox(() => environment.open());
`;

if (mode === "stage") {
  const fixture = fileURLToPath(new URL("../eve-compat/floor/", import.meta.url));
  await cp(fixture, root, {
    recursive: true,
    filter: (path) => !/(?:^|\/)(?:node_modules|\.output|\.eve)(?:\/|$)/u.test(path),
  });
  const manifestPath = join(root, "package.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.name = "eden-docker-sandbox-build-fixture";
  Object.assign(manifest.dependencies, {
    ai: "7.0.173",
    eve: "1.7.0",
    "just-bash": "3.6.1",
    "@workflow/world-postgres": "5.5.2",
  });
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
  await rm(join(root, "agent/sandbox.ts"));
  await mkdir(join(root, "agent/sandbox/workspace"), { recursive: true });
  await mkdir(join(root, "agent/skills/fixture"), { recursive: true });
  await writeFile(join(root, "agent/sandbox/sandbox.ts"), sandboxModule);
  await writeFile(join(root, "agent/sandbox/workspace/hello.txt"), "hello\n");
  await writeFile(join(root, "agent/skills/fixture/SKILL.md"), "---\nname: fixture\ndescription: A socket-free build fixture.\n---\n\nFixture skill.\n");
  const child = join(root, "agent/subagents/child");
  const grandchild = join(child, "subagents/shared");
  for (const [directory, name] of [[child, "Child"], [grandchild, "Shared"]]) {
    await mkdir(directory, { recursive: true });
    const config = `import { defineAgent } from "eve";
export default defineAgent({ description: "${name} fixture", model: "minimax/minimax-m3-free", modelContextWindowTokens: 32000 });
`;
    await writeFile(join(directory, "agent.ts"), config);
  }
  await writeFile(join(child, "sandbox.ts"), sandboxModule);
  await writeFile(join(grandchild, "sandbox.ts"), 'import { defineParentSandbox } from "eve/sandbox";\nexport default defineParentSandbox();\n');
} else {
  const provider = JSON.parse(await readFile(new URL("../../packages/sandbox-docker/package.json", import.meta.url), "utf8"));
  const build = await verifyDockerSandboxBuild(root, { egress: "none", providerVersion: provider.version }, async (path, limit) => {
    const bytes = await readFile(join(root, path));
    assert(bytes.length <= limit);
    return bytes;
  }, () => false);
  assert.equal(build.templateKeys.length, 2);
  const prepared = JSON.parse(await readFile(join(root, ".output/.eve/compile/sandbox-prepared-artifacts.json"), "utf8"));
  assert.equal(prepared.entries.length, 2);
  const { artifact: descriptor } = prepared.entries.find(({ nodeId }) => nodeId === "__root__");
  assert.deepEqual(descriptor.seeds.map(({ root, path }) => [root, path]), [
    ["skills", "fixture/SKILL.md"],
    ["workspace", "hello.txt"],
  ]);
  assert.equal(Buffer.from(descriptor.seeds[1].data, "base64").toString("utf8"), "hello\n");
  console.log("Eve 1.7.0 prepared and verified the Docker Linux sandbox workspace and skill seeds without a broker or Docker socket.");
}
