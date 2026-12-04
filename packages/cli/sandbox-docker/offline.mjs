import { diskAvailable, diskThresholds } from "./disk.mjs";
import { inventory } from "./ledger.mjs";
import { LEDGER, parseJson, readBytes, requireThat, safeError } from "./protocol.mjs";

function write(value) {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(value)}\n`, (error) => error ? reject(error) : resolve());
  });
}

try {
  const [operation, path = LEDGER, ...extra] = process.argv.slice(2);
  requireThat(extra.length === 0 && (operation === "inventory" || operation === "disk"));
  if (operation === "inventory") {
    const identity = parseJson(await readBytes(process.stdin, 8192));
    for await (const record of inventory(path, identity)) await write(record);
  } else {
    requireThat(await diskAvailable(path), "DISK");
    await write(diskThresholds);
  }
} catch (error) {
  process.exitCode = 1;
  await write({ error: safeError(error).wire });
}
