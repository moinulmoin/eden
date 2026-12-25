/* global AbortSignal, fetch, process */
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { marker, run, withRetry } from "./engine.mjs";
import { postgresImage } from "./sandbox.mjs";

// A model that needs no key: "RUN: <command>" runs the command with the bash tool.
const agent = `import { MockLanguageModelV4 } from "ai/test";
import { defineAgent } from "eve";

const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } };

function answer(prompt: any[]) {
  const last = prompt.findLastIndex((message) => message.role === "user");
  const text = (prompt[last]?.content ?? []).map((part: any) => part.text ?? "").join("");
  if (text.startsWith("RUN: ") && !prompt.slice(last + 1).some((message) => message.role === "tool")) {
    return { type: "tool-call" as const, toolCallId: "call_" + prompt.length, toolName: "bash", input: JSON.stringify({ command: text.slice(5) }) };
  }
  return { type: "text" as const, text: "done" };
}
const reason = (part: { type: string }) => ({ unified: part.type === "tool-call" ? "tool-calls" as const : "stop" as const, raw: undefined });

export default defineAgent({
  experimental: { workflow: { world: "@workflow/world-postgres" } },
  modelContextWindowTokens: 32_000,
  model: new MockLanguageModelV4({
    provider: "mock",
    modelId: "mock",
    doGenerate: async (options) => {
      const part = answer(options.prompt as any[]);
      return { content: [part], finishReason: reason(part), usage, warnings: [] };
    },
    doStream: async (options) => {
      const part = answer(options.prompt as any[]);
      const parts: any[] = [{ type: "stream-start", warnings: [] }, ...(part.type === "text"
        ? [{ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: part.text }, { type: "text-end", id: "t" }]
        : [part]), { type: "finish", finishReason: reason(part), usage }];
      return { stream: new ReadableStream({ start(controller) { parts.forEach((item) => controller.enqueue(item)); controller.close(); } }) };
    },
  }),
});
`;

const sandbox = `import { defineSandbox } from "eve/sandbox";
import { DockerSandbox } from "eve/sandbox/docker";

export const environment = DockerSandbox.environment();
export default defineSandbox(() => environment.open({ networkPolicy: "allow-all" }));
`;

const owner = "dev.eden.sandbox";

