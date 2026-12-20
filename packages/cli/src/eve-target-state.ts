import { randomUUID } from "node:crypto";
import { dirname, join, relative } from "node:path";
import { link, lstat, mkdir, open, readFile, readlink, realpath, rename, rm, symlink } from "node:fs/promises";

import { EveCliError } from "./eve.js";

export interface EveTargetStateLayout {
  readonly artifactRoot: string;
  readonly deploymentRoot: string;
  readonly lockRoot: string;
  readonly targetRoot: string;
  readonly pointerKey: string;
  readonly generationsRoot: string;
}

export interface EveTargetLock {
  readonly path: string;
  readonly serialized: string;
}

export interface EveGenerationStateWriter {
  writeEvidence(filename: string, contents: string): Promise<void>;
  promote(): Promise<string>;
}

export interface EveTargetStateWriter {
  clear(pointer: string | undefined, namedByPointer: boolean): Promise<"changed" | "uncleared" | "ok">;
}

export function eveGenerationStateWriter(
  layout: EveTargetStateLayout,
  generationRoot: string,
): EveGenerationStateWriter {
  return {
    writeEvidence(filename, contents) {
      if (!/^[a-z0-9][a-z0-9._-]*$/u.test(filename)) {
        throw new TypeError("Evidence requires a single filename.");
      }
      return writeExclusiveEvidence(join(generationRoot, filename), contents);
    },
    promote: () => promoteEveTargetPointer(layout, generationRoot),
  };
}

export function eveTargetStateWriter(layout: EveTargetStateLayout): EveTargetStateWriter {
  return { clear: (pointer, namedByPointer) => clearEveTargetPointer(layout.targetRoot, pointer, namedByPointer) };
}

export async function acquireEveTargetLock(
  layout: EveTargetStateLayout,
  lockKey: string,
  serialize: () => string,
  busy: () => Error,
): Promise<EveTargetLock> {
  await mkdir(layout.lockRoot, { recursive: true });
  const lockPath = join(layout.lockRoot, `${lockKey}.lock`);
  const serialized = serialize();
  try {
    await writeExclusiveEvidence(lockPath, serialized);
  } catch (error: unknown) {
    const code = error as NodeJS.ErrnoException;
    if (code.code === "EEXIST") {
      throw busy();
    }
    throw error;
  }
  return { path: lockPath, serialized };
}

export async function releaseEveTargetLock(lock: EveTargetLock): Promise<boolean> {
  const observed = await readFile(lock.path, "utf8").catch(() => undefined);
  if (observed === undefined) return false;
  if (observed !== lock.serialized) return false;
  await rm(lock.path, { force: true });
  return (await lstat(lock.path).catch(() => undefined)) === undefined;
}

/**
 * Atomically re-points the target's CURRENT symlink at a promoted immutable
 * generation.
 */
async function promoteEveTargetPointer(
  layout: EveTargetStateLayout,
  generationRoot: string,
): Promise<string> {
  const { artifactRoot, deploymentRoot, targetRoot, pointerKey } = layout;
  const artifactBoundary = await realpath(artifactRoot).catch(
    () => undefined,
  );
  const generationCanonical = await realpath(generationRoot).catch(
    () => undefined,
  );
  if (
    artifactBoundary === undefined ||
    generationCanonical === undefined ||
    (
      generationCanonical !== artifactBoundary &&
      !generationCanonical.startsWith(`${artifactBoundary}/`)
    )
  ) {
    throw new EveCliError({
      code: "EVE_DEPLOY_PROMOTION_FAILED",
      message: "The immutable Eve generation escaped the Eden artifact boundary.",
      source: "generation",
    });
  }
  const generationDetails = await lstat(generationRoot).catch(() => undefined);
  if (
    generationDetails === undefined ||
    !generationDetails.isDirectory() ||
    generationDetails.isSymbolicLink()
  ) {
    throw new EveCliError({
      code: "EVE_DEPLOY_PROMOTION_FAILED",
      message: "The immutable Eve generation was unavailable for promotion.",
      source: relative(deploymentRoot, generationRoot),
    });
  }
  await mkdir(targetRoot, { recursive: true });
  const targetRootCanonical = await realpath(targetRoot).catch(() => undefined);
  if (targetRootCanonical === undefined || targetRootCanonical !== targetRoot) {
    throw new EveCliError({
      code: "EVE_DEPLOY_PROMOTION_FAILED",
      message: "The Eve target pointer directory could not be verified safely.",
      source: pointerKey,
    });
  }
  const currentPath = join(targetRoot, "CURRENT");
  const stagePath = join(
    targetRoot,
    `.CURRENT-${process.pid}-${randomUUID()}`,
  );
  await symlink(
    relative(targetRoot, generationRoot),
    stagePath,
  );
  try {
    await rename(stagePath, currentPath);
  } finally {
    await rm(stagePath, { force: true }).catch(() => undefined);
  }
  const resolved = await realpath(currentPath).catch(() => undefined);
  if (resolved !== generationCanonical) {
    throw new EveCliError({
      code: "EVE_DEPLOY_PROMOTION_FAILED",
      message: "The Eve target pointer did not resolve to the promoted generation.",
      source: pointerKey,
    });
  }
  return currentPath;
}

