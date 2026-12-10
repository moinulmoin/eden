import { constants } from "node:fs";
import { lstat, open, opendir, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import { CANARY_LIMIT, HASH, IDENTITY_FIELDS, IMAGE, NONCE, SESSION_LIMIT, WORKER_LIMIT, SandboxError, fields, identityOf, matches,
  nonce, parseJson, requireThat, validateIdentity } from "./protocol.mjs";

const metaKeys = [...IDENTITY_FIELDS, "epoch", "admission", "canaries"];
const rowKeys = ["version", "hash", "birth", "phase", "templateKey", "volume", "worker"];
const filename = (hash) => `session-${hash}.json`;
const unchanged = (before, after) => before.dev === after.dev && before.ino === after.ino &&
  before.size === after.size && before.mtimeNs === after.mtimeNs && before.ctimeNs === after.ctimeNs;

async function readEntry(root, name) {
  const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat({ bigint: true });
    requireThat(stat.isFile() && stat.nlink === 1n && stat.size <= 8192n, "INDETERMINATE");
    const buf = Buffer.alloc(Number(stat.size));
    let offset = 0;
    while (offset < buf.length) {
      const { bytesRead } = await file.read(buf, offset, buf.length - offset, offset);
      requireThat(bytesRead > 0, "INDETERMINATE");
      offset += bytesRead;
    }
    const after = await lstat(join(root, name), { bigint: true });
    requireThat(after.isFile() && unchanged(stat, after), "INDETERMINATE");
    const entry = parseJson(buf, "INDETERMINATE");
    requireThat(buf.equals(Buffer.from(`${JSON.stringify(entry)}\n`)), "INDETERMINATE");
    return entry;
  } finally {
    await file.close();
  }
}

function verifyRow(value, hash, egress) {
  requireThat(fields(value, rowKeys) && value.version === 1 && value.hash === hash && matches(hash, HASH), "INDETERMINATE");
  if (value.birth === null) {
    requireThat(value.phase === "ended" && value.volume === null && value.worker === null && value.templateKey === null, "INDETERMINATE");
    return;
  }
  const phases = {
    creating: ["intent", "created", "not-created"], ready: ["created"],
    ending: ["created", "removed", "not-created"], ended: ["removed", "not-created"],
  };
  requireThat(matches(value.birth, NONCE) && matches(value.templateKey, HASH) &&
    typeof value.phase === "string" && Object.hasOwn(phases, value.phase) &&
    phases[value.phase].includes(value.volume), "INDETERMINATE");
  if (value.worker === null) {
    requireThat(value.phase !== "ready", "INDETERMINATE");
  } else {
    const worker = value.worker;
    requireThat(fields(worker, ["stage", "birth", "imageId", "proxyBirth", "id"]) && matches(worker.birth, NONCE) &&
      matches(worker.imageId, IMAGE) && (egress === "none" ? worker.proxyBirth === null : matches(worker.proxyBirth, NONCE)) &&
      (["intent", "not-created"].includes(worker.stage) ? worker.id === null :
        ["created", "removed"].includes(worker.stage) && matches(worker.id, HASH)) &&
      (value.volume === "created" || (value.volume === "removed" && ["removed", "not-created"].includes(worker.stage))) &&
      (worker.stage !== "intent" || value.phase === "creating" || value.phase === "ready"), "INDETERMINATE");
  }
}

export const hasCreateIntent = (row) => row.volume === "intent" || row.worker?.stage === "intent";
export const retainsWorkspace = (row) => row.phase !== "ended" && row.volume !== "not-created";
export const reservesWorker = (row) => row.worker?.stage === "created" || row.worker?.stage === "intent";

export function requireReceipts(row) {
  requireThat(!hasCreateIntent(row), "INDETERMINATE");
}

