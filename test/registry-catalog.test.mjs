import { URL } from "node:url";
import { expect, test } from "vitest";
import { registryCatalogRefs } from "../validation/live-cloudflare/registry-catalog.mjs";

const account = "account-test";
const repositoryPrefix = "eden-live-fixture-";
const repository = repositoryPrefix + "one";
const nextRepository = repositoryPrefix + "two";
const followingRepository = "unrelated";
const digest = "sha256:" + "a".repeat(64);
const credential = { account_id: account, registry_host: "registry.cloudflare.com", username: "fixture", password: "" };
const page = (repositories) => JSON.stringify({ repositories });
const key = (name, entry) => `${account}/${name}/${entry}`;

test("reads catalog pages through an empty page and returns only the target's entries", async () => {
  const pages = new Map([
    [`${account}/${repositoryPrefix}`, page({ [`${account}/${repository}`]: ["candidate"] })],
    [key(repository, "candidate"), page({ [`${account}/${repository}`]: [digest], [`${account}/${nextRepository}`]: ["latest"] })],
    [key(nextRepository, "latest"), page({ [`${account}/${followingRepository}`]: ["latest"] })],
    [key(followingRepository, "latest"), page({})],
  ]);
  const visited = [];
  const refs = await registryCatalogRefs({
    account, repositoryPrefix, credential,
    get: async (path) => {
      const url = new URL(path, "https://registry.cloudflare.com");
      expect(url.pathname).toBe("/v2/_catalog");
      expect(url.searchParams.get("tags")).toBe("true");
      expect(url.searchParams.get("n")).toBe("25");
      const cursor = url.searchParams.get("last");
      visited.push(cursor);
      return pages.get(cursor);
    },
  });
  expect(visited).toEqual([...pages.keys()]);
  expect(refs).toEqual([`${repository}:candidate`, `${repository}@${digest}`, `${nextRepository}:latest`]);
});

test("reads a page that ends inside a repository to the rest of it", async () => {
  const pages = new Map([
    [`${account}/${repositoryPrefix}`, page({ [`${account}/${repository}`]: ["t1"] })],
    [key(repository, "t1"), page({ [`${account}/${repository}`]: ["t2"] })],
    [key(repository, "t2"), page({})],
  ]);
  const visited = [];
  const refs = await registryCatalogRefs({
    account, repositoryPrefix, credential,
    get: async (path) => {
      const cursor = new URL(path, "https://registry.cloudflare.com").searchParams.get("last");
      visited.push(cursor);
      return pages.get(cursor);
    },
  });
  expect(visited).toEqual([...pages.keys()]);
  expect(refs).toEqual([`${repository}:t1`, `${repository}:t2`]);
});

test.each([
  ["an invalid payload", page(null), "no repositories object"],
  ["a repository without entries", page({ [`${account}/${repository}`]: [] }), "invalid repository or entry list"],
  ["a duplicate field", '{"repositories":{"account-test/eden-live-fixture-one":["latest"]},"repositories":{}}', "no repositories object"],
  ["another account", page({ [`another-account/${repository}`]: ["latest"] }), "invalid repository or entry list"],
  ["a repeated cursor", page({ [`${account}/${repository}`]: ["candidate"] }), "not strictly ascending"],
  ["unordered entries", page({ [`${account}/${repository}`]: ["rootfs-a", "latest"] }), "not strictly ascending"],
])("rejects the catalog after a valid page followed by %s", async (_name, followUp, error) => {
  let requested = 0;
  await expect(registryCatalogRefs({
    account, repositoryPrefix, credential,
    get: async () => requested++ === 0 ? page({ [`${account}/${repository}`]: ["candidate"] }) : followUp,
  })).rejects.toThrow(error);
  expect(requested).toBe(2);
});

test("does not turn a failed follow-up into a short catalog", async () => {
  let requested = 0;
  await expect(registryCatalogRefs({
    account, repositoryPrefix, credential,
    get: async () => {
      if (requested++ === 0) return page({ [`${account}/${repository}`]: ["candidate"] });
      throw new Error("the registry catalog answered HTTP 500");
    },
  })).rejects.toThrow("HTTP 500");
  expect(requested).toBe(5);
});
