import { statfs } from "node:fs/promises";

import { MiB } from "./protocol.mjs";

export const diskThresholds = Object.freeze({ version: 1, minBytes: 1024 * MiB, minInodes: 16_384 });

export async function diskAvailable(path, stats = statfs) {
  const fs = await stats(path, { bigint: true });
  return fs.bavail * fs.bsize >= BigInt(diskThresholds.minBytes) &&
    (fs.files === 0n || fs.ffree >= BigInt(diskThresholds.minInodes));
}
