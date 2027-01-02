# hexu-paseo roadmap

Engineering tracks for `hexuai/hexu-paseo` as one supported backend for [hexu](https://github.com/hexuai/hexu).

Back to [docs/hexu/README.md](README.md).

## Current baseline (`0.23.2-tp`)

- Tracks upstream [Paseo](https://github.com/getpaseo/paseo) `v0.23.2` with standalone CI ([hexu-paseo-ci.yml](../../.github/workflows/hexu-paseo-ci.yml)) and release automation ([hexu-paseo-release.yml](../../.github/workflows/hexu-paseo-release.yml)).
- Ships server-scoped JavaScript packages (`hexu-paseo-js-<version>.tar.gz`) and feeds native Porffor compilation via `HEXU_PASEO_DIR`.
- Provides hexu fork capabilities (workspace boards, `detach_agent` MCP tool, eager agent tools, live dictation, graceful handover, terminal byte-offset resume, reverse port forwarding, and atomicity hardening) listed in [architecture.md](architecture.md).

## Active tracks

### 1. `hexu-server` split and `hexu-paseo-*` helper alignment

- Prefer `hexu-paseo-*` and `libhexu-paseo-pty` helper names (`hexu-paseo-daemon`, `hexu-paseo-worker`, `hexu-paseo-terminal-worker`, `hexu-paseo-speech-worker`, `hexu-paseo-plugin-compiler`) across sibling binary resolvers while retaining automatic fallback to `paseo-*` and `libpaseo-pty`.
- Preserve upstream interop flags and marker filenames (`--paseo-terminal-worker`, `paseo-terminal-worker-runtime.json`, `PASEO_HOME`) so standard Paseo tooling continues to work without migration.
- Align release harness integration with the standalone `hexu-server` repository (`hexu-server-<os>-<arch>` artifacts replacing release 1 `hexud-<os>-<arch>` names).

### 2. Conflict-free daily upstream sync

- Keep all hexu documentation isolated under `docs/hexu/` and all hexu CI/release definitions in `.github/workflows/hexu-paseo-*.yml`.
- Maintain minimal diff surfaces in `packages/server`, `packages/protocol`, `packages/client`, and `packages/cli` so merges from `getpaseo/paseo` require minimal manual resolution.
- Upstream general reliability and protocol fixes where they fit upstream Paseo's scope.

### 3. Protocol compatibility and wire efficiency

- Preserve bidirectional wire compatibility and feature-flag gating per [../protocol-compatibility.md](../protocol-compatibility.md) so `hexu-ui` connects cleanly to both `hexu-paseo` and standard Paseo daemons.
- Keep `hexu-paseo` aligned with TP3 binary transport and future multi-backend adapter boundaries in `hexu` and `hexu-ui`.

### 4. Retire legacy Bun AOT documentation

- [../bun.md](../bun.md), [../bun-dist.md](../bun-dist.md), and [../bun-desktop.md](../bun-desktop.md) document the earlier `0.19.3` Bun AOT experiment and are still referenced by `scripts/build-bun.ts` and `scripts/build-desktop-bun.ts`.
- Production native hexu daemon builds use Porffor compilation via `hexu-server` / `hexuai/hexu`; remove the archived Bun AOT scripts and docs once those build paths are retired.

## Non-goals

- Replacing upstream Paseo's desktop, web, or mobile apps in this repository (`hexu-ui` owns hexu's native client).
- Breaking wire compatibility with standard Paseo daemons or clients.
- Turning `hexu-paseo` into the only hexu backend; `hexu` and `hexu-ui` treat `hexu-paseo` as one backend among others.
