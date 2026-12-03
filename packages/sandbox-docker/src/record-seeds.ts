import { Buffer } from "node:buffer";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxPrepareContext } from "eve/sandbox/provider";
import { MAX_FILE_BYTES, MAX_FILES, validPath } from "./rpc.js";
import { sandboxError } from "./errors.js";

const HOME_PROBE = `printf '%s\\n' "$HOME"`;
const RECORDING_WORKSPACE = "/eden-workspace-seeds";
const HOME = "/workspace/.home";
const SKILL_ROOT = `${HOME}/.agents/skills`;

export const PROVIDER = "eden-docker";
export type Egress = "none" | "registries" | "public";

export async function prepareTemplate(
  context: SandboxPrepareContext,
  egress: Egress,
) {
  const files = new Map<string, {
    root: "workspace" | "skills"; path: string; size: number; sha256: string; data: string;
  }>();
  let totalBytes = 0;
  const unavailable = () => { throw sandboxError("POLICY"); };
  if ((await context.files.list()).some((path) => /(?:^|\/)Dockerfile(?:[.]|$)|[.]Dockerfile$/iu.test(path))) {
    return unavailable();
  }
  await context.populate({
    workspaceRoot: RECORDING_WORKSPACE,
    async spawn({ command }) {
      if (command !== HOME_PROBE) return unavailable();
      const stdout = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Buffer.from(`${HOME}\n`));
          controller.close();
        },
      });
      const stderr = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
      return { stdout, stderr, wait: async () => ({ exitCode: 0 }), async kill() {} };
    },
    async writeFiles({ files: batch }) {
      for (const { path: absolute, content } of batch) {
        const root = absolute.startsWith(`${SKILL_ROOT}/`) ? "skills" : "workspace";
        const path = absolute.slice((root === "skills" ? SKILL_ROOT : RECORDING_WORKSPACE).length + 1);
        const destination = root === "skills" ? `${SKILL_ROOT}/${path}` : `/workspace/${path}`;
        if (!absolute.startsWith(root === "skills" ? `${SKILL_ROOT}/` : `${RECORDING_WORKSPACE}/`) ||
          !validPath(destination) || (root === "workspace" && (path === ".home" || path.startsWith(".home/"))) ||
          files.has(destination)) return unavailable();
        totalBytes += content.byteLength;
        if (files.size >= MAX_FILES || totalBytes > MAX_FILE_BYTES) throw sandboxError("LIMIT");
        files.set(destination, {
          root, path, size: content.byteLength,
          sha256: createHash("sha256").update(content).digest("hex"),
          data: Buffer.from(content).toString("base64"),
        });
      }
    },
    readFile: unavailable,
    removePath: unavailable,
    stop: unavailable,
  });
  for (const destination of files.keys()) {
    for (let slash = destination.lastIndexOf("/"); slash > 0; slash = destination.lastIndexOf("/", slash - 1)) {
      if (files.has(destination.slice(0, slash))) return unavailable();
    }
  }
  const templateKey = context.templateKey({ provider: PROVIDER, protocol: 1, egress });
  if (!/^[0-9a-f]{64}$/u.test(templateKey)) return unavailable();
  const descriptor = {
    provider: PROVIDER,
    version: 1 as const,
    templateKey,
    egress,
    seeds: [...files].sort(([a], [b]) => Buffer.compare(Buffer.from(a), Buffer.from(b))).map(([, seed]) => seed),
  };
  const directory = join(context.storagePath, PROVIDER, "templates", templateKey);
  await mkdir(directory, { recursive: true });
  const staged = join(directory, `descriptor-${randomUUID()}.tmp`);
  try {
    await writeFile(staged, `${JSON.stringify(descriptor)}\n`, { flag: "wx" });
    await rename(staged, join(directory, "descriptor.json"));
  } finally {
    await rm(staged, { force: true });
  }
  return descriptor;
}
