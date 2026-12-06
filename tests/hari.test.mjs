import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";

const bundle = await build({
    stdin: {
        contents: "export * from './src/features/hari/hariTypes';",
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
    EMPTY_HARI_STATUS,
    formatHariTileHint,
    formatHariTopBarLabel,
    resolveTabHariState,
    resolveTopBarSource,
    shortExeLabel,
} = mod;

const wsA = { id: "ws-a", name: "Agent", url: "ws://127.0.0.1:9001", active: true };
const wsB = { id: "ws-b", name: "Luna", url: "ws://127.0.0.1:2333", active: true };

test("resolveTopBarSource shows the tab's last used WebSocket instead of a global primary", () => {
    const res = resolveTopBarSource({
        tabId: 1,
        hari: null,
        lastHookSource: { kind: "ws", id: "ws-b" },
        hariStatus: EMPTY_HARI_STATUS,
        activeWebSockets: [wsA, wsB],
        wsStatuses: { "ws-a": true, "ws-b": false },
        wsIntents: { "ws-a": true, "ws-b": true },
        useClipboard: false,
    });
    assert.equal(res.kind, "ws");
    assert.equal(res.ws.id, "ws-b");
    assert.equal(res.connected, false);
    assert.equal(res.pending, true);
});

test("resolveTopBarSource shows Clipboard when that tab last used Clipboard", () => {
    const res = resolveTopBarSource({
        tabId: 2,
        hari: null,
        lastHookSource: { kind: "clipboard" },
        hariStatus: EMPTY_HARI_STATUS,
        activeWebSockets: [wsA, wsB],
        wsStatuses: { "ws-a": true },
        wsIntents: { "ws-a": true },
        useClipboard: true,
    });
    assert.deepEqual(res, { kind: "clipboard", active: true });
});

test("resolveTopBarSource switches top bar to Hari (針) with exact live states when Hari is enabled", () => {
    const binding = {
        enabled: true,
        exeName: "shigatsu.exe",
        scriptPath: "PC_LiveMaker_Shigatsu_Youka.js",
    };

    for (const liveState of ["connected", "exe_not_open", "script_not_found", "runtime_missing", "connecting"]) {
        const res = resolveTopBarSource({
            tabId: 7,
            hari: binding,
            lastHookSource: { kind: "ws", id: "ws-a" },
            hariStatus: { ...EMPTY_HARI_STATUS, runtimeInstalled: true, tabId: 7, state: liveState },
            activeWebSockets: [wsA, wsB],
            wsStatuses: { "ws-a": true },
            wsIntents: { "ws-a": true },
            useClipboard: false,
        });
        assert.equal(res.kind, "hari");
        assert.equal(res.state, liveState);
        assert.equal(res.exeName, "shigatsu.exe");
    }
});

test("resolveTopBarSource keeps Hari in disabled state when this tab last hooked via Hari and turned it off", () => {
    const binding = {
        enabled: false,
        exeName: "game.exe",
        scriptPath: "PC_Cartagra_FHD.js",
    };
    const res = resolveTopBarSource({
        tabId: 3,
        hari: binding,
        lastHookSource: { kind: "hari" },
        hariStatus: { ...EMPTY_HARI_STATUS, runtimeInstalled: true, tabId: 3, state: "disabled" },
        activeWebSockets: [wsA],
        wsStatuses: { "ws-a": true },
        wsIntents: { "ws-a": true },
        useClipboard: true,
    });
    assert.equal(res.kind, "hari");
    assert.equal(res.state, "disabled");
    assert.equal(res.configured, true);
});

test("Hari labels and Esc tile hints reflect all states in RU and EN", () => {
    assert.equal(shortExeLabel("C:\\Games\\Cartagra.exe"), "Cartagra");
    assert.equal(formatHariTopBarLabel("connected", false, "Cartagra.exe"), "Cartagra");
    assert.equal(formatHariTopBarLabel("exe_not_open", false), "Не открыт exe");
    assert.equal(formatHariTopBarLabel("script_not_found", false), "Нет скрипта");
    assert.equal(formatHariTopBarLabel("disabled", false), "Выключена");
    assert.equal(formatHariTopBarLabel("exe_not_open", true), "Exe not open");
    assert.equal(formatHariTopBarLabel("script_not_found", true), "No script");
    assert.equal(formatHariTopBarLabel("disabled", true), "Off");

    assert.equal(formatHariTileHint(null, EMPTY_HARI_STATUS, 1, false), "Захват ВН");
    assert.equal(formatHariTileHint(null, EMPTY_HARI_STATUS, 1, true), "VN Hooker");
    assert.equal(
        resolveTabHariState(5, { enabled: true, exeName: "a.exe", scriptPath: "s.js" }, { ...EMPTY_HARI_STATUS, runtimeInstalled: true, tabId: 5, state: "connected" }),
        "connected",
    );
});
