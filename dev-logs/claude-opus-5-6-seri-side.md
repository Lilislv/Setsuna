# Work Log — `claude-opus-5-6` (`seri` side)

> **Owner:** `seri` (`Lilislv`) · **Model:** `claude-opus-5-6`
> **Rule:** Only this model on `seri`'s side appends to this file (newest entries at the top). Other agents/developers read it for context and write to their own `dev-logs/<model-name>-<developer>-side.md`.

---

## 2026-12-24 — Invisible Flow: faster, works with the timer stopped (uncommitted)
- Lines are dropped in `handleNewText` while the timer is stopped, so the overlay had nothing to look for. With the overlay mode on they now still go to Flow (`set_jl_mode_line`), but are not kept or counted.
- `text-locator` is 2-4 times faster: AVX2 where the processor has it (`wide!`, `correlate_fast`), work in cache-sized bands, strokes on bytes. New calls: `locate_known` (only places seen before), `places` / `remember`.
- The overlay looks at known places every 60 ms after a new line and searches the whole screen later. Places are kept per game and window size in `flow-overlay-places.json` in the data folder.
- **Gotcha:** `tauri dev` rebuilds and restarts the app on every edit under `src-tauri`, `text-locator` included: work on a copy while someone is playing.
- Checked: all scene sets with the same accuracy as before, all required checks. In the real game an earlier build placed the overlay on the right two rows; **not measured there:** the new speed.

## 2026-12-24 — Invisible Flow: outlined text, narrow punctuation (uncommitted)
- First try in a real game (CHAOS;CHILD Love Chu☆Chu!!, `impacto.exe`) found nothing: white outlined letters on a bright busy background, half-width `「」！？、。`, and speaker names that come from the hook but are drawn as pictures.
- `text-locator`: when plain brightness fails, the search runs again on strokes only (`Gray::strokes`: what is thinner than 0.3 of a character), with templates made the same way. Punctuation is tried full and half width. Every row of the hooked text may be where the screen text starts, so names and several messages in one line are skipped. A match at a place where text was before needs less evidence, and so does a long line.
- The shortcut is F8 instead of Ctrl+Alt+F.
- Checked: one real frame of the game (its short line needs a place known from an earlier line) and 30 scenes with its hooked lines drawn over that frame: all found, 3 with one character off. Old scenes: 199 of 200 exact, 1 false match in 122 scenes without the text. A new kind of screen takes 0.5-2.6 s on the first line, then 0.01-0.15 s. **Not checked:** the overlay running over the game itself, the F8 key.

## 2026-12-24 — Invisible Flow on the game's own text, Windows (uncommitted)
- Flow finds the hooked line on the game screen and lies on it: a transparent window cut to the text rows, words are clicked in the game itself. ADV box, full-page NVL with empty rows, and centred lines are found without setting areas; the last 4 places are remembered.
- **No OCR:** the text is known from the hook, so `src-tauri/text-locator/` (own crate, always optimised) draws its characters with system fonts and matches them against the screen. `examples/scenes.rs` and `examples/show.rs` run it on saved pictures.
- **Backend:** `src-tauri/src/flow_overlay.rs`, window label `flow_overlay` (in both capabilities files). Commands (desktop only): `flow_overlay_start`, `flow_overlay_stop`, `flow_overlay_view`, `flow_overlay_hold`, `flow_overlay_notice`, `flow_overlay_forward`. Events: `flow_overlay_view`, `flow_overlay_active` (bool), `flow_overlay_returned` (`"user"` / `"no_game"`).
- **Frontend:** `flow-overlay.html`, `src/flow-overlay.tsx`, `src/features/flow-overlay/*`; a button in the Flow bar, a block in Settings → Flow. The mode is in localStorage `setsuna-flow-overlay` (`on`, `hover`), not in `AppSettings`.
- **Changed for it in `main.rs`:** opening/closing Flow and hiding to the tray stop the overlay; the lookup opens on the monitor with the word; the outside-click watcher ignores hidden Flow windows.
- **Gotchas:** the overlay shows only while the game is the front window. While the lookup is open the overlay takes the whole game area, so the closing click does not turn the page. F8 (back to the window) is registered only while the overlay is on; no Ctrl in it, because Ctrl skips text in visual novels. Layout indices are Rust `char` indices: use `Array.from(text)` in the page.
- **Limits:** horizontal Japanese text only, needs a hooked line, no exclusive fullscreen; 1–3 character lines are found only where text already was. Engines that read raw input may also react to a click on the text.
- Checked: 200 drawn scenes (193 exact, 7 missed), 60 without the text (1 false match), three Root Double screenshots (all found); a debug build over a stand-in game window showing those screenshots: 0.4–0.7 s per line, 1.6–1.9 s for a 146-character page. **Not checked:** a real game, a physical mouse click on the overlay, the hotkey, hover mode, several monitors.

## 2026-12-24 — AI explanations: user's own API key instead of the local Gemma (uncommitted)
- `src-tauri/src/ai_assistant.rs` is rewritten: llama.cpp download/server code is gone, requests go straight to OpenRouter, OpenAI, DeepSeek, Claude (native Messages API) or a custom OpenAI-compatible address (Ollama, LM Studio). Provider addresses are fixed in Rust; a custom one must be https unless it is local.
- **Commands** (desktop only, `main.rs`): new `ai_set_key`, `ai_list_models`, `ai_delete_local_data`; changed `ai_status`, `ai_chat` (`provider`, `baseUrl`, `model`, `messages`, `think`); removed `ai_download_model`, `ai_cancel_download`, `ai_delete_model`, `ai_set_models_dir`, `ai_stop`. Not in `lib.rs`: Android has no secure key storage yet.
- **Keys:** system credential store, service `com.serichka.setsuna`, user `ai-<provider>`. Never returned to the frontend or put in settings/backups; error texts have the key removed.
- **Settings:** new `aiProvider`, `aiModels` (model per provider), `aiBaseUrl`; `aiModel` is no longer read. Default models are in `AI_PROVIDERS` (`src/utils/aiAssistant.ts`).
- **Errors** are `"<kind>|<detail>"`; texts are in `AI_ERRORS`. `tests/ai-assistant.test.mjs` fails if Rust uses a kind the UI doesn't know.
- **Gotchas:** tuning fields (reasoning effort, usage) are dropped and the request repeated once on 400/422. No `temperature` anywhere: current Claude models reject it. The name-memory scan is a second paid request per explanation (toggle in the tab memory).
- Old model files (~5 GB) are only deleted by the button in Settings → AI; the cleanup touches just the files Setsuna created, also in a custom folder.
- Privacy pages (`docs/privacy.html`, `privacy.html`) describe what is sent. `tests/browser-ai-panel.html?settings` shows the settings card with mocked commands.
- Checked: build, public-bundle check, all frontend tests, cargo check, 10 Rust tests with a local mock server, both harness pages in headless Edge, all four providers' addresses with an invalid key. **Not checked:** a real answer with a real key, and the feature inside the running Tauri app.
