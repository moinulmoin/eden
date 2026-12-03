# Docker Linux sandbox egress proof

The Docker Linux sandbox is in development and is not available in a released Eden yet.

Run on a trusted local Linux Docker Engine 28 or later, or OrbStack on
macOS. Use Node 24 and run from the repository root:

```sh
node validation/docker-sandbox-egress/run.mjs eden-sbx-local-proof
```

The fixture checks a stand-in worker, not an Eve deployment. It builds
from the pinned Node and Postgres images, requires 8 GiB free before
each image build on macOS, and removes the exact containers, volumes,
networks, and image tags it owns. It needs no credentials and no existing
database. It starts a temporary TCP listener bound only to the fixture's
private bridge gateway as a positive control.

The fixture checks all three modes. It tries each forbidden connection
from a worker after checking that the relevant fixture endpoint is live.
The metadata check is a TCP reachability probe only. It checks the socket
mount, peer loopback and files, direct DNS, and behavior with the proxy
stopped. The registry check runs Git, npm, and pip through the relay and
requires a GitHub archive redirect to be refused. It bootstraps pip in
the fixture only, from a hash-pinned PyPI wheel. The public check fetches
`https://example.org/`. A separate internal test network serves private
and mixed DNS answers to the unmodified proxy. It verifies a live TCP
control is not dialed by a worker. The fast suite also covers DNS aliases
and changes between lookups.

On GitHub, manually dispatch **Docker sandbox egress proof**. The
workflow logs the code's commit, engine version, and fixture result.
This workflow is not a required check.
