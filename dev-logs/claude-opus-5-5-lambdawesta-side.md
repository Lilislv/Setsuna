# Work Log — `claude-opus-5-5` (`lambdawesta` side)

> **Owner:** `lambdawesta` · **Model:** `claude-opus-5-5`
> **Rule:** Only this model on `lambdawesta`'s side appends to this file (newest entries at the top). Other agents/developers should **read** this log for context and write to their own `dev-logs/<model-name>-<developer>-side.md`.

---

## 2026-11-28 — Free starter books: one-click download & read (`feature/starter-books`)

- **What:** EPUB library gets a «Бесплатные книги» / «Free books» catalog (header button + empty-state button, desktop & Android). One click downloads a public-domain (CC0) Standard Ebooks EPUB, imports it through the normal `importEpubPath` and opens it in the reader. Books already in the library show «В библиотеке» + «Читать» instead of downloading again (title match ignores apostrophe style/punctuation).
- **Source of books:** release `v1` of `github.com/lambdawesta/setsuna-starter-books` (10 EN classics, A2–C1, `<id>.epub` + `<id>.jpg` cover). Covers are loaded straight from the release URLs (`csp: null`). Alice is ~18 MB (Tenniel illustrations), the rest < 1 MB.
- **New modules (EPUB area):** `src/features/epub/starterBooks.ts` (catalog, URL helpers, title matching, size formatting — pure, Node-testable), `StarterBooksModal.tsx`, `starterBooks.css`; `epubApi.ts` gained `downloadStarterBook` / `discardStarterBookDownload`.
- **New Tauri commands** (`src-tauri/src/epub_import.rs`, registered in **both** `main.rs` and `lib.rs`):
  - `epub_starter_download(url) -> path` — only accepts `https://github.com/lambdawesta/setsuna-starter-books/releases/download/<tag>/<[a-z0-9-]+>.epub`, 64 MB cap, must start with `PK`; streams to `<data>/epub-books/starter-downloads/<id>.epub` via a `.part` file; sweeps staging leftovers older than 1 h. `epub_prune` ignores that subfolder.
  - `epub_starter_discard(path)` — deletes the staged EPUB **and** the `<path>.cover.jpg` sidecar that `epub_open` caches next to it; refuses paths outside the staging folder.
- **Hot files:** `App.tsx` +1 line (`onImportStarterBook={(path) => importEpubPath(path)}`), `main.rs`/`lib.rs` command registration only. New optional prop `onImportStarterBook` on `EpubWorkspace` → `EpubLibrary`; without it the catalog button is hidden (e.g. the `AppLayout` mobile text-view EpubWorkspace doesn't pass it).
- **Gotchas:** the catalog is hard-coded in `starterBooks.ts`; changing the release tag/repo means updating `STARTER_BOOKS_RELEASE_URL` **and** `STARTER_BOOKS_URL_PREFIX` in Rust. No new settings or storage keys.
- **Tests:** `tests/starter-books.test.mjs` (catalog/URL/title matching/sizes); Rust `starter_book_urls_are_restricted_to_the_catalog_release` and network test `starter_book_downloads_and_opens_from_the_release` (`#[ignore]`, run with `--include-ignored`: real GitHub download → `epub_open_impl` → discard leaves the folder empty). Visual harness: `npm run dev -- --port 1432` → `/tests/browser-starter-books.html` (`?lang=en`, `?mobile=1`, `?fail=1`, `?books=1`; downloads mocked).
- **Verification:** `npm run build`, `node scripts/verify-public-build.mjs`, `node --test tests/*.test.mjs` (134/134), `cargo check --no-default-features` all green; both Rust starter tests pass incl. the network one. Not yet clicked through in a full `tauri dev` / Android build.
