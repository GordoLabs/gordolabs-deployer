# AGENTS.md

For contributors, and for the coding agents they work with. Read [CONTRIBUTING.md](CONTRIBUTING.md) first: the layout, the rules that
hold everywhere, how to run and test, and how to build installers.

## Commands

```sh
pnpm install
pnpm start                      # the app, from source (downloads Electron once)
pnpm typecheck                  # there is no linter; this is the gate
npx vitest run <files>          # the tests of what you touched
pnpm test                       # all of them: no network, Docker, Terraform or cloud account
pnpm bundle && pnpm check       # starts the real app and waits for its first page
pnpm bundle:server              # the server edition, into dist-server/
```

Never publish anything: no `npm publish`, `docker push` or release.

## Conventions

- TypeScript, ES modules, `strict` and `noUncheckedIndexedAccess`. Relative imports carry no suffix.
- Never print a token, password, key or setup link in a log, an error or a test snapshot.
- The only contact address is the one in [SECURITY.md](SECURITY.md). Don't add it elsewhere. Examples use `example.com`.
- No text in the app may ask its user to run a command or install a tool.
- When you change what people see, change [the guide](docs/guide.md) in the same pull request.

## Traps

- **Names that must not change.** `productName` in `package.json`, `STORED_NAME` in `src/main/main.ts`, the `DRAFTMESH_*` settings,
  the `draftmesh-deployer` markers on servers and `DraftMesh is running at` in the server's output come from the Deployer's first name.
  Installed apps and running servers look for them.
- **The Dockerfile's `FROM … AS deployer` line.** The Deployer looks for it in a repository before it deploys itself from there.
- **`terraform/` with no `product`** must render the same script to the byte. Another one runs again on every server that is there, and nothing may break when it does.
- **A data server at DigitalOcean is made anew when its deployment is turned on.** Its disk may have been set up by an older script in `terraform/modules/data-server/`, so a new
  one has to work with the data that the older ones made.
- **`src/move/known-templates.json`** lists every version of the Terraform files. Run `node scripts/known-templates.mjs` after a change under `terraform/`
  or `locks/`, and never take an entry out: a server set up with that version could no longer move.
- **Two repositories.** `RELEASE_REPOSITORY` in `src/shared/release.ts` is DraftMesh's source, `DEPLOYER_REPOSITORY` is this one.
  `src/auth/` began as a copy of DraftMesh's code (commit 026f09e), `src/web/apps.ts` as one of its `mcp-authorize.ts`, and `docker-compose.yml`, `Caddyfile` and `bootstrap.sh` in
  `terraform/modules/bootstrap/files/` have a twin there. A fix in one, above all a security fix, probably belongs in the other.
- **The docs are about any product.** Name DraftMesh in them only where something is true of that product alone, such as its data folder.
- **AI tools get only what `src/web/mcp-tools.ts` lists, field by field.** A new field in a view or a new call stays out until somebody adds it there. Nothing that
  can't be undone, reaches a running server, costs money, lets somebody in or returns a secret belongs in it.
- **The product file format is public.** Other people write `deployer.json`: `parseProduct` checks every value before it reaches a
  script or a page, and [docs/products.md](docs/products.md) describes it.
- **`electron` stays out of pnpm's approved build scripts.** Small servers install these packages too, to build the image.
- **jsdom is kinder than a browser.** It submits a form inside a form and sends no `Origin`. Try a change to a page in Chromium.
