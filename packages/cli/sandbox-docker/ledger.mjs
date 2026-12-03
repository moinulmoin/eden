import { constants } from "node:fs";
import { open, readdir, rename, unlink } from "node:fs/promises";
import { join } from "node:path";

import { HASH, IMAGE, NONCE, SandboxError, fields, matches, nonce, parseJson, requireThat } from "./protocol.mjs";

const axis = ["version", "engineId", "projectId", "environment", "name", "instance", "egress"];
const metaKeys = [...axis, "epoch", "admission", "canaries"];
const rowKeys = ["version", "hash", "birth", "phase", "templateKey", "volume", "worker"];
const filename = (hash) => `session-${hash}.json`;

async function readEntry(root, name) {
  const file = await open(join(root, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    requireThat(stat.isFile() && stat.size <= 8192, "INDETERMINATE");
    return parseJson(await file.readFile(), "INDETERMINATE");
  } finally {
    await file.close();
  }
}

function verifyRow(value, hash, egress) {
  requireThat(fields(value, rowKeys) && value.version === 1 && value.hash === hash, "INDETERMINATE");
  if (value.birth === null) {
    requireThat(value.phase === "ended" && value.volume === null && value.worker === null && value.templateKey === null, "INDETERMINATE");
    return;
  }
  const phases = { creating: ["intent", "created"], ready: ["created"], ending: ["created", "removed"], ended: ["removed"] };
  requireThat(matches(value.birth, NONCE) && matches(value.templateKey, HASH) && Object.hasOwn(phases, value.phase) &&
    phases[value.phase].includes(value.volume), "INDETERMINATE");
  if (value.worker !== null) {
    const worker = value.worker;
    requireThat(fields(worker, ["stage", "birth", "imageId", "proxyBirth", "id"]) && matches(worker.birth, NONCE) &&
      matches(worker.imageId, IMAGE) && (egress === "none" ? worker.proxyBirth === null : matches(worker.proxyBirth, NONCE)) &&
      (worker.stage === "intent" ? worker.id === null : ["created", "removed"].includes(worker.stage) && matches(worker.id, HASH)) &&
      (worker.stage === "removed" || value.volume === "created"), "INDETERMINATE");
  }
}

export class Ledger {
  static async open(root, config) {
    const identity = Object.fromEntries(axis.map((field) => [field, config[field]]));
    const entries = await readdir(root);
    const rows = new Map();
    for (const name of entries) {
      if (name === "identity.json" || name === ".writer.lock" || /^\.pending-[a-f0-9]{32}$/u.test(name)) continue;
      const match = /^session-([a-f0-9]{64})\.json$/u.exec(name);
      requireThat(match, "INDETERMINATE");
      const row = await readEntry(root, name);
      verifyRow(row, match[1], config.egress);
      rows.set(row.hash, row);
    }
    const exists = entries.includes("identity.json");
    requireThat(exists || (rows.size === 0 && !entries.some((name) => name.startsWith(".pending-"))), "INDETERMINATE");
    const meta = exists ? await readEntry(root, "identity.json") : { ...identity, epoch: 0, admission: "fenced", canaries: [] };
    requireThat(fields(meta, metaKeys) && axis.every((field) => meta[field] === identity[field]), "OWNERSHIP");
    requireThat(Number.isSafeInteger(meta.epoch) && meta.epoch >= 0 && ["fenced", "canaries", "open"].includes(meta.admission) &&
      Array.isArray(meta.canaries) && meta.canaries.length <= 2 &&
      (meta.admission !== "canaries" || meta.canaries.length > 0) &&
      (meta.admission !== "open" || meta.canaries.length === 0) &&
      meta.canaries.every((hash) => matches(hash, HASH)) && new Set(meta.canaries).size === meta.canaries.length, "INDETERMINATE");
    const ledger = new Ledger(root, meta, rows);
    await ledger.admission("fenced");
    return ledger;
  }

  constructor(root, meta, rows) {
    this.root = root;
    this.meta = meta;
    this.rows = rows;
    this.failed = false;
  }

  async save(name, value) {
    requireThat(!this.failed, "INDETERMINATE");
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

  async write(row, changes = {}) {
    const changed = { ...row, ...changes };
    verifyRow(changed, changed.hash, this.meta.egress);
    await this.save(filename(changed.hash), changed);
    this.rows.set(changed.hash, changed);
    return changed;
  }
}
