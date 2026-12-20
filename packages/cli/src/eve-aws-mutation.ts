import { randomUUID } from "node:crypto";

import {
  type AwsApi, type AwsClock, type AwsData, AwsRequestFailure, type AwsWriteResponse, awsReadDiagnostic, beforeDeadline, isAwsStackRefusal, ownership,
} from "./eve-aws-api.js";
import type { AwsIntent, AwsPhaseReceipt, AwsReceiptFields, openAwsJournal } from "./eve-aws-state.js";
import { type EveCliDiagnostic, EveCliError } from "./eve.js";

export type AwsJournal = Awaited<ReturnType<typeof openAwsJournal>>;

export function awsIndeterminate(
  message = "AWS did not prove the outcome of the recorded request.", diagnostics?: readonly EveCliDiagnostic[],
): EveCliError {
  return new EveCliError({
    code: "DEPLOY_INDETERMINATE", message, source: "aws",
    remediation: "Keep AWS CURRENT and the journal. Follow the AWS reconciliation steps in docs/troubleshooting.md before running deploy or destroy again.",
    ...(diagnostics === undefined ? {} : { diagnostics }),
  });
}

// AWS answered the write with a refusal: the answer stays indeterminate until reads prove it, but AWS did say no.
const refusals = new WeakSet<EveCliError>();

export function isAwsRefusedWrite(error: unknown): boolean {
  return error instanceof EveCliError && refusals.has(error);
}

export function awsBusy(): EveCliError {
  return new EveCliError({
    code: "EVE_DEPLOY_BUSY", message: "The exact AWS stack no longer has the expected operation nonce.", source: "aws",
    remediation: "Inspect the stack ID and operation nonce in the AWS receipts. Wait for the other operation or reconcile before retrying.",
  });
}

export function awsCleanup(): EveCliError {
  return new EveCliError({
    code: "CLEANUP_UNVERIFIED", message: "Cleanup of this AWS operation could not be verified.", source: "aws",
    remediation: "Keep the AWS deployment and records. Inspect the exact operation lock and local image cleanup before retrying.",
  });
}

// A write that failed at the transport leaves this diagnostic: the action and the failure's listed kind, never its text.
function awsWriteDiagnostic(action: string, response: AwsWriteResponse): EveCliDiagnostic {
  return { code: "AWS-WRITE-FAILED", source: "aws",
    message: `${action}: ${response.kind === "unknown" ? response.failure ?? "unlisted error"
      : response.kind === "service-error" ? `${response.code} HTTP ${response.httpStatus}` : response.kind}` };
}

// A send with no AWS answer may still land. The command's answer says so, keeps the send's diagnostic, and names what
// failed next with its code and remediation.
function awsUnresolved(
  action: string, token: string, next: string, failures: readonly EveCliDiagnostic[], cause: unknown,
): EveCliError {
  const later = cause instanceof EveCliError ? cause : undefined;
  const kept = [...failures, ...(later?.diagnostics ?? []).filter((d) => !failures.some((f) => f.code === d.code && f.message === d.message)),
    ...(later === undefined && cause instanceof AwsRequestFailure ? [awsReadDiagnostic(cause)] : [])];
  if (later?.code === "DEPLOY_INDETERMINATE") {
    return new EveCliError({ code: later.code, source: "aws", message: later.message, remediation: later.remediation, diagnostics: kept });
  }
  const what = later === undefined ? cause instanceof AwsRequestFailure ? `an AWS read failed (${awsReadDiagnostic(cause).message})` : "an unlisted error"
    : `${later.code}: ${later.message}`;
  return new EveCliError({
    code: "DEPLOY_INDETERMINATE", source: "aws",
    message: `${action} got no AWS answer and may still land; ${next}: ${what} (request ${token})`,
    remediation: `Keep AWS CURRENT and the journal: the unanswered ${action} may still land. ` +
      `${later === undefined ? "" : `For ${later.code}: ${later.remediation} `}` +
      "Then run the same command again; it reads the request's own events first (docs/troubleshooting.md).",
    diagnostics: kept,
  });
}

