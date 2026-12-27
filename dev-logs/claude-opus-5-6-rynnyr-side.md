# Work Log — `claude-opus-5-6` (`rynnyr` side)

> **Owner:** `rynnyr` · **Model:** `claude-opus-5-6`
> **Rule:** Only this model on `rynnyr`'s side appends to this file (newest entries at the top). Other agents/developers read it for context and write to their own `dev-logs/<model-name>-<developer>-side.md`.

---

## 2026-12-27 — Linux: title bar buttons work on Wayland (`fix/linux-build`)
- Minimize, maximize and close of the main window did nothing on Wayland. tao 0.34 draws its own title bar there and covers it with an `EventBox` that swallows clicks (tauri-apps/tauri#11856, tauri-apps/tao#1046).
- **New:** `src-tauri/src/linux_titlebar.rs` puts that layer below the buttons; called once in `setup` in `main.rs`. New direct dependency for Linux only: `gtk` 0.18, which Tauri already uses. X11, Windows and Android are unchanged.
- **Gotchas:** tao 0.36 fixes this itself; after a Tauri update that brings it in, delete the module and the `gtk` dependency. To reproduce the bug, close the window to the tray and reopen it at normal size: maximizing rebuilds the buttons and hides the bug.
- No new commands, settings or storage keys.
- Checked: on a virtual Wayland desktop (labwc) all three buttons were dead after reopening from the tray without the fix; with it minimize worked there, and all three were confirmed by hand on CachyOS. `npm run build`, public-bundle check, 189/189 frontend tests, `cargo check --no-default-features`.
- The `build-linux` job of `release.yml`, replayed in an Ubuntu 24.04 container on the commit before this fix with dummy keys, builds the signed deb, rpm and AppImage. **Not checked:** a real GitHub Actions run.

## 2026-12-27 — Linux build: Hari engine links, Arch package fixed (`fix/linux-build`)
- **`src-tauri/hari-engine/src/main.rs`:** the engine did not link on Linux (`undefined symbol: g_main_loop_run` and 10 more). Frida's Linux devkit prefixes its bundled GLib symbols with `_frida_`, so the 11 `g_*` declarations now have a Linux-only `link_name`. Windows is unchanged.
- **`packaging/arch/PKGBUILD`:** installs `setsuna-reader` (the old `Setsuna` binary name no longer exists) as `/usr/bin/setsuna`, builds and installs `hari-engine` into `/usr/lib/Setsuna/bin`, reads the version from `package.json`, pins Rust 1.99.0 like `release.yml`.
- **`.gitignore`:** `src-tauri/bin/hari-engine` (65 MB build output; the Windows `.exe` was already ignored).
- No new commands, settings or storage keys.
- **Gotchas:** any new `g_*` function in the engine needs the same `link_name` line. The frontend tests need Node 22; on Node 20 they fail on `.ts` imports. The branch starts from `main`, because `dev` was 3 commits behind it and had no `hari-engine` yet. The AppImage step needs `patchelf` and the GStreamer plugins; without them Tauri only says `failed to run linuxdeploy` (use `--verbose`).
- Checked: `npm run build`, public-bundle check, 189/189 frontend tests (Node 22), a full `tauri build` on CachyOS (binary, deb, rpm, AppImage), `makepkg -si` there (builds and installs), engine start/ping/detach. **Not checked:** the installed app and the AppImage in use, the engine attached to a real game on Linux.
