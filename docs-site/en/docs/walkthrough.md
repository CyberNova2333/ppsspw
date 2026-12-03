# PPSSPW: One Real Run

After a player chooses a game image they own, the page must check browser capabilities, the matching emulator core, and save state before handing the file to the emulator. This walkthrough follows a local-file launch so maintainers can distinguish a page that opens, a core that starts, and a game that runs well.

The page, core files, and storage state must become ready together. A mismatched build, missing browser feature, or conflicting storage-maintenance operation must reject or postpone startup instead of leaving a partially started session.

The following examples describe source-code branches. They are not observations from a new live-game test.

| Input or state | Action and result |
| --- | --- |
| Choose a local image and start | Hand it to the emulator after capability checks, save restoration, and core readiness |
| WebGL2 or shared memory is unavailable | Explain the missing capability and reject startup |
| Storage maintenance holds an exclusive lease | Keep startup retryable without writing partial startup state |
| Core JavaScript exists but Wasm or data is missing | Reject the incomplete set; never mix files from different builds |

## Step 1: Connect the page to the runtime in order

The Angular service starts runtime loading once. It loads performance, storage, file, networking, touch, and core-entry scripts in order. Page presentation and emulator execution belong to different layers; building the page alone does not produce a matching emulator core.

In the game-library and settings panel, clicking a tab with an icon and label updates both the selected tab and its panel. In a narrow landscape viewport, tabs form one horizontally scrollable row to leave height for the content. Left and right arrows, Home, and End move between tabs; Tab enters the selected panel. Dynamic device settings continue to use native select controls.

Source: `wasm-page/src/app/ppsspp-runtime.ts`, especially `PpssppRuntime.bootstrap / start / loadScript`. The tab markup is in `wasm-page/src/app/app.html`; `panelTabList / activatePanelTab / onPanelTabKeyDown` in `wasm-page/public/ppsspp-runtime.js` handle selection and keyboard navigation.

## Step 2: Check browser capabilities before the user starts

The first visit offers game selection. After a game has been started, the continue-last-game action follows its previous source:

- A game-library image can start directly.
- A temporary image must be selected again with the same filename. Selecting a different file requires the player's confirmation.
- An online download can reopen its download page and load the original manifest.

After entering the game, the player can choose a slot to restore from the save panel.

Startup first checks the selected file and canvas, then probes WebGL2, Wasm SIMD, cross-origin isolation, and shared memory. A missing capability stops startup with a specific explanation. When possible, the page attempts to restore cross-origin isolation. Successfully loading the page does not replace these checks.

Source: `wasm-page/public/ppsspp-runtime.js`, especially `start / probeWebGLFeaturesWithPref / reloadForCrossOriginIsolation`.

## Step 3: Lock storage and select the matching core

After capability checks, startup begins audio initialization and acquires a shared lease on game storage so maintenance cannot rewrite files at the same time. If the lease is unavailable, startup returns to a retryable state.

The runtime then selects a build containing matching JavaScript, Wasm, and data files. A startup watchdog reports an excessive wait; a long period without a response is not treated as success.

Source: `wasm-page/public/ppsspp-runtime.js`, especially `PpssppGameStorage.acquireShared / selectBuildDir / startupWatchdog`.

## Step 4: Restore saves and mount the image on demand

Before the core runs, the runtime restores persistent configuration and saves, then mounts the selected image through the browser file layer. The read cache is bounded, so the whole image does not have to be copied into emulator memory first. An ordinary local-file selection lasts for the current session. Adding the image to the game library is a separate explicit action; save persistence is handled independently.

### Save slots, undo, and conflicts

During play, open the save panel from the game-library and settings panel. In fullscreen mode, the overflow menu also offers a direct save-state and load-state entry. Selecting a slot shows any existing thumbnail and the local write time. Out-of-range slot values from older configuration are corrected. Overwriting progress requires confirmation. A zero-byte slot is marked as damaged and can be replaced after confirmation.

The core first creates the state body and waits for the screenshot result, then rotates the current and undo files together. Undoing a save in the core menu swaps the body and preview as a pair. If an exchange fails, the core restores files in reverse order and retries a failed rename once. Persistent errors during undo leave staging files that prevent the page from synchronizing that slot. Reloading can recover the last progress already committed to local storage.

With undo-load enabled, failure to create an undo point keeps the previous undo state. A successful target load reports that no new undo point was created in that case. The core replaces the undo point only after successfully loading the target slot. If the target fails to load, the previous undo point remains available.

