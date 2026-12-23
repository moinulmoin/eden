# Install Eden

This guide installs the public Eden CLI and prepares the local tools used by
Eden Deploy.

## Supported systems

Eden currently supports:

- macOS or Linux
- Node `^24.22.0 || ^26.12.0`

The account each target needs is covered below: Cloudflare sign-in for the
Cloudflare target, nothing extra for the Docker target, and the AWS SDK plus
the account setup in [Deploy to AWS](./aws.md) for the AWS target.

Native Windows and Bun as the JavaScript runtime are not supported. Bun may
install the package, but Eden itself always runs on Node.

Check Node before installing:

```sh
node --version
```

The result must be `v24.22.0` or newer on the 24 line, or `v26.12.0` or newer
on the 26 line; the `cf` CLI that Eden runs declares those lines.
On any other Node, `preflight`, `deploy`, and `destroy` stop with
[`EVE_NODE_UNSUPPORTED`](./troubleshooting.md#eve_node_unsupported).

## Install the CLI

Install only `@moinulmoin/eden`. npm resolves the Cloudflare runtime companion
package automatically.

Choose one installer.

### npm

```sh
npm install --global @moinulmoin/eden
```

### pnpm

```sh
pnpm add --global @moinulmoin/eden
```

### Bun

```sh
bun add --global @moinulmoin/eden
```

Bun is an installer only. Do not run Eden with `bunx --bun`.

Confirm the installed command:

```sh
eden --help
```

The help output must list `preflight`, `deploy`, and `destroy`.

### Project-local installs with pnpm

A global install is the supported setup. When Eden is instead added to a
project with `pnpm add @moinulmoin/eden`, pnpm does not run the `workerd`
build script it has not approved. On pnpm 11 and 12 the add then exits 1
with `ERR_PNPM_IGNORED_BUILDS`. Approve it once for the project:

```sh
pnpm approve-builds workerd
```

This writes `workerd` into `allowBuilds` in `pnpm-workspace.yaml` and runs the
script. On pnpm 10 the add prints a warning and exits 0 without running the
script; there, add `workerd` to `pnpm.onlyBuiltDependencies` in
`package.json` and run `pnpm rebuild workerd` instead. npm prints an
install-script warning and still exits 0; Bun adds without any of this.

## Authenticate with Cloudflare (Cloudflare target)

Deploying to Cloudflare uses Cloudflare's `cf` CLI, version `1.0.0-rc.9`, a
release candidate. It is installed with Eden. The account must be on the
Workers Paid plan, which Cloudflare Containers requires. Sign in to the
Cloudflare account that owns the target Workers:

```sh
npx cf@1.0.0-rc.9 auth login
```

`cf` `1.0.0-rc.9` asks for its default scopes, which include billing read
and write (`billing:read`, `billing:write`). Eden never uses them. A login
made before keeps the scopes it has. You can revoke `cf`'s access under
[Manage OAuth authorizations](https://dash.cloudflare.com/?to=/profile/access-management/authorization) in the Cloudflare dashboard; `cf` is then signed out.

Confirm the selected account:

```sh
npx cf@1.0.0-rc.9 auth whoami
```

Review the returned account before deploying. Eden needs the sign-in to show
exactly one account, and never selects a different Cloudflare account
silently.

Instead of signing in, you can set `CLOUDFLARE_API_TOKEN`. `cf` uses it as
its login, and `npx cf@1.0.0-rc.9 auth whoami` then reports
`"authSource": "CLOUDFLARE_API_TOKEN environment variable"`. On 2026-11-20
a token made from Cloudflare's "Edit Cloudflare Workers" template,
unchanged, ran preflight, a first deploy, an update, and a destroy with no
saved login. A narrower set of permissions was not tested.

### Moving from the Wrangler login

Eden 0.14 and earlier used Wrangler and its saved login. `cf` does not read
that login. After upgrading, run `npx cf@1.0.0-rc.9 auth login` once, or set
`CLOUDFLARE_API_TOKEN`. Until then `preflight` and `deploy` stop with
[`VAL-CLI-007-CLOUDFLARE-ACCESS`](./troubleshooting.md#moving-from-the-wrangler-login-to-cf).
The `.eden/` folder and your deployed targets need no change.

Going back is not supported. On 2026-11-20, Eden 0.14.0 run against a target
that this version had deployed exited 1 with `DEPLOY_INDETERMINATE`. The
live deployment kept answering, and this version deployed and destroyed the
target afterwards.

On macOS, a stale `registry.cloudflare.com` keychain entry makes the managed
registry login fail with `The specified item already exists in the keychain
(-25299)`; remove it with
`security delete-internet-password -s registry.cloudflare.com` and retry.

## Additional requirements

Deploying an existing Eve project also requires Docker or OrbStack with
Linux/amd64 container support.

Check the container engine:

```sh
docker version
```

The Eve project must contain all of the following at its selected root:

- one root `package-lock.json` for npm, or an exact
  `packageManager: "pnpm@..."` value with the matching root `pnpm-lock.yaml`
- no competing package-manager lockfiles
- Eve `0.91.0` or later
- a project-local Eve executable resolved through `node_modules/.bin/eve`
- `just-bash` as a production dependency (`npm add just-bash` or `pnpm add just-bash`)
- an explicit `JustBashSandbox` selection in
  `agent/sandbox.ts` (`agent/sandbox/sandbox.ts` when an `agent/sandbox/`
  folder exists); follow the
  [complete setup](./deploy.md#sandbox-setup)
- the providers, databases, Workflow World, credentials, and external services
  that the Eve application already requires

Eden does not add or replace those project-owned services.

npm projects default to npm `11.13.0` when `packageManager` is absent, or use
an exact npm pin at version 7 or newer. Frozen `npm ci --ignore-scripts`
installs require a v2/v3 lockfile; dependency lifecycle scripts do not run.
pnpm projects use their exact pin and frozen
lockfile. `.npmrc` is excluded from the build, so private registries and project
`.npmrc`-dependent installs are unsupported.

## AWS SDK

Only the AWS target needs this section; Cloudflare and Docker targets skip
it. The AWS target needs 12 AWS SDK packages, about 62 MB. Eden does not depend
on them, so Cloudflare and Docker users never download them, and a project
that uses its own AWS SDK versions still installs Eden. The published package
lists the exact versions Eden was tested with as development dependencies.

Before an AWS command loads the SDK, Eden checks each package where Eden is
installed:

- missing, older than tested, or another major version: the command stops
  with [`EVE_AWS_SDK_MISSING`](./troubleshooting.md#aws-codes);
- newer on the same major version: the command runs and adds the warning
  `EVE_AWS_SDK_UNTESTED`.

Both print a remediation for where Eden runs from. A project line names only
the packages that need a change: the missing and refused ones, or for the
warning the newer ones. The global line names all 12.

When Eden runs from the `node_modules` of a project that contains the
current directory (for example `npx -- @moinulmoin/eden` inside a project
that has Eden installed), the line uses the project's package manager. Eden
picks it from the root lockfile and the `packageManager` field only; the
packager checks more, such as an exact pnpm pin and nested lockfiles, and
names its own problems. A project with `package-lock.json` gets:

```sh
npm install --save-dev --save-exact @aws-sdk/client-acm@<tested> ...
```

A project with `pnpm-lock.yaml` gets:

```sh
pnpm add -D --save-exact @aws-sdk/client-acm@<tested> ...
```

A package the project declares in `dependencies`, `optionalDependencies` or
`peerDependencies` is not in that line, so the line never moves it or
changes its version, and production installs keep it. A separate sentence
names its section and says to set the tested version there, then run the
project's install. For the warning that step is optional, and it lowers the
newer version.

Otherwise it installs Eden and the tested versions globally. That covers a
global Eden, `npx` outside such a project, and a project with any other
lockfile or more than one, which the packager refuses:

```sh
npm install --global @moinulmoin/eden@<version> @aws-sdk/client-acm@<tested> ...
```

Run it as printed, then rerun the same command; after the global line, rerun
it with the global `eden`. With Bun, run `bun add --global` with the same
list. pnpm 11 and later put each global package in its own directory, so Eden
cannot load an SDK added with `pnpm add --global`; use npm or Bun for a
global AWS target. After an update, run the printed command again if the
tested versions changed.

On 2026-12-19 on Linux, global installs of the packed CLI with npm 11.19.1
and Bun 1.4.4 loaded the SDK this way. pnpm 11.21.0 and 12.11.2 did not.
On 2026-12-20 on macOS with npm 11.19.1, the packed CLI printed the project
line under `npx` in a project that has it installed, and the global line
from a global install and from `npx` outside a project. After each printed
install, the same command passed the SDK check. In a pnpm 11.21.0 project,
it printed the `pnpm add` line; after it ran, the project had no
`package-lock.json` and Eden's packager still accepted it. With npm and
pnpm, an older `@aws-sdk/client-sts` in `dependencies` or
`optionalDependencies` stayed in that section after the printed line, and
the production-only install still had it.

Continue with the target's guide: [Deploy to Cloudflare](./deploy.md),
[Deploy to Docker](./docker.md), or [Deploy to AWS](./aws.md).

## Update Eden

Use the same installer that owns the global command.

### npm

```sh
npm install --global @moinulmoin/eden@latest
```

### pnpm

```sh
pnpm add --global @moinulmoin/eden@latest
```

### Bun

```sh
bun add --global @moinulmoin/eden@latest
```

Then confirm the command still starts:

```sh
eden --help
```

## Uninstall Eden

### npm

```sh
npm uninstall --global @moinulmoin/eden
```

### pnpm

```sh
pnpm remove --global @moinulmoin/eden
```

### Bun

```sh
bun remove --global @moinulmoin/eden
```

Uninstalling the CLI does not delete what Eden deployed. Remove an Eve
deployment with `eden destroy` first, for whichever target it is on.

## Package-manager setup and PATH

Eden does not install package managers or modify shell configuration. If the
selected installer is missing or its global commands are not on `PATH`, follow
that tool's official installation guide:

- [npm installation](https://docs.npmjs.com/downloading-and-installing-node-js-and-npm/)
- [pnpm installation](https://pnpm.io/installation)
- [Bun installation](https://bun.com/docs/installation)

After configuring the installer, open a new shell and run `eden --help`. Do not
install duplicate Eden copies with multiple package managers to hide a PATH
problem; ownership of updates and uninstallation becomes ambiguous.

## Next step

- Not sure which target: [Choose a target](./targets.md)
- [Deploy to Cloudflare](./deploy.md)
- [Deploy to Docker](./docker.md)
- [Deploy to AWS](./aws.md)
- All documentation: [Documentation index](./README.md)
