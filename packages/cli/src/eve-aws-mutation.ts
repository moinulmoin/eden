import { randomUUID } from "node:crypto";

import {
  type AwsApi, type AwsClock, type AwsData, AwsRequestFailure, type AwsWriteResponse, awsAccessDenied,
  awsAccessDeniedDiagnostic, awsReadDiagnostic,
  beforeDeadline, isAwsAccessDenied, isAwsStackRefusal, ownership,
} from "./eve-aws-api.js";
import { type EveCliDiagnostic, EveCliError } from "./eve.js";

export function awsIndeterminate(
  message = "AWS did not prove the outcome of the write it was sent.", diagnostics?: readonly EveCliDiagnostic[],
): EveCliError {
  return new EveCliError({
    code: "DEPLOY_INDETERMINATE", message, source: "aws",
    remediation: "Keep the AWS target state. Run the same command again with the same AWS config and selectors: " +
      "it reads the live AWS state and continues from whatever the interrupted write left. " +
      "If it refuses, follow the AWS steps in docs/troubleshooting.md.",
    ...(diagnostics === undefined ? {} : { diagnostics }),
  });
}

export function awsBusy(): EveCliError {
  return new EveCliError({
    code: "EVE_DEPLOY_BUSY", message: "The exact AWS stack has an operation in progress.", source: "aws",
    remediation: "Wait for the AWS operation to finish, then run the same command again with the same config and selectors. " +
      "If no operation of yours is running, another command or console session is changing the stack; let it finish or roll back first.",
  });
}

// The one answer for a stack whose status neither command can continue or recover, shared by preflight, deploy
// and destroy so they never disagree about readiness: the failed status is named in the message and diagnostics.
export function awsUnrecoverableStack(status: string): EveCliError {
  return awsIndeterminate(`The exact stack is in ${status}, which Eden cannot continue or recover.`,
    [{ code: "AWS-STACK-STATUS", source: "aws", message: status }]);
}

export function awsCleanup(): EveCliError {
  return new EveCliError({
    code: "CLEANUP_UNVERIFIED", message: "Cleanup of this AWS operation could not be verified.", source: "aws",
    remediation: "Keep the AWS deployment and target state. Inspect the exact operation lock and local image cleanup before retrying.",
  });
}

// A write that failed at the transport leaves this diagnostic: the action and the failure's listed kind, never its text.
function awsWriteDiagnostic(action: string, response: AwsWriteResponse): EveCliDiagnostic {
  return { code: "AWS-WRITE-FAILED", source: "aws",
    message: `${action}: ${response.kind === "unknown" ? response.failure ?? "unlisted error"
      : response.kind === "service-error" ? `${response.code} HTTP ${response.httpStatus}` : response.kind}` };
}

