import { AsyncLocalStorage } from "node:async_hooks";

import { awsFailure } from "./eve-aws-contract.js";

export type AwsData = Record<string, unknown>;
export type AwsRead = (action: string, input: Readonly<AwsData>) => Promise<AwsData>;
export interface AwsApi {
  assertScope(): Promise<void>;
  read: AwsRead;
  write(action: string, input: Readonly<AwsData>): Promise<AwsData>;
}

export interface AwsClock {
  now(): number;
  sleep(ms: number): Promise<void>;
  jitter(): number;
}

export const awsClock: AwsClock = {
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  jitter: Math.random,
};

export const AWS_ERROR_CODE = /^[A-Za-z][A-Za-z0-9.]{0,63}$/u;

type AwsServiceError = {
  readonly kind: "service-error";
  readonly code: string;
  readonly httpStatus: number;
  readonly fault: "client" | "server";
  readonly retryable?: true;
};

export type AwsWriteResponse =
  | { readonly kind: "acknowledged" }
  | { readonly kind: "unknown"; readonly failure?: string }
  | AwsServiceError;

// A permission denial AWS answered with, as the services shape it: never a credential problem, which has its own codes.
export function isAwsAccessDenied(response: AwsWriteResponse | undefined): boolean {
  return response?.kind === "service-error" && response.fault === "client" && response.retryable !== true &&
    ((response.httpStatus === 403 && /^(?:AccessDenied(?:Exception)?|(?:Client\.)?UnauthorizedOperation)$/u.test(response.code)) ||
      (response.httpStatus === 401 && response.code === "NotAuthorized"));
}

export class AwsRequestFailure extends Error {
  readonly code: string;
  readonly response: AwsWriteResponse;
  readonly kind: AwsFailureKind;
  /** The Eden read or write this failure came from, set by the transport that sent it. */
  action: string | undefined;
  #description: string;

  constructor(error: unknown, action?: string) {
    super("AWS did not confirm the requested operation.");
    this.kind = awsFailureKind(error);
    this.action = action;
    const data = object(error);
    this.code = typeof data?.name === "string" && AWS_ERROR_CODE.test(data.name) ? data.name : "";
    this.#description = typeof data?.message === "string" && data.message.length <= 4096 ? data.message : "";
    const metadata = object(data?.$metadata);
    const httpStatus = metadata?.httpStatusCode;
    const fault = data?.$fault;
    const wireCode = data?.Code ?? this.code;
    const query = object(data?.Error);
    const queryError = typeof data?.Code === "string" && data.Code === this.code && query?.Code === data.Code &&
      (data.Type === undefined || data.Type === (fault === "client" ? "Sender" : "Receiver"));
    this.response = typeof wireCode === "string" && AWS_ERROR_CODE.test(wireCode) &&
      typeof httpStatus === "number" && Number.isInteger(httpStatus) && httpStatus >= 400 && httpStatus <= 599 &&
      object(data?.$response)?.statusCode === httpStatus &&
      (typeof metadata?.requestId === "string" && metadata.requestId.length > 0 || queryError) && (fault === "client" || fault === "server")
      ? { kind: "service-error", code: wireCode, httpStatus, fault,
        ...(data?.$retryable === undefined ? {} : { retryable: true }) }
      : { kind: "unknown", failure: awsFailureShown(this.kind) };
  }

  get shown(): string {
    return awsFailureShown(this.kind);
  }

  says(code: string, exactMessage: string): boolean {
    return this.code === code && this.#description === exactMessage;
  }

  identifies(code: string, id: string): boolean {
    return this.code === code && this.#description.split(/[\s'"`[\](){},;]+/u)
      .some((token) => token === id || token === `${id}.`);
  }
}

export function object(value: unknown): AwsData | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as AwsData : undefined;
}

// An ownership or validation failure names what was rejected, never just that something was: the offending field and
// the value AWS returned for it ride the diagnostic, truncated, so a live answer Eden did not expect is diagnosable
// from the output alone. Values are never secret material — the reads these validate are shapes and metadata.
function printRejected(value: unknown): string {
  if (value === undefined) return "absent";
  const printed = JSON.stringify(value);
  return printed === undefined ? "unprintable" : printed.slice(0, 200);
}

export function ownership(message: string, field?: { readonly name: string; readonly value: unknown }): never {
  const diagnostics = field === undefined ? undefined : [{
    code: "AWS-OWNERSHIP" as const, source: "aws" as const,
    message: `Rejected ${field.name}: ${printRejected(field.value)}`,
  }];
  throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", message, diagnostics);
}

