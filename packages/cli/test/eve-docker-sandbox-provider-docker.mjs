#!/usr/bin/env node
import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

const root = dirname(process.argv[1]);
const args = process.argv.slice(2);
appendFileSync(join(root, "wire.ndjson"), `${JSON.stringify({ args })}\n`);
let stdin = "";
for await (const chunk of process.stdin) stdin += chunk;
const emit = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const statePath = join(root, "broker.json");
if (args.includes("/opt/eden-sandbox/admin.mjs")) {
  const operation = args.at(-1);
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const status = () => ({ epoch: state.epoch, admission: state.admission, reconciled: state.reconciled, active: 0 });
  if (["reconcile", "canaries", "fence", "drain", "admit"].includes(operation)) {
    state.epoch += 1;
    state.admission = operation === "admit" ? "open" : operation === "canaries" ? "canaries" : "fenced";
    if (operation === "reconcile") state.reconciled = true;
    if (operation === "canaries") {
      state.canaries = JSON.parse(stdin).sessions.map((session, index) => ({
        version: 1, hash: createHash("sha256").update(JSON.stringify([state.instance, "eden-docker", session])).digest("hex"),
        birth: String(index + 1).repeat(32), templateKey: "a".repeat(64), phase: "ended", volume: "removed",
        worker: { stage: "removed", birth: String(index + 3).repeat(32), imageId: state.workerImageId,
          proxyBirth: state.egress === "none" ? null : state.proxyIpcBirth, id: String(index + 5).repeat(64) },
      }));
      state.retained ??= [];
      for (const retained of state.retainedWorkspaces ?? []) {
        const hash = createHash("sha256").update(JSON.stringify([state.instance, "eden-docker", "retained:" + retained.key])).digest("hex");
        state.retained.push({ version: 1, hash, birth: retained.birth, templateKey: "a".repeat(64), phase: "ready", volume: "created",
          worker: { stage: "removed", birth: String(3).repeat(32), imageId: state.workerImageId,
            proxyBirth: state.egress === "none" ? null : state.proxyIpcBirth, id: String(5).repeat(64) } });
        appendFileSync(join(root, "workspaces.ndjson"), `${JSON.stringify({ name: `eden-docker-workspace-${state.key}-${state.instance}-${hash}`,
          labels: { ...Object.fromEntries(Object.entries(state.labels).filter(([key]) => key !== "dev.eden.role")), "dev.eden.role": "workspace",
            "dev.eden.birth": retained.birth, "dev.eden.session": hash } })}\n`);
      }
    }
    writeFileSync(statePath, JSON.stringify(state));
    emit(status());
  } else if (operation === "status") emit(status());
  else if (operation === "promotion") emit({ version: 1, ...status(), canaries: state.canaries });
  else if (operation === "disk") emit({ version: 1, minBytes: 1073741824, minInodes: 16384 });
  else process.exitCode = 1;
} else if (args.includes("start") && args.includes("--attach")) {
  if (stdin.length === 0) emit({ version: 1, minBytes: 1073741824, minInodes: 16384 });
  else {
    const identity = JSON.parse(stdin);
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    const rows = [...state.canaries, ...(state.retained ?? [])];
    emit({ type: "ledger", version: 1, identity, epoch: state.epoch, admission: state.admission, canaries: state.canaries.map((row) => row.hash) });
    for (const row of rows) emit({ type: "session", row });
    emit({ type: "complete", records: rows.length });
  }
} else if (args.some((arg) => arg.includes("checkProxyReady"))) {
  process.exitCode = 0;
} else if (args.some((arg) => arg.includes("node:dns/promises"))) {
  emit({ version: 1, addresses: [{ address: "192.0.2.42", port: 5432 }] });
} else {
  process.stderr.write("The provider fixture refused an unsupported Docker command.\n");
  process.exitCode = 1;
}