Preview, save, and load operations check the slot version under a save lock shared across tabs. If another tab has changed the slot, this page reports a conflict. The player can save current progress to a different empty slot or reload to read the other tab's saved progress.

The page commits the state body, any generated preview, and the same slot's undo files together. A per-slot save reports that refreshing is safe only after the group has committed. If the core is still writing a slot, manually synchronizing to local storage asks the player to keep the page open. Synchronize again after the core finishes, confirm success, and then refresh. A screenshot failure is reported as a save without a preview.

After a refresh, a temporarily selected image must be selected again. Start it and load the slot from the menu. The current core opens the pause menu directly, including through imported key mappings; older cores keep the Escape mapping.

Source: slot operations in `wasm-page/public/ppsspp-runtime.js` and core integration in `deps/ppsspp-wasm/SDL/WasmStateSlots.cpp`.

### Offline entry and core upgrades

The game library retains Chinese filenames and spaces. Adding an image with an existing filename asks whether to replace it.

Offline refresh requires the page entry, scripts, styles, and core files from one version. The packager creates a precache list for that build. Once those required resources are fully cached, the player can refresh offline and select a local image again. A failed icon or font download does not by itself prevent offline entry.

During an upgrade, an earlier fully cached core remains available if the new core is still downloading and the player reopens offline. Once the new version can start offline, an older game tab can continue using its own version. Cleanup is postponed while a game tab is temporarily unresponsive. Closing the older game tab permits the old version to be reclaimed; a same-origin license-text page can remain open.

### Automatic persistence and interrupted transactions

Automatic synchronization scans the complete memory-stick directory first. If a directory or file cannot temporarily be read, that pass performs no writes or deletions; the next pass scans again.

Changes are grouped by game-save directory and save-state slot. One transaction may contain several slots. Each batch uses the latest file sizes, and files belonging to one slot remain together. If an overwrite runs out of space, that pass skips slots of the same or greater size. It tries only strictly smaller slots and stops if another space failure occurs. Uncommitted slots remain available for a retry after space is freed.

On browsers that support OPFS synchronous writes and handle renaming, the dedicated `save-worker.js` thread writes new files into `player/import-stage`. Renaming `pending.json` atomically establishes the commit point, after which files move into their final directories in O(1), avoiding a full copy of each old save. An interruption before the commit point discards staging and preserves the old files. An interruption after it is completed by rolling forward on the next access. Other environments retain the older `player/import-undo` copy-and-rollback path.

The version table is written once per transaction. Imported backups use the same transaction mechanism.

### Listing, exporting, deleting, and restoring saves

The save panel lists game saves and save states from the old and new storage directories using names, sizes, and modification times. A preview image is read when it scrolls into view. A state body is needed only when loading it or exporting that item.

Export-all and save-backup exports include only game saves, save states, and their thumbnails. If an existing directory cannot temporarily be read during a full export, the export stops and asks for a retry. While a game is running, both a single-slot export and a full export of that game's data read an in-memory snapshot. Deleted files disappear from that backup even if the deletion has not yet been synchronized.

Deletion checks the version shown when the list was displayed. A stale tab that encounters a conflict refreshes the save list so the player can confirm again.

When importing a backup from the old root layout, each slot's body, preview, and undo files are selected as a complete group from one source. Restoring a complete backup produced by the player replaces only slots actually present in that archive. Extra old preview or undo files from the same restored slot are removed. Loose files can still be appended individually. Restoring emulator settings and key mappings requires separate confirmation; other system files are skipped.

### Diagnose persistence before drawing conclusions

A game's save first reaches the core's in-memory filesystem. The runtime then synchronizes it asynchronously to the browser's Origin Private File System (OPFS). Persistent files live below `ppsspp-web/persist` in the origin's OPFS root, followed by the core's own file paths. Looking only for `persist` directly under the OPFS root misses the actual data.

If a prompt keeps returning within one session, first check the prompt's confirm button and its Yes/No selection, then inspect file writes. A game's own prompt follows that game's rules. PSP utility dialogs choose Circle/Cross for confirm and cancel using the game's requested `buttonSwap`; page-button position or a global setting alone is not enough to infer the correct button.

Receiving input in the screen-controller state, logical gamepad, and runtime sampling layers proves only that this input path works. Actual screen and file changes are also needed to determine whether the game accepted it. A dialog can ignore a press during its fade-in animation.

| Observation | Next check |
| --- | --- |
| A prompt alternates between missing data and data not created | Distinguish Back/Cancel, choosing No, and actually creating data; a loop and an empty directory alone do not prove a write failure or memory shortage |
| A save exists in the core directory but not yet in OPFS | The current automatic synchronization interval is 30 seconds; wait for a synchronization window and compare the latest successful sync time, paths, and file lengths |
| A save is missing after reopening | Check whether the previous synchronization finished, whether the origin is unchanged, and whether restoration succeeded; a save within one session does not prove reload persistence |

