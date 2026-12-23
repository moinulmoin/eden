import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { awsFailure } from "./eve-aws-contract.js";
import { EveCliError, type EveCliDiagnostic } from "./eve.js";

export type AwsData = Record<string, unknown>;
export type AwsRead = (action: string, input: Readonly<AwsData>) => Promise<AwsData>;
export type AwsEvidenceCheck = (reads: string, ...ids: (string | undefined)[]) => void;

export function withAwsEvidence<T>(
  result: Promise<T>, checking: AwsEvidenceCheck | undefined, reads: string, ...ids: (string | undefined)[]
): Promise<T> {
  if (checking === undefined) return result;
  return result.catch((error: unknown) => {
    checking(reads, ...ids);
    throw error;
  });
}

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

/** The answer to the one same-token resend of a request whose first send got no AWS answer. */
export type AwsResendResponse = { readonly kind: "unknown"; readonly failure?: string } | AwsServiceError;

export type AwsWriteResponse =
  | { readonly kind: "acknowledged" }
  | { readonly kind: "unknown"; readonly failure?: string; readonly resend?: AwsResendResponse }
  | AwsServiceError;

export function isAwsStackRefusal(action: string, response: AwsWriteResponse | undefined): boolean {
  if ((action !== "CreateStack" && action !== "UpdateStack" && action !== "DeleteStack") ||
      response?.kind !== "service-error" || response.fault !== "client" || response.retryable === true) return false;
  // AlreadyExistsException joins the definite refusals: CloudFormation answers it before anything of the create lands.
  return response.httpStatus === 400 && (response.code === "ValidationError" ||
    (action === "CreateStack" && (/^InsufficientCapabilities(?:Exception)?$/u.test(response.code) || response.code === "AlreadyExistsException")));
}

// The IAM actions behind the bare SDK action names every caller passes, for the permission failure's message.
const AWS_ACTION_SERVICE: Readonly<Record<string, string>> = {
  DescribeStacks: "cloudformation", DescribeStackEvents: "cloudformation", ListStackResources: "cloudformation",
  CreateStack: "cloudformation", UpdateStack: "cloudformation", DeleteStack: "cloudformation",
  DescribeServices: "ecs", DescribeTasks: "ecs", ListTasks: "ecs", RunTask: "ecs",
  DescribeImages: "ecr", BatchGetImage: "ecr", GetAuthorizationToken: "ecr",
  ListSecretVersionIds: "secretsmanager", PutSecretValue: "secretsmanager",
  DescribeLogGroups: "logs",
  DescribeVpcs: "ec2", DescribeSubnets: "ec2", DescribeRouteTables: "ec2", DescribeInternetGateways: "ec2",
  DescribeSecurityGroups: "ec2", DescribeVpcBlockPublicAccessOptions: "ec2", DescribeVpcBlockPublicAccessExclusions: "ec2",
  DescribeFileSystems: "elasticfilesystem", DescribeTargetHealth: "elasticloadbalancing", DescribeCertificate: "acm",
  GetCallerIdentity: "sts",
  CreateInstances: "lightsail", AllocateStaticIp: "lightsail", AttachStaticIp: "lightsail",
  PutInstancePublicPorts: "lightsail", EnableAddOn: "lightsail", DeleteInstance: "lightsail", ReleaseStaticIp: "lightsail",
  GetInstance: "lightsail", GetInstances: "lightsail", GetStaticIp: "lightsail", GetInstanceAccessDetails: "lightsail", GetInstanceSnapshots: "lightsail",
};

export function awsActionName(action: string | undefined): string {
  const service = action === undefined ? undefined : AWS_ACTION_SERVICE[action];
  return service === undefined || action === undefined ? action ?? "unknown" : `${service}:${action}`;
}

// A permission denial AWS answered with, as the services shape it: never a credential problem, which has its own codes.
export function isAwsAccessDenied(response: AwsWriteResponse | undefined): boolean {
  return response?.kind === "service-error" && response.fault === "client" && response.retryable !== true &&
    ((response.httpStatus === 403 && /^(?:AccessDenied(?:Exception)?|(?:Client\.)?UnauthorizedOperation)$/u.test(response.code)) ||
      (response.httpStatus === 401 && response.code === "NotAuthorized"));
}

// A denied read or write is a definitive answer, never an ownership question: it names the exact IAM action and
// points at the documented deploy policy. The service's own message text never reaches the output.
export function awsAccessDeniedDiagnostic(error: AwsRequestFailure, action: string | undefined): EveCliDiagnostic {
  return { code: "AWS-ACCESS-DENIED", source: "aws", message: `${awsActionName(action ?? error.action)}: ${error.shown}` };
}

