# Third-party and supplied material notices

The MIT license in this repository applies to the newly authored application code. Supplied design material in `design-reference/` retains the original owner's rights; inclusion is for implementation review and handoff and does not assert a new license over those inputs.

The application uses Tauri, its Rust dependencies and JavaScript API/CLI; Vite and Playwright/jsdom are development tools. Exact resolved versions are recorded in `package-lock.json` and `src-tauri/Cargo.lock`. Dependency packages retain their respective licenses. Rust crates contain their upstream license metadata and, where distributed, license files. Review all transitive notices before commercial binary distribution.

No external CDN typefaces, remote images or stock image library are used. The UI uses system fonts and inline SVG line icons from the supplied prototype; Monaco ships its own editor styles and icons. The application icon is a newly drawn implementation of the supplied 拾序 mark.

The text editor uses Microsoft Monaco Editor (MIT), with marked (MIT) and DOMPurify (MPL-2.0 OR Apache-2.0). The Electron configuration reader uses yaml (ISC). Native AI and notifications use reqwest, serde_yaml and tauri-plugin-notification and their transitive dependencies. Their upstream license files/metadata are provided by the dependency packages; resolved versions remain recorded in the lockfiles.

Tauri startup integration additionally uses tauri-plugin-autostart 2.7.0 (Apache-2.0 OR MIT) and auto-launch 0.6.0 (MIT) on macOS, and windows-registry 0.6.1 (MIT OR Apache-2.0) on Windows. Their versions and transitive dependencies are pinned in `src-tauri/Cargo.lock`; the Electron host uses its existing native login-item APIs and Node.js filesystem APIs.

The application includes the AI Config Manager Rust integration SDK, copyright 2026 AI Config Manager contributors, under the MIT license. Its license is included in `vendor/ai-config-sync/LICENSE`.