// The write runner behind every AWS mutation: guard, one send under a fresh client token, then reads until they prove
// the outcome or the deadline passes. Nothing of the write is recorded locally: the proof of what landed is always read
// back from AWS, and an interrupted command is continued by running it again, not by replaying records. A send whose
// answer never arrived may be resent exactly once under the same token when the caller proves the first one did not
// land; the services Eden writes deduplicate or tolerate the repeated token.
export function awsMutations(api: AwsApi, clock: AwsClock) {
  const tokens = new Set<string>();
  return async function mutate<T>(request: {
    readonly action: string;
    readonly timeout: number;
    readonly token?: string;
    readonly guard: () => Promise<void>;
    readonly send: (token: string) => Promise<AwsData>;
    /** For a request AWS deduplicates by its token: whether reads find the target settled with no sign the token landed. */
    readonly resendable?: (token: string) => Promise<boolean>;
    /** Undefined until reads prove the outcome; `failed` when they prove it failed, as that error says. */
    readonly observe: (reply: AwsData | undefined, token: string) => Promise<{ readonly result: T } | { readonly failed: EveCliError } | undefined>;
  }): Promise<T> {
    const requestToken = request.token ?? randomUUID();
    if (tokens.has(requestToken)) ownership("The AWS mutation requires a distinct request token.");
    tokens.add(requestToken);
    await api.assertScope();
    await request.guard();
    let reply: AwsData | undefined;
    const failures: EveCliDiagnostic[] = [];
    const answered = (error: unknown): AwsWriteResponse =>
      error instanceof AwsRequestFailure ? error.response : { kind: "unknown", failure: "unlisted error" };
    let proved: Awaited<ReturnType<typeof request.observe>>;
    try {
      try {
        reply = await request.send(requestToken);
      } catch (error: unknown) {
        const response = answered(error);
        failures.push(awsWriteDiagnostic(request.action, response));
        // A permission denial is the write's definitive failure, never resendable and never indeterminate.
        if (error instanceof AwsRequestFailure && isAwsAccessDenied(response)) throw awsAccessDenied(error, request.action);
        const resend = error instanceof AwsRequestFailure && response.kind === "unknown" && request.resendable !== undefined &&
          await request.resendable(requestToken).catch(() => false);
        if (resend) {
          try {
            await request.guard();
            reply = await request.send(requestToken);
          } catch (again: unknown) {
            const second = answered(again);
            failures.push(awsWriteDiagnostic(request.action, second));
            if (again instanceof AwsRequestFailure && isAwsAccessDenied(second)) throw awsAccessDenied(again, request.action);
            throw awsIndeterminate(
              `${request.action} got no AWS answer when sent, nor when resent once under the same client token (request ${requestToken}).`,
              failures);
          }
        } else if (response.kind === "service-error" && isAwsStackRefusal(request.action, response)) {
          throw awsIndeterminate(`AWS refused ${request.action} (${response.code}) before the request could land (request ${requestToken}).`, failures);
        } else if (error instanceof EveCliError) {
          throw error;
        } else if (response.kind === "unknown") {
          // No answer at all: the write may still land, and only reads can say. Observation below runs as usual; if it
          // cannot prove the outcome either, the answer is indeterminate and a rerun of the command continues.
          reply = undefined;
        } else {
          throw awsIndeterminate(`AWS answered ${request.action} with an error that does not show whether it landed (request ${requestToken}).`, failures);
        }
      }
      let failed: { readonly failed: EveCliError } | undefined;
      try {
        proved = await beforeDeadline(clock, request.timeout, async () => {
          const seen = await request.observe(reply, requestToken);
          if (seen !== undefined && "failed" in seen) failed = seen;
          return seen;
        }) ?? failed;
      } catch (denied: unknown) {
        // A denial inside the observe loop is not the bare permission failure: the write was already sent, and it may
        // have landed — the outcome only reads can prove is indeterminate, with both the write's and the denial's record.
        if (denied instanceof EveCliError && denied.code === "EVE_AWS_ACCESS_DENIED") {
          throw awsIndeterminate(
            `${request.action} was sent and its outcome could not be read: AWS then denied the read (request ${requestToken}).`,
            [...failures, ...denied.diagnostics]);
        }
        if (denied instanceof AwsRequestFailure && isAwsAccessDenied(denied.response)) {
          throw awsIndeterminate(
            `${request.action} was sent and its outcome could not be read: AWS then denied the read (request ${requestToken}).`,
            [...failures, awsAccessDeniedDiagnostic(denied, request.action)]);
        }
        throw denied;
      }
      if (proved === undefined) throw awsIndeterminate(undefined, failures.length === 0 ? undefined : failures);
    } catch (cause: unknown) {
      if (cause instanceof EveCliError) throw cause;
      if (cause instanceof AwsRequestFailure) {
        throw awsIndeterminate(`${request.action} could not be proved: an AWS read failed.`, [...failures, awsReadDiagnostic(cause)]);
      }
      throw cause;
    }
    if ("failed" in proved) throw proved.failed;
    return proved.result;
  };
}

export type AwsMutate = ReturnType<typeof awsMutations>;
