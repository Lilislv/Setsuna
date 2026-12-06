import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({
    stdin: { contents: "export * from './src/utils/unstableVersion';", resolveDir: process.cwd(), loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
});
const { parseUnstableVersion, unstableVersionLabel, displayVersion, shortEntryDate, formatUnstableEntry } =
    await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

test("unstable semver parses into build number and stable base", () => {
    assert.deepEqual(parseUnstableVersion("0.6.1-unstable.7"), { raw: "0.6.1-unstable.7", build: 7, base: "0.6.0" });
    assert.equal(parseUnstableVersion("0.6.0"), null);
    assert.equal(parseUnstableVersion("0.6.0-beta.1"), null);
    assert.equal(parseUnstableVersion(null), null);
});

test("user-facing label hides the raw semver", () => {
    assert.equal(unstableVersionLabel({ build: 7, base: "0.6.0" }, false), "Unstable #7 · на базе 0.6.0");
    assert.equal(unstableVersionLabel({ build: 7, base: "0.6.0" }, true), "Unstable #7 · based on 0.6.0");
    assert.equal(displayVersion("0.6.1-unstable.3", true), "Unstable #3 · based on 0.6.0");
    assert.equal(displayVersion("0.7.0", true), "0.7.0");
});

test("entries render as #N · dd.mm · commit · text", () => {
    assert.equal(shortEntryDate("2026-12-06"), "06.12");
    assert.equal(
        formatUnstableEntry({ build: 7, date: "2026-12-06", commit: "c615035", text: "Канал unstable" }),
        "#7 · 06.12 · c615035 · Канал unstable",
    );
    assert.equal(formatUnstableEntry({ build: 2, text: "без даты" }), "#2 · без даты");
    assert.equal(
        formatUnstableEntry({ build: 3, date: "2026-12-07", commit: "abc1234-dirty", text: "x" }),
        "#3 · 07.12 · abc1234-dirty · x",
    );
});