Source: `CACHE_BYTES` in `wasm-page/public/browser-files.js`; `mountBrowserGame / loadPersistedFiles / getSDLGamepads / opfsRoot / opfsParent / persistFilesNow / startAutoPersist` in `wasm-page/public/ppsspp-runtime.js`; and `UpdateCommon / IsButtonPressed` in `deps/ppsspp-wasm/Core/Dialog/PSPDialog.cpp`.

A read-only inspection should descend from the OPFS root using `create: false`, checking filenames and lengths without reading save bodies or creating directories.

### Touch controls and layout changes

The control editor allows dragging, adding, deleting, and rebinding controls before saving and applying the layout. It is also available through the fullscreen overflow menu. The selected preset is retained after refresh and image reselection.

The screen controller supports multiple fingers. A held D-pad direction can be dragged continuously into an adjacent or diagonal direction. Moving between regions releases that finger's previous direction without releasing keys held by other fingers. Each analog-stick press uses its initial contact point as the origin. Small movement stays inside the dead zone; further dragging increases input, and release centers it.

For example, holding the stick right with one finger while briefly tapping Circle with another does not interrupt the stick when Circle is released. Short presses retain a minimum pulse so the core can observe them. Losing focus, hiding the page, or rotating the device clears input to prevent stuck buttons.

In landscape, shoulder buttons and SELECT/START sit along the sides. The landscape-button opacity setting updates the screen immediately and persists across refreshes.

Pressed-state visuals change only the keycap, leaving the touch hit region in place. Showing the controller hides canvas status badges so they do not overlap shoulders or sticks. Hiding it restores the badges' existing visibility rules. Controller state is maintained by `createState / mount / dpadButtons / stickAxes` in `wasm-page/public/touch-controls.js`; styling lives in `wasm-page/src/player-controls.css`. Visual feedback alone does not show that the game accepted an input.

When a foldable viewport changes size, the screen rotates, a sidebar opens, or the page is zoomed, controls must use the new coordinates. Application layout uses browser layout dimensions rather than treating pinch-zoomed visual width as a new application width. Low-height landscape layouts rearrange shoulder buttons and sticks; portrait layouts reserve space using the current button and stick sizes.

A layout change cancels the old gesture. A fresh press measures the current control position. If the screen folds while the stick is held right, input first returns to center, and the next touch uses the new position instead of the old contact point.

When a window is both narrow and short, a separate bottom control region can consume the game area. Controls then use a compact overlay on the canvas, with shoulders, directional/action buttons, sticks, and system buttons arranged in rows. This preserves canvas area and hit regions but covers part of the game view. Desktop geometry and coordinate-click checks do not replace readability or finger-use tests on a physical foldable device.

`syncViewportSize / installCanvasResizeTracking` in `wasm-page/public/ppsspp-runtime.js` notify the runtime after canvas dimensions or device-pixel ratio change. A position-only change asks the touch controller to release old gestures. This is the page-to-core size-notification boundary, not verification of native game touch points or every foldable device.

### Native viewport and settings layout

The native size-change branch refreshes the current DPI before converting window dimensions into pixels and updating display bounds. Fullscreen transitions use the same order. Otherwise, display bounds can use the old scale while later input uses the new scale. Invalid width or height does not update the display bounds; reading DPI at zero size retains the last valid value.

Source: `SDL_WINDOWEVENT_SIZE_CHANGED / UpdateScreenDPI / Native_UpdateScreenScale` in `deps/ppsspp-wasm/SDL/SDLMain.cpp`. This native change enters the player only after rebuilding the matching core; rebuilding the page does not replace it.

Native settings choose their tab layout using the core's effective UI width. Even if the web canvas remains landscape-shaped, a width below 720 UI units switches to top horizontal tabs. Game-settings tabs show both icons and labels and can scroll horizontally when they do not fit.

Narrowing the window while System Settings is open retains the selected tab and content scroll state, scrolls the selected tab into view, and then allows manual browsing of other tabs. This threshold is measured in core UI units, not directly in physical device pixels or CSS viewport width.

Source: `UseHorizontalTabs / resized / CreateViews` in `deps/ppsspp-wasm/UI/TabbedDialogScreen.cpp`, and `Layout / PersistData` in `deps/ppsspp-wasm/Common/UI/TabHolder.cpp`.

