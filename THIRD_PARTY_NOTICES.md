# Third-party notices

The native bridge is built from [caonimagfw/cursor-byok-enhanced](https://github.com/caonimagfw/cursor-byok-enhanced), an independent fork of [leookun/cursor-byok](https://github.com/leookun/cursor-byok), MIT, copyright 2026 leookun (upstream tag v1.0.1, commit 2068ab20513288e6a0289d33febe872a30608610). The plugin pins the `engine-0.2.24` tag and builds the engine directly; no source patches are applied. The license is included as LICENSE. Dependency versions are pinned by the engine's Cargo.lock.

The supervisor bundles jsonc-parser 3.3.1 (ESM runtime) in vendor/jsonc-parser, MIT, copyright Microsoft Corporation; its license is included as vendor/jsonc-parser/LICENSE.md. Dependencies of the native executable retain their respective licenses in their source packages.

Magpie is a separate installed application; this package uses its public Agent Plugin interface. Compatibility was developed against v0.1.1220. This package does not bundle Magpie or Grok Build (Cursor).
