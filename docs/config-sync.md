# Preference synchronization

Both Tauri and Electron register `shixu-todo:preferences` and `shixu-todo:ai` with AI Config Manager
at startup. Settings → AI Config Manager exposes registration/availability,
enabled state, automatic participation, last synchronization, errors, and Sync now.
The manager owns scheduling; switching automatic participation does not change
its global schedule. An unavailable manager does not prevent local saves.

The portable allowlist is `globalShortcut`, `closeToTray`, `silentStart`,
`reminderSoundEnabled`, and `reminderSound`. The separate AI item starts disabled;
once explicitly enabled it synchronizes `ai.openai.base_url`, `model` and `api_key`,
including the API key. Other YAML entries, task records, window geometry and OS launch registration stay local. Callback writes compare
the portable digest and commit through the normal native settings transaction.
Clean settings forms refresh on `settings-changed`; unsaved drafts are retained.

The AI item is not a replacement for the manager's own AI YAML synchronization.
The application cannot decrypt manager-encrypted `ENC(...)` credentials and rejects
them instead of sending or rewriting ciphertext. Direct application YAML writes
also do not use the manager's cross-process transaction lock. Keep this item
disabled when the manager owns the same YAML until a shared manager-backed read and
write path is implemented and validated.

The integration SDK is vendored under `vendor/ai-config-sync`; its upstream
revision and license are recorded there. A standalone checkout does not require
an adjacent AI Config Manager source tree. Builds require Rust 1.90 or newer.

Electron uses the `shixu-config-sync` Rust helper because Node's Windows `net`
IPC paths use named pipes, while the manager requires AF_UNIX. The helper owns
the shared Rust bridge and exchanges bounded JSON over inherited stdin/stdout.
The renderer receives only sanitized status. Adapter replies are processed
independently of manager commands so a manual run can call back into Electron.
No Python installation or TCP listener is required.

`npm run build:config-sync` builds and stages the helper; the Electron start/dev
and desktop packaging scripts run it automatically. `electron-builder.yml`
copies it outside ASAR into `resources/config-sync`. Build on the target platform
and architecture, including separate x64/arm64 macOS jobs. Missing helper binaries
produce `SYNC_BRIDGE_MISSING` in Settings.

Bridge metadata is stored under the application's data directory in
`config-sync`; it contains digest/timestamp metadata rather than a second settings
copy. The two items share the manager's per-application auto-sync setting and manual
application runs include every enabled item. Quit closes the helper or releases the Tauri handles.

Focused verification:

```text
node --test --test-isolation=none tests/config-sync.test.js tests/automation-dom.test.js tests/startup.test.js
cd src-tauri
cargo +1.90.0 check --locked --no-default-features --all-targets
cargo +1.90.0 test --locked --no-default-features config_sync --lib
cargo +1.90.0 check --locked --features desktop --all-targets
```

The tests use synthetic settings and a stdio peer. Installer inclusion, native
shortcut/tray behavior and live-manager synchronization require separate native
acceptance with a dedicated test account.