// The only names a failed AWS request may show as: a transport, throttling, credential or provider kind from these lists, else
// "unlisted error". A service's or provider's message text never reaches the output.
export const AWS_TRANSPORT_KINDS = new Set(["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "EHOSTUNREACH",
  "ENETUNREACH", "UND_ERR_SOCKET", "TimeoutError", "ConnectionTimeoutError", "RequestTimeoutError", "AbortError"]);
export const AWS_THROTTLE_KINDS = new Set(["Throttling", "SlowDown", "RequestLimitExceeded"]);
export const AWS_CREDENTIAL_KINDS = new Set(["ExpiredToken", "InvalidClientTokenId", "InvalidAccessKeyId", "SignatureDoesNotMatch", "RequestExpired", "AccessDenied"]);
export const AWS_PROVIDER_KINDS = new Set(["CredentialsProviderError"]);

export interface AwsFailureKind {
  readonly name: string;
  readonly status: number | undefined;
  readonly credential: boolean;
  readonly transient: boolean;
}

export function awsFailureKind(error: unknown): AwsFailureKind {
  const data = object(error) as Record<string, unknown> | undefined;
  const meta = object(data?.$metadata) as Record<string, unknown> | undefined;
  const raw = typeof data?.name === "string" ? data.name.replace(/Exception$/u, "") : "";
  const code = typeof data?.code === "string" ? data.code : "";
  const status = typeof meta?.httpStatusCode === "number" ? meta.httpStatusCode : undefined;
  const named = [...AWS_TRANSPORT_KINDS, ...AWS_THROTTLE_KINDS, ...AWS_CREDENTIAL_KINDS, ...AWS_PROVIDER_KINDS].includes(raw) ? raw : "";
  return {
    name: named || (AWS_TRANSPORT_KINDS.has(code) ? code : "unlisted error"), status,
    credential: AWS_CREDENTIAL_KINDS.has(raw),
    transient: AWS_TRANSPORT_KINDS.has(code) || AWS_TRANSPORT_KINDS.has(raw) || AWS_THROTTLE_KINDS.has(raw) || status === 429 || (status ?? 0) >= 500,
  };
}

export const awsFailureShown = ({ name, status }: AwsFailureKind): string => `${name}${status === undefined ? "" : ` HTTP ${status}`}`;

// The observation deadline of the beforeDeadline loop the current read runs in, if any.
const readBudget = new AsyncLocalStorage<{ readonly deadline: number; readonly now: () => number }>();

export function rows(value: unknown, absentMeansEmpty = false): readonly AwsData[] {
  if (value === undefined && absentMeansEmpty) return [];
  if (!Array.isArray(value) || value.some((row) => object(row) === undefined)) {
    ownership("An AWS inventory did not return a complete list of objects.");
  }
  return value as AwsData[];
}

export async function* inventoryPages(
  read: AwsRead, action: string, input: Readonly<AwsData>, key: string,
  requestToken = "NextToken", responseToken = requestToken, absentMeansEmpty = false,
): AsyncGenerator<readonly AwsData[]> {
  const seen = new Set<string>();
  let token: string | undefined;
  for (let index = 0; index < 100; index++) {
    const page = await read(action, { ...input, ...(token === undefined ? {} : { [requestToken]: token }) });
    const items = rows(page[key], absentMeansEmpty);
    const next = page[responseToken];
    if (next === undefined || next === "") {
      if (page.IsTruncated === true) ownership("An AWS inventory marked a page truncated without a continuation token.");
      yield items;
      return;
    }
    if (typeof next !== "string" || next.length > 16_384 || seen.has(next)) {
      ownership("An AWS inventory returned an invalid or repeated continuation token.");
    }
    yield items;
    token = next;
    seen.add(next);
  }
  return ownership("The AWS inventory exceeded its bounded page count.");
}

export async function pages(
  read: AwsRead, action: string, input: Readonly<AwsData>, key: string,
  requestToken = "NextToken", responseToken = requestToken, absentMeansEmpty = false,
): Promise<readonly AwsData[]> {
  const result: AwsData[] = [];
  for await (const items of inventoryPages(read, action, input, key, requestToken, responseToken, absentMeansEmpty)) {
    result.push(...items);
  }
  return result;
}

export async function beforeDeadline<T>(
  clock: AwsClock, timeout: number, observe: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const deadline = clock.now() + timeout;
  return readBudget.run({ deadline, now: clock.now }, async () => {
    while (clock.now() < deadline) {
      const value = await observe();
      const remaining = deadline - clock.now();
      if (remaining <= 0) return undefined;
      if (value !== undefined) return value;
      await clock.sleep(Math.min(remaining, 500 + Math.floor(clock.jitter() * 500)));
    }
    return undefined;
  });
}
