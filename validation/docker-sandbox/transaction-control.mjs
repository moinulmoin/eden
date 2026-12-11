import assert from "node:assert/strict";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";

export function control(path) {
  const config = JSON.parse(readFileSync(path, "utf8"));
  const plan = () => JSON.parse(readFileSync(config.plan, "utf8"));
  const events = () => existsSync(config.journal) ? readFileSync(config.journal, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  const record = (event) => appendFileSync(config.journal, JSON.stringify({ call: plan().call, ...event }) + "\n", { mode: 0o600 });
  function before(key, details = {}) {
    const selected = plan();
    const ordinal = 1 + events().filter((event) => event.call === selected.call && event.event === "checkpoint" && event.when === "before" && event.key === key).length;
    const point = { key, ordinal };
    record({ event: "checkpoint", when: "before", ...point, ...details });
    return point;
  }
  const after = (point, details = {}) => record({ event: "checkpoint", when: "after", ...point, ...details });
  function claim(point, when) {
    const selected = plan();
    const faults = selected.faults ?? (selected.fault ? [selected.fault] : []);
    const index = faults.findIndex((fault) => fault.key === point.key && fault.ordinal === point.ordinal && fault.when === when);
    const fault = faults[index], fired = index === 0 ? config.fired : config.fired + "." + index;
    if (!fault || existsSync(fired)) return undefined;
    try { writeFileSync(fired, JSON.stringify({ ...point, when, action: fault.action }) + "\n", { flag: "wx", mode: 0o600 }); }
    catch (error) { if (error.code === "EEXIST") return undefined; throw error; }
    record({ event: "fault", ...point, when, action: fault.action });
    return fault;
  }
  return { config, plan, events, record, before, after, claim };
}

export function normalizedEvidence(path) {
  const marker = "/.eden/eve-deploy/providers/docker/";
  if (typeof path !== "string" || !path.includes(marker)) return undefined;
  const relative = path.slice(path.indexOf(marker) + marker.length);
  if (/^locks\/[^/]+\.lock$/u.test(relative)) return "lock";
  if (relative === "locks" || /^targets\/[^/]+$/u.test(relative)) return "directory/target";
  const directory = /^targets\/[^/]+\/(generations|preparations|destroys)(?:\/[^/]+)?$/u.exec(relative);
  if (directory) return "directory/" + directory[1];
  if (/^targets\/[^/]+\/(?:\.CURRENT-[^/]+|CURRENT)$/u.test(relative)) return "CURRENT";
  const generation = /^targets\/[^/]+\/generations\/[^/]+\/([^/]+\.(?:json|ndjson))$/u.exec(relative);
  const file = (name) => name.replaceAll(/-(?:[a-f0-9]{64}|[a-f0-9]{32})(?=-|\.)/gu, "-identity");
  if (generation) return "generation/" + file(generation[1]);
  const journal = /^targets\/[^/]+\/(preparations|destroys)\/[^/]+\/([^/]+\.(?:json|ndjson))$/u.exec(relative);
  return journal ? journal[1] + "/" + file(journal[2]) : undefined;
}

export function recoveryResult(value) {
  if (value.ok) return "completed";
  assert.match(value.error?.remediation ?? "", /transaction-driver\.mjs destroy/u,
    "An intentionally unrecoverable transaction must name the internal destroy command, after resolving locks and reservation evidence.");
  return value.error.code === "EVE_DEPLOY_BUSY" ? "lock-refusal" : "evidence-refusal";
}

export function assertLedgerLast(events, name) {
  const ledger = events.findIndex((event) => event.event === "checkpoint" && event.when === "after" && event.exit === 0 && event.key === "engine:volume:rm:ledger");
  assert.ok(ledger >= 0, "Destroy must remove its exact ledger.");
  const releases = events.slice(ledger + 1).filter((event) => event.event === "checkpoint" && /^engine:(?:rm|container:rm|volume:rm|network:rm):/u.test(event.key));
  assert.ok(releases.every((event) => event.key === "engine:rm:reservation"), "The ledger must be the last non-image target deletion, except its exact reservation release.");
  assert.ok(releases.filter((event) => event.when === "before").length <= 1 && releases.filter((event) => event.when === "after").length <= 1,
    "The exact reservation release must not be repeated.");
  for (const release of releases) {
    assert.match(release.ref ?? "", /^[a-f0-9]{64}$/u);
    const receipt = events.slice(0, ledger).find((event) => event.event === "resource" && event.kind === "container" && event.role === "reservation" && event.id === release.ref);
    assert.ok(receipt?.name && receipt.labels?.["dev.eden.name"] === name && receipt.labels["dev.eden.role"] === "reservation" && receipt.labels["dev.eden.manager"] === "eden",
      "A late reservation release requires its exact target creation receipt.");
    assert.match(receipt.labels["dev.eden.reservation"] ?? "", /^[a-f0-9]{32}$/u);
  }
}