When search results are being filtered, narrowing the window retains search and its clear action. With no filter, removing the search page because space is insufficient falls back to the first valid tab. Rebuilding the menu rebinds search controls so it does not retain destroyed views.

These native behaviors require a complete core rebuild; changing web styles alone does not enable them. The adaptation concerns settings tabs while the canvas keeps its existing aspect ratio. It does not establish that the native main menu and every dialog support narrow portrait layouts.

## Step 5: Provide the runtime conditions through a bounded preview service

With matching core files available, run `make app-install app-build-pages` from the repository root. The packager checks the core, reads the five license texts used by the About page, and writes the page output directory. Those texts are the project license, upstream license, GPLv3 text, and the Chinese and English additional terms. If any is absent or empty, packaging fails before writing output.

Deployment preparation also checks those five files before updating deployment metadata or cleaning old manifests. The local preview server serves the packaged directory with COOP/COEP and other headers needed for threading. Mobile devices need trusted HTTPS. A successful desktop start does not establish mobile frame rate or compatibility.

If another preview instance already owns the same address and port, a new instance refuses to start. Stop the old process before restarting changed server code so requests do not keep reaching the old interface. Windows uses exclusive binding; other systems keep quick restart without permitting multiple instances to share the listening port.

Source: `PlayerServer / PlayerHandler / root` in `server/serve-player.py`, and `scripts/package-player.py`.

The public experience is published manually from `main` by `.github/workflows/player-pages.yml`. It rebuilds the complete player, checks the source fingerprint and licensing, exports the whole site, and then checks browser startup without native cross-origin-isolation response headers.

Legacy `/docs/` and `/en/docs/` entries are generated with that complete site and lead to the [Chinese documentation](https://docs.cbnv.me/ppsspw/docs/) and [English documentation](/en/docs/). The original player still owns its homepage, core, and game-library entry. With JavaScript enabled, the redirects preserve query parameters and fragments while keeping the destination origin and path fixed. Without JavaScript, they use the fixed destination for automatic navigation and retain a clickable link and canonical URL. See `writeDocsRedirects / exportPages` in `scripts/ci/prepare-pages.mjs`; uploading only compatibility pages would replace the player and is not a valid release.

Central documentation recognizes language using the actual project base path. Explicit English home/document routes and Chinese deep links follow the URL. Only the neutral project homepage automatically chooses a language from a saved or browser preference. Desktop and mobile language menus preserve corresponding paths, queries, and fragments; ordinary navigation and an explicit destination query are not rewritten. When preference storage is unavailable, the display mode can still be changed on the current page.

Maintain language behavior in `docs-site/.vitepress/theme/i18n.ts` and `Layout.vue`. A documentation snapshot updates the central site independently of another player release.

## Check this explanation

```sh
pnpm --dir wasm-page test
python -m unittest discover -s server/player-tests -v

# With an active Emscripten SDK and Node.js on PATH:
python scripts/test-sdl-viewport.py
python scripts/test-tabbed-layout.py
```

Runtime and touch tests execute real public-script functions with substitutes for surrounding dependencies. Browser layout checks can inspect tab switching, focus, and touch hit regions.

The viewport script extracts real C++ functions and branches and compiles them into a small Wasm test. SDL window data comes from test substitutes, and the script is not part of `pnpm test`. The tab-layout script likewise extracts real decisions and resize callbacks, compiling web and non-web policy branches separately. It does not build a native desktop application, draw its UI, or check tab scrolling and search state.

These checks do not replace a full link of a new core, mobile finger-use tests, or game-performance validation. Recorded results are in the repository's `repo-docs/change-log.md`; full core builds still follow the Emscripten/Linux or WSL requirements in the root README.

Cross-tab behavior and interrupted recovery can be checked with `scripts/test-save-persistence-browser.py`:

```sh
uv run --script scripts/test-save-persistence-browser.py "$player_url" "$fixture_iso"
```

Run it against a packaged player. The second argument can use the project's reversed-depth test image. The script uses isolated browser storage, runs two instances, and checks actual load results and file contents after refresh.

Locally, `make test` runs page, preview, packaging, and deployment-preparation regressions. Both CI platforms use `make test-ci`, adding scenario scripts and native-layout regressions. The complete compile, package, and deployment-preparation sequence is in `scripts/ci/build.sh`.

Continue with the [code map](/en/docs/code-map) to locate a change, the [windowed reading and download contracts](/en/docs/contracts) for deeper protocol details, and the [architecture guide](/en/docs/architecture) for the broader structure. Unless explicitly stated otherwise, this page records behavior confirmed from current source rather than a new device or live-game test.
