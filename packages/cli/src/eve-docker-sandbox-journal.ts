import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

import { dockerFailure, unproven } from "./eve-docker-engine.js";
import { verifyDockerLayout } from "./eve-docker-state.js";
import { eveGenerationStateWriter, type EveGenerationStateWriter, type EveTargetStateLayout } from "./eve-target-state.js";

const ENTRY = /^(?:[a-z][a-z0-9-]{0,119}|[0-9a-f]{64})\.(?:json|ndjson)$/u;
export const MAX_SANDBOX_EVIDENCE_BYTES = 1024 * 1024;

function boundedEvidence(data: string): string {
  if (Buffer.byteLength(data) > MAX_SANDBOX_EVIDENCE_BYTES) throw dockerFailure("EVE_DOCKER_SANDBOX_LIMIT",
    "The sandbox journal exceeds its bounded private evidence capacity.",
    "Preserve the target and evidence. Resolve the journal capacity with the maintainer before retrying; do not delete recorded history or ledger entries.");
  return data;
}

export async function sandboxJournalDirectory(layout: EveTargetStateLayout, root: string): Promise<void> {
  await verifyDockerLayout(layout);
  if (!root.startsWith(`${layout.targetRoot}/`)) unproven("The sandbox journal is outside its target.");
  for (let path = root; path !== layout.targetRoot; path = dirname(path)) {
    const details = await lstat(path).catch(() => undefined);
    if (details?.isDirectory() !== true || await realpath(path).catch(() => "") !== path) {
      unproven("The sandbox journal crosses a missing directory or symlink.");
    }
  }
}

export async function syncSandboxDirectory(path: string): Promise<void> {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (!(await handle.stat()).isDirectory()) unproven("The sandbox durability boundary is not a directory.");
    await handle.sync();
  } finally {
    await handle.close();
  }
}

export async function readSandboxEvidence(
  layout: EveTargetStateLayout,
  root: string,
  filename: string,
  durable = false,
): Promise<Record<string, unknown> | undefined> {
  if (!ENTRY.test(filename) || !filename.endsWith(".json")) unproven("The sandbox evidence name is invalid.");
  await sandboxJournalDirectory(layout, root);
  const path = join(root, filename);
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    return unproven("The sandbox evidence cannot be opened safely.");
  });
  if (handle === undefined) return undefined;
  try {
    const details = await handle.stat();
    if (!details.isFile() || details.nlink !== 1 || (details.mode & 0o077) !== 0 || details.size > MAX_SANDBOX_EVIDENCE_BYTES) {
      unproven("The sandbox evidence is not a bounded private regular file.");
    }
    const value: unknown = JSON.parse(await handle.readFile("utf8"));
    if (durable) await handle.sync();
    const after = await lstat(path);
    if (!after.isFile() || after.dev !== details.dev || after.ino !== details.ino || after.size !== details.size ||
      after.mtimeMs !== details.mtimeMs || after.ctimeMs !== details.ctimeMs) throw new Error();
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch {
    return unproven("The sandbox evidence is unreadable or malformed.");
  } finally {
    await handle.close();
  }
}

export function sandboxGenerationWriter(layout: EveTargetStateLayout, root: string): EveGenerationStateWriter {
  return {
    async writeEvidence(filename, data) {
      if (!ENTRY.test(filename)) unproven("The sandbox evidence name is invalid.");
      boundedEvidence(data);
      await sandboxJournalDirectory(layout, root);
      const handle = await open(join(root, filename), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await syncSandboxDirectory(root);
    },
    async promote() {
      await sandboxJournalDirectory(layout, root);
      if (dirname(root) !== layout.generationsRoot) unproven("Only a deployment generation can become CURRENT.");
      await syncSandboxDirectory(root);
      await syncSandboxDirectory(layout.generationsRoot);
      await syncSandboxDirectory(layout.targetRoot);
      const pointer = await eveGenerationStateWriter(layout, root).promote();
      await syncSandboxDirectory(layout.targetRoot);
      return pointer;
    },
  };
}

export async function createSandboxJournal(
  layout: EveTargetStateLayout,
  category: "preparations" | "destroys",
  nonce: string,
  intent: unknown,
): Promise<{ root: string; writer: EveGenerationStateWriter }> {
  if (!/^[a-f0-9]{32}$/u.test(nonce)) unproven("The sandbox journal nonce is invalid.");
  const contents = boundedEvidence(`${JSON.stringify(intent)}\n`);
  await verifyDockerLayout(layout);
  const parent = join(layout.targetRoot, category);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await sandboxJournalDirectory(layout, parent);
  await syncSandboxDirectory(layout.targetRoot);
  const root = join(parent, nonce);
  await mkdir(root, { mode: 0o700 });
  await sandboxJournalDirectory(layout, root);
  await syncSandboxDirectory(parent);
  const writer = sandboxGenerationWriter(layout, root);
  await writer.writeEvidence("intent.json", contents);
  return { root, writer };
}

export function sandboxEvidence(writer: EveGenerationStateWriter, name: string, value: unknown): Promise<void> {
  return writer.writeEvidence(`${name}.json`, boundedEvidence(`${JSON.stringify(value)}\n`));
}

export async function sandboxJournalEntries(layout: EveTargetStateLayout, category: "generations" | "destroys" | "preparations"): Promise<readonly string[]> {
  await verifyDockerLayout(layout);
  const parent = category === "generations" ? layout.generationsRoot : join(layout.targetRoot, category);
  const names = await readdir(parent).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    return unproven("The sandbox journal inventory is unreadable.");
  });
  const roots: string[] = [];
  for (const name of names.sort()) {
    if (!(category === "generations" ? /^(?:docker-[a-f0-9]{32}|preflight-[a-f0-9-]{36})$/u : /^[a-f0-9]{32}$/u).test(name)) {
      unproven("The sandbox journal contains an unexpected entry.");
    }
    const root = join(parent, name);
    await sandboxJournalDirectory(layout, root);
    roots.push(root);
  }
  return roots;
}
