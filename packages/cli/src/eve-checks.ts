import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { redactEveRuntimeOutput } from "./eve-runtime-config.js";
import type {
  EvePreflightCheck,
  EvePreflightCheckStatus,
  EvePreflightOptions,
  EvePreflightWarning,
} from "./eve-control-plane.js";

export const EVE_AUTH_SCAFFOLD_WARNING = "EVE_AUTH_SCAFFOLD";

/**
 * Recognizes the generated channel, not arbitrary user authentication policies.
 * The calls below match the Eve 0.82 initializer's agent/channels/eve.ts.
 */
export async function eveAuthScaffoldWarning(
  projectRoot: string,
  target: "Cloudflare" | "Docker" | "AWS",
): Promise<EvePreflightWarning | undefined> {
  const channel = (await readFile(join(projectRoot, "agent/channels/eve.ts"), "utf8").catch(() => ""))
    .replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "")
    .replace(/\s+/gu, "");
  if (!/exportdefaulteveChannel\(\{auth:\[vercelOidc\(\),localDev\(\),placeholderAuth\(\),?\],?\}\);?$/u.test(channel)) {
    return undefined;
  }
  return {
    id: EVE_AUTH_SCAFFOLD_WARNING,
    message: `Eve's generated channel auth does not grant ${target} callers access.`,
    remediation: "Replace agent/channels/eve.ts auth with your app's authenticator; put credentials in --env-file.",
  };
}

export function safeText(value: string): string {
  // Any whitespace separates a scheme from the value it masks, including a
  // newline or a non-breaking space. A word after the whitespace that is
  // itself a scheme is masked with its own value as one unit instead of
  // being swallowed here, so a line-ending `Bearer` does not unmask the next
  // line's credential.
  return redactEveRuntimeOutput(value)
    .replace(/(^|[\s"'=:])(?:Bearer|Token)\s+(?!(?:Bearer|Token)\s)\S+/giu, "$1[redacted]")
    .slice(0, 2_000);
}

export function check(
  id: string,
  status: EvePreflightCheckStatus,
  message: string,
  remediation?: string,
): EvePreflightCheck {
  return {
    id,
    status,
    message: safeText(message),
    ...(remediation === undefined ? {} : { remediation: safeText(remediation) }),
  };
}

export function blockedAfterFailure(id: string, message: string): EvePreflightCheck {
  return check(
    id,
    "blocked",
    message,
    "Resolve the earlier failed or blocked check, then retry the exact Eve target.",
  );
}

export function allChecksClear(checks: readonly EvePreflightCheck[]): boolean {
  return checks.every((value) =>
    value.status === "passed" || value.status === "skipped"
  );
}

/** True when the caller asked for the human progress/summary output. */
export function humanOutput(options: EvePreflightOptions): boolean {
  return options.outputFormat === "human";
}

export function emitLine(options: EvePreflightOptions, line: string): void {
  (options.stdout ?? (() => undefined))(redactEveRuntimeOutput(line));
}

/** Short stage markers so a multi-minute run shows what it is doing. */
export function eveProgress(options: EvePreflightOptions, stage: string): void {
  if (humanOutput(options)) emitLine(options, `... ${stage}`);
}
