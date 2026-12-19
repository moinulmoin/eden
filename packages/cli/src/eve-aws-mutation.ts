import { randomUUID } from "node:crypto";

import {
  type AwsApi, type AwsClock, type AwsData, AwsRequestFailure, type AwsWriteResponse, beforeDeadline, isAwsStackRefusal, ownership,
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

/** Reads proved, after the request and its one resend under the same token failed at the transport, that AWS never received it. */
export class AwsWriteUnreceived extends Error {
  readonly diagnostics: readonly EveCliDiagnostic[];
  constructor(diagnostics: readonly EveCliDiagnostic[]) {
    super("AWS never received the request.");
    this.name = "AwsWriteUnreceived";
    this.diagnostics = diagnostics;
  }
}

// How long after a failed resend the reads wait before they may prove the request never landed.
const UNRECEIVED_SETTLE_MS = 10_000;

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
    /** For a request AWS deduplicates by its token: reads that prove AWS has not received it, so it may be resent once. */
    readonly unreceived?: (token: string) => Promise<boolean>;
    readonly observe: (reply: AwsData | undefined, token: string) => Promise<{
      readonly result: T;
      readonly fields?: AwsReceiptFields;
    } | undefined>;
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
    let responded = false;
    const failures: EveCliDiagnostic[] = [];
    const refused = (response: AwsWriteResponse) => {
      if (response.kind === "service-error" && isAwsStackRefusal(request.action, response)) {
        throw awsIndeterminate(`AWS refused ${request.action} (${response.code}) for ${intent.stackId ?? intent.stackName} (request ${requestToken}).`);
      }
    };
    try {
      reply = await request.send(requestToken);
    } catch (error: unknown) {
      const response: AwsWriteResponse = error instanceof AwsRequestFailure ? error.response : { kind: "unknown", failure: "unlisted error" };
      await journal.writeResponse(receipt, response);
      responded = true;
      refused(response);
      if (error instanceof EveCliError) throw error;
      failures.push(awsWriteDiagnostic(request.action, response));
      if (!(error instanceof AwsRequestFailure)) throw awsIndeterminate(undefined, failures);
      // With no AWS answer, reads decide: a request AWS has not received is resent once under the same token, which AWS
      // deduplicates; if that fails too and the reads still find nothing of it, it never landed.
      // A read that fails here cannot settle it, so the request stays to the observation below and, unproved, indeterminate.
      const unreceived = async () => request.unreceived !== undefined && await request.unreceived(requestToken).catch(() => false);
      if (response.kind === "unknown" && await unreceived()) {
        try {
          reply = await request.send(requestToken);
        } catch (again: unknown) {
          if (again instanceof EveCliError) throw again;
          const second: AwsWriteResponse = again instanceof AwsRequestFailure ? again.response : { kind: "unknown", failure: "unlisted error" };
          refused(second);
          failures.push(awsWriteDiagnostic(request.action, second));
          if (second.kind === "unknown") {
            await clock.sleep(UNRECEIVED_SETTLE_MS);
            if (await unreceived()) throw new AwsWriteUnreceived(failures);
          }
        }
      }
    }
    if (reply !== undefined && !responded) await journal.writeResponse(receipt, { kind: "acknowledged" });
    const proved = await beforeDeadline(clock, request.timeout, () => request.observe(reply, requestToken));
    if (proved === undefined) throw awsIndeterminate(undefined, failures.length === 0 ? undefined : failures);
    await journal.writeReceipt("result", { ...receipt, fields: { ...receipt.fields, ...proved.fields } });
    return proved.result;
  };
}

export type AwsMutate = ReturnType<typeof awsMutations>;
