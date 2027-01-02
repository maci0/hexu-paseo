# Hexu backend rules (`hexuai/hexu-paseo`)

This repository is the `hexu-paseo` backend fork, synced daily from upstream `getpaseo/paseo`. Keep Hexu-owned backend documentation under `docs/hexu/` (with concise Hexu entry files at root `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, and `docs/README.md`) so upstream syncs stay conflict-free.

## Shipped LLM Prompts

Every prompt, skill, system instruction, and tool/schema description shipped to an LLM MUST use the absolute fewest words possible without degrading meaning, accuracy, constraints, or edge-case safety.

## Toolchain and guardrails

- Use `npm` (not `bun`) in this repository.
- Never stop or restart a running port-6767 daemon without explicit permission.
- Work in isolated git worktrees off `origin/0.23.3-hexu`; open non-draft PRs targeting `0.23.3-hexu` and never force-push.
- Pin GitHub Actions by commit SHA and external downloads by version and SHA-256. Keep macOS CI jobs optional (`continue-on-error: true`, never blocking `publish`).

## Documentation standards

- Keep Hexu-owned backend documentation inside `docs/hexu/` (`README.md`, `architecture.md`, `development.md`, `testing.md`, `roadmap.md`, `AGENTS.md`) and index Hexu versus upstream docs in `docs/README.md`. Leave `README.upstream.md`, `CLAUDE.md`, `public-docs/`, and upstream `docs/*.md` untouched unless changing a genuine fork feature.
- Keep entry READMEs concise and scannable (roughly 60 to 90 lines): clear Hexu-first identity, quickstart commands, ownership tables, and links into focused sub-docs.
- Maintain single-source-of-truth pages; cross-link instead of duplicating specifications.
- Frame Hexu as the primary platform and Paseo (`hexu-paseo`) strictly as one supported backend (keep Paseo only at genuine protocol, interop, or migration boundaries).
- Use concrete runnable commands, verified internal links, plain active prose, zero em dashes, zero en dashes, and zero AI attribution.

## Release notes and changelog standards

- Curate release notes manually; never ship raw auto-generated commit logs.
- Group user-facing changes under `### New Features`, `### Improvements`, `### Bug Fixes`, and `### Migration & Chores`, followed by verified SHA-256 checksums and a `Full Changelog:` link.
- Write each bullet as concrete, user-observable behavior in plain active sentences, with explicit upgrade or migration steps whenever behavior changes.
- Verify every uploaded release asset against its `.sha256` and `SHA256SUMS` digest, use zero `paseo` or `turbopaseo` release asset filenames, zero em dashes, zero en dashes, and zero AI attribution.
