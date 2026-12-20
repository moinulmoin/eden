import { redactEveRuntimeOutput } from "./eve-runtime-config.js";
import type {
  EvePreflightCheck,
  EvePreflightCheckStatus,
  EvePreflightOptions,
} from "./eve-control-plane.js";

export function safeText(value: string): string {
  // The separator after the scheme stays on one line: a newline there would
  // swallow the first word of the next line — which can itself be a scheme
  // whose value must be masked — instead of masking that word's value.
  return redactEveRuntimeOutput(value)
    .replace(/(^|[\s"'=:])(?:Bearer|Token)[ \t]+\S+/giu, "$1[redacted]")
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
