import { appendFileSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import process from "node:process";

const { journal, planPath } = JSON.parse(readFileSync(process.env.EDEN_TEST_DOCKER_PROXY, "utf8"));
const { fault } = JSON.parse(readFileSync(planPath, "utf8"));
const rename = fs.rename;
fs.rename = async (source, destination) => {
  if (typeof destination !== "string" || !destination.endsWith("/CURRENT") || !source.includes("/.CURRENT-")) {
    return rename(source, destination);
  }
  if (fault.kind === "after-promotion") await rename(source, destination);
  appendFileSync(journal, JSON.stringify({ event: "fault", kind: fault.kind }) + "\n");
  throw new Error("Injected Docker promotion error.");
};
syncBuiltinESMExports();
