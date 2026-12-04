#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import process from "node:process";

const root = dirname(process.argv[1]);
const args = process.argv.slice(2);
appendFileSync(join(root, "requests.ndjson"), `${JSON.stringify({ args, envNames: Object.keys(process.env).sort() })}\n`);
const config = JSON.parse(readFileSync(join(root, "config.json"), "utf8"));
if (args[0] === "--host" && args[1] === config.socket && args[2] === "info") {
  process.stdout.write(config.info);
} else {
  appendFileSync(join(root, "mutations.ndjson"), `${JSON.stringify(args)}\n`);
  process.stderr.write("The command fixture refuses every Docker operation except pinned info.\n");
  process.exitCode = 1;
}
