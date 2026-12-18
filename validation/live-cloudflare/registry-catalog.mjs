/* global AbortSignal */

// What Cloudflare's registry catalog lists for one run's repositories. The
// live check reads it to verify eden destroy, so it shares nothing with the
// per-repository listing that the CLI reads.

import { Buffer } from "node:buffer";
import { Agent, request } from "node:https";

const REGISTRY_HOST = "registry.cloudflare.com";
// How many entries one page of the catalog holds.
const PAGE_ENTRIES = 25;
const REPOSITORY = /^[a-z0-9]+(?:[._/-]+[a-z0-9]+)*$/u;
const ENTRY = /^(?:sha256:[0-9a-f]{64}|[A-Za-z0-9_][A-Za-z0-9._-]{0,127})$/u;

// One GET to the registry on a connection of its own: no proxy, certificate
// verification on, no redirect followed, 60 seconds and 16 MiB at most.
function registryGet(path, authorization) {
  return new Promise((done, fail) => {
    const sent = request({
      host: REGISTRY_HOST,
      port: 443,
      method: "GET",
      path,
      headers: { Authorization: authorization, Accept: "application/json" },
      agent: new Agent({ keepAlive: false }),
      rejectUnauthorized: true,
      signal: AbortSignal.timeout(60_000),
    }, (response) => {
      if (response.statusCode !== 200) {
        sent.destroy();
        fail(new Error("the registry catalog answered HTTP " + response.statusCode));
        return;
      }
      const chunks = [];
      let size = 0;
      response.on("data", (chunk) => {
        size += chunk.length;
        if (size > 16 * 1024 * 1024) {
          sent.destroy();
          fail(new Error("the registry catalog is larger than 16 MiB"));
          return;
        }
        chunks.push(chunk);
      });
      response.on("end", () => done(Buffer.concat(chunks).toString("utf8")));
      response.on("close", () => fail(new Error("the registry closed the connection before the catalog ended")));
    });
    // The error's own text is left out: it is the provider's, not this check's.
    sent.on("error", () => fail(new Error("the request to the registry catalog failed or timed out")));
    sent.end();
  });
}

/**
 * Every tag and `sha256:` entry the catalog lists under `account` for the
 * repositories whose name starts with `repositoryPrefix`, as
 * `repository:tag` and `repository@sha256:…`. `credential` is the JSON that
 * `wrangler containers registries credentials` printed.
 *
 * A page holds up to `n` entries, in the order of the registry's keys,
 * `<account>/<repository>/<entry>`, and lists the entries after `last`;
 * `last` names a repository or exactly one entry. Measured on 2026-12-18
 * against a repository holding `t1` and `t2`: with `n=1` the catalog
 * answered `{"repositories":{"<account>/<repository>":["t1"]}}`, then
 * `["t2"]` for `last=<account>/<repository>/t1`, then no repositories for
 * `last=<account>/<repository>/t2`. So `n` counts entries and a page can
 * end inside a repository, and the cursor of the entry that ends it reads
 * on with the entries the repository still has. A page that reaches the
 * end of the catalog names no repository, as on 2026-12-03.
 *
 * Derive the next key as `<account>/<repository>/<entry>` from the name and
 * entry the page lists, and require that empty page. Start just before this
 * run's repositories and return only their entries.
 *
 * On 2026-11-18 the Link header's cursor was
 * `<account>/<account>/<repository>/<entry>`, with the account twice. That
 * is the registry's own index key: the `page_token` of a Link read on
 * 2026-12-18 decodes to `afterKey: "v1:index:tag:<account>/<account>/<repository>/<entry>"`.
 * As a `last` it is not a cursor the catalog takes — read on 2026-12-18 it
 * sorts before every key, so a page asked for after it lists the first page
 * again. Build keys from the name the page names, which carries the account
 * once, and leave out any `manifests` segment: `manifests` sorts as an entry
 * name of its own, so a repository whose next entry begins before `m`
 * (`candidate`, say) would go unlisted.
 *
 * The registry also answered HTTP 500, or nothing, for a page it served
 * seconds later, so each page gets four tries. It throws unless the
 * credential is for `account` and every page names only repositories of
 * that account, with keys strictly ascending after the cursor and no
 * duplicate fields. At most 50 pages.
 */
export async function registryCatalogRefs({ account, repositoryPrefix, credential, get = registryGet }) {
  if (
    typeof account !== "string" ||
    credential?.account_id !== account || credential.registry_host !== REGISTRY_HOST ||
    typeof credential.username !== "string" || typeof credential.password !== "string"
  ) throw new Error("the registry credential is not for this run's account on " + REGISTRY_HOST);
  const authorization = "Basic " + Buffer.from(credential.username + ":" + credential.password).toString("base64");
  const refs = [];
  let last = account + "/" + repositoryPrefix;
  for (let page = 0; page < 50; page += 1) {
    const path = "/v2/_catalog?tags=true&n=" + PAGE_ENTRIES + "&last=" + encodeURIComponent(last);
    let answer;
    for (let attempt = 1; answer === undefined; attempt += 1) {
      try {
        answer = await get(path, authorization);
      } catch (error) {
        if (attempt === 4) throw error;
      }
    }
    let repositories;
    try {
      const catalog = JSON.parse(answer);
      // JSON.parse keeps the last of two fields with one name, so a body that
      // lists a repository twice must not be read as listing it once.
      const squeezed = (text) => text.replace(/\s/gu, "");
      if (Object.keys(catalog ?? {}).join() === "repositories" && squeezed(JSON.stringify(catalog)) === squeezed(answer)) {
        repositories = catalog.repositories;
      }
    } catch {
      repositories = undefined;
    }
    if (typeof repositories !== "object" || repositories === null || Array.isArray(repositories)) {
      throw new Error("the registry catalog has no repositories object, or names a field twice");
    }
    let next = last;
    for (const [name, entries] of Object.entries(repositories)) {
      const repository = name.startsWith(account + "/") ? name.slice(account.length + 1) : undefined;
      if (repository === undefined || !REPOSITORY.test(repository) || !Array.isArray(entries) || entries.length === 0) {
        throw new Error("the registry catalog has an invalid repository or entry list");
      }
      for (const entry of entries) {
        if (typeof entry !== "string" || !ENTRY.test(entry)) throw new Error("the registry catalog has an invalid entry");
        const key = name + "/" + entry;
        if (key <= next) throw new Error("the registry catalog's entries are not strictly ascending after the cursor");
        next = key;
        if (repository.startsWith(repositoryPrefix)) {
          refs.push(repository + (entry.startsWith("sha256:") ? "@" : ":") + entry);
        }
      }
    }
    if (next === last) return refs;
    last = next;
  }
  throw new Error("the registry catalog did not end after 50 pages");
}
