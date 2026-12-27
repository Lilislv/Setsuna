import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({
    stdin: {
        contents: "export { FLOW_ANKI_DECK_KEY, readFlowAnkiDeck, resolveFlowAnkiDeck, resolveFlowCaptureSource } from './src/utils/flowCaptureSource';",
        resolveDir: process.cwd(),
        loader: "ts",
    },
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
});
const { FLOW_ANKI_DECK_KEY, readFlowAnkiDeck, resolveFlowAnkiDeck, resolveFlowCaptureSource } = await import(
    `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`
);

const store = new Map();
globalThis.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
};

const hari = { state: "connected", tabId: 1, exeName: "Game.exe", pid: 77 };

test("the Flow lookup screenshots the window chosen for the active tab", () => {
    const binding = { name: "Picked.exe", active: true, pid: 5 };
    assert.equal(resolveFlowCaptureSource({ id: 1, captureSource: binding }, hari), binding);
});

test("without a chosen window it uses the game Hari is attached to", () => {
    assert.deepEqual(resolveFlowCaptureSource({ id: 1, hari: { exePath: "C:/g/Game.exe" } }, hari), {
        name: "Game.exe", path: "C:/g/Game.exe", pid: 77, active: true, sourceType: "local",
    });
});

test("no binding when Hari is not connected to this tab", () => {
    assert.equal(resolveFlowCaptureSource({ id: 2 }, hari), null);
    assert.equal(resolveFlowCaptureSource({ id: 1 }, { ...hari, state: "exe_not_open" }), null);
    assert.equal(resolveFlowCaptureSource(undefined, hari), null);
});

test("Flow uses the active tab's Anki deck override before the global default", () => {
    assert.equal(resolveFlowAnkiDeck({ ankiDeck: "VN::Shigatsu" }, "Setsuna"), "VN::Shigatsu");
    assert.equal(resolveFlowAnkiDeck({ ankiDeck: "  " }, "Setsuna"), "Setsuna");
    assert.equal(resolveFlowAnkiDeck({ ankiDeck: null }, "Setsuna"), "Setsuna");
    assert.equal(resolveFlowAnkiDeck(undefined, "Setsuna"), "Setsuna");
});

test("readFlowAnkiDeck reads and trims the published tab deck override", () => {
    store.clear();
    assert.equal(readFlowAnkiDeck(), "");
    store.set(FLOW_ANKI_DECK_KEY, "  VN::ChaosChild  ");
    assert.equal(readFlowAnkiDeck(), "VN::ChaosChild");
    store.delete(FLOW_ANKI_DECK_KEY);
    assert.equal(readFlowAnkiDeck(), "");
});
