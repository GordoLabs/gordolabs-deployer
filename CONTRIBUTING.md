# Contributing to the GordoLabs Deployer

This page is for working on the Deployer. What it does for the people who use it is in the [guide](docs/guide.md).

There is one code base with two editions: an Electron app, and a server that administrators open in a browser. Both drive the
Terraform in [`terraform/`](terraform/README.md).

You need Node.js 24.11 or later and pnpm 10.33.2 (`npm i -g pnpm@10.33.2`). Before you open a pull request, run
`pnpm typecheck` and `pnpm test`, and say in it what you ran. Changes to what people see belong in the guide too.

Found a vulnerability? Don't open an issue: follow [SECURITY.md](SECURITY.md).

## Layout

| Path | What it holds |
|---|---|
| `src/shared/contract.ts` | The one contract between the window and the main process. |
| `src/products/` | What the app knows about each product, from a settings file: the built-in ones here, others from their repositories ([the format](docs/products.md)). `catalog.json` lists the ones it offers from the start. |
| `src/shared/internal.ts` | The interfaces between the main-process modules. |
| `src/main/` | The Electron main process, the preload script and the deployment manager. |
| `src/engine/` | The deployment folders, the backups (`backups.ts`: how they are kept, and the check of every one) and the Terraform runner. |
| `src/targets/` | One adapter for each place to deploy to. |
| `src/dns/` | One client for each DNS provider, and the rules for changing somebody's address record. |
| `src/handbook/` | The documentation of all deployments: the main page and one for each deployment in Markdown, its pictures as SVG, and what an administrator needs at each provider. `places.ts` names the parts as `terraform/<target>/main.tf` does. The page makes the PNG and the zip file (`src/renderer/save-documentation.ts`). |
| `src/draftmesh/` | Keeps that documentation in a workspace of a DraftMesh: the OAuth sign-in, the calls to its `/mcp`, and `merge.ts`, which saves around what people wrote and commented there. |
| `src/signin/` | What the app sets up at a sign-in provider: the addresses WorkOS needs. |
| `src/ssh/` | SSH, the checks on an existing server, and the steps after an apply. `copier.ts` copies a product's data off its server and puts it on another. |
| `src/renderer/` | The window (React), the same for both editions. `static/index.html` is its page in the app, `static/server.html` on a server. |
| `src/auth/` | Sign-in for the server edition: accounts, sessions and invitations, in SQLite. It began as a copy of another product's code, so a security fix may belong in both: see [AGENTS.md](AGENTS.md#traps). |
| `src/web/` | The server edition: sign-in, administrators, HTTP and its settings. The second step (`password-sign-in.ts`) and the session limits (`session-limits.ts`) wrap `src/auth/` instead of changing it. `mcp.ts` is the endpoint for AI tools, `mcp-tools.ts` what they can do, and `apps.ts` how people let them in. `updates.ts` asks the machine for a newer version of the server; the machine's side is `self-update.sh` in `terraform/modules/bootstrap/files/`. `src/shared/server-contract.ts` is what it adds to the contract. |
| `src/move/` | How a deployment moves from the app to a Deployer server: the code, the encryption, and the checks on what arrives. `src/web/moves.ts` is the server's side. |
| `locks/` | The Terraform provider lock files shipped with the app, `<target>.terraform.lock.hcl`. |
| `build.mjs`, `scripts/` | Bundling, starting and packaging. |
| `electron-builder.yml`, `build-resources/` | The installers and their icons. |

Rules that hold everywhere:

- The documentation of the deployments is made from the records alone, which hold no secret. People share it, so nothing from `DeploymentSecrets` may go in.
- The window never gets a secret back, never names a file path and never sends a command.
- No text in the app asks the user to run a command or install a tool.
- A deployment's folder holds a frozen copy of the templates. Only an upgrade replaces it.
- What differs between the editions is asked of `edition`. `src/shared/wording.ts` rewrites messages that speak of "this computer" for the server.
- The server edition checks every call on the server: who asks, from where, and the arguments (the checks in `src/main/ipc.ts`).
- A dialog with a form goes outside `Page`, which is a form. Browsers drop the submit of a nested one; jsdom does not.
- Tests use fakes and temporary folders: no network, no Docker, no Terraform, no cloud account.
- A name, path or setting of one product belongs in its settings file, not in the code. A page asks `view.about`, the main process `productOf(record)`.
- A deployment keeps the settings file of the release it runs. It changes with an update only.
- After any change under `terraform/` or `locks/`, run `node scripts/known-templates.mjs`. A Deployer server takes over only deployments whose templates are in the list it writes. A test fails when a file is missing there.
- With no `product` variable, `terraform/` must render the same script as before, to the byte: another one runs again on every server that is there.

