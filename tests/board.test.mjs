import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({
    stdin: {
        contents: "export * from './src/features/board/boardTypes';",
        resolveDir: process.cwd(),
        loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
});

const mod = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const {
    createBoardNote,
    applyBoardNoteUpsert,
    applyBoardNoteDelete,
    mergeBoardNotes,
    sanitizeBoardNote,
    filterBoardNotes,
} = mod;

test("createBoardNote signs the note with author name & color and defaults cleanly", () => {
    const note = createBoardNote(
        {
            title: "〜わけにはいかない",
            body: "Нельзя / обстоятельства не позволяют",
            example: "今さら諦めるわけにはいかない。",
            kind: "grammar",
        },
        { name: "Seri", color: "#4fa6ff" },
        1000,
    );
    assert.ok(note.id);
    assert.equal(note.authorName, "Seri");
    assert.equal(note.authorColor, "#4fa6ff");
    assert.equal(note.kind, "grammar");
    assert.equal(note.example, "今さら諦めるわけにはいかない。");
    assert.equal(note.createdAt, 1000);
});

test("applyBoardNoteUpsert keeps pinned notes first, preserves original author on co-op edit, and ignores stale updates", () => {
    const n1 = createBoardNote({ title: "〜つつある", body: "постепенно" }, { name: "Seri", color: "#4fa6ff" }, 1000);
    const n2 = createBoardNote({ title: "〜ばかりか", body: "не только", pinned: true }, { name: "Friend", color: "#3ecf8e" }, 900);

    let list = applyBoardNoteUpsert([], n1);
    list = applyBoardNoteUpsert(list, n2);
    assert.equal(list[0].id, n2.id, "pinned note sorts first even when older");

    // Co-op partner edits n1 -> original author stays Seri, editedByName recorded
    list = applyBoardNoteUpsert(list, {
        ...n1,
        body: "постепенно (изменение в процессе)",
        authorName: "Friend",
        authorColor: "#3ecf8e",
        editedByName: "Friend",
        updatedAt: 2000,
    });
    const updated = list.find((x) => x.id === n1.id);
    assert.equal(updated.authorName, "Seri");
    assert.equal(updated.authorColor, "#4fa6ff");
    assert.equal(updated.editedByName, "Friend");
    assert.equal(updated.body, "постепенно (изменение в процессе)");

    // Stale out-of-order update is ignored
    list = applyBoardNoteUpsert(list, { ...n1, body: "stale", updatedAt: 1500 });
    assert.equal(list.find((x) => x.id === n1.id).body, "постепенно (изменение в процессе)");

    list = applyBoardNoteDelete(list, n2.id);
    assert.equal(list.length, 1);
    assert.equal(list[0].id, n1.id);
});

test("mergeBoardNotes merges host and viewer notes by id keeping newest revision", () => {
    const a = createBoardNote({ title: "A", body: "v1" }, { name: "Seri", color: "#4fa6ff" }, 1000);
    const b = createBoardNote({ title: "B", body: "from friend" }, { name: "Friend", color: "#3ecf8e" }, 1200);
    const aNew = { ...a, body: "v2", updatedAt: 2000, editedByName: "Friend" };

    const merged = mergeBoardNotes([a], [aNew, b]);
    assert.equal(merged.length, 2);
    assert.equal(merged.find((x) => x.id === a.id).body, "v2");
    assert.equal(merged.find((x) => x.id === b.id).authorName, "Friend");
});

test("sanitizeBoardNote rejects empty/malformed payloads and clamps invalid color/kind", () => {
    assert.equal(sanitizeBoardNote(null), null);
    assert.equal(sanitizeBoardNote({ id: "x", title: "  ", body: "" }), null);
    const clean = sanitizeBoardNote({
        id: "n-1",
        title: "〜ものなら",
        body: "если бы только мог",
        kind: "invalid",
        authorName: "Alice",
        authorColor: "not-a-color",
    });
    assert.equal(clean.kind, "grammar");
    assert.equal(clean.authorColor, "#4fa6ff");
});

test("filterBoardNotes filters by category, query text, and author name", () => {
    const g = createBoardNote({ title: "〜ざるを得ない", body: "вынужден", kind: "grammar" }, { name: "Seri", color: "#4fa6ff" }, 1000);
    const n = createBoardNote({ title: "Сюжет", body: "ключ от подвала у Кэйити", kind: "note" }, { name: "Mika", color: "#ff79c6" }, 2000);
    const all = [g, n];

    assert.equal(filterBoardNotes(all, "", "grammar").length, 1);
    assert.equal(filterBoardNotes(all, "подвал", "all")[0].id, n.id);
    assert.equal(filterBoardNotes(all, "mika", "all")[0].id, n.id);
});