// An evidence file is never written in place: the content is staged beside the scanned names, synced, published by one
// exclusive hard link, and the directory is synced, before the caller's mutation is sent. A write that dies anywhere
// leaves either nothing at the final path or the complete file, plus at most one dotfile the readers skip.
export async function writeExclusiveEvidence(path: string, contents: string): Promise<void> {
  const staged = join(dirname(path), `.eden-write-${randomUUID()}.tmp`);
  try {
    const handle = await open(staged, "wx", 0o600);
    try {
      await handle.writeFile(contents, "utf8");
      await handle.sync();
    } finally {
      await handle.close().catch(() => undefined);
    }
    await link(staged, path);
  } finally {
    await rm(staged, { force: true }).catch(() => undefined);
  }
  // The link already names the file; the directory sync persists the name itself across a crash. A filesystem or
  // platform without it (an error opening a directory or syncing it) does not undo the publish.
  try {
    const directory = await open(dirname(path), "r");
    try {
      await directory.sync();
    } finally {
      await directory.close().catch(() => undefined);
    }
  } catch {
    // best effort: the exclusive link is the publish
  }
}

/**
 * What a target's CURRENT is right now: which file, and where it points.
 * Undefined when there is none. Two reads that return the same value saw
 * the same file.
 */
export async function readEveTargetPointer(targetRoot: string): Promise<string | undefined> {
  const path = join(targetRoot, "CURRENT");
  const details = await lstat(path, { bigint: true }).catch(() => undefined);
  if (details === undefined) return undefined;
  const link = details.isSymbolicLink() ? await readlink(path).catch(() => "") : "";
  return `${details.dev}:${details.ino}:${details.ctimeNs}:${link}`;
}

/**
 * True when the folders destroy reads and writes for a target are this
 * project's own: none is reached through a symlink. A folder that does not
 * exist yet passes; one that cannot be checked does not.
 */
export async function eveTargetFoldersLocal(layout: EveTargetStateLayout): Promise<boolean> {
  const { artifactRoot, deploymentRoot, lockRoot, targetRoot, generationsRoot } = layout;
  for (
    const directory of [
      artifactRoot,
      deploymentRoot,
      lockRoot,
      targetRoot,
      generationsRoot,
    ]
  ) {
    const canonical = await realpath(directory).catch((error: NodeJS.ErrnoException) =>
      error.code === "ENOENT" ? directory : undefined
    );
    if (canonical !== directory) return false;
  }
  return true;
}

export async function readEveTargetGeneration(targetRoot: string): Promise<string | undefined> {
  const current = await lstat(join(targetRoot, "CURRENT")).catch(
    () => undefined,
  );
  return current?.isSymbolicLink()
    ? await realpath(join(targetRoot, "CURRENT")).catch(() => undefined)
    : undefined;
}

/**
 * The text of a deployment evidence file, only when it is a regular file in
 * a generation directory that is itself a real directory. A symlink at
 * either place could stand another project's record in for this one's.
 */
export async function readEvidenceFile(path: string): Promise<string | undefined> {
  const [directory, file] = await Promise.all([
    lstat(dirname(path)).catch(() => undefined),
    lstat(path).catch(() => undefined),
  ]);
  if (directory?.isDirectory() !== true || file?.isFile() !== true) return undefined;
  return readFile(path, "utf8").catch(() => undefined);
}

async function clearEveTargetPointer(
  targetRoot: string,
  pointer: string | undefined,
  namedByPointer: boolean,
): Promise<"changed" | "uncleared" | "ok"> {
  const currentPath = join(targetRoot, "CURRENT");
  // Only the CURRENT that named the record just destroyed is cleared. A
  // check and an unlink are two steps, so a writer outside Eden's lock can
  // still slip between them; see docs/how-it-works.md.
  if (
    await realpath(targetRoot).catch(() => targetRoot) !== targetRoot ||
    await readEveTargetPointer(targetRoot) !== pointer
  ) return "changed";
  // A file at CURRENT that did not name the record is not Eden's to remove.
  if (namedByPointer) await rm(currentPath, { force: true });
  const gone = await lstat(currentPath).catch(() => undefined);
  return namedByPointer && gone !== undefined ? "uncleared" : "ok";
}