export function awsAccessDenied(error: AwsRequestFailure, action: string | undefined): EveCliError {
  const named = awsActionName(action ?? error.action);
  return awsFailure("EVE_AWS_ACCESS_DENIED", `AWS denied the ${named} action in the selected account and region.`,
    [awsAccessDeniedDiagnostic(error, action)]);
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

const SHOWN_NAMES = new Set(["unlisted error", ...AWS_TRANSPORT_KINDS, ...AWS_THROTTLE_KINDS, ...AWS_CREDENTIAL_KINDS, ...AWS_PROVIDER_KINDS]);

/** Whether a recorded failure kind is one awsFailureShown can produce: a listed name, optionally with an HTTP status. */
export function isAwsFailureShown(value: unknown): value is string {
  const match = typeof value === "string" ? /^(.+?)(?: HTTP ([1-5]\d\d))?$/u.exec(value) : null;
  return match !== null && SHOWN_NAMES.has(match[1]!);
}

// The observation deadline of the beforeDeadline loop the current read runs in, if any.
const readBudget = new AsyncLocalStorage<{ readonly deadline: number; readonly now: () => number }>();

// A read that fails at the transport level or on throttling is tried again twice, 250 ms apart. A retry never starts once the
// caller's observation deadline has passed, checked before and after the pause; a read already in flight finishes within its own
// request timeout. Writes never retry: their outcome is unknown until a read proves it. A permission denial is never retried and
// never left to a caller's catch-all: it converts here to the permission failure that names the denied action.
export function withTransientReadRetry(api: AwsApi, attempts = 3): AwsApi {
  const read: AwsRead = async (action, input) => {
    for (let attempt = 1; ; attempt++) {
      try {
        return await api.read(action, input);
      } catch (error: unknown) {
        const budget = readBudget.getStore();
        if (!(error instanceof AwsRequestFailure)) throw error;
        error.action ??= action;
        if (isAwsAccessDenied(error.response)) throw awsAccessDenied(error, action);
        const spent = () => budget !== undefined && budget.now() >= budget.deadline;
        if (!error.kind.transient || attempt >= attempts || spent()) throw error;
        await sleep(250);
        if (spent()) throw error;
      }
    }
  };
  return { assertScope: () => api.assertScope(), read, write: (action, input) => api.write(action, input) };
}

// The one diagnostic a failed read leaves: the Eden read's name and the failure's kind, never a service's message text.
export function awsReadDiagnostic(error: unknown, action?: string): EveCliDiagnostic {
  const shown = error instanceof AwsRequestFailure ? error.shown : "unlisted error";
  const read = error instanceof AwsRequestFailure ? error.action ?? action : action;
  return { code: "AWS-READ-FAILED", source: "aws", message: `${read === undefined ? "" : `${read}: `}${shown}` };
}

export function unconfirmedRead(message: string, error: unknown, action?: string): never {
  throw awsFailure("EVE_AWS_OWNERSHIP_UNPROVEN", message, [awsReadDiagnostic(error, action)]);
}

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

export function awsCanonical(value: unknown): string {
  return JSON.stringify(value, (_key: string, part: unknown) => {
    const record = object(part);
    return record === undefined ? part : Object.fromEntries(Object.keys(record).sort().map((key) => [key, record[key]]));
  });
}

export function awsConfiguration(value: unknown): string {
  return createHash("sha256").update(awsCanonical(value)).digest("hex");
}

export function awsBirth(value: unknown): { readonly createdAt: string } {
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) ownership("AWS did not return a valid creation time.");
  return { createdAt: value.toISOString() };
}

export function stringPages(
  read: AwsRead, action: string, input: Readonly<AwsData>, key: string, token: string,
): Promise<readonly string[]> {
  return pages(async (name, request) => {
    const page = await read(name, request);
    const value = page[key];
    if (!Array.isArray(value) || value.some((entry: unknown) => typeof entry !== "string")) {
      ownership("An AWS inventory did not return a complete list of identifiers.");
    }
    return { ...page, [key]: value.map((id: unknown) => ({ id })) };
  }, action, input, key, token).then((entries) => {
    const values = entries.map((entry) => entry.id as string);
    if (new Set(values).size !== values.length) ownership("An AWS inventory returned a repeated native identifier.");
    return values;
  });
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
