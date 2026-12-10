const errors = {
  UNAUTHORIZED: [401, "Restore the matching Eve and broker generation."],
  POLICY: [400, "Restore the supported sandbox module, protocol and egress policy."],
  GONE: [404, "Start a new Eve session."],
  BUSY: [409, "Retry after the active sandbox operation finishes."],
  LIMIT: [413, "Reduce sandbox work or transfer size, or end unused sessions."],
  TIMEOUT: [408, "Shorten the command and run it again explicitly."],
  IO: [422, "Check the sandbox path, permissions and worker status."],
  DISK: [507, "Free storage on the Docker engine."],
  FENCED: [503, "Reconcile the broker and restore admission from the Docker operator."],
  OWNERSHIP: [409, "Check the Docker objects against the ledger receipts before retrying."],
  INDETERMINATE: [503, "Inspect the Docker engine and ledger; reconcile before retrying."],
} as const;

type Suffix = keyof typeof errors;

class BrokerError extends Error {
  readonly code: `EVE_DOCKER_SANDBOX_${Suffix}`;
  readonly remediation: string;
  booting = false;
  constructor(suffix: Suffix) {
    const code = `EVE_DOCKER_SANDBOX_${suffix}` as const;
    super(`${code}: ${errors[suffix][1]}`);
    this.code = code;
    this.remediation = errors[suffix][1];
  }
}

export function sandboxError(suffix: Suffix) {
  return new BrokerError(suffix);
}

export function isBooting(error: unknown): boolean {
  return error instanceof BrokerError && error.code === "EVE_DOCKER_SANDBOX_FENCED" && error.booting;
}

export function isGone(error: unknown): boolean {
  return error instanceof BrokerError && error.code === "EVE_DOCKER_SANDBOX_GONE";
}

export function replyError(value: unknown, status?: number): BrokerError {
  if (value !== null && typeof value === "object" &&
    "code" in value && typeof value.code === "string" && value.code.startsWith("EVE_DOCKER_SANDBOX_") &&
    "message" in value && typeof value.message === "string" &&
    "remediation" in value && typeof value.remediation === "string") {
    const suffix = value.code.slice("EVE_DOCKER_SANDBOX_".length) as Suffix;
    if (Object.hasOwn(errors, suffix) && (status === undefined || errors[suffix][0] === status)) {
      return sandboxError(suffix);
    }
  }
  return sandboxError("INDETERMINATE");
}
