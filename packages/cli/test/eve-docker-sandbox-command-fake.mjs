#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

const root = dirname(process.argv[1]);
const args = process.argv.slice(2);
appendFileSync(join(root, "requests.ndjson"), `${JSON.stringify({ args, envNames: Object.keys(process.env).sort() })}\n`);
const config = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
const pinned = args[0] === "--host" && args[1] === config.socket;
const kind = args[2];
const absentInspect = pinned && config.absent === true && /^(?:container|network|volume|image)$/u.test(kind ?? "") &&
  args[3] === "inspect" && args[4] === "--format" && args.length === 7;
if (pinned && kind === "info") {
  process.stdout.write(config.info);
} else if (absentInspect) {
  // The daemon names a missing image by an untagged repository name with its default tag.
  const reference = args[6];
  const named = kind === "image" && !/^[a-f0-9]{64}$/u.test(reference) && !/[@:]/u.test(reference.slice(reference.lastIndexOf("/") + 1));
  process.stdout.write("\n");
  process.stderr.write(`Error response from daemon: ${kind === "network" ? `network ${reference} not found` : kind === "volume" ? `get ${reference}: no such volume` :
    `No such ${kind}: ${reference}${named ? ":latest" : ""}`}\n`);
  process.exitCode = 1;
} else {
  appendFileSync(join(root, "mutations.ndjson"), `${JSON.stringify(args)}\n`);
  process.stderr.write("The command fixture refuses every Docker operation except pinned info.\n");
  process.exitCode = 1;
}
