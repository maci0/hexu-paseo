# hexu-paseo development and sync

Commands, guardrails, CI jobs, and upstream sync rules for developing `hexu-paseo` on `0.23.2-tp`.

Back to [docs/hexu/README.md](README.md).

## Guardrails

- **Never stop or restart the main daemon on port `6767`** without explicit permission; it may host active agent sessions.
- **Use the isolated dev daemon for local testing:** `npm run dev:server` listens on `127.0.0.1:6768` using `.dev/paseo-home` (see [../development.md](../development.md)).
- **Never run the full test suite locally:** run targeted Vitest files with `npx vitest run <file> --bail=1` and do not add auth checks to unit tests.
- **Use relative `.js` imports in `packages/server`:** `tsc` preserves path aliases and Node ESM does not resolve `@server/*` at runtime.
- **Run formatting and linting via npm scripts:** use `npm run lint`, `npm run format`, and `npm run format:check` rather than invoking `oxlint` or `oxfmt` directly.

## Common commands

| Task | Command |
| --- | --- |
| Install server-stack workspaces | `npm ci --include-workspace-root --workspace=@getpaseo/protocol --workspace=@getpaseo/relay --workspace=@getpaseo/highlight --workspace=@getpaseo/plugin --workspace=@getpaseo/client --workspace=@getpaseo/builtin-plugins --workspace=@getpaseo/server --workspace=@getpaseo/cli` |
| Build server, client, protocol, and CLI | `npm run build:server` |
| Rebuild client/protocol declarations only | `npm run build:client` |
| Typecheck server stack | `npm run typecheck:server` |
| Start isolated dev daemon (`6768`) | `npm run dev:server` |
| Run a targeted unit test file | `npx vitest run <path/to/file.test.ts> --bail=1` |
| Run contract tests | `node --test scripts/trace-daemon.test.mjs scripts/builtin-plugins-dist.test.mjs scripts/release-triggers.test.mjs` |
| CLI smoke check | `node packages/cli/bin/paseo --version && node packages/cli/bin/paseo --help` |
| Check formatting | `npm run format:check` |
| Lint | `npm run lint` |

If cross-package TypeScript errors appear after editing `packages/protocol`, `packages/relay`, or `packages/client`, run `npm run build:server` (or `npm run build:client`) first so emitted `.d.ts` files are fresh.

## Upstream sync discipline

`hexuai/hexu-paseo` merges upstream `getpaseo/paseo` regularly into `0.23.2-tp`. To keep daily syncs conflict-free:

1. **Keep hexu docs inside `docs/hexu/`.** Do not edit upstream `README.md`, `CLAUDE.md`, or upstream `docs/*.md` for hexu-specific explanations.
2. **Keep hexu CI/release separate.** Put hexu automation in `.github/workflows/hexu-paseo-*.yml` rather than rewriting upstream workflows.
3. **Keep fork code changes localized.** Prefer small helper modules and clear feature flags (`server_info.features.*`) over broad refactors of upstream files.
4. **Verify after every sync:** run `npm run build:server`, `npm run typecheck:server`, contract tests, and targeted tests for fork features (`native-worker-resolution.test.ts`, MCP/board/handover tests).

## CI and releases

Two hexu-owned workflows govern `hexuai/hexu-paseo`:

| Workflow | Trigger | What it verifies and publishes |
| --- | --- | --- |
| [.github/workflows/hexu-paseo-ci.yml](../../.github/workflows/hexu-paseo-ci.yml) | Push / PR to `0.23.2-tp` or `main` | Server-scoped `npm ci`, `npm run build:server`, `npm run typecheck:server`, script contract tests, CLI smoke check, core workspace unit tests (`protocol`, `relay`, `highlight`, `client`, `plugin`, `builtin-plugins`), and server/CLI unit tests |
| [.github/workflows/hexu-paseo-release.yml](../../.github/workflows/hexu-paseo-release.yml) | Tag `hexu-paseo-v*` or `workflow_dispatch` | Validates tag against `packages/server/package.json` version, packs `hexu-paseo-js-<version>.tar.gz` + `.sha256`, optionally compiles native Porffor binaries via `hexuai/hexu` with `HEXU_PASEO_DIR`, verifies `SHA256SUMS`, and publishes the GitHub release |

For upstream test policies, ad-hoc daemon instructions, and coding conventions, see [../testing.md](../testing.md) and [../coding-standards.md](../coding-standards.md).
