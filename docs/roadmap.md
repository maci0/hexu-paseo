# Hexu roadmap

- [ ] **Hosted Hexu servers** — Keep agents running in the cloud while users are offline. Let users choose, for each agent, between a dedicated, isolated workspace and a workspace shared with other agents.
- [ ] **Native iOS and Android apps** — Build native iOS (Swift) and Android (Kotlin) shells that reuse the shared Rust UI core and layer platform-native navigation, notifications, gestures, sharing, and OS integrations on top, while retaining full compatibility with the Paseo mobile app.
- [ ] **External-repo plugin discovery** — Let external repos and tools (such as `gust`) ship a Hexu plugin in a subfolder, so users can point Hexu at a local folder, workspace, or Git repo to discover, preview, install/link, and update plugins automatically.
- [ ] **Full Manager control over all plugins and built-ins** — Expose every plugin action (UI, client/server, DSH, and server-only) and every built-in feature/control to Manager behind confirmation guards, backed by an automated coverage test.
