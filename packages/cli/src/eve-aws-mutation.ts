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
    try {
      reply = await request.send(requestToken);
    } catch (error: unknown) {
      const response: AwsWriteResponse = error instanceof AwsRequestFailure ? error.response : { kind: "unknown" };
      await journal.writeResponse(receipt, response);
      if (response.kind === "service-error" && isAwsStackRefusal(request.action, response)) {
        throw awsIndeterminate(`AWS refused ${request.action} (${response.code}) for ${intent.stackId ?? intent.stackName} (request ${requestToken}).`);
      }
      if (error instanceof EveCliError) throw error;
      if (!(error instanceof AwsRequestFailure)) throw awsIndeterminate();
    }
    if (reply !== undefined) await journal.writeResponse(receipt, { kind: "acknowledged" });
    const proved = await beforeDeadline(clock, request.timeout, () => request.observe(reply, requestToken));
    if (proved === undefined) throw awsIndeterminate();
    await journal.writeReceipt("result", { ...receipt, fields: { ...receipt.fields, ...proved.fields } });
    return proved.result;
  };
}

export type AwsMutate = ReturnType<typeof awsMutations>;
