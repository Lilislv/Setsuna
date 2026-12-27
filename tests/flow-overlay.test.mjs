import { test } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';

const bundle = await build({ entryPoints: ['src/features/flow-overlay/overlayModel.ts'], bundle: true, write: false, format: 'esm', platform: 'node', plugins: [{ name: 'native', setup(builder) {
    builder.onResolve({ filter: /^(@tauri-apps\/|react$)/ }, args => ({ path: args.path, namespace: 'native' }));
    builder.onLoad({ filter: /.*/, namespace: 'native' }, () => ({ contents: 'export const invoke = (...args) => globalThis.overlayInvoke(...args); export const useState = null, useEffect = null;' }));
} }] });
const store = new Map();
globalThis.localStorage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, String(value)), removeItem: key => store.delete(key) };
const {
    charAt,
    ocrHitAt,
    rangeBoxes,
    rowBoxes,
    readOverlayMode,
    saveOverlayMode,
    startFlowOverlay,
    lookupSpan,
    normalizeOverlayHotkey,
    tryNormalizeOverlayHotkey,
    hotkeyFromKeyboardEvent,
    resolveEffectiveOverlayHotkey,
    updateWindowOverlayHotkey,
    updateOverlayOcrMode,
    updateGameOcrRegion,
    resolveEffectiveOcrRegion,
    sanitizeOcrRegion,
    resolveOverlayTabKey,
    readPersistedHudState,
    savePersistedHudState,
    readPersistedOverlayAi,
    savePersistedOverlayAi,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

// 「雪が / 降る」: the space (index 3) has no box.
const chars = [[0, 100, 500, 30, 30], [1, 130, 500, 30, 30], [2, 160, 500, 30, 30], [4, 100, 546, 30, 30], [5, 130, 546, 30, 30]];

test('a point is matched to its character and nothing else', () => {
    assert.equal(charAt(chars, 131, 515), 1);
    assert.equal(charAt(chars, 131, 497), 1);
    assert.equal(charAt(chars, 131, 550), 5);
    assert.equal(charAt(chars, 131, 540), null);
    assert.equal(charAt(chars, 400, 515), null);
});

test('a word broken over two rows gets a box on each', () => {
    assert.deepEqual(rangeBoxes(chars, 1, 4), [{ x: 130, y: 500, width: 60, height: 30 }, { x: 100, y: 546, width: 30, height: 30 }]);
    assert.deepEqual(rangeBoxes(chars, 9, 2), []);
});

test('rowBoxes merges characters into one bounding box per line', () => {
    assert.deepEqual(rowBoxes(chars), [
        { x: 100, y: 500, width: 90, height: 30 },
        { x: 100, y: 546, width: 60, height: 30 },
    ]);
});

test('the lookup spares the whole text, but stays at the word on a full page', () => {
    const word = rangeBoxes(chars, 1, 2);
    assert.deepEqual(lookupSpan(chars, word, 720), { top: 500, bottom: 576 });
    assert.deepEqual(lookupSpan(chars, word, 200), { top: 500, bottom: 530 });
    assert.deepEqual(lookupSpan(chars, [], 200), { top: 500, bottom: 576 });
});

test('custom keybinds normalize layout-independently and reject unsafe bare keys', () => {
    assert.equal(tryNormalizeOverlayHotkey('ctrl+shift+o'), 'Ctrl+Shift+O');
    assert.equal(tryNormalizeOverlayHotkey('alt+`'), 'Alt+~');
    assert.equal(tryNormalizeOverlayHotkey('f10'), 'F10');
    assert.equal(tryNormalizeOverlayHotkey('a'), null);
    assert.equal(tryNormalizeOverlayHotkey('Tab'), null);
    assert.equal(normalizeOverlayHotkey('bad-key'), 'Shift+Tab');
    assert.equal(hotkeyFromKeyboardEvent({ key: 'я', code: 'KeyZ', ctrlKey: false, altKey: true, shiftKey: false }), 'Alt+Z');
    assert.equal(hotkeyFromKeyboardEvent({ key: 'Tab', code: 'Tab', ctrlKey: false, altKey: false, shiftKey: true }), 'Shift+Tab');
    assert.equal(hotkeyFromKeyboardEvent({ key: 'Control', code: 'ControlLeft', ctrlKey: true, altKey: false, shiftKey: false }), null);
});

test('mode persistence supports per-window overrides, opacity clamping, and broken storage means off', () => {
    store.clear();
    globalThis.overlayInvoke = async () => {};
    assert.deepEqual(readOverlayMode(), {
        on: false,
        hover: false,
        hotkey: 'Shift+Tab',
        windowHotkeys: {},
        showZones: false,
        backdropOpacity: 34,
        panelOpacity: 86,
        ocrEnabled: false,
        ocrEngine: 'auto',
        ocrMode: 'always',
        ocrScope: 'full',
        ocrRegion: null,
        ocrRegionsByGame: {},
        ocrHotkey: 'Alt+Q',
        ocrShowZones: true,
    });
    saveOverlayMode({ on: true, hotkey: 'Shift+Tab', showZones: true, backdropOpacity: 120, panelOpacity: 10 });
    assert.equal(readOverlayMode().backdropOpacity, 85);
    assert.equal(readOverlayMode().panelOpacity, 35);
    updateWindowOverlayHotkey('Impacto.exe', 'F8');
    const mode = readOverlayMode();
    assert.deepEqual(resolveEffectiveOverlayHotkey(mode, 'impacto.exe'), { hotkey: 'F8', isOverride: true });
    assert.deepEqual(resolveEffectiveOverlayHotkey(mode, 'other.exe'), { hotkey: 'Shift+Tab', isOverride: false });
    updateWindowOverlayHotkey('impacto.exe', null);
    assert.deepEqual(resolveEffectiveOverlayHotkey(readOverlayMode(), 'impacto.exe'), { hotkey: 'Shift+Tab', isOverride: false });
    store.set('setsuna-flow-overlay', '{');
    assert.equal(readOverlayMode().on, false);
    assert.equal(readOverlayMode().hotkey, 'Shift+Tab');
});

test('the overlay passes global and per-window hotkeys to Rust', async () => {
    const calls = [];
    globalThis.overlayInvoke = async (...args) => { calls.push(args); };
    store.clear();
    saveOverlayMode({ on: true, hotkey: 'Shift+Tab', windowHotkeys: { 'impacto.exe': 'F8' } });
    store.set('setsuna-flow-capture-source', JSON.stringify({ name: 'game.exe', path: '', pid: 7, sourceType: 'local' }));
    await startFlowOverlay();
    store.set('setsuna-flow-capture-source', JSON.stringify({ name: 'game.exe', path: '', pid: 7, sourceType: 'remote' }));
    await startFlowOverlay();
    assert.deepEqual(calls.map(call => call[1]), [
        {
            source: { name: 'game.exe', pid: 7 },
            hotkey: 'Shift+Tab',
            windowHotkeys: { 'impacto.exe': 'F8' },
            ocr: { enabled: false, engine: 'auto', mode: 'always', scope: 'full', region: null, regionsByGame: {}, hotkey: 'Alt+Q' },
        },
        {
            source: null,
            hotkey: 'Shift+Tab',
            windowHotkeys: { 'impacto.exe': 'F8' },
            ocr: { enabled: false, engine: 'auto', mode: 'always', scope: 'full', region: null, regionsByGame: {}, hotkey: 'Alt+Q' },
        },
    ]);
});

test('extra OCR mode persists regions per game, syncs to Rust, and hit-tests OCR lines', () => {
    const calls = [];
    globalThis.overlayInvoke = async (...args) => { calls.push(args); };
    store.clear();
    assert.equal(sanitizeOcrRegion([0.1, 0.2, 0.005, 0.5]), null);
    assert.deepEqual(sanitizeOcrRegion([-0.2, 0.5, 0.4, 0.8]), [0, 0.5, 0.4, 0.5]);

    updateOverlayOcrMode({ ocrEnabled: true, ocrMode: 'hold', ocrHotkey: 'f4', ocrShowZones: false });
    let mode = readOverlayMode();
    assert.equal(mode.ocrEnabled, true);
    assert.equal(mode.ocrMode, 'hold');
    assert.equal(mode.ocrHotkey, 'F4');
    assert.equal(mode.ocrShowZones, false);
    assert.equal(calls.at(-1)[0], 'flow_overlay_set_ocr');

    updateGameOcrRegion('RWXE.exe', [0.05, 0.45, 0.35, 0.4]);
    mode = readOverlayMode();
    assert.equal(mode.ocrScope, 'region');
    assert.deepEqual(resolveEffectiveOcrRegion(mode, 'rwxe.exe'), {
        region: [0.05, 0.45, 0.35, 0.4],
        isGameSpecific: true,
    });

    const lines = [
        { text: '笠鷺 渡瀬', chars: [[0, 100, 400, 30, 30], [1, 130, 400, 30, 30]] },
        { text: 'ROUTE', chars: [[0, 100, 120, 20, 24], [1, 120, 120, 20, 24]] },
    ];
    const hit = ocrHitAt(lines, 135, 412);
    assert.equal(hit?.lineIndex, 0);
    assert.equal(hit?.charIndex, 1);
    assert.equal(hit?.line.text, '笠鷺 渡瀬');
    assert.equal(ocrHitAt(lines, 900, 900), null);

    // Persisted HUD state & overlay AI messages stay per tab across closes and full restarts.
    const tabAKey = resolveOverlayTabKey('tab-uid-a', 42);
    const tabBKey = resolveOverlayTabKey('tab-uid-b', 7);
    assert.deepEqual(readPersistedHudState(tabAKey, 42), {
        panel: null,
        inspectBinding: false,
        tabFontSize: undefined,
        boardFilter: 'all',
    });
    savePersistedHudState(tabAKey, { panel: 'tab', tabFontSize: 26, boardFilter: 'grammar' }, 42);
    savePersistedHudState(tabBKey, { panel: 'ocr', inspectBinding: true }, 7);
    assert.deepEqual(readPersistedHudState(tabAKey, 42), {
        panel: 'tab',
        inspectBinding: false,
        tabFontSize: 26,
        boardFilter: 'grammar',
    });
    assert.deepEqual(readPersistedHudState(tabBKey, 7), {
        panel: 'ocr',
        inspectBinding: true,
        tabFontSize: undefined,
        boardFilter: 'all',
    });
    savePersistedOverlayAi(tabAKey, [
        { id: '1', role: 'user', content: 'explain' },
        { id: '2', role: 'assistant', content: 'answer' },
    ]);
    assert.equal(readPersistedOverlayAi(tabAKey, 42).length, 2);
    assert.equal(readPersistedOverlayAi(tabBKey, 7).length, 0);
});