export function awsMutations(api: AwsApi, clock: AwsClock, journal: AwsJournal, intent: AwsIntent, after = 0) {
  let sequence = after;
  const tokens = new Set<string>();
  return async function mutate<T>(request: {
    readonly phase: AwsPhaseReceipt["phase"];
    readonly action: AwsPhaseReceipt["action"];
    readonly fields: AwsReceiptFields;
    readonly timeout: number;
    readonly token?: string;
    readonly guard: () => Promise<AwsReceiptFields | void>;
    readonly send: (token: string) => Promise<AwsData>;
    /** For a request AWS deduplicates by its token: whether reads find the target settled with no event under the token. */
    readonly resendable?: (token: string) => Promise<boolean>;
    /** Undefined until reads prove the outcome; `failed` when they prove it failed, as that error says. */
    readonly observe: (reply: AwsData | undefined, token: string) => Promise<{
      readonly result: T;
      readonly fields?: AwsReceiptFields;
    } | { readonly failed: EveCliError } | undefined>;
  }): Promise<T> {
    const requestToken = request.token ?? randomUUID();
    if (requestToken === intent.operationNonce || tokens.has(requestToken)) ownership("The AWS mutation requires a distinct request token.");
    tokens.add(requestToken);
    await api.assertScope();
    const guarded = await request.guard();
    const receipt = {
      phase: request.phase, action: request.action, sequence: ++sequence, requestToken, fields: { ...request.fields, ...guarded },
    } as AwsPhaseReceipt;
    await journal.writeReceipt("request", receipt);
    let reply: AwsData | undefined;
    const failures: EveCliDiagnostic[] = [];
    const answered = (error: unknown): AwsWriteResponse =>
      error instanceof AwsRequestFailure ? error.response : { kind: "unknown", failure: "unlisted error" };
    // Once a send's outcome is unknown, every exit before reads prove it answers DEPLOY_INDETERMINATE, whatever fails next.
    let unknown = false;
    let next = "its send failed";
    let proved: Awaited<ReturnType<typeof request.observe>>;
    try {
      try {
        reply = await request.send(requestToken);
      } catch (error: unknown) {
        const response = answered(error);
        unknown = response.kind === "unknown";
        failures.push(awsWriteDiagnostic(request.action, response));
        // With no AWS answer, reads decide. An event under the token means the request landed and is observed as usual; a
        // settled target with none allows exactly one resend under the same token, which CloudFormation deduplicates: "Specify
        // this token if you plan to retry requests so that CloudFormation knows that you're not attempting to update a stack
        // with the same name. You might retry UpdateStack requests to ensure that CloudFormation successfully received them."
        // (https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_UpdateStack.html). Missing events are never
        // taken as proof that it did not land, and a read that fails keeps the request to the observation below.
        const resend = error instanceof AwsRequestFailure && response.kind === "unknown" && request.resendable !== undefined &&
          await request.resendable(requestToken).catch(() => false);
        if (!resend) {
          await journal.writeResponse(receipt, response);
          if (response.kind === "service-error" && isAwsStackRefusal(request.action, response)) {
            const refused = awsIndeterminate(`AWS refused ${request.action} (${response.code}) for ${intent.stackId ?? intent.stackName} (request ${requestToken}).`);
            refusals.add(refused);
            throw refused;
          }
          if (error instanceof EveCliError) throw error;
          if (!(error instanceof AwsRequestFailure)) throw awsIndeterminate(undefined, failures);
        } else {
          // The resend goes out under the full original guard, which must find the state the request recorded; any failure
          // sends nothing.
          next = "it was not resent because its guard refused";
          try {
            await api.assertScope();
            const guardedAgain = await request.guard();
            if (JSON.stringify({ ...request.fields, ...guardedAgain }) !== JSON.stringify(receipt.fields)) {
              ownership("The guarded state no longer matches the recorded request.");
            }
          } catch (refusal: unknown) {
            await journal.writeResponse(receipt, response);
            throw refusal;
          }
          next = "its one resend under the same ClientRequestToken failed";
          try {
            reply = await request.send(requestToken);
          } catch (again: unknown) {
            const second = answered(again);
            if (second.kind === "acknowledged") throw again;
            await journal.writeResponse(receipt, { ...response, resend: second });
            if (again instanceof EveCliError) throw again;
            failures.push(awsWriteDiagnostic(request.action, second));
            throw awsIndeterminate(second.kind === "service-error"
              ? `${request.action} got no AWS answer when sent; AWS answered its one resend under the same ClientRequestToken with ` +
                `${second.code} HTTP ${second.httpStatus}, which does not show whether the first send lands (request ${requestToken}).`
              : `${request.action} got no AWS answer when sent, nor when resent once under the same ClientRequestToken (request ${requestToken}).`,
            failures);
          }
        }
      }
      next = "the reads did not prove its outcome";
      if (reply !== undefined) await journal.writeResponse(receipt, { kind: "acknowledged" });
      // A failure the reads proved stands even when proving it outlasted the deadline.
      let failed: { readonly failed: EveCliError } | undefined;
      proved = await beforeDeadline(clock, request.timeout, async () => {
        const seen = await request.observe(reply, requestToken);
        if (seen !== undefined && "failed" in seen) failed = seen;
        return seen;
      }) ?? failed;
      if (proved === undefined) throw awsIndeterminate(undefined, failures.length === 0 ? undefined : failures);
    } catch (cause: unknown) {
      if (!unknown) throw cause;
      throw awsUnresolved(request.action, requestToken, next, failures, cause);
    }
    if ("failed" in proved) throw proved.failed;
    await journal.writeReceipt("result", { ...receipt, fields: { ...receipt.fields, ...proved.fields } });
    return proved.result;
  };
}

export type AwsMutate = ReturnType<typeof awsMutations>;
