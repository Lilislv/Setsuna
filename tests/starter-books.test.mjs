import { test } from "node:test";
import assert from "node:assert/strict";
import {
    STARTER_BOOKS,
    STARTER_BOOKS_RELEASE_URL,
    findStarterBookTab,
    formatStarterBookSize,
    normalizeStarterTitle,
    starterBookCoverUrl,
    starterBookEpubUrl,
} from "../src/features/epub/starterBooks.ts";

test("starter catalog ids are unique, URL-safe and point at the release", () => {
    const ids = STARTER_BOOKS.map((book) => book.id);
    assert.equal(new Set(ids).size, ids.length);
    for (const book of STARTER_BOOKS) {
        assert.match(book.id, /^[a-z0-9-]+$/);
        assert.equal(starterBookEpubUrl(book), `${STARTER_BOOKS_RELEASE_URL}/${book.id}.epub`);
        assert.equal(starterBookCoverUrl(book), `${STARTER_BOOKS_RELEASE_URL}/${book.id}.jpg`);
        assert.ok(book.sizeBytes > 0);
        assert.ok(book.about.ru && book.about.en);
    }
});

test("release URL stays inside the prefix the Rust downloader accepts", () => {
    assert.ok(
        STARTER_BOOKS_RELEASE_URL.startsWith(
            "https://github.com/lambdawesta/setsuna-starter-books/releases/download/",
        ),
    );
});

test("title matching ignores apostrophe style, case and punctuation", () => {
    assert.equal(
        normalizeStarterTitle("Alice’s Adventures in Wonderland"),
        normalizeStarterTitle("ALICE'S ADVENTURES IN WONDERLAND!"),
    );
    assert.notEqual(normalizeStarterTitle("Frankenstein"), normalizeStarterTitle("The Time Machine"));
});

test("findStarterBookTab finds active library books only", () => {
    const alice = STARTER_BOOKS.find((book) => book.id === "alice-in-wonderland");
    const tab = (id, title, extra = {}) => ({ id, name: title, mode: "epub", epub: { title }, ...extra });
    assert.equal(findStarterBookTab(alice, [tab(1, "Frankenstein")]), null);
    assert.equal(findStarterBookTab(alice, [tab(2, "Alice's Adventures in Wonderland")])?.id, 2);
    assert.equal(findStarterBookTab(alice, [tab(3, "Alice’s Adventures in Wonderland", { archived: true })]), null);
    assert.equal(findStarterBookTab(alice, [tab(4, "Alice’s Adventures in Wonderland", { mode: "texthooker" })]), null);
});

test("sizes are formatted per language", () => {
    assert.equal(formatStarterBookSize(18_598_964, "en"), "18 MB");
    assert.equal(formatStarterBookSize(1_572_864, "ru"), "1,5 МБ");
    assert.equal(formatStarterBookSize(478_511, "en"), "467 KB");
});