async function* scan(root, identity, initialize) {
  validateIdentity(identity);
  const directory = await open(root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const before = await directory.stat({ bigint: true });
    const stored = await readEntry(root, "identity.json").catch((error) => {
      if (initialize && error.code === "ENOENT") return undefined;
      throw error;
    });
    const meta = stored === undefined ? { ...identity, epoch: 0, admission: "fenced", canaries: [] } : stored;
    requireThat(fields(meta, metaKeys), "INDETERMINATE");
    const recordedIdentity = validateIdentity(identityOf(meta), "INDETERMINATE");
    requireThat(IDENTITY_FIELDS.every((field) => recordedIdentity[field] === identity[field]), "OWNERSHIP");
    requireThat(Number.isSafeInteger(meta.epoch) && meta.epoch >= (stored === undefined ? 0 : 1) &&
      ["fenced", "canaries", "open"].includes(meta.admission) &&
      Array.isArray(meta.canaries) && meta.canaries.length <= CANARY_LIMIT &&
      (meta.admission !== "canaries" || meta.canaries.length > 0) &&
      (meta.admission !== "open" || meta.canaries.length === 0) &&
      meta.canaries.every((hash) => matches(hash, HASH)) && new Set(meta.canaries).size === meta.canaries.length, "INDETERMINATE");
    yield meta;
    let retained = 0;
    let workers = 0;
    let canaryWorkers = 0;
    const ids = new Set();
    for await (const entry of await opendir(root)) {
      if (entry.name === "identity.json" || entry.name === "boot.json" || entry.name === ".writer.lock") {
        requireThat(entry.isFile(), "INDETERMINATE");
        continue;
      }
      if (initialize && stored !== undefined && /^\.pending-[a-f0-9]{32}$/u.test(entry.name)) {
        const staged = await lstat(join(root, entry.name), { bigint: true });
        requireThat(staged.isFile() && staged.nlink === 1n && staged.size <= 8192n, "INDETERMINATE");
        continue;
      }
      const match = /^session-([a-f0-9]{64})\.json$/u.exec(entry.name);
      requireThat(stored !== undefined && entry.isFile() && match, "INDETERMINATE");
      const row = await readEntry(root, entry.name);
      verifyRow(row, match[1], meta.egress);
      if (retainsWorkspace(row)) requireThat(++retained <= SESSION_LIMIT + CANARY_LIMIT, "INDETERMINATE");
      if (reservesWorker(row)) {
        if (meta.canaries.includes(row.hash)) requireThat(++canaryWorkers <= CANARY_LIMIT, "INDETERMINATE");
        else requireThat(++workers <= WORKER_LIMIT, "INDETERMINATE");
        if (row.worker.id !== null) {
          requireThat(!ids.has(row.worker.id), "INDETERMINATE");
          ids.add(row.worker.id);
        }
      }
      yield row;
    }
    const after = await lstat(root, { bigint: true });
    requireThat(after.isDirectory() && unchanged(before, after), "INDETERMINATE");
  } finally {
    await directory.close();
  }
}

export async function* inventory(root, identity) {
  let records = 0;
  for await (const entry of scan(root, identity, false)) {
    if (Object.hasOwn(entry, "epoch")) {
      const { epoch, admission, canaries } = entry;
      yield { type: "ledger", version: 1, identity: identityOf(entry), epoch, admission, canaries };
    } else {
      records++;
      yield { type: "session", row: entry };
    }
  }
  yield { type: "complete", records };
}

export class Ledger {
  static async open(root, config) {
    let meta;
    const rows = new Map();
    for await (const entry of scan(root, identityOf(config), true)) {
      if (meta === undefined) meta = entry;
      else rows.set(entry.hash, entry);
    }
    const ledger = new Ledger(root, meta, rows);
    ledger.bootAdmission = meta.admission;
    ledger.interruptedWrite = (await readdir(root)).some((name) => name.startsWith(".pending-"));
    await ledger.admission("fenced");
    return ledger;
  }

  constructor(root, meta, rows) {
    this.root = root;
    this.meta = meta;
    this.rows = rows;
    this.failed = false;
    this.closed = false;
  }

  async close() {
    this.closed = true;
    await this.writing;
    requireThat(!this.failed, "INDETERMINATE");
  }

  save(name, value) {
    requireThat(!this.closed, "FENCED");
    requireThat(!this.failed && !this.writing, "INDETERMINATE");
    const writing = this.saveEntry(name, value).finally(() => { this.writing = undefined; });
    this.writing = writing;
    return writing;
  }

  async saveEntry(name, value) {
    const temporary = join(this.root, `.pending-${nonce()}`);
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(`${JSON.stringify(value)}\n`);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, join(this.root, name));
      const directory = await open(this.root, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    } catch {
      this.failed = true;
      await unlink(temporary).catch(() => {});
      throw new SandboxError("INDETERMINATE");
    }
  }

  async admission(admission, canaries = admission === "fenced" ? this.meta.canaries : []) {
    const epoch = this.meta.epoch + 1;
    requireThat(Number.isSafeInteger(epoch), "INDETERMINATE");
    const meta = { ...this.meta, epoch, admission, canaries };
    await this.save("identity.json", meta);
    this.meta = meta;
  }

  async bootReceipt() {
    requireThat(this.meta.admission === "fenced", "INDETERMINATE");
    await this.save("boot.json", { version: 1, epoch: this.meta.epoch + 1, admission: "open", sessions: this.rows.size });
    await this.admission("open");
  }

  async write(row, changes = {}) {
    const changed = { ...row, ...changes };
    verifyRow(changed, changed.hash, this.meta.egress);
    await this.save(filename(changed.hash), changed);
    this.rows.set(changed.hash, changed);
    return changed;
  }
}
