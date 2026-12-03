# Docker Linux sandbox egress proof

The Docker Linux sandbox is in development and is not available in a released Eden yet.

Run on a trusted local Linux Docker Engine 28 or later, or OrbStack on
macOS. Use Node 24 with Corepack and run from the repository root:

```sh
corepack enable
pnpm install --frozen-lockfile
node validation/docker-sandbox-egress/run.mjs eden-sbx-local-proof
```

The fixture uses `pnpm pack` and installs the CLI tarball into a temporary
project. It checks that the installed CLI includes Sandbox A's build
support and the proxy context. It builds the proxy from that installed
context and copies the packaged relay and its helper into a stand-in
worker image. It does not run Eve or the broker. The images use pinned
Node and Postgres bases. The fixture checks for 8 GiB free before each
image build on macOS and removes the containers, volumes, networks,
and image tags it owns. It needs no credentials or existing database.
A temporary TCP listener bound to the fixture's private bridge gateway
acts as a positive control.

The fixture checks all three modes. It tries each forbidden connection
from a worker after checking that the relevant fixture endpoint is live.
The metadata check is a TCP reachability probe only. It checks the socket
mount, peer loopback and files, direct DNS, and behavior with the proxy
stopped. It proves volume copy-up permissions, readiness by a live Unix
round trip, SIGTERM socket removal, SIGKILL staleness, and refusal to
replace a stale inode. Then it starts a proxy and the canonical relay
with a fresh volume and verifies that the stale inode is unchanged.
The registry check runs Git, npm, and pip through the relay and
requires a GitHub archive redirect to be refused. It bootstraps pip in
the fixture only, from a hash-pinned PyPI wheel. The public check fetches
`https://example.org/`. A separate internal test network serves private
and mixed DNS answers to the unmodified proxy. It drops one query, then
serves a private answer on retry. The live TCP control proves no worker
dialed it. The fast suite also covers DNS aliases and changes between
lookups.

On GitHub, manually dispatch **Docker sandbox egress proof**. The
workflow logs the code's commit, engine version, and fixture result.
This workflow is not a required check.