/** One DockerSandbox target from first deploy to destroy, through the built CLI on the real engine. */
export async function checkDockerSandbox({ engineApi, cli, fixture, scratch, env, postgres, authToken, name }) {
  const { docker, list, inspect } = engineApi;
  const project = join(scratch, "dockersandbox");
  const target = name + "-sbx";
  cpSync(fixture, project, {
    recursive: true, filter: (path) => !["node_modules", ".eden", ".eve", "schedules", "tools", "sandbox.ts"].includes(path.split("/").at(-1)),
  });
  mkdirSync(join(project, "agent", "sandbox", "workspace"), { recursive: true });
  writeFileSync(join(project, "agent", "agent.ts"), agent);
  writeFileSync(join(project, "agent", "sandbox", "sandbox.ts"), sandbox);
  writeFileSync(join(project, "agent", "sandbox", "workspace", "seed.txt"), "seeded\n");

  const envFile = async (database) => {
    await docker(["exec", postgres.postgres, "createdb", "-U", "postgres", database]);
    const path = join(scratch, database + ".env");
    writeFileSync(path, "EVE_COMPAT_AUTH_TOKEN=" + authToken + "\nWORKFLOW_POSTGRES_URL=" +
      postgres.postgresUrl.replace(/\/postgres$/u, "/" + database) + "\n", { mode: 0o600 });
    return path;
  };
  const eden = async (command, selected, extra = []) => {
    const result = await run(process.execPath, [
      cli, command, "--target", "docker", "--project", project, "--name", selected, "--json", ...extra,
    ], { cwd: project, env });
    return JSON.parse(result.stdout);
  };
  const succeeded = (result) => {
    assert(result.ok, `Eden ${result.command} failed: ${result.error?.code} ${result.error?.message}`);
    return result;
  };

  const foreign = "eve-sbx-" + randomBytes(16).toString("hex");
  const foreignImage = "eve-sandbox-template:" + name;
  const serving = await envFile("eden_sandbox");
  const other = await envFile("eden_sandbox_other");
  const flags = ["--env-file", serving, "--allow-docker-socket"];
  let destroyed = false;
  let template;
  try {
    await docker(["tag", postgresImage, foreignImage]);

    const refused = await eden("deploy", target, ["--env-file", serving]);
    assert.equal(refused.error?.code, "EVE_SANDBOX_PROVIDER");
    const first = succeeded(await eden("deploy", target, flags));

    const nonce = randomBytes(16).toString("hex");
    const response = await fetch(first.deployment.origin + "/eve/v1/session", {
      method: "POST", signal: AbortSignal.timeout(30_000),
      headers: { authorization: "Bearer " + authToken, "content-type": "application/json" },
      body: JSON.stringify({ message: "RUN: cd /workspace && python3 -c 'print(1)' && git init -q repo && npm install left-pad@1.3.0 && " +
        `cat seed.txt > out && echo ${nonce} >> out` }),
    });
    assert.equal(response.status, 202, "The sandbox session was not admitted.");
    let id;
    await withRetry(async () => {
      [id] = await list("container", [`label=${owner}`, "label=eve.sandbox.role=session"]);
      assert(id, "No sandbox container yet.");
      assert.equal(await docker(["exec", id, "cat", "/workspace/out"]), "seeded\n" + nonce);
    }, 180_000);
    const { HostConfig: limits, Name } = await inspect("container", id);
    assert.deepEqual(
      [limits.Memory, limits.NanoCpus, limits.PidsLimit, limits.CapDrop, limits.SecurityOpt],
      [536_870_912, 1_000_000_000, 256, ["ALL"], ["no-new-privileges"]],
    );

    // As plain Eve on this machine would: a session container from Eden's template, which inherits its labels.
    [template] = await list("image", [`label=${owner}`]);
    await docker(["run", "--pull=never", "-d", "--name", foreign, "--label", marker + "=" + name,
      "--label", "eve.sandbox=1", "--label", "eve.sandbox.role=session", "--entrypoint", "sleep", template, "infinity"]);
    assert.equal((await inspect("container", foreign)).Config.Labels[owner], (await inspect("container", id)).Config.Labels[owner]);

    succeeded(await eden("deploy", target, flags));
    assert((await docker(["cp", id + ":/workspace/out", "-"])).includes(nonce), "The update lost the sandbox file.");

    const second = await eden("deploy", name + "-sbx2", ["--env-file", other, "--allow-docker-socket"]);
    assert.equal(second.error?.code, "EVE_DOCKER_SANDBOX_IN_USE");

    assert.equal((await eden("destroy", target)).error?.code, "EVE_DOCKER_DELETE_DATA_REQUIRED");
    const gone = succeeded(await eden("destroy", target, ["--delete-data"]));
    destroyed = true;
    assert.deepEqual(gone.removedSandbox.containers, [Name.slice(1)], "Destroy removed other than its own session.");
    assert(gone.removedSandbox.keptTemplates.length > 0, "Destroy did not say which template it kept.");
    const survivor = await inspect("container", foreign);
    assert(survivor.State.Running, "The foreign container did not survive.");
    assert.deepEqual([...await list("container", [`label=${owner}`])], [survivor.Id], "Destroy left a sandbox container.");
    assert.deepEqual([...await list("image", [`label=${owner}`])], [template], "Destroy did not keep the template in use.");
    assert.equal((await list("volume", [`label=${owner}`])).size, 0, "Destroy left a sandbox volume.");
    await inspect("image", foreignImage);
  } finally {
    if (!destroyed) await eden("destroy", target, ["--delete-data"]).catch(() => {});
    await docker(["rm", "--force", foreign]).catch(() => {});
    await docker(["image", "rm", foreignImage]).catch(() => {});
    if (template) await docker(["image", "rm", "--force", template]).catch(() => {});
    rmSync(project, { recursive: true, force: true });
  }
}
