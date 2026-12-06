import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({
    stdin: { contents: "export { hariLostGame } from './src/features/hari/useHariAutoPause';", resolveDir: process.cwd(), loader: "ts" },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
});
const { hariLostGame } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

test("Hari losing its game (connected -> exe not open, same tab) pauses the timer", () => {
    assert.equal(hariLostGame({ state: "connected", tabId: 3 }, { state: "exe_not_open", tabId: 3 }), true);
});

test("other Hari changes do not pause the timer", () => {
    assert.equal(hariLostGame(null, { state: "exe_not_open", tabId: 3 }), false);
    assert.equal(hariLostGame({ state: "exe_not_open", tabId: 3 }, { state: "exe_not_open", tabId: 3 }), false);
    assert.equal(hariLostGame({ state: "connecting", tabId: 3 }, { state: "exe_not_open", tabId: 3 }), false);
    assert.equal(hariLostGame({ state: "connected", tabId: 3 }, { state: "exe_not_open", tabId: 4 }), false);
    assert.equal(hariLostGame({ state: "connected", tabId: 3 }, { state: "disabled", tabId: 3 }), false);
});
