# Contributing to hexu-paseo

## Summary

Use this guide to contribute bug fixes, backend capabilities, tests, or documentation to `hexuai/hexu-paseo` on branch `0.23.3-hexu`. For local commands, CI pipelines, and upstream sync rules, see [docs/hexu/development.md](docs/hexu/development.md). For contributor guardrails and release standards, see [docs/hexu/AGENTS.md](docs/hexu/AGENTS.md).

## Where contributions belong

- **Hexu backend changes (`0.23.3-hexu`):** Open issues and pull requests in `hexuai/hexu-paseo` targeting branch `0.23.3-hexu` for daemon, protocol, WASM server host, TurboPaseo TP3, MCP, handover, and CLI backend work.
- **Desktop client UI:** Contribute `hexu-ui` changes in `hexuai/hexu-ui`.
- **Gateway and packaging:** Contribute `hexu-server` gateway and launcher changes in `hexuai/hexu-server`.
- **Community plugins:** Publish TypeScript and WebAssembly plugins through `hexuai/hexu-plugins` rather than expanding core daemon scope for single-workflow integrations.
- **Upstream Paseo fixes:** General bug fixes that apply cleanly to upstream `getpaseo/paseo` without Hexu-specific dependencies can also be contributed upstream.

## Pull request workflow

1. **Branch cleanly off `origin/0.23.3-hexu`:** Work in an isolated git worktree or clean clone. Target non-draft pull requests to `0.23.3-hexu` and never force-push shared branches.
2. **Keep diffs localized for daily upstream sync:**
   - Keep Hexu-specific documentation inside [docs/hexu/](docs/hexu/README.md) (plus the Hexu-maintained root entry files `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, and `docs/README.md`). Leave `README.upstream.md`, `CLAUDE.md`, `public-docs/`, and upstream `docs/*.md` untouched unless a genuine fork behavior requires an update.
   - Keep Hexu CI and release workflows in `.github/workflows/hexu-paseo-*.yml` and `.github/workflows/stock-interop.yml`.
   - Gate new wire capabilities behind `server_info.features.*` and preserve bidirectional compatibility with stock Paseo clients per [docs/protocol-compatibility.md](docs/protocol-compatibility.md).
3. **Follow repository guardrails:**
   - Use `npm` (not `bun`).
   - Never stop or restart an active daemon on port `6767`; use `npm run dev:server` on `127.0.0.1:6768` with `.dev/paseo-home`.
   - Use relative `.js` import specifiers inside `packages/server` so Node ESM resolves compiled output cleanly.
   - Pin GitHub Actions by full commit SHA and external downloads by version and SHA-256.
4. **Verify before opening the PR:**
   - Run `npm run build:server` and `npm run typecheck:server`.
   - Run targeted Vitest files with `npx vitest run <path> --bail=1` (avoid running the entire monorepo suite locally).
   - Run contract tests when touching scripts or builds: `node --test scripts/trace-daemon.test.mjs scripts/builtin-plugins-dist.test.mjs scripts/release-triggers.test.mjs`.
   - Run `npm run format:check` and `npm run lint`.
   - For protocol or client-facing daemon changes, run `./scripts/hexu/interop/run.sh` (see [docs/hexu/testing.md](docs/hexu/testing.md)) or verify the `stock-interop.yml` workflow passes on your PR.

## Bug reports

Open a [GitHub issue](https://github.com/hexuai/hexu-paseo/issues) with:

- Branch/commit SHA or release tag, OS, and Node.js version
- Exact reproduction steps and commands
- Expected behavior versus actual behavior, with sanitized logs (strip tokens, passwords, and private file paths)
