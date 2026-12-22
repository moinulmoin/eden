# Security

This page covers what Eden does with your secrets, what is public, and what
Eden can change. Most sections are per target: Cloudflare is the default,
the [Docker security boundary](#docker-security-boundary) covers
`--target docker`, and the [AWS template security boundary](#aws-template-security-boundary)
covers `--target aws` — whose deploy identity is equivalent to an account
administrator, so use a dedicated account. For the overall design
see [How Eden works](./how-it-works.md).

## Secrets and the env file

Runtime values such as model keys and auth secrets go in an env file you pass
with `--env-file`. Keep it outside the project and outside source control,
readable only by you:

```sh
chmod 600 ~/.config/my-agent/preview.env
```

All three targets exclude the explicit env-file path from the source snapshot.
With stable device and inode numbers, Eden also refuses to copy the same file
from another included source path. The error does not report either path,
the file identity, or any values.

The identity check needs a file system that reports stable device and inode
numbers. It does not protect against another path to the same file on mounts
that lack them, which can include network or FUSE mounts. If the env file's
inode is zero, Eden keeps the pathname exclusion but skips the identity
check. Keep the env file outside the project and do not link to it from source.

How Eden handles it on Cloudflare:

- **Validated before anything else.** The file must be a regular file (no
  symbolic links), UTF-8 `KEY=VALUE` records, and must not set names Eden
  reserves for the host, such as `HOST`, `PORT`, `NITRO_*`, `NODE_ENV`,
  `NODE_EXTRA_CA_CERTS`, or Eden's own identity variables. `EVE_DEV`,
  `VERCEL`, `VERCEL_ENV`, and `VERCEL_TARGET_ENV` are also rejected: they
  switch Eve into development mode, which can let unauthenticated callers
  in. Eden checks that the file does not change while the deploy runs. See
  the [reference](./reference.md) for the exact rules.
- **Excluded by path.** Eden copies your project into the builder without
  the explicit env-file path, any `.env*` or `*.env` file, or credential
  files (`.npmrc`, `.pnpmrc`, `.pypirc`, `.yarnrc`, `.yarnrc.yml`,
  `bunfig.toml`, `.bunfig.toml`, `.dev.vars`, `.dev.vars.*`, `.netrc`,
  `.git-credentials`, `id_rsa`, `id_ecdsa`, `id_ed25519`, `id_dsa`,
  `id_ecdsa_sk`, `id_ed25519_sk`, `id_xmss`, `*.p12`, `*.pfx`,
  `.aws/credentials` and `.aws/config` at any depth, `*.tfvars`, `secrets.json`,
  `credentials.json`,
  `service-account.json`, `*.pem`, `*.key`). These names match in any letter
  case. Public SSH keys (`*.pub`) are not excluded. The `.aws/config` entry
  covers only a regular file: a directory of that name is application data
  and ships with its contents. If the
  install or `eve build` output still contains one of those files, or a
  symbolic link that points outside the project, the deploy stops with
  `SECRET_EXCLUSION_FAILED`.
- **Not from your shell.** Eden runs Docker, and the `file` tool that checks
  native modules, with a minimal environment
  (`PATH`, `HOME`, `TMPDIR`, locale, and Docker settings) and starts the local
  boot check with a private environment bound to `127.0.0.1` only, so
  unrelated credentials in your terminal do not reach the build and the
  boot-check port is not exposed to other machines. If Eve exits during the
  boot check, the failure shows the last lines Eve printed, with env-file
  values redacted.
- **Uploaded as Worker secrets.** The values are uploaded together with the
  Worker version (`cf deploy --prebuilt --secrets-file`), so code and values
  change together. Eden writes them to one file, readable only by your user,
  in the private temporary folder that command runs in, and deletes the
  folder when the command ends, when it times out, and when Eden gets
  Ctrl-C (`SIGINT`) or `SIGTERM`. A killed Eden (`SIGKILL`), a crash, or a
  power loss can leave the folder: it is `eden-cf-<random>` under your
  temporary folder, mode `0700`, with `secrets.json` mode `0600`. Delete it
  by hand if a deploy ended that way. `cf` runs with `CLOUDFLARE_ACCOUNT_ID` set to
  the account Eden checked, so the values go to that account or the upload
  fails. Secrets the file does not name stay as they are. On an update Eden
  may also set its own deployment-control token at once with
  `cf workers secrets bulk-edit`, again from a file. Values are not written
  to command arguments, image layers, generated artifacts, or normal logs.
- **Given to the container at start.** When the Durable Object starts the
  container, it reads those secrets and passes them in as environment
  variables. Only the names from the current deploy's env file are passed, so
  use the same `--env-file` on every deploy.
- **`destroy` takes no env file.** Cleanup never needs your secrets.

On Docker there is no secret store: Eden passes the values through the
Docker client's environment and puts only the variable names in Docker
command arguments. On AWS, Eden stores the whole env file as one Secrets
Manager secret, and the tasks read it from there; the deploy identity can
read it indirectly by deploying code that prints it — one reason it is
equivalent to an administrator, as
[AWS permissions](./aws-permissions.md#who-can-deploy) explains.

## What is public

On Cloudflare your agent gets a public `https://<name>.<subdomain>.workers.dev`
URL. Anyone who finds it can send requests, so **your Eve authenticator is
what protects the agent.** The authenticators that `eve init` generates for
Vercel and localhost do not grant access on Cloudflare; replace the placeholder in
`agent/channels/eve.ts` with a real
[Eve authenticator](https://eve.dev/docs/guides/auth-and-route-protection)
before you deploy.

Eve `1.10.0` also restricts new channel sessions to their members. An
authenticated caller outside the session normally gets the same response as
for a missing session. Use Eve's `eveChannel({ sessionAccess })` to grant
access when collaborators or services need it. Sessions created before
`1.10.0` keep the old behavior until they expire.

Any request wakes the container and restarts its idle timer (one hour by
default), even one your authenticator rejects, because only Eve knows who is
allowed in. Someone who finds the URL can therefore keep the container
running, which costs you Container time; it cannot get past your
authenticator.

What the Worker does for you:

- Returns `404` for Eve's internal workflow queue routes
  (`/.well-known/workflow/v1/flow` and `/step`) and for `/__eden/world/*`.
  Eve's own queue deliveries reach the container through an internal path
  instead, so the public routes are never needed. The Cloudflare World
  relies on this: it declares `queueAuthMode: "skip"`, so Eve does not
  authenticate queue deliveries itself.
- Still forwards token-bearing `webhook/<token>` routes and `manifest.json`,
  which Eve protects itself.
- Removes headers a client could spoof: `forwarded`, `x-real-ip`,
  `true-client-ip`, `x-original-host`, `x-proxy-host` and similar, plus every
  incoming `x-forwarded-*`, `x-eden-*`, and `cf-*` header. It then sets its own
  `host`, `forwarded`, and `x-forwarded-host`/`-port`/`-proto`, so Eve sees the
  real public origin.
- Adds `x-eden-eve-*` response headers with the Worker name, public origin,
  deployment and generation IDs, and container instance name. They identify
  the deployment; they contain no secrets.

The container's Cloudflare World RPC endpoint always requires a per-start
secret supplied only to that container's World client; requests without it
get `403`. This protects workflow state across sessions; the RPC endpoint is
not protected by the agent's Eve authenticator. Preflight requires a
Cloudflare World package with this capability (0.10.0 or later). Older kept
versions without this capability could expose every session's workflow state through
their sandbox. The next deploy now removes their routes and retires them
regardless of live sessions, queued messages, or transfers. This includes
the legacy `eden-cloudflare` version from Eden ≤`0.9.0`. Their sessions end;
users must start new ones. Their next message fails; Eve may return the generic
"Failed to send the session message" error. Authenticated kept versions retain normal drain
behavior. `EDEN_WORLD_TOKEN` is reserved and cannot be supplied through
`--env-file`.

## Docker security boundary

Use one trusted local Docker Engine 28 or later, through a Unix socket.
Docker administrators can inspect and change containers and read their
environment. Docker preflight and deploy require a private `--env-file`.
Eden passes the values through the Docker client's environment and puts
only the variable names in Docker command arguments. No Worker secret
store is involved. The application container's stdout and stderr go to the
engine's default logs, outside Eden's redaction. Do not log secrets in
your application.

Eden publishes the app only at `http://127.0.0.1:<port>`. Loopback limits
network exposure; it does not authenticate callers on the host. Use real
Eve authentication. There is no Worker to block internal workflow routes
or sanitize forwarded headers. If you expose the app beyond the host, you
must supply and configure a reverse proxy. You own TLS, access control,
route filtering, and which forwarded headers the app can trust. Do not
expose Eve's internal queue routes, `/.well-known/workflow/v1/flow` and
`/.well-known/workflow/v1/step`, to untrusted clients.

Give each target its own Postgres database. Before bootstrap, deploy refuses
another Eden service on the selected engine with the same fingerprint of
the normalized host, port, and database name. Usernames, passwords, and
query parameters are not part of the fingerprint. This is not a database
lock. It cannot guarantee exclusivity across address aliases, simultaneous
first deploys, or different engines.

Eden manages the exact owned container, conversation volume, private
network, and image on the recorded engine. It uses local records to prove
ownership, not Docker labels alone. Keep those records under `.eden/` and
do not delete resources by prefix. Destroy removes the conversation
volume and its files. It neither reads the env file nor connects to the
supplied Postgres database.

## The sandbox

Eden agents use Eve's `just-bash` sandbox: a simulated shell that runs inside
Eve's own process, not a separate Linux VM like Vercel Sandbox. Treat it as a
convenience for file and text work, not as an isolation boundary between the
agent's commands and the rest of the container.

- The sandbox and the container have unrestricted outbound internet access.
  Eve offers no setting to restrict just-bash networking
  ([eve#2927](https://github.com/vercel/eve/issues/2927)).
- Be careful with tools and skills that let untrusted users steer the agent's
  shell or network calls.

### Docker Linux sandbox provider (internal)

The Docker Linux sandbox is in development and is not available in a released Eden yet.

The provider's preparation step only records workspace and skill files.
It does not run authored setup, read broker credentials, or contact Docker.
Source selection is a support check, not a security boundary against
authored Eve code. Treat seeds as files shipped in the image and do not put
secrets in them. The runtime client sends its bearer only to the configured
broker origin and does not follow redirects.

### Docker Linux sandbox egress

The Docker Linux sandbox is in development and is not available in a released Eden yet.

Each worker has a loopback interface and no Docker network. It cannot
connect directly to the host gateway, the app, Postgres, the broker, or
another worker. HTTPS modes give it a loopback relay to Eden's proxy over
a read-only socket mount. The proxy has its own outbound network, no TCP
listener, and no app or Docker credentials. If the proxy is down, there
is no direct fallback.

Only the proxy writes to the IPC volume. A worker with UID/GID
`1000:1000` can connect to the socket through its read-only mount but
cannot write files or replace the socket there. The proxy never unlinks a
socket left behind by an earlier process at startup.

- `none` is the default. There is no proxy, relay, or worker egress,
  including DNS.
- `registries` allows CONNECT on port 443 only to `github.com`,
  `registry.npmjs.org`, `pypi.org`, and `files.pythonhosted.org`.
  It checks the name at CONNECT time and refuses other names before DNS.
  This limits the addresses the proxy dials, not the sites a worker can
  reach. The proxy does not inspect TLS, so other sites served at those
  addresses on the same networks can still be reached.
- `public` allows CONNECT on port 443 to DNS names with only global
  unicast answers. It cannot see when an operator routes a globally
  numbered address internally, for example through a VPN or to a host
  service. Use `registries` or `none` when that matters. Do not enable
  `public` if either engine proof or the independent network review fails.

Both HTTPS modes refuse IP literals and reject the entire DNS answer if
even one A or AAAA address is private, loopback, link-local, shared,
multicast, a known transition or metadata address, or otherwise
special-purpose. The proxy connects to the address it checked, without
looking up the name again. It retries a timed-out A or AAAA lookup once
within the connection deadline. It checks all returned addresses before
retrying or dialing. It does not retry other DNS errors or refused answers.
A redirect that opens a new tunnel must pass the same checks.

The proxy allows 64 active connections and 384 admitted starts per minute
for the whole target, not per worker. One worker can exhaust the shared
budget and leave others with `EVE_DOCKER_SANDBOX_EGRESS_BUSY`. Worker
startup retries the readiness probe within a fixed budget. It does not
give the worker another connection path or block other sessions' calls
while waiting. Readiness is not a continuous proxy health check. Bytes
and tunnel lifetime are also bounded.

CONNECT carries opaque bytes. The proxy does not intercept TLS, check
SNI, or inspect paths, headers, or content inside a tunnel. It does not log
destinations or credentials. Either HTTPS mode still allows exfiltration
to reachable services and installing malicious packages. The worker
shares the host kernel through Docker, so this is not isolation for
hostile tenants.

## What Eden can change in your Cloudflare account

Eden acts through your `cf` sign-in (`npx cf@1.0.0-rc.9 auth whoami`), or
through `CLOUDFLARE_API_TOKEN` when you set it, and
never switches accounts silently. For each target it creates one Worker, one
Container application, its Durable Objects, registry images, and, only when
your project has schedules, one Cron Trigger. The exact names are listed in
the [reference](./reference.md).
Eden reads the target's state from Cloudflare's API itself, with `GET`
requests to `api.cloudflare.com` that change nothing; see
[How Eden reads Cloudflare's API](#how-eden-reads-cloudflares-api). Eden
sends requests of its own that can change something to one place only:
`registry.cloudflare.com`. They name only repositories that the deployment record proves
this target owns. When `eden destroy` or an update cleans up such a
repository, Eden:

- reads the registry's listing of the repository, because `cf` lists
  tags only;
- deletes each tag and each `sha256:` entry of the listing with one
  `DELETE` of its own. The registry lists one `sha256:` entry for every
  manifest, with or without a tag. Eden never sends a `DELETE` again,
  even when it got no answer, because the first one may have landed. A
  redirect is an answer like any other: Eden does not follow it, and the
  entry is unproven;
- for the image a same-version update replaced, after the registry
  accepted the `DELETE` of its tag, reads the manifest of that tag and of
  that digest with `GET`. Only the registry's `404` `MANIFEST_UNKNOWN`
  for exactly that tag and that digest, with neither in the listing,
  counts as proof that they are gone, and only when every one of those
  reads finished within 120 seconds of the registry's acceptance.

Eden does not ask the registry to collect unused layers. `cf containers
images delete` sends `PUT /v2/gc/layers` after its tag delete; Eden does
not send it, and runs no `cf` command against the registry.

For these, Eden asks `cf` for a registry credential
(`cf containers registries credentials generate`)
(push and pull on your account's registry, valid for five minutes), checks
that it names the account in the deployment record, and reuses it for that
account only, within one command, until four minutes have passed since it
asked. It drops a
credential the registry answers with `401`. Each request uses a connection
of its own: no proxy, certificate verification always on, no redirect
followed, 30 seconds at most. Eden reads at most 4 KiB of the answer to a
delete and 1 MiB of one page of a listing. Requests that get no answer may
take 60 seconds in total in one command. After that Eden sends no more of
them. `eden destroy` then fails if anything without
one of the registry's kept answers is still in its final listing, or if it
cannot read that listing. `eden deploy` fails `VAL-LIFE-007` when it cannot
prove that everything else in the repository is gone, which includes a
listing it cannot read. The one exception is the image a same-version update
replaced: when its delete cannot be shown, deploy succeeds with the warning
`EVE_SUPERSEDED_IMAGE_NOT_DELETED`. A listing counts as read only when
every page names the recorded account and the repository asked for, lists
entries in ascending order after the page before, and ends with an empty
page, within 100 pages. A `Link` header is optional. When the registry
sends one, it must continue from the page's last entry and be empty only
after an empty page, or Eden refuses the listing. An answer that names a
field twice is refused, for a listing and for a refusal alike. Eden
cannot tell a stale answer from a current one when both pass these checks.
Eden does not store or print the credential.

### What Eden can and cannot read

`cf auth login` keeps its login in the operating system's keychain when one
is available, and in an encrypted file otherwise. Eden reads neither.
In `cf` `1.0.0-rc.9`, a new login asks for `cf`'s default scopes, which
include `billing:read` and `billing:write`. Eden never uses them: none of
its own reads calls a billing endpoint, and in the code of `cf`
`1.0.0-rc.6` none of the `cf` commands below does either. A login made
before keeps the scopes it has. You can revoke `cf`'s access under
[Manage OAuth authorizations](https://dash.cloudflare.com/?to=/profile/access-management/authorization) in the Cloudflare dashboard; `cf` is then signed out. Eden
0.14 and earlier read Wrangler's saved token from disk; this version only
checks whether Wrangler's login file exists, to explain a signed-out `cf`,
and never opens it.

### How Eden reads Cloudflare's API

Eden decides that a Worker or a Container application exists, is absent, or
is its own from the answers of Cloudflare's API themselves: the status, the
`success` field, the errors, and the result. `cf` prints those answers as
text and leaves parts of them out, so Eden makes these reads itself. They
are `GET` requests to `https://api.cloudflare.com/client/v4` only, for the
checked account:

- the Worker's deployments, its versions, one version's bindings, and the
  Worker itself;
- the Container applications of the target's name, and one application;
- the account's `workers.dev` subdomain.

Eden changes nothing with them. Every change to a Worker or a Container
application goes through `cf`. The one change Eden sends itself is registry
cleanup: the delete requests to `registry.cloudflare.com` described under
[What Eden can change in your Cloudflare account](#what-eden-can-change-in-your-cloudflare-account).

The reads need a token. When `CLOUDFLARE_API_TOKEN` is set, Eden sends that
token and takes nothing from `cf`. A token made from Cloudflare's "Edit
Cloudflare Workers" template, unchanged, ran preflight, a first deploy, an
update, and a destroy on 2026-11-20, on an earlier build of this version in
which `cf` made the reads. A narrower set of permissions was not tested, and
no API token was run against this build's own reads.

Without the variable, Eden uses the token of your `cf` login.
`cf 1.0.0-rc.9` has no command that prints it, so Eden gets it this way:

1. Eden opens a listener on `127.0.0.1`, on a port the system picks, before
   it starts `cf`.
2. Eden runs `cf auth whoami` with `CLOUDFLARE_API_BASE_URL` set to that
   listener, under a random path that only this `cf` process is given.
   For this one command Eden passes `cf` no proxy variables and turns its
   telemetry off.
3. `cf` asks the listener who it is and sends its login's token, as it would
   to Cloudflare. On 2026-11-20 (`cf` `1.0.0-rc.2`) and on 2026-11-27
   (`1.0.0-rc.6`) one `cf auth whoami` sent three such requests, for
   `/accounts`, `/memberships` and `/user`. Eden takes the token from the
   first request that has the random path, is a `GET` of one of those three,
   and names the pinned `cf` as its user agent (`cf-cli/1.0.0-rc.9`).
4. The listener answers every request `401` itself and sends none of them
   anywhere.
5. The listener keeps its port until `cf` has exited, also when Eden stops
   `cf` because its time ran out. Only then does it close. So no other
   program can take the port while `cf` may still send the token to it.
   Only `cf`'s own exit counts. When Eden tells `cf` to stop and `cf` does
   not exit within two seconds, Eden takes no token, keeps the port until
   Eden itself ends, and the command fails as it does when no token arrives.

The token stays in Eden's memory for that one command. Eden does not print
it, write it to disk, or put it in a command line or an environment
variable, and sends it nowhere but `api.cloudflare.com`. A login's token
expires, so when Cloudflare answers `401` for it Eden takes it from `cf`
once more. One command can ask `cf` several times. On 2026-11-20 one such
`cf auth whoami` took about half a second.

`eden preflight` makes these reads too. A `cf` that does not hand over its
token fails there, at the
[Cloudflare access check](./troubleshooting.md#val-cli-007-cloudflare-access--cloudflare-access-is-blocked),
and not in the middle of a deploy. `eden destroy` stops with
[`EVE_CF_LOGIN_TOKEN_UNAVAILABLE`](./troubleshooting.md#eve_cf_login_token_unavailable)
and deletes nothing.

What to know about this way of getting the token:

- It relies on behavior Cloudflare does not document as a contract: that
  `cf` honors `CLOUDFLARE_API_BASE_URL` and sends its login's token to that
  address. Eden runs only the `cf` version it pins, and a `cf` that stops
  doing this makes Eden stop, not guess.
- Setting `CLOUDFLARE_API_TOKEN` avoids it: Eden then asks `cf` for
  nothing.
- Compared with Eden 0.14: that version read Wrangler's OAuth token from a
  plain file in your home folder and sent it to `api.cloudflare.com` for
  the same reads. Any program running as you could read that file at any
  time. This version reads no token file. For the length of one
  `cf auth whoami` the token crosses the loopback interface as an HTTP
  header, not encrypted.
- A program running as you can still get the token, now by running the same
  `cf` command itself. The listener's port and random path are in that one
  `cf` process's environment, not in its command line. Who can read a
  process's environment depends on your system: a program running as you
  usually can, and an administrator can. An administrator can also capture
  loopback traffic. Eden does not protect the token from either.
- The checks on the request (path, method, user agent) decide which request
  Eden takes a token from. They do not prove which program sent it. A
  program that sends the listener a request gets `401` and gives Eden
  nothing it would use as a token unless it knows the random path.

Every `cf` command runs in a fresh, private temporary folder that Eden
creates outside the project and deletes afterwards. The folder holds an
empty `cloudflare.config.ts` and the files that one command needs, nothing
else. `cf` gets a fixed list of your shell's variables (see the
[reference](./reference.md#variables-eden-reads)), and
`CLOUDFLARE_API_BASE_URL` is always `https://api.cloudflare.com/client/v4`.
The one exception is the `cf auth whoami` described above, which gets
Eden's own listener as that address and changes nothing on Cloudflare.
So a project's `cloudflare.config.ts` or `.env` file cannot choose the
account or the token.

Eden names the `cf` login in every command: the profile in
`CLOUDFLARE_AUTH_PROFILE`, else `default`. A folder's `cf auth activate`
binding never chooses another. To check the login Eden reads, add the
profile: `npx cf@1.0.0-rc.9 auth whoami --profile default`. Eden's
remediations print the command with the profile. `CLOUDFLARE_AUTH_USE_KEYRING`
is passed to `cf`, so `cf` looks for the login where you told it to keep it.

When a publish that carried runtime values fails, `worker/cf-deploy.log`
keeps nothing that `cf deploy` printed, because `cf` can print a value
whole, wrapped over two lines, or escaped. It keeps `cf`'s exit code and a
sentence of Eden's own that says which known `cf` message was seen, if any.
What `cf` printed for the commands Eden ran afterwards to finish the
publish is kept; those commands are not given the values. The image
push is not given the values, but `cf` hands Docker a registry password for
it, and Docker's output can repeat what it was given. So Eden shows and
keeps nothing `cf` or Docker printed during the push, as for the publish:
the failure message holds `cf`'s exit code and which of a fixed set of
known `cf` messages was seen.

### Which account each command uses

Eden asks `cf auth whoami` which account the login names. That command exits
0 signed in or not, so Eden reads its JSON: `authenticated` and `tokenValid`
must be true, and it must list exactly one account. Eden does not
pin that command; it receives `CLOUDFLARE_ACCOUNT_ID` only when you set it.
`eden preflight` and `eden deploy` ask before the build and again after it.
If the second answer names another account, the command stops at the
[Cloudflare access check](./troubleshooting.md#val-cli-007-cloudflare-access--cloudflare-access-is-blocked)
before it reads or writes anything there. Every other `cf` command runs with
`CLOUDFLARE_ACCOUNT_ID` set to the account Eden checked. For destroy that is
the account in the deployment record, which the login must name:

| `cf` command | When | Account |
| --- | --- | --- |
| `auth whoami` | preflight, deploy, destroy | The login's own; Eden requires exactly one, matching `CLOUDFLARE_ACCOUNT_ID` when you set it |
| `auth whoami` against Eden's own listener | preflight, deploy, destroy, when `CLOUDFLARE_API_TOKEN` is not set | The login's own; see [How Eden reads Cloudflare's API](#how-eden-reads-cloudflares-api) |
| `containers push --tag` | deploy | The checked account |
| `workers secrets bulk-edit` | deploy (an update, for Eden's deployment-control token) | The checked account |
| `deploy --prebuilt` | deploy | The checked account, also named as `settings.accountId` in the Build Output's `config.json`. `cf` refuses the deploy before any request when the two differ |
| `containers applications create`, `workers triggers deploy --prebuilt` | deploy, only to finish a publish that `cf deploy` left half done | The checked account |
| `containers registries credentials generate` | deploy, destroy | The checked account |
| `workers delete --force`, `containers applications delete --force` | destroy | The checked account. Before it deletes the Worker, `cf workers delete` reads the Worker, its Durable Object namespaces, and the account's Container applications. Without `--delete-containers`, which Eden never passes, it deletes no application; Eden deletes the one it checked with `containers applications delete` |

Eden reads and deletes no secret through `cf`. A login that changes
mid-run cannot move one of these commands to another account. If the new
login cannot act on the checked account, the command fails.

- **Exact ownership.** Eden writes a deployment record under
  `.eden/eve-deploy/` in your project. A deploy only updates a target that
  record proves Eden created; anything else fails with
  `VAL-CLI-007-TARGET-CONFLICT` instead of being overwritten.
- **Exact cleanup.** `destroy` requires the recorded Worker and derived
  Container name and the authenticated account. When the Worker exists, Eden
  reads the bindings of the Worker version in service, compares them with
  the recorded deployment and per-publish release IDs, and verifies the
  Container's namespace matches its binding. A Worker whose first publish
  stopped before its Container application existed is proven the same way,
  from that version and the failed attempt's record.
  If the Worker is already gone, the record, account, and exact names still
  permit cleanup of leftover Containers and images. Failed inventory reads
  are indeterminate, not proof of absence. A Worker or a Container application counts
  as absent only on the API's own answer: status `404`, `success` false, a
  null `result`, exactly one error with the expected code (`10007` for a
  Worker, `1609` for a Container application), and no message beside it.
  For a Worker, both the read of its deployments and the read of the Worker
  itself must give that answer. Anything else is unknown, never absent: a
  redirect, a partial answer, a body that names a field twice, a code in
  `messages`, or no answer. A Container application list counts only as a
  whole answer with status `200`, `success` true and no errors, read to its
  last page within twenty pages, with counts that match its entries.
  Each read asks `cf` for the account once and runs every other command on
  that account, and destroy reads nothing from an account other than the
  recorded one. `cf` runs destroy's Worker and Container application
  deletes with `CLOUDFLARE_ACCOUNT_ID` set to the recorded account, so
  a login that changes mid-run cannot move a delete to another account.
  Eden sends the image deletes itself, with a registry credential it has
  checked names the recorded account. Eden removes only that target and
  checks its registry repositories for anything other than
  [objects Cloudflare keeps](./troubleshooting.md#eve_registry_objects_kept).
  It never deletes by name prefix.
- **A Container application left without its Worker is deleted only when
  it has the recorded ID.** While the Worker exists, destroy proves the
  Container application by the namespace the Worker binds. Once Cloudflare's
  API says the Worker does not exist, there is nothing on Cloudflare left to
  compare the application with. So a deploy writes the application's ID
  into the deployment record once it has read the release in service and
  its Container application together, and destroy deletes an application
  without its Worker only when Cloudflare lists it under that ID. Another
  application of the same name stops destroy with
  `EVE_DESTROY_OWNERSHIP_UNPROVEN`, and nothing is deleted. A record Eden
  wrote before it had read the ID holds `null`. That, and a field that is
  not one ID, stop destroy the same way: such a record is not treated as
  an old one.
  **Records without the field:** a record written by Eden `0.15.0` or
  older has no `containerApplicationId` at all. For such a target destroy
  still deletes the one application of the recorded name in the recorded
  account, whoever created it, until a deploy by a newer Eden writes the
  ID. A deploy by Eden `0.15.0` or older over a newer target promotes such
  a record again; going back is not supported.
- **Destroy clears only its own pointer.** Destroy refuses a target whose
  record is reached through a symlink that leaves the project's `.eden`
  folder, and reads no record file that is a symlink. It removes `CURRENT` only if the pointer is still the file it read
  before it read Cloudflare. The check and the removal are two steps, so a
  program outside Eden's lock that replaces the pointer between them is not
  stopped. A deploy of the same Worker from another folder or machine is not
  stopped either: destroy proves absence at the time of its last read, not
  afterwards.
  Deployment and release IDs are public: these checks protect against stale
  records and name reuse, not a malicious project carrying a forged `.eden`
  record with a known account and release ID. Do not trust `.eden` state from
  an untrusted project.
- **Registry cleanup covers whole repositories.** It tries to delete every tag and
  manifest the registry lists in a repository that the record proves this
  target owns, including one that appears while it runs. Eden never runs it
  on a repository that holds the image it just promoted or the image of a
  version it still keeps. In that repository a same-version update deletes
  only the image it replaced, after the new deployment is healthy and
  promoted. The deployment record names that image's repository, its
  digest, and its tag: the release ID of the deploy that pushed it
  (`eve-deploy-<uuid>`). Eden deletes that tag, and nothing else, only when the registry
  lists the tag and resolves it to that digest. It sends no delete by
  digest here; it reads the listing until the tag and the image's
  `sha256:` entry have left. `cf`'s delete of a tag carries no digest, so this rests
  on a release tag being unique to one push and never moved: Eden generates
  it and pushes it once. Do not push to or retag a release tag by hand.
  Eden never deletes `candidate` here, the tag Eden `0.13.x` and older
  push, because an older CLI in another checkout can move it. It deletes
  nothing when the repository also holds the image of a kept version, or of
  a version whose retirement the record still names. Eden works with one spelling of an image,
  `registry.cloudflare.com/<account>/<repository>@sha256:<digest>`, and
  refuses any other reference before it changes anything on the target. A recorded image that is
  not in that form cannot be placed in a repository, so it stops every
  sweep of that deploy. `eden deploy` and `eden destroy` take one lock per
  name in the project's `.eden` folder, the same lock for both
  environments, which stops two runs from the same folder only. It does not stop a copy of the project on another machine, or any
  other push to the registry: an image pushed to an owned repository while
  cleanup runs can be deleted.
- **Some registry objects outlive destroy.** Destroy tries to delete everything
  Cloudflare's registry lists for the target, and Cloudflare keeps three
  kinds of object. `destroy` lists each one, with the registry's answer, in
  `EVE_REGISTRY_OBJECTS_KEPT`.
  - A snapshot holds the container's whole disk from the moment it was
    taken, including the agent's files and, with the default local World,
    its workflow state. Cloudflare's registry refuses to delete one.
    Cloudflare documents that it removes a snapshot 30 days after it was
    created or last restored; Eden cannot confirm when that happens.
  - The registry can accept the delete of a manifest and still list it.
    The one seen was an earlier image with no tag, still listed 18 minutes
    later. An image manifest names the layers of an image. They hold the
    project's built code and no `--env-file` value.
  - Cloudflare makes a chain artifact for each pushed image, and its
    registry refuses to delete it. Cloudflare does not document what it
    holds.

  Until Cloudflare removes them, these objects stay in your account's
  registry, and a registry read with your account's credentials still
  returns them. Not known: when Cloudflare removes chain artifacts and
  untagged manifests, and whether kept objects count toward the 50 GB of
  image storage per account in Cloudflare's Containers limits.
- **Production is explicit.** `--env production` and `destroy` always require
  `--name`.

## Telemetry

Eden sends one anonymous usage event when `eden preflight`, `eden deploy`,
or `eden destroy` ends. It is on by default. `EDEN_TELEMETRY=0` (or
`false`, or `off`) or `DO_NOT_TRACK=1` turns it off; then Eden sends
nothing and creates no install ID. `DO_NOT_TRACK=1` also reaches `cf`,
which has telemetry of its own.

The event has exactly these fields:

| Field | What it holds |
| --- | --- |
| `schema` | `1`, the version of this event shape |
| `installId` | A random UUID made the first time Eden sends, kept in `$XDG_CONFIG_HOME/eden/telemetry.json` (`~/.config/eden/telemetry.json` when `XDG_CONFIG_HOME` is unset or not an absolute path). It is not derived from anything, but it stays the same, so it links the events from one machine. Delete the file to get a new one |
| `command` | `preflight`, `deploy`, or `destroy` |
| `edenVersion` | The Eden version, such as `0.15.2` |
| `exitCode` | `0` or `1` |
| `failureCode` | One of Eden's own failure codes, such as `EVE_PREFLIGHT_FAILED`, from a fixed list the collector shares; `other` for any other code; `null` when the command succeeded |
| `duration` | One of `<10s`, `10s-1m`, `1m-5m`, `5m-15m`, `15m-1h`, `>1h` |
| `os` | `darwin`, `linux`, `win32`, or `other` |
| `arch` | `arm64`, `x64`, or `other` |
| `nodeMajor` | The major version of Node, such as `24` |
| `eveVersion` | The Eve version the command itself resolved, as the project declares it: from the build for preflight and deploy, from the deployment record for destroy, such as `1.3.0` or `1.0.0-rc.7`. It is sent only when it is a plain release, or a prerelease labeled `alpha`, `beta`, `rc`, `canary`, `next`, or `preview`, with numbers of at most three digits. Any other version, and a command that stopped before resolving one, sends `other` |
| `world` | `cloudflare`, `postgres`, `local`, or `other`: the World the preflight or deploy build selected. `other` for any other World, for destroy, and for a command that stopped before the build |
| `ci` | `true` when one of `CI`, `CONTINUOUS_INTEGRATION`, `GITHUB_ACTIONS`, `GITLAB_CI`, `BUILDKITE`, `CIRCLECI`, `TRAVIS`, `JENKINS_URL`, `TEAMCITY_VERSION`, `TF_BUILD`, `BITBUCKET_BUILD_NUMBER`, or `CODEBUILD_BUILD_ID` is set to anything but an empty value, `0`, or `false`. No value is sent |

Eden never sends project, target, or Worker names, Cloudflare account or
user IDs, emails, URLs, file paths, hostnames, the values of environment
variables, error messages, or anything from the env file or secrets. It does
not hash any of these and send the hash instead: they are not sent at all.

Where it goes: an HTTPS `POST` to
`https://telemetry.eden.ideaplexa.com/v1/events`, or to
`EDEN_TELEMETRY_URL` when you set it. The collector is the Worker in
[`telemetry/`](../telemetry). It answers `4xx` to anything but a JSON
`POST` of this exact shape, serialized exactly as the CLI does, up to 1 KB.
It checks the same version pattern, enums, and list of failure codes as the
CLI. It writes accepted events to the
`eden_telemetry` Workers Analytics Engine dataset on the maintainer's
Cloudflare account, which keeps data for three months. It does not store or
log the IP address, headers, or user agent, and its Workers Logs are off.
Cloudflare receives the request as it does any request to a Cloudflare site.

What a user sees: a three-line notice on stderr the first time Eden sends,
and nothing after that. Only the run that creates the install ID prints it.
Eden never writes telemetry to stdout, and a closed stderr does not change
the exit code. Telemetry reads no project file: the Eve version and World
are what the command already resolved, sent as the project declares them
when they match the pattern above. DNS, the connection, TLS, and the request
end within one second of the command's end; then Eden cancels the DNS query
and closes the socket, so nothing network-related keeps the process running.
A send is tried once, is never queued on disk, and is dropped silently if it
fails. It never changes the exit code.

The only file telemetry reads or writes is `telemetry.json` with the install
ID, and it reads it only when it is a small regular file. Eden creates
it without overwriting anything: it writes a new file next to it and links it
into place, which fails if `telemetry.json` already exists. It never writes
through a symbolic link. When `telemetry.json` or the `eden` folder is a
symbolic link, unreadable, unwritable, or not a valid Eden file, Eden skips
telemetry for that run and changes nothing.

The collector cannot tell an Eden install from anyone else posting the same
shape, so its counts are not authenticated.

## Docker Linux sandbox broker security boundary (internal)

The Docker Linux sandbox is in development and is not available in a released Eden yet.

The broker holds the Docker socket and has daemon-admin authority. Its
generation bearer lets Eve operate on any session on that target. Workers
do not get the bearer, Docker socket, or Eve's environment. Docker
administrators can inspect both the broker and its workers.

Worker files use separate Docker volumes. A worker shares the engine's
kernel, so this is not a boundary for hostile tenants. Limits stop compute,
not disk growth between samples. A lost create reply is recovered only from
the exact name, stored birth, complete configuration and allowed consumers.
A disputed Docker object is neither adopted nor removed. Keep the ledger.

Drain fences admission, checks receipts before stopping workers, and checks
the inventory and workspace consumers again before it reports success.
Reconcile does not make an incomplete workspace usable. An offline ledger
read requires the writer to be stopped and the exact volume mounted read-only
without a Docker socket. Use the snapshot only after its complete record and a
successful exit. It does not authorize Docker removal on its own.
An unresolved create remains an intent in the offline snapshot.
The offline reader refuses staged ledger writes. A restarting broker
preserves them and starts fenced from the validated committed records.

## AWS template security boundary

AWS v1 accepts only classic public Amazon-issued ACM server certificates on
the Amazon Trust Services chain. Imported certificates, including publicly
trusted imports, private-CA certificates, Amazon N2 certificates and unproved
trust metadata are refused before deployment writes and again before an
update quiesces the service. This accepted v1 limit uses DescribeCertificate
metadata and adds no IAM grants, custom roots or trust configuration.
The later HTTPS probe still verifies the chain and hostname with Node.js's
default trust policy; Eden never disables TLS verification. Explicit destroy
does not depend on certificate acceptance.

The templates use private ECR and reference secret keys by version in ECS.
They contain no runtime values, and the migration task
definition receives only the database variable. The execution role can read
the target secret to inject it. The serving task role can mount and write
only its conversation file system through its access point. One-shot jobs
have no task role or file system mount.

A synchronous CloudFormation refusal is not proof that nothing changed.
Eden records the structured SDK code, fault and matching HTTP status even
when a Query-protocol reply has no request-ID header. Native reads must
still prove the new birth absent or the previous stack unchanged before
Eden closes that request. Timeouts and incomplete errors stay unknown.

Before each guarded request Eden proves the selected identity with
`sts:GetCallerIdentity` over one STS client per credentials object. A
failed check reports only a fixed category, an error code from a fixed
list and the HTTP status: `AWS-CREDENTIALS-REJECTED`, `AWS-STS-UNREACHABLE`,
`AWS-STS-REFUSED` or `AWS-CREDENTIALS-UNAVAILABLE`. The service's or the
credential provider's message text never reaches the output. A credential
refusal is never retried; a transport failure, a throttle or a 5xx is
retried twice within one 20 second deadline.

Eden selects AWS credentials only on purpose. With a `profile` in the AWS
config it reads that profile. Without one it reads only the environment and
workload roles (ECS, EC2 and web identity) and never the shared files, so a
`[default]` profile there is not used. The files the SDK can read for
credentials in the run must be outside the project: the shared credentials
file, the config file, every `web_identity_token_file` and
`credential_process` file the selected profile reaches through
`source_profile` in either file, and the token files the environment names.
When the profile chain uses SSO or `login_session`, the SDK's token cache
directory (`~/.aws/sso/cache`, or `AWS_LOGIN_CACHE_DIRECTORY` if set,
otherwise `~/.aws/login/cache`) must resolve outside the project, and every
file in it joins the set.
Preflight and deploy stop with `EVE_AWS_CREDENTIALS_IN_PROJECT` when one
resolves inside it, or when a project file proves to be the same file as one
of them at capture time; a file in the set that is missing or unreadable
stops the run with `EVE_AWS_CREDENTIALS_UNREADABLE`. The snapshot never
includes a `.aws/credentials` or `.aws/config` file at any depth.

The capture-time identity check is taken once, when the run resolves the
set. A known limit: if a credential file is replaced by a new inode after
that resolution and a link to the new inode is added inside the project,
all within the same command, the capture does not refuse it. A link to the
replaced inode is still refused, and a link added before or after the
command is caught.

The deploy identity is equivalent to an administrator
of the AWS account. Through CloudFormation it can create the two ECS roles
with any inline policy, and it can run ECS tasks with them. The role names,
the `aws:CalledVia` conditions and the pass-to-ECS condition do not limit
what those roles can be given. Use AWS v1 only with trusted administrators,
in an AWS account dedicated to Eden. The documented deploy policy for this
mode is in [`docs/aws-policy/`](./aws-policy/), described in
[AWS permissions](./aws-permissions.md#who-can-deploy). It is not a security boundary. It
limits Eden's own calls to Eden's names, tags and region, allows the writes
CloudFormation makes for the stack only through CloudFormation, and allows
the read-backs those handlers use to stabilize each resource on Eden's names
or in the selected region. It has no
direct delete of the retained file system or log group. A task that runs
with a role the identity wrote can still delete them. One live run on
2026-12-19 and 2026-12-20 ran Eden's internal provider entry through the
live harness, not the public `eden` CLI, with only this policy in the default
mode, and every step passed. 43 of its actions never appeared as their own
event, so a live run has not proved them;
[AWS permissions](./aws-permissions.md#what-was-not-checked-on-aws) lists them.
A fresh account also needs four service-linked roles, and a fifth for an RDS
database, which an administrator creates once; the deploy policy cannot create
them.

Eden does not support a CloudFormation service role: AWS v1 passes none.
The CLI refuses an AWS config that sets `cfnRoleArn`, whatever the value,
before checking any other field and before any AWS access, with
`EVE_AWS_CONFIG_INVALID`. Only a config that cannot be read, is over 16 KiB
or is not one JSON object fails first. CloudFormation always uses the
selected credentials.

The template puts the load balancer, the EFS mount targets and the task
network on exactly the two subnet IDs the AWS config names; nothing in the
rendered templates references another subnet. Before any write the network
reads prove both subnets exist in the configured VPC and share one internet
gateway on their default route.

A few reads cannot be scoped to one resource, so the
documented deploy policy allows them on `*` in the selected region. None
returns a secret value:

- `ecr:GetAuthorizationToken`, which AWS exposes only unscoped. The token
  authorizes the Docker push and never leaves the disposable configuration.
- `logs:DescribeLogGroups`. AWS exposes no resource type for it; Eden
  describes only the exact log-group names the deployment itself uses.
- `ecs:ListTasks`, constrained by an `ecs:cluster` condition to clusters
  named `eden-*`.

The documented deploy policy's `NetworkRead`
statement also allows `ec2:DescribeVpcBlockPublicAccessOptions` and
`ec2:DescribeVpcBlockPublicAccessExclusions` on `*` in the selected region,
like the other EC2 describe reads. Eden only reads VPC Block Public Access;
it never changes the account's block or creates an exclusion, and it never
changes a route.

A deployer can indirectly access runtime secrets by replacing
application code. AWS administrators can read or change resources they already
control. Application stdout and stderr are outside Eden's redaction.

Eden's ECR repository is for Eden alone: it owns the target's repository
and is its only writer, and exclusive use is a hard prerequisite. Do not let
another tool publish or delete images there. Destroy relies on the
repository's `EmptyOnDelete` behavior: CloudFormation empties the
repository when the stack goes, so a foreign image another writer pushed
into it is deleted with Eden's own.

The image is published by the Docker daemon Eden already trusts to build:
`docker image tag` onto the release reference, then `docker push`, with the
engine pinned the same way as for the build. The registry credential is
ECR's own authorization token. It goes only into a `config.json` (mode
`0600`) inside a fresh temporary directory used as the push's `DOCKER_CONFIG`,
created mode `0700` under the system temporary directory — or the user cache
when that directory resolves inside the project, since the project tree is
copied into the next image — and removed when the publication ends, however it
ends: a failure, an unproved outcome, or a `SIGINT`/`SIGTERM` that interrupts
the push all remove it, and a removal that fails is reported as a cleanup
failure rather than ignored. Eden never runs `docker login`, never
reads or writes the user's own Docker configuration, and never prints the
token or the push's output: a failed push is recorded as an unlisted error
kind and answered `DEPLOY_INDETERMINATE`, with the read-back described in
[How it works](./how-it-works.md). Because the token is ECR's, it grants the
push only what the deploy policy already grants on `eden-*` repositories.

Each target needs a dedicated Postgres database. The session lock used by
participating processes is not a hard distributed fence. Eden validates the
database URL without printing it. Fence exit diagnostics name the task and
exit status without fetching its logs. The AWS template
does not manage the database, VPC, subnets, client security group, certificate,
or DNS. Destroy retains the conversation file system and log group. The
template sets seven-day event retention; destroy doesn't prove the current
retention setting.
Each new birth uses a different log group and ECS names. The documented
deploy policy matches every birth by name pattern.

Eden uses direct AWS access. It refuses ambient
`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, and `NO_PROXY` (including lower-case
forms) and `NODE_USE_ENV_PROXY` or `NODE_USE_PROXY`. It prints the names to
unset, never their values.

AWS preflight refuses the fence wrapper's Postgres environment overrides, so
they can't override the connection set in `WORKFLOW_POSTGRES_URL`. It also
refuses `keepAlive` and `keepAliveInitialDelayMillis` URL options before
provider access; the fence wrapper controls its own keepalives. It
refuses the wrapper's [Node.js, trust store and loader overrides](./reference.md#reserved-names).
This guards against accidental misconfiguration. It doesn't protect against
code that already ran before the wrapper. Eden does not read task logs to
classify fence exits.

Recovery reads secret version metadata, never the values. Diagnostics and
errors record AWS error codes and HTTP outcome metadata, not response text
or bodies. Eden does not adopt resources from a matching name or tag alone,
resend an unproved request, or restart an older task revision. The one
exception is a stack update or secret write that got no AWS answer: when the
reads prove the first send did not land — the stack still settled on a nonce
and count that are not this command's, or the secret version still absent —
Eden resends it once under the same token, which CloudFormation and Secrets
Manager deduplicate. The `AWS-WRITE-FAILED` diagnostic records only the
failure's kind from a fixed list, never its text. Keep the
target state file even when a stack is no longer serving; it pins what a
later command needs to read the live state safely.

## What Eden changes in Eve

Nothing. Eden builds your project and Eve's own files as they are; it patches
neither.

## AWS container entry and logs

The AWS wrapper reads its database URL from the task environment, not its
arguments. Put the username, password, DNS hostname, and database in the URL.
The port defaults to 5432. The wrapper refuses separate Postgres connection
variables.
The fence verifies the server certificate and endpoint name. Use a trusted
CA bundle; an explicit `sslrootcert` must be an absolute path to a regular,
nonsymlink PEM file up to 1 MiB. Preflight refuses an empty or relative
`sslrootcert` before any AWS change.
Use a direct Postgres endpoint, not a pooler. The wrapper uses a random
session nonce to distinguish its own lock session from one a proxy reused.
The nonce is not passed to the child or printed in a fence marker. These
checks do not make pooled endpoints supported.

AWS env-file validation is the primary guard against loader and trust
overrides. The wrapper refuses `NODE_OPTIONS`, `NODE_PATH`,
`NODE_EXTRA_CA_CERTS`, `NODE_TLS_REJECT_UNAUTHORIZED`, `SSL_CERT_FILE`,
`SSL_CERT_DIR`, and any `LD_*` or `DYLD_*` key before its other checks.
It prints the key name, not the value. This guards against accidental
preloads, such as a tracer that patches `pg` or `child_process`. It is not a
boundary against code that already ran before the wrapper.

The wrapper emits fence markers without raw database errors and discards the
World setup script's output because it includes connection details. Eve's own
stdout and stderr are not redacted by the wrapper. Authorized AWS
administrators can access task secrets.

## The Eden packages

`@moinulmoin/eden` and its companion packages are published to npm from
GitHub Actions with npm provenance, so you can check that a release was built
from this repository:

```sh
npm view @moinulmoin/eden dist.attestations
```

The AWS target's SDK is not part of that install. Eden records
the 12 SDK versions it was tested with as exact development dependencies, and
the user installs them with the line `EVE_AWS_SDK_MISSING` prints, in the
project or globally, depending on where Eden runs from. The project line uses
the project's npm or pnpm and never names a package the project declares in
`dependencies`, `optionalDependencies` or `peerDependencies`, so it does not
move an application's own SDK out of its production install. The
installer fetches them from npm and resolves their own dependencies, such as
`@aws-sdk/core` and the `@smithy` packages, within the SDK's version ranges
at install time; Eden's lockfile does not pin those for you. Eden refuses a
missing, older or other-major SDK package. A newer one runs with the warning
`EVE_AWS_SDK_UNTESTED`. Eden's builds and tests use the tested versions from
the repository lockfile.

## Reporting a problem

Open an issue at <https://github.com/moinulmoin/eden/issues>. Never paste
env-file values, tokens, or full `--json` output that might contain them.

Return to the [documentation index](./README.md).
