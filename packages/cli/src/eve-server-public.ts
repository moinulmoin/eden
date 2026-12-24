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
import { lookup as dnsLookup } from "node:dns/promises";


export interface EveServerPublicEndpointResult {
  readonly ok: boolean;
  /** Why the endpoint did not prove out, for the failure message. */
  readonly reason?: string;
  /** The last answer was the server's TLS "internal error": it holds no certificate for the name. */
  readonly noCertificate?: boolean;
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
    /** Called once, after about 20 seconds in a row of "no certificate" answers; the window then starts again. */
    readonly onNoCertificate?: () => Promise<void>,
  },
): Promise<EveServerPublicEndpointResult> {
  const deadlineMs = options?.deadlineMs ?? (siteHost === undefined ? 15_000 : 120_000);
  let deadline = Date.now() + deadlineMs;
  let lastReason = "no answer";
  // The hostname is resolved the way a client's resolver sees it: the answer
  // must include the server's own address, or the public name sends real
  // clients somewhere else and no pinned check may call that success. DNS
  // propagation gets the same bounded window as the certificate.
  if (siteHost !== undefined) {
    for (;;) {
      const resolved = await dnsLookup(siteHost, { all: true }).then(
        // Every IPv4 address the name advertises must be the server's own:
        // one stale address beside the right one still sends real clients
        // somewhere else, and no pinned check may call that success.
        (addresses) => addresses.filter((entry) => entry.family === 4).map((entry) => entry.address),
        () => [] as readonly string[],
      );
      if (resolved.length > 0 && resolved.every((address) => address === serverAddress)) break;
      lastReason = resolved.length === 0
        ? `the name ${siteHost} does not resolve yet`
        : `the name ${siteHost} resolves to ${resolved.slice(0, 3).join(", ")}, and every one of them must be the server's own address`;
      if (Date.now() > deadline) return { ok: false, reason: lastReason };
      await new Promise((resolvePromise) => { setTimeout(resolvePromise, 3_000); });
    }
    // The clock spent on propagation is part of the window's cost, but the
    // certificate issuance gets its own bounded wait after the name is right.
    deadline = Date.now() + deadlineMs;
  }
  // The HTTPS request is pinned to the server's own address: resolution proved
  // the name points here, the pinned connection proves this server answers
  // for it, and the certificate still has to verify for the hostname itself.
  // Redirects are never followed.
  const lookup: LookupFunction | undefined = siteHost === undefined ? undefined :
    (_hostname, lookupOptions, callback) => {
      const all = typeof lookupOptions === "object" && lookupOptions !== null &&
        (lookupOptions as { all?: boolean }).all === true;
      callback(null, (all ? [{ address: serverAddress, family: 4 }] : serverAddress) as never, 4);
    };

  const url = siteHost === undefined
    ? `http://${serverAddress}/eve/v1/health`
    : `https://${siteHost}/eve/v1/health`;
  let noCertificate = false;
  let onNoCertificate = siteHost === undefined ? undefined : options?.onNoCertificate;
  let noCertificateSince: number | undefined;
  for (;;) {
    noCertificate = false;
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
      noCertificate = /alert internal error|ALERT_INTERNAL_ERROR/.test(`${code} ${message}`);
    }
    noCertificateSince = noCertificate ? noCertificateSince ?? Date.now() : undefined;
    if (onNoCertificate !== undefined && noCertificateSince !== undefined && Date.now() - noCertificateSince >= 20_000) {
      await onNoCertificate();
      onNoCertificate = undefined;
      deadline = Date.now() + deadlineMs;
    }
    if (Date.now() > deadline) break;
    await new Promise((resolvePromise) => { setTimeout(resolvePromise, 3_000); });
  }
  return { ok: false, reason: lastReason, noCertificate };
}
