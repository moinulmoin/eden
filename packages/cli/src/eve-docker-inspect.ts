export function dockerInspectAbsent(
  error: unknown,
  kind: "container" | "network" | "volume" | "image",
  reference: string,
): boolean {
  if (typeof error !== "object" || error === null || !("stderr" in error) || typeof error.stderr !== "string") {
    return false;
  }
  const result = error as { code?: unknown; signal?: unknown; killed?: unknown; stdout?: unknown };
  if (result.code !== 1 || result.signal != null || result.killed === true ||
      typeof result.stdout !== "string" || result.stdout.trim() !== "") return false;
  const message = error.stderr.trim().replace(/^Error(?: response from daemon)?: /u, "");
  return message === `No such ${kind}: ${reference}` ||
    (kind === "network" && message === `network ${reference} not found`) ||
    (kind === "volume" && message === `get ${reference}: no such volume`);
}
