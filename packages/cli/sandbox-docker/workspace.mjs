import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, rename, rmdir, unlink } from "node:fs/promises";

import { ROOT, TRANSFER_LIMIT, SandboxError, absolutePath, base64, nonce, requireThat } from "./protocol.mjs";

const DIR = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;
const fdPath = (handle) => `/proc/self/fd/${handle.fd}`;
const childPath = (dir, name) => Buffer.concat([Buffer.from(`${fdPath(dir)}/`), Buffer.from(name)]);

export async function directory(path, create = false) {
  requireThat(absolutePath(path), "IO");
  let dir = await open(ROOT, DIR);
  try {
    for (const part of path === ROOT ? [] : path.slice(ROOT.length + 1).split("/")) {
      const child = childPath(dir, part);
      if (create) await mkdir(child, { mode: 0o700 }).catch((error) => {
        if (error.code !== "EEXIST") throw error;
      });
      const next = await open(child, DIR);
      await dir.close();
      dir = next;
    }
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

async function withParent(path, create, operate) {
  requireThat(absolutePath(path) && path !== ROOT, "IO");
  const cut = path.lastIndexOf("/");
  const parent = await directory(path.slice(0, cut), create);
  try {
    return await operate(parent, childPath(parent, path.slice(cut + 1)));
  } finally {
    await parent.close();
  }
}

async function read(path) {
  try {
    return await withParent(path, false, async (_dir, target) => {
      const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await file.stat();
        requireThat(info.isFile(), "IO");
        requireThat(info.size <= TRANSFER_LIMIT, "LIMIT");
        const chunks = [];
        let size = 0;
        for await (const chunk of file.createReadStream({ autoClose: false })) {
          size += chunk.length;
          requireThat(size <= TRANSFER_LIMIT, "LIMIT");
          chunks.push(chunk);
        }
        return { data: Buffer.concat(chunks, size).toString("base64") };
      } finally {
        await file.close();
      }
    });
  } catch (error) {
    if (error.code === "ENOENT") return { data: null };
    throw error;
  }
}

async function write(path, bytes) {
  return withParent(path, true, async (parent, target) => {
    const before = await lstat(target).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
    requireThat(!before || before.isFile(), "IO");
    const temporary = childPath(parent, `.eden-write-${nonce()}`);
    const file = await open(temporary, "wx", 0o600);
    try {
      try {
        await file.writeFile(bytes);
        if (before) await file.chmod(before.mode & 0o777);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, target);
      await parent.sync();
    } catch (error) {
      await unlink(temporary).catch(() => {});
      throw error;
    }
  });
}

async function remove(target, recursive, budget, depth = 0) {
  requireThat(--budget.left >= 0 && depth <= 64, "LIMIT");
  if (!(await lstat(target)).isDirectory()) {
    await unlink(target);
    return;
  }
  if (recursive) {
    const dir = await open(target, DIR);
    try {
      for await (const entry of await opendir(fdPath(dir), { encoding: "buffer" })) {
        await remove(childPath(dir, entry.name), true, budget, depth + 1);
      }
    } finally {
      await dir.close();
    }
  }
  await rmdir(target);
}

export async function workspaceOperation({ op, path, files, force, recursive }) {
  try {
    if (op === "readFile") return await read(path);
    if (op === "writeFiles") {
      let remaining = TRANSFER_LIMIT;
      for (const file of files) {
        const bytes = base64(file.data, remaining);
        remaining -= bytes.length;
        await write(file.path, bytes);
      }
    } else if (op === "removePath") {
      try {
        await withParent(path, false, (_parent, target) => remove(target, recursive, { left: 8192 }));
      } catch (error) {
        if (!(force && error.code === "ENOENT")) throw error;
      }
    } else {
      throw new SandboxError("IO");
    }
    return {};
  } catch (error) {
    return { error: error instanceof SandboxError && error.kind === "LIMIT" ? "LIMIT" : "IO" };
  }
}
