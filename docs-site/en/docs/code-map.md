# PPSSPW Code Map

Read [One Real Run](/en/docs/walkthrough) first, then use this map to find the component responsible for a change. This page covers the declared main flow; the presence of a directory does not mean every module in it has been audited.

Code paths below are relative to the repository root. This English page follows the [Chinese repository guide at revision `7792d8d`](https://github.com/CyberNova2333/ppsspw/blob/7792d8df789b3d321640f6643cf2acfb370c1c5c/repo-docs/code-map.md). It preserves that guide's scope and verification limits; translating it does not constitute a new emulator or hardware acceptance run.

| Path | Responsibility | Key code | Connection to the main flow |
| --- | --- | --- | --- |
| `wasm-page/src/` | Page appearance and player-control layout | `player-controls.css / styles.css` | Loaded in order by the Angular build configuration |
| `wasm-page/src/app/` | Page structure, panels, and runtime-script wiring | `app.html / ppsspp-runtime.ts` | Called from the Angular entry point |
| `wasm-page/public/` | Runtime startup, touch input, browser files, and saves | `ppsspp-runtime.js / touch-controls.js` | Scripts loaded by the page in order |
| `wasm-page/tests/` | Startup, panel navigation, touch, and storage-failure contracts | `runtime.test.mjs / touch-controls.test.mjs` | The `wasm-page` test command |
| `scripts/` | Package a matching core into a static player | `scripts/package-player.py` | Make targets or an explicit packaging command |
| `server/` | Static preview service and multiplayer WebSocket relay | `serve-player.py / relay.py / relay_auth.py` | Local preview and self-hosted relay containers |
| `deploy/relay/` | Relay container orchestration and Caddy reverse-proxy configuration | `compose.yml / Caddyfile / deploy.sh` | Self-hosted multiplayer relay deployment |
| `deps/ppsspp-wasm/Core/FileLoaders/` | Bridge browser-backed random reads | `BrowserFileLoader.cpp` | Native file loading calls back into JavaScript through Emscripten |
| `deps/ppsspp-wasm/SDL/` | Synchronize display dimensions and input scaling after window changes | `SDLMain.cpp` | Handles page-size notifications in native SDL |
| `deps/ppsspp-wasm/UI/` | Change native settings-tab layout with available width | `TabbedDialogScreen.cpp / GameSettingsScreen.cpp` | Responds to core-size changes and rebuilds tabs |
| `deps/ppsspp-wasm/Common/UI/` | Tab navigation, selected-tab visibility, and view-state restoration | `TabHolder.cpp / UIScreen.cpp` | Shared view mechanisms used by native settings pages |

## `wasm-page/src/`

Base page styling and player controls are maintained separately. Tab navigation, keycaps, and analog-stick styles belong to their own stylesheet so visual changes can be reviewed independently of input-state handling.

| Code | Function | Key selectors or settings | Caller or consumer |
| --- | --- | --- | --- |
| `wasm-page/src/player-controls.css` | Controller appearance, hit areas, panel layout, and short landscape layouts | `.touch-gamepad / .panel-navigation / #panelTabList` | Page template and touch-state classes |
| `wasm-page/src/styles.css` | Overall page structure, panels, and existing responsive rules | `.stage / #sidePanel` | Page template |
| `wasm-page/angular.json` | Load base styles before player-control styles | `build.options.styles` | Angular build |

Relevant checks are the standalone web build and browser layout inspection. Inspecting the appearance of touch controls does not establish that interaction on a physical device has passed.

## `wasm-page/src/app/`

This layer starts the page and wires runtime scripts together. The scope here is the listed entry points and contracts used directly by the main flow; other files have not been individually reviewed.

| Code | Function | Key symbols | Caller or consumer |
| --- | --- | --- | --- |
| `wasm-page/src/app/ppsspp-runtime.ts` | Start the page and connect runtime scripts | `PpssppRuntime.bootstrap` | Angular entry point |
| `wasm-page/src/app/app.html` | Define tabs with icons and labels, associated panels, and on-screen controller semantics | `panelTabList / touchGamepad` | Angular rendering and runtime event binding |

Relevant checks are in `wasm-page/tests/runtime.test.mjs`. Actual executions are recorded in the [repository guide change log](https://github.com/CyberNova2333/ppsspw/blob/7792d8df789b3d321640f6643cf2acfb370c1c5c/repo-docs/change-log.md), which is maintained in Chinese.

## `wasm-page/public/`

These scripts implement startup, browser file access, and save persistence. The table covers the main flow's entry points and direct contracts, not an individual audit of every file in this directory.

| Code | Function | Key symbols | Caller or consumer |
| --- | --- | --- | --- |
| `wasm-page/public/ppsspp-runtime.js` | Start the runtime, restore browser files, and mount a game | `start / loadPersistedFiles / mountBrowserGame` | Scripts loaded by the page in order |
| `wasm-page/public/ppsspp-runtime.js` | Check slot versions across tabs, then stage save commits through a worker after a successful scan; roll forward or roll back interrupted operations | `reserveSaveGroups / persistFilesNow / commitSaveImport / recoverSaveImport` | Game startup, player menu, automatic sync, and import |
| `wasm-page/public/save-worker.js` | Write `import-stage` off the main thread using `createSyncAccessHandle`; atomically rename `pending.json`, then publish with `move()` | `stageEntries / publishStaged / writeSync` | `commitSaveImport` in `ppsspp-runtime.js` |
| `wasm-page/public/ppsspp-runtime.js` | Switch the selected panel, focus, and keyboard navigation | `activatePanelTab / onPanelTabKeyDown` | Tab buttons in the template |
| `wasm-page/public/ppsspp-runtime.js` | Distinguish the layout and visual viewports; notify the core of canvas-size changes and the controller of position changes | `syncViewportSize / installCanvasResizeTracking / ppsspp-player-layout` | Viewport and fullscreen events, and canvas observers |
| `wasm-page/public/pad-presets.js` | Maintain preset drafts, position and size, persistence, and editor preview | `mount / replaceLayout` | Settings panel and fullscreen player menu |
| `wasm-page/public/touch-controls.js` | Track each pointer, directional dragging, stick dead zones, and safe release | `createState / mount / dpadButtons / stickAxes` | Runtime input-bridge sampling |
| `wasm-page/public/browser-files.js` | Schedule 256 KiB blocks within an 8 MiB LRU window, with a zero-byte stub fallback | `CACHE_BYTES / BLOCK_BYTES / READ_CONCURRENCY` | Cross-thread calls from native `BrowserFileLoader` |
| `wasm-page/public/game-download.js` | Validate chunked HTTP Range responses, persist resumable progress per chunk, and share cache locks and directories with the page | `download-worker.js / online-games.js` | Online manifest installation and resume jobs |
| `wasm-page/public/performance.js` | Sample frame-boundary snapshots and export sanitized JSON | `start / exportReport` | Panel diagnostics and offline comparison scripts |
| `wasm-page/public/adhoc-transport.js` | Wrap multiplayer binary traffic in `PRO` / `PU1` / `PT1` WebSocket frames; currently hidden by `LOCAL_ONLY = true` | `connect / sendPacket` | Native networking bridge when multiplayer is enabled |
| `wasm-page/public/frameflow-bridge.js` | Observe WebGL2 submissions on `#canvas` and asynchronously run GameFI interpolation and GameSR 2× super-resolution on `#frameflowCanvas`; software rendering is blocked | `PpssppFrameFlow / setPreset / setSrPreset` | Runtime settings and models under `wasm-page/public/frameflow/` |

Relevant checks are `wasm-page/tests/runtime.test.mjs`, `orientation.test.mjs`, and `touch-controls.test.mjs`. The emulator core requires separate acceptance testing.

## `wasm-page/tests/`

These tests constrain startup capabilities and storage-failure behavior, alongside the touch and layout contracts listed below. Other files are outside this map's individual review.

| Code | Function | Key cases or symbols | Caller or consumer |
| --- | --- | --- | --- |
| `wasm-page/tests/runtime.test.mjs` | Check startup capabilities and storage failures | `partial core / storage maintenance` cases | The `wasm-page` test command |
| `wasm-page/tests/touch-controls.test.mjs` | Check simultaneous pointers, short taps, direction changes, stick positions, and release on focus loss | `mounted controls / mounted stick` cases | The `wasm-page` test command |
| `wasm-page/tests/sdl-viewport.cpp` | Supply window data and assertions for the extracted production branch | `production-resize.inc / main` | A separate Python compilation script; not `pnpm test` |
| `wasm-page/tests/tabbed-layout.cpp` | Check width boundaries, platform branches, and rebuild requests across layout modes | `production-tabbed-layout.inc / main` | A separate Python compilation script; view reconstruction uses a test double |

The test command is defined in `wasm-page/package.json`. Input assertions against DOM doubles do not replace browser hit testing or an in-game response check.

## `scripts/`

These scripts deliver a matching core as a static web player. The map covers the listed packaging and verification entry points and their direct contracts.

| Code | Function | Key symbols or commands | Caller or consumer |
| --- | --- | --- | --- |
| `scripts/package-player.py` | Validate the matching core, reject diagnostic bundles, and copy all five license texts | `main / diagnostic_metadata / read_required_licenses` | Make targets or an explicit packaging command |
| `scripts/test-sdl-viewport.py` | Extract functions and the resize branch from current production code, then compile and execute a small Wasm test | `body / main` | Explicit invocation; requires the Emscripten SDK and Node.js |
| `scripts/test-tabbed-layout.py` | Extract real layout decisions and size callbacks, and check both web and non-web branches | `main / UseHorizontalTabs / resized` | Explicit invocation; requires the Emscripten SDK and Node.js |
| `scripts/ci/build.sh` | Run shared regression checks, compile the core, then package the page | `make test-ci / make wasm-release / make app-build-pages` | Build-task entry point; editing the script does not mean that task has run |
| `scripts/create-game-manifest.py` | Divide an image into 64 KiB–16 MiB chunks, calculate each SHA-256, and enforce HTTPS source constraints | `main / schemaVersion` | Offline preparation before hosting an image as online chunks |
| `scripts/ci/prepare-deploy.mjs` | Check bundled licenses, write isolation-header configuration, and verify deployment identity | `verifyLicenses / prepareDeployment / verifyStaticOutput` | EdgeOne deployment preparation and verification |
| `scripts/ci/prepare-pages.mjs` | Check source and core identity, copy the full player, and generate the two legacy documentation entries | `exportPages / writeDocsRedirects` | `player-pages.yml`; `prepare-deploy.test.mjs` checks fixed redirect destinations, parameter preservation, and unchanged original assets |
| `scripts/open-edge.py` | Open a local PPSSPW preview with the requested graphics backend and an independent temporary browser profile | `build_launch_env / launch_browser` | A local developer command or the `edge_launcher` service |

Packaging-boundary checks live in `server/player-tests/`. Window-size branches are exercised by the separate compilation scripts. Record their results separately; neither replaces the other.

## `server/`

The static preview serves only the packaged directory and sets the headers required for threads. The relay and local launcher have separate responsibilities.

| Code | Function | Key symbols or settings | Caller or consumer |
| --- | --- | --- | --- |
| `server/serve-player.py` | Expose only the packaged directory and set threading-related response headers | `PlayerServer / PlayerHandler / main` | Manual preview of the packaged player |
| `server/relay.py` | Dispatch `PRO` / `PU1` / `PT1` binary frames, enforce connection limits, and apply network-impairment settings | `RELAY_MAX_CONNECTIONS / RELAY_LATENCY_MS` | Self-hosted relay containers and relay unit tests |
| `server/relay_auth.py` | Manage `open` / `keys` authentication and issue or revoke keys stored as hashes in local SQLite | `KeyStore / RelayAuth / relay_admin.py` | Relay handshake authentication and administration CLI |
| `server/edge_launcher.py` | Validate same-origin `POST /__local/open-edge` requests to the loopback service, then dispatch `open-edge.py` | `handle_open_edge_post / validate_backend_ready` | Local debugging extensions in `serve-player.py` and `serve.py` |

Relevant checks are in `server/player-tests/`. This translation preserves the source guide's evidence-reading scope; it does not assert a new execution of those tests.

## `deps/ppsspp-wasm/SDL/`

This layer handles native window dimensions, input coordinates, and save-state or load-state requests for the current game.

| Code | Function | Key symbols | Caller or consumer |
| --- | --- | --- | --- |
| `deps/ppsspp-wasm/SDL/SDLMain.cpp` | Update DPI before display bounds when size changes, and reject invalid dimensions | `UpdateScreenDPI / SDL_WINDOWEVENT_SIZE_CHANGED` | SDL event loop, native display, and input-coordinate conversion |
| `deps/ppsspp-wasm/SDL/WasmStateSlots.cpp` | Check the current game and slot on the emulator thread, then return native save/load completion to the page | `ppssppWebStateSlot / SaveState::SaveSlot / SaveState::LoadSlot` | Player-menu slot selection and local persistence |

`python scripts/test-sdl-viewport.py` checks the real branch with SDL calls replaced by test doubles. A full rebuild and loading the new core are still needed to verify native touch coordinates in a browser.

## `deps/ppsspp-wasm/UI/`

This section follows settings-tab layout and state transfer when the window narrows or expands. It does not cover every native UI component.

| Code | Function | Key symbols | Caller or consumer |
| --- | --- | --- | --- |
| `deps/ppsspp-wasm/UI/TabbedDialogScreen.cpp` | Switch tab orientation according to effective width in the web core, and safely rebuild search and initial selection | `UseHorizontalTabs / resized / CreateViews / ApplySearchFilter` | Core-size callbacks and settings pages |
| `deps/ppsspp-wasm/UI/GameSettingsScreen.cpp` | Use horizontal tabs with icons and labels in the web core | `GameSettingsScreen / HorizontalShowIcons` | Settings entry point |

`python scripts/test-tabbed-layout.py` executes the real mode decision and size callback while using a test double for view reconstruction. Tab clicks and the search lifecycle still require verification with the complete core loaded.

## `deps/ppsspp-wasm/Common/UI/`

Tab switching and view reconstruction share these mechanisms. Only the entry points directly used by settings pages are traced here.

| Code | Function | Key symbols | Caller or consumer |
| --- | --- | --- | --- |
| `deps/ppsspp-wasm/Common/UI/TabHolder.cpp` | Measure tabs with icons and labels, restore the selected tab, and scroll it into view after a layout change | `IconLabelTabChoice / Layout / SetInitialTab / PersistData` | Tabbed settings pages |
| `deps/ppsspp-wasm/Common/UI/UIScreen.cpp` | Save and restore tab-content scroll position and focus across reconstruction | `DoRecreateViews / PersistData` | Native view reconstruction |

Selection, manual navigation, scrolling, and focus restoration must be checked with the complete core. See the [repository guide change log](https://github.com/CyberNova2333/ppsspw/blob/7792d8df789b3d321640f6643cf2acfb370c1c5c/repo-docs/change-log.md) for checks actually run and their device limits.

## `docs-site/`

The theme source and navigation for the central documentation site are maintained in this repository. Compiled documentation snapshots and player builds are published separately.

| Code | Function | Key symbols | Caller or consumer |
| --- | --- | --- | --- |
| `docs-site/.vitepress/theme/i18n.ts` | Recognize the real project prefix, respect explicit language paths, and preserve query parameters during language-menu navigation | `checkAndApplyLanguageRedirect / syncLanguageOnRoute / setupLanguageRouteQuery` | Theme startup and route listeners; `docs-site/tests/i18n.test.mjs` runs as part of `docs:build` |
| `docs-site/.vitepress/theme/Layout.vue` | Update display mode with the page; keep current-page controls usable when preference storage is unavailable | `evaluateRouteMode / toggleManual` | Documentation layout and language listeners |

## `deploy/relay/`

Self-hosted Ad Hoc relay orchestration and TLS proxy configuration are independent of the static player and documentation deployment.

| Code | Function | Key symbols or routes | Caller or consumer |
| --- | --- | --- | --- |
| `deploy/relay/compose.yml` | Start `relay.py`, mount the `/data` SQLite volume, and pass configuration switches | `RELAY_AUTH_MODE / RELAY_AUTH_DB` | Self-hosted relay operations |
| `deploy/relay/Caddyfile` and `deploy/relay/deploy.sh` | Expose health and WebSocket routes through the reverse proxy and deploy the service | `/healthz / /adhoc` | Public HTTPS relay entry point |

## `deps/ppsspp-wasm/Core/FileLoaders/`

Only the browser random-read boundary is traced here. Other decoders and general filesystem code under `deps/` are outside this page's detailed scope.

| Code | Function | Key symbols | Caller or consumer |
| --- | --- | --- | --- |
| `deps/ppsspp-wasm/Core/FileLoaders/BrowserFileLoader.cpp` | Forward native `ReadAt` through an asynchronous Emscripten proxy and reject a blocking call on the main runtime thread | `ReadAt / emscripten_is_main_runtime_thread` | Emulator-thread reads and the 8 MiB windowed file module |

The [windowed ISO and download module notes](https://github.com/CyberNova2333/ppsspw/blob/7792d8df789b3d321640f6643cf2acfb370c1c5c/repo-docs/modules/windowed-iso-and-download.md) provide further detail in Chinese.

## Scope and evidence

This map covers the Angular shell, browser runtime, touch and viewport handling, 8 MiB windowed reads and chunked downloads, performance sampling, preview packaging, and the Ad Hoc relay service. It does not break down the PPSSPP CPU JIT, FFmpeg, or unlisted `deps/` subdirectories.

Generated output, installed dependencies, temporary logs, and third-party vendor source are not treated as first-party modules in this map. Investigate an out-of-scope mechanism before changing it; this page does not establish its compatibility.

Unless marked otherwise, the descriptions reflect the source confirmation recorded in the linked Chinese guide. Documentation builds, browser-shell checks, native branch fixtures, full-core tests, and physical-device acceptance remain distinct kinds of evidence.