## Run and test

```sh
pnpm install
pnpm start        # the app, from source
pnpm test         # or: npx vitest run test/<file>
pnpm typecheck
```

Unit tests don't load Electron, so they miss an app that does not start. After a change to `build.mjs`, `src/main/main.ts`
or the preload script, run `pnpm bundle && pnpm check`. It starts the real app beside
your own and waits for its first page. `package` does the same with the app it built, and fails if it does not start.

`start` downloads the Electron binary the first time. `pnpm install` does not, and `electron` must stay out of
pnpm's approved build scripts, because the container image installs the same packages on small servers.

The app had another name first. Its data folder and its entry in the operating system's keychain keep that one
(`STORED_NAME` in `src/main/main.ts`, `productName` in `package.json`): with another one, people lose sight of their servers.

The app keeps its deployments in Electron's `userData` folder. To work beside a real installation, set
`DRAFTMESH_DEPLOYER_USER_DATA` to the absolute path of another folder.

### The server edition

```sh
pnpm bundle:server
DRAFTMESH_DEPLOYER_DATA=/tmp/deployer node dist-server/server.cjs
```

It listens on `http://127.0.0.1:4400` and prints the link that creates the owner account. The image is the `deployer`
stage of the `Dockerfile`. Keep the line `FROM … AS deployer` as it is: the app looks for it in a repository before it
offers to deploy the Deployer from there.

### The commit new servers run

New servers build a product from the newest commit on its repository and branch (`src/engine/source.ts`): the public `main` of
draftmesh_oss for DraftMesh, and of this repository for a Deployer server, until somebody chooses another. The bundle carries a
commit of draftmesh_oss for when that has never been read: the newest one on its `main` when you build, or
`DRAFTMESH_RELEASE_COMMIT` (40 hex characters). The build prints the one it used.

## Package

```sh
pnpm run package          # installers, into release/
pnpm run package --dir    # only the unpacked app, which is faster
```

This builds for the platform it runs on: a dmg and a zip for each Mac processor, a per-user installer on
Windows, an AppImage and a deb on Linux. It never publishes. Package from a clean checkout: everything under
`terraform/` goes into the installer, except settings, state and provider downloads.

The icons are GordoLabs' own, and so is the artwork in `src/shared/brand.ts`: black and orange on light surfaces, white and a
lighter orange on dark ones. `icon.png` and `icon-mac.png` are made from `icon.svg`; `icon-mac.png` has the margin macOS icons need.
White text on the orange is too faint to read, so text on it is black.

## Signing

Nothing is signed with a certificate by default, and the script does not go looking for one in your keychain. On a Mac the app gets an
ad-hoc signature, which Apple silicon needs to start it at all. Gatekeeper and SmartScreen warn about
unsigned installers that were downloaded, so don't hand those to users. To sign, set these for `package`:

| Platform | Certificate | Environment variables |
|---|---|---|
| macOS | Developer ID Application (Apple Developer Program) | `CSC_LINK` (the `.p12` file) and `CSC_KEY_PASSWORD`, or `CSC_NAME` for one in the keychain |
| macOS, notarization | An App Store Connect API key, or an Apple ID | `APPLE_API_KEY`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER`; or `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` |
| Windows | An Authenticode code-signing certificate | `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD` |

Keep them in a secret store, never in this repository. A Windows certificate held in a hardware token or a
cloud service needs electron-builder's own settings for it.

## Bump Terraform and the providers

The app downloads one pinned Terraform version and checks it against pinned checksums; both are in
`src/engine/terraform.ts`. Take new checksums from HashiCorp's signed `SHA256SUMS` file for that version.

`locks/` pins the provider versions and their checksums for every platform the app runs on. After a change to a
`versions.tf` under `terraform/`, or to move to newer providers, copy that configuration and `modules/`
to a scratch folder, keeping their places beside each other, run this in the configuration's folder, and copy the
`.terraform.lock.hcl` it writes over that target's file in `locks/`:

```sh
terraform providers lock -platform=darwin_arm64 -platform=darwin_amd64 -platform=windows_amd64 -platform=linux_amd64
```

Deployments that exist keep the templates they were created with until their owner upgrades them.
