# hexu-paseo development and sync

## Summary

Use this guide to install server-stack dependencies, build, typecheck, run targeted unit or contract tests, keep daily syncs from upstream `getpaseo/paseo` conflict-free, and understand the Hexu-owned CI and release workflows on branch `0.23.3-hexu`.

Back to [docs/hexu/README.md](README.md) · [docs/README.md](../README.md).

## Guardrails

- **Never stop or restart the main daemon on port `6767`** without explicit permission; it may host active agent sessions.
- **Use the isolated dev daemon for local testing:** `npm run dev:server` listens on `127.0.0.1:6768` using `.dev/paseo-home` (see [../development.md](../development.md)).
- **Never run the full monorepo test suite locally:** run targeted Vitest files with `npx vitest run <file> --bail=1` and do not add auth checks to unit tests.
- **Use relative `.js` imports in `packages/server`:** `tsc` preserves path aliases and Node ESM does not resolve `@server/*` at runtime.
- **Run formatting and linting via npm scripts:** use `npm run lint`, `npm run format`, and `npm run format:check` rather than invoking `oxlint` or `oxfmt` directly.

## Common commands

| Task                                      | Command                                                                                                                                                                                                                                                                             |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Install server-stack workspaces           | `npm ci --include-workspace-root --workspace=@getpaseo/protocol --workspace=@getpaseo/relay --workspace=@getpaseo/highlight --workspace=@getpaseo/plugin --workspace=@getpaseo/client --workspace=@getpaseo/builtin-plugins --workspace=@getpaseo/server --workspace=@getpaseo/cli` |
| Build server, client, protocol, and CLI   | `npm run build:server`                                                                                                                                                                                                                                                              |
| Rebuild client/protocol declarations only | `npm run build:client`                                                                                                                                                                                                                                                              |
| Typecheck server stack                    | `npm run typecheck:server`                                                                                                                                                                                                                                                          |
| Start isolated dev daemon (`6768`)        | `npm run dev:server`                                                                                                                                                                                                                                                                |
| Run a targeted unit test file             | `npx vitest run <path/to/file.test.ts> --bail=1`                                                                                                                                                                                                                                    |
| Run script contract tests                 | `node --test scripts/trace-daemon.test.mjs scripts/builtin-plugins-dist.test.mjs scripts/release-triggers.test.mjs`                                                                                                                                                                 |
| CLI smoke check                           | `node packages/cli/bin/paseo --version && node packages/cli/bin/paseo --help`                                                                                                                                                                                                       |
| Check formatting                          | `npm run format:check`                                                                                                                                                                                                                                                              |
| Lint                                      | `npm run lint`                                                                                                                                                                                                                                                                      |

If cross-package TypeScript errors appear after editing `packages/protocol`, `packages/relay`, or `packages/client`, run `npm run build:server` (or `npm run build:client`) first so emitted `.d.ts` files are fresh.

## Upstream sync discipline

`hexuai/hexu-paseo` merges upstream `getpaseo/paseo` regularly into `0.23.3-hexu`. To keep daily syncs conflict-free:

1. **Keep Hexu backend docs inside `docs/hexu/`:** Put Hexu specifications in `docs/hexu/` (with entry links in root `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, and `docs/README.md`). Leave `README.upstream.md`, `CLAUDE.md`, `public-docs/`, and upstream `docs/*.md` untouched unless a genuine fork feature requires an update.
2. **Keep Hexu CI and release workflows separate:** Maintain Hexu automation in `.github/workflows/hexu-paseo-*.yml` and `.github/workflows/stock-interop.yml` rather than rewriting upstream workflows.
3. **Keep fork code changes localized:** Prefer dedicated modules (such as `wasm-server-host.ts`, `wasm-loopback-http.ts`, `context-stats.ts`, `turbopaseo.ts`) and `server_info.features.*` feature flags over broad refactors of upstream files.
4. **Verify after every sync:** Run `npm run build:server`, `npm run typecheck:server`, script contract tests, and targeted tests for fork features (`native-worker-resolution.test.ts`, `wasm-server-host.test.ts`, `context-stats.test.ts`, `warm-handover.test.ts`, and `workspace-board.e2e.test.ts`).

## CI and releases

Three Hexu-owned workflows govern `hexuai/hexu-paseo`:

| Workflow                                                                                   | Trigger                                                 | What it verifies and publishes                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------------------------ | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [.github/workflows/hexu-paseo-ci.yml](../../.github/workflows/hexu-paseo-ci.yml)           | Push / PR to `0.23.3-hexu` or `main`                    | Server-scoped `npm ci`, `npm run build:server`, `npm run typecheck:server`, script contract tests, CLI smoke check, core workspace unit tests (`protocol`, `relay`, `highlight`, `client`, `plugin`, `builtin-plugins`), server/CLI unit tests, and `WasmServerHost` host and example guest tests |
| [.github/workflows/stock-interop.yml](../../.github/workflows/stock-interop.yml)           | Push to `0.23.3-hexu`, relevant PRs, or manual dispatch | Runs the [stock Paseo client and browser compatibility suite](testing.md) against the fork daemon                                                                                                                                                                                                 |
| [.github/workflows/hexu-paseo-release.yml](../../.github/workflows/hexu-paseo-release.yml) | Tag `hexu-paseo-v*` or `workflow_dispatch`              | Validates tag against `packages/server/package.json` version, packs `hexu-paseo-js-<version>.tar.gz` + `.sha256`, optionally compiles native binaries via `hexuai/hexu` with `HEXU_PASEO_DIR`, verifies `SHA256SUMS`, and publishes the GitHub release                                            |

For upstream test policies, ad-hoc daemon instructions, and coding conventions, see [../testing.md](../testing.md) and [../coding-standards.md](../coding-standards.md).
