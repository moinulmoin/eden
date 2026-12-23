/**
 * The public proof of a deployed or restored agent: one request to the address
 * the user was given, from the laptop, exactly as a client would reach it. With
 * a site name the request is trusted HTTPS pinned to the server's own address
 * (no redirects, no DNS trust), and the certificate gets a bounded window to
 * issue; without one it is plain HTTP. A deployment never reports live on a
 * proxy configuration this check did not prove.
 */

import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";


export interface EveServerPublicEndpointResult {
  readonly ok: boolean;
  /** Why the endpoint did not prove out, for the failure message. */
  readonly reason?: string;
}

type LookupFunction = (
  hostname: string,
  options: unknown,
  callback: (error: NodeJS.ErrnoException | null, address: string, family: number) => void,
) => void;

function once(
  url: string,
  options: {
    readonly lookup?: LookupFunction | undefined,
    readonly ca?: string | undefined,
    readonly timeoutMs: number,
  },
): Promise<{ readonly status: number; readonly body: string }> {
  return new Promise((resolvePromise, reject) => {
    const transport = url.startsWith("https:") ? httpsRequest : httpRequest;
    const request = transport(url, {
      method: "GET",
      timeout: options.timeoutMs,
      ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
      // rejectUnauthorized stays true: the trusted check is the point.
      ...(options.ca === undefined ? {} : { ca: options.ca }),
    }, (response) => {
      const chunks: Buffer[] = [];
      response.on("data", (chunk: Buffer) => chunks.push(chunk));
      response.on("end", () => resolvePromise({
        status: response.statusCode ?? 0,
        body: Buffer.concat(chunks).toString("utf8"),
      }));
      response.on("error", reject);
    });
    request.on("timeout", () => { request.destroy(new Error("timeout")); });
    request.on("error", reject);
    request.end();
  });
}

/**
 * Probe the public endpoint until it serves a ready health answer or the
 * deadline passes. Every failure inside the window is retryable — a
 * certificate still issuing, a connection the firewall is still opening — so
 * only the last failure's reason is reported.
 */
export async function verifyEveServerPublicEndpoint(
  serverAddress: string,
  siteHost: string | undefined,
  options?: {
    /** The trusted-HTTPS window for the certificate to appear; plain HTTP gets one short try per second for a few seconds. */
    readonly deadlineMs?: number,
    /** Test seam only: trust an extra certificate authority. Production never passes this. */
    readonly ca?: string,
  },
): Promise<EveServerPublicEndpointResult> {
  const deadlineMs = options?.deadlineMs ?? (siteHost === undefined ? 15_000 : 120_000);
  const deadline = Date.now() + deadlineMs;
  let lastReason = "no answer";
  // The HTTPS request is pinned to the server's own address: the lookup proves
  // this server answers for this name, whatever DNS says, and the certificate
  // still has to verify for the hostname itself. Redirects are never followed.
  const lookup: LookupFunction | undefined = siteHost === undefined ? undefined :
    (_hostname, lookupOptions, callback) => {
      const all = typeof lookupOptions === "object" && lookupOptions !== null &&
        (lookupOptions as { all?: boolean }).all === true;
      callback(null, (all ? [{ address: serverAddress, family: 4 }] : serverAddress) as never, 4);
    };

  const url = siteHost === undefined
    ? `http://${serverAddress}/eve/v1/health`
    : `https://${siteHost}/eve/v1/health`;
  for (;;) {
    try {
      const answer = await once(url, {
        ...(lookup === undefined ? {} : { lookup }),
        ...(options?.ca === undefined ? {} : { ca: options.ca }),
        timeoutMs: 8_000,
      });
      if (answer.status === 200 && answer.body.includes('"status":"ready"')) {
        return { ok: true };
      }
      lastReason = answer.status === 200
        ? "the health endpoint answered without ready"
        : `the health endpoint answered with status ${answer.status}`;
    } catch (error: unknown) {
      const code = (error as { code?: string }).code;
      const message = error instanceof Error ? error.message : String(error);
      lastReason = code !== undefined && code !== ""
        ? `${code}: ${message.slice(0, 120)}`
        : message.slice(0, 120);
    }
    if (Date.now() > deadline) break;
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 3_000); });
  }
  return { ok: false, reason: lastReason };
}
