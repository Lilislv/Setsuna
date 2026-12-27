import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';

const bundle = await build({
    stdin: {
        contents: `
            export * from './src/features/tab-sync/tabSyncModel';
            export * from './src/features/tab-sync/tabSyncCodec';
        `,
        resolveDir: process.cwd(),
        loader: 'ts',
    },
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
});

const {
    applyCloudTabToLocal,
    buildTabSyncFingerprint,
    createLedgerEntryFromManifest,
    decodeSyncJsonPayload,
    emptyTabSyncManifest,
    encodeSyncJsonPayload,
    extractSyncCaptureName,
    extractSyncHariHint,
    getTabSyncBadgeState,
    hashTabLines,
    isGzipBytes,
    mergeCaptureSourceWithRemoteName,
    mergeEqualContentMetadata,
    mergeHariWithRemoteHint,
    normalizeTabSyncManifest,
    planTabSync,
    tabToManifestEntry,
    tabToSyncPayload,
} = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);

function makeTab(overrides = {}) {
    return {
        id: 1,
        uid: 'uid-1',
        name: 'Root Double',
        lines: ['一行目', '二行目'],
        stats: { chars: 6, words: 2, sentences: 2, time: 60 },
        status: 'reading',
        archived: false,
        mode: 'text',
        boardNotes: [],
        ...overrides,
    };
}

test('hashTabLines is deterministic and distinguishes line boundaries', () => {
    const a = hashTabLines(['ab', 'c']);
    const b = hashTabLines(['a', 'bc']);
    assert.notEqual(a, b);
    assert.equal(hashTabLines(['一行目', '二行目']), hashTabLines(['一行目', '二行目']));
});

test('first-sync name match with different lines triggers a conflict instead of overwriting', () => {
    const laptopTab = makeTab({ id: 3, uid: 'laptop-uid', name: 'Root Double', lines: ['a', 'b', 'c'] });
    const remoteEntry = tabToManifestEntry(laptopTab, {
        uid: 'laptop-uid',
        rev: 1,
        updatedAt: 1000,
        deviceName: 'Ноут',
        deviceId: 'dev-laptop',
        driveFileId: 'drive-1',
    });
    const manifest = { schemaVersion: 1, updatedAt: 1000, tabs: { 'laptop-uid': remoteEntry } };

    // PC already has an older tab with the same name and no shared UID or ledger entry
    const pcTab = makeTab({ id: 7, uid: 'pc-old-uid', name: '  root   double ', lines: ['a'] });
    const plan = planTabSync({
        localTabs: [pcTab],
        remoteManifest: manifest,
        ledger: {},
        locallyDeletedUids: new Set(),
        deviceName: 'ПК',
        deviceId: 'dev-pc',
        now: 2000,
    });

    assert.equal(plan.conflicts.length, 1);
    assert.equal(plan.conflicts[0].reason, 'first_sync_match');
    assert.equal(plan.conflicts[0].uid, 'laptop-uid');
    assert.equal(plan.conflicts[0].localTabId, 7);
    assert.equal(plan.conflicts[0].local.lineCount, 1);
    assert.equal(plan.conflicts[0].remote.lineCount, 3);
    assert.equal(plan.pulls.length, 0);
    assert.equal(plan.pushes.length, 0);
});

test('first-sync name match with identical lines auto-links without conflict', () => {
    const laptopTab = makeTab({ uid: 'laptop-uid', lines: ['same1', 'same2'] });
    const remoteEntry = tabToManifestEntry(laptopTab, {
        uid: 'laptop-uid',
        rev: 1,
        updatedAt: 1000,
        deviceName: 'Ноут',
        deviceId: 'dev-laptop',
        driveFileId: 'drive-1',
    });
    const pcTab = makeTab({ id: 5, uid: undefined, lines: ['same1', 'same2'] });

    const plan = planTabSync({
        localTabs: [pcTab],
        remoteManifest: { schemaVersion: 1, updatedAt: 1000, tabs: { 'laptop-uid': remoteEntry } },
        ledger: {},
        locallyDeletedUids: new Set(),
        deviceName: 'ПК',
        deviceId: 'dev-pc',
        now: 2000,
    });

    assert.equal(plan.conflicts.length, 0);
    assert.equal(plan.linkOnly.length, 1);
    assert.equal(plan.linkOnly[0].uid, 'laptop-uid');
});

test('normal workflow: laptop reads ahead -> PC auto-pulls cleanly without conflict', () => {
    const baseTab = makeTab({ uid: 'u1', lines: ['line1', 'line2'] });
    const baseEntry = tabToManifestEntry(baseTab, {
        uid: 'u1',
        rev: 1,
        updatedAt: 1000,
        deviceName: 'Ноут',
        deviceId: 'dev-laptop',
        driveFileId: 'f1',
    });
    const pcLedger = { u1: createLedgerEntryFromManifest(baseEntry, 1000) };

    const laptopAhead = makeTab({ uid: 'u1', lines: ['line1', 'line2', 'line3', 'line4'] });
    const remoteEntry = tabToManifestEntry(laptopAhead, {
        uid: 'u1',
        rev: 2,
        updatedAt: 2000,
        deviceName: 'Ноут',
        deviceId: 'dev-laptop',
        driveFileId: 'f1',
    });

    const plan = planTabSync({
        localTabs: [baseTab],
        remoteManifest: { schemaVersion: 1, updatedAt: 2000, tabs: { u1: remoteEntry } },
        ledger: pcLedger,
        locallyDeletedUids: new Set(),
        deviceName: 'ПК',
        deviceId: 'dev-pc',
        now: 3000,
    });

    assert.equal(plan.conflicts.length, 0);
    assert.equal(plan.pushes.length, 0);
    assert.equal(plan.pulls.length, 1);
    assert.equal(plan.pulls[0].localTabId, 1);
    assert.equal(plan.pulls[0].remote.rev, 2);
});

test('two-sided offline divergence raises both_modified conflict', () => {
    const baseTab = makeTab({ uid: 'u1', lines: ['line1'] });
    const baseEntry = tabToManifestEntry(baseTab, {
        uid: 'u1',
        rev: 1,
        updatedAt: 1000,
        deviceName: 'ПК',
        deviceId: 'dev-pc',
        driveFileId: 'f1',
    });
    const ledger = { u1: createLedgerEntryFromManifest(baseEntry, 1000) };

    const remoteEntry = tabToManifestEntry(makeTab({ uid: 'u1', lines: ['line1', 'laptop-line'] }), {
        uid: 'u1',
        rev: 2,
        updatedAt: 2000,
        deviceName: 'Ноут',
        deviceId: 'dev-laptop',
        driveFileId: 'f1',
    });
    const localTab = makeTab({ uid: 'u1', lines: ['line1', 'pc-line'] });

    const plan = planTabSync({
        localTabs: [localTab],
        remoteManifest: { schemaVersion: 1, updatedAt: 2000, tabs: { u1: remoteEntry } },
        ledger,
        locallyDeletedUids: new Set(),
        deviceName: 'ПК',
        deviceId: 'dev-pc',
        now: 3000,
    });

    assert.equal(plan.conflicts.length, 1);
    assert.equal(plan.conflicts[0].reason, 'both_modified');
});

test('remote deletion archives local tab instead of silently deleting it', () => {
    const tab = makeTab({ uid: 'u1', lines: ['line1', 'line2'] });
    const baseEntry = tabToManifestEntry(tab, {
        uid: 'u1',
        rev: 1,
        updatedAt: 1000,
        deviceName: 'ПК',
        deviceId: 'dev-pc',
        driveFileId: 'f1',
    });
    const ledger = { u1: createLedgerEntryFromManifest(baseEntry, 1000) };

    const deletedRemote = { ...baseEntry, rev: 2, deletedAt: 5000, deletedBy: 'Ноут' };
    const plan = planTabSync({
        localTabs: [tab],
        remoteManifest: { schemaVersion: 1, updatedAt: 5000, tabs: { u1: deletedRemote } },
        ledger,
        locallyDeletedUids: new Set(),
        deviceName: 'ПК',
        deviceId: 'dev-pc',
        now: 6000,
    });

    assert.equal(plan.archiveFromRemoteDelete.length, 1);
    assert.equal(plan.archiveFromRemoteDelete[0].uid, 'u1');
    assert.equal(plan.pulls.length, 0);
    assert.equal(plan.pushes.length, 0);
});

test('empty-wipe guard blocks auto-pushing 0 lines over a non-empty cloud tab', () => {
    const fullLines = Array.from({ length: 60 }, (_, i) => `line-${i}`);
    const fullTab = makeTab({ uid: 'u1', lines: fullLines });
    const baseEntry = tabToManifestEntry(fullTab, {
        uid: 'u1',
        rev: 3,
        updatedAt: 1000,
        deviceName: 'ПК',
        deviceId: 'dev-pc',
        driveFileId: 'f1',
    });
    const ledger = { u1: createLedgerEntryFromManifest(baseEntry, 1000) };

    const wipedLocal = makeTab({ uid: 'u1', lines: [] });
    const plan = planTabSync({
        localTabs: [wipedLocal],
        remoteManifest: { schemaVersion: 1, updatedAt: 1000, tabs: { u1: baseEntry } },
        ledger,
        locallyDeletedUids: new Set(),
        deviceName: 'ПК',
        deviceId: 'dev-pc',
        now: 2000,
    });

    assert.equal(plan.conflicts.length, 1);
    assert.equal(plan.conflicts[0].reason, 'local_emptied');
    assert.equal(plan.pushes.length, 0);
});

test('unhydrated historyTail, epub, player, and viewer tabs are never synced', () => {
    const plan = planTabSync({
        localTabs: [
            makeTab({ id: 1, uid: 'tail', historyTail: true, lines: ['partial'] }),
            makeTab({ id: 2, uid: 'epub', mode: 'epub', lines: [] }),
            makeTab({ id: 3, uid: 'player', mode: 'player', lines: [] }),
            makeTab({ id: 4, uid: 'viewer', shared: { role: 'viewer', code: 'abc' }, lines: ['x'] }),
        ],
        remoteManifest: emptyTabSyncManifest(),
        ledger: {},
        locallyDeletedUids: new Set(),
        deviceName: 'ПК',
        deviceId: 'dev-pc',
    });
    assert.equal(plan.pushes.length, 0);
    assert.equal(plan.conflicts.length, 0);
});

test('Hari exeName and relative scriptPath sync while local exePath and captureSource stay machine-local', () => {
    const hint = extractSyncHariHint({
        enabled: true,
        exeName: 'rwxe.exe',
        exePath: 'C:\\LaptopGames\\RootDouble\\rwxe.exe',
        scriptPath: 'PC_RootDouble.js',
        scriptName: 'Root Double',
        runtime: 'qjs',
    });
    assert.deepEqual(hint, {
        exeName: 'rwxe.exe',
        scriptPath: 'PC_RootDouble.js',
        scriptName: 'Root Double',
        runtime: 'qjs',
    });

    // Machine-specific absolute custom scriptPath is stripped
    const absHint = extractSyncHariHint({
        enabled: true,
        exeName: 'game.exe',
        scriptPath: 'D:\\custom\\my_hook.js',
        scriptName: 'My Hook',
    });
    assert.equal(absHint?.scriptPath, undefined);
    assert.equal(absHint?.scriptName, 'My Hook');
    assert.equal(absHint?.exeName, 'game.exe');

    // Applying onto an existing PC tab preserves PC's exePath and enabled state
    const mergedHari = mergeHariWithRemoteHint(
        { enabled: true, exeName: 'rwxe.exe', exePath: 'D:\\PCGames\\rwxe.exe', scriptPath: 'old.js' },
        hint,
    );
    assert.equal(mergedHari?.exePath, 'D:\\PCGames\\rwxe.exe');
    assert.equal(mergedHari?.enabled, true);
    assert.equal(mergedHari?.scriptPath, 'PC_RootDouble.js');

    // CaptureSource: preserves existing local captureSource, seeds process name when absent
    assert.equal(extractSyncCaptureName({ name: 'rwxe.exe', path: 'C:\\x\\rwxe.exe', pid: 444, active: true, sourceType: 'local' }), 'rwxe.exe');
    assert.equal(extractSyncCaptureName({ name: 'remote', active: true, sourceType: 'remote', remoteUrl: 'http://x' }), null);
    const preserved = mergeCaptureSourceWithRemoteName({ name: 'local.exe', pid: 99, path: 'D:\\local.exe', active: true }, 'rwxe.exe');
    assert.equal(preserved?.name, 'local.exe');
    const seeded = mergeCaptureSourceWithRemoteName(null, 'rwxe.exe');
    assert.deepEqual(seeded, { name: 'rwxe.exe', active: true, sourceType: 'local' });
});

test('board notes merge without loss when both devices edit metadata on identical lines', () => {
    const noteA = { id: 'n1', title: '〜わけだ', body: 'PC note', kind: 'grammar', authorName: 'PC', authorColor: '#4fa6ff', createdAt: 100, updatedAt: 100 };
    const noteB = { id: 'n2', title: '〜つつある', body: 'Laptop note', kind: 'grammar', authorName: 'Laptop', authorColor: '#4CAF50', createdAt: 200, updatedAt: 200 };
    const localTab = makeTab({ uid: 'u1', boardNotes: [noteA], stats: { chars: 100, words: 10, sentences: 5, time: 300 } });
    const remoteEntry = tabToManifestEntry(
        makeTab({ uid: 'u1', boardNotes: [noteB], stats: { chars: 120, words: 12, sentences: 6, time: 200 } }),
        { uid: 'u1', rev: 2, updatedAt: 200, deviceName: 'Ноут', deviceId: 'dev-laptop', driveFileId: 'f1' },
    );

    const merged = mergeEqualContentMetadata(localTab, remoteEntry);
    assert.equal(merged.boardNotes.length, 2);
    assert.equal(merged.stats.chars, 120);
    assert.equal(merged.stats.time, 300);

    // applyCloudTabToLocal also preserves local id and captureSource
    const payload = tabToSyncPayload(makeTab({ uid: 'u1', lines: ['new1', 'new2'] }), 'u1', 3);
    const updated = applyCloudTabToLocal(
        makeTab({ id: 42, uid: 'old', captureSource: { name: 'pc.exe', pid: 10, active: true }, boardNotes: [noteA] }),
        remoteEntry,
        payload,
        { allocateTabId: () => 99, mergeBoard: true },
    );
    assert.equal(updated.id, 42);
    assert.equal(updated.uid, 'u1');
    assert.equal(updated.captureSource?.pid, 10);
    assert.equal(updated.boardNotes?.length, 2);
    assert.deepEqual(updated.lines, ['new1', 'new2']);
});

test('gzip codec roundtrips Japanese tab payloads and handles plain JSON fallback', async () => {
    const sample = { version: 1, uid: 'u1', rev: 5, contentHash: 'v1:2:10:deadbeef', lines: ['死月妖花〜四月八日〜', '「おはよう」'] };
    const encoded = await encodeSyncJsonPayload(sample);
    assert.equal(encoded.compressed, true);
    assert.equal(isGzipBytes(encoded.bytes), true);
    const decoded = await decodeSyncJsonPayload(encoded.bytes);
    assert.deepEqual(decoded, sample);

    const plainBytes = new TextEncoder().encode(JSON.stringify(sample));
    assert.equal(isGzipBytes(plainBytes), false);
    assert.deepEqual(await decodeSyncJsonPayload(plainBytes), sample);
});

test('manifest normalization and fingerprint are resilient', () => {
    const normalized = normalizeTabSyncManifest({
        schemaVersion: 1,
        updatedAt: 555,
        tabs: { u1: { name: 'Test', lineCount: 10, rev: 2, status: 'invalid-status' } },
    });
    assert.equal(normalized.tabs.u1.status, 'reading');
    assert.equal(normalized.tabs.u1.uid, 'u1');

    const fp1 = buildTabSyncFingerprint([makeTab({ id: 1, uid: 'u1', lines: ['a'] })]);
    const fp2 = buildTabSyncFingerprint([makeTab({ id: 1, uid: 'u1', lines: ['a', 'b'] })]);
    assert.notEqual(fp1, fp2);
});

test('getTabSyncBadgeState resolves synced, pending, syncing, conflict, error, and null cleanly', () => {
    const tab = makeTab({ id: 10, uid: 'u10', lines: ['one', 'two'] });
    const entry = tabToManifestEntry(tab, {
        uid: 'u10',
        rev: 4,
        updatedAt: 5000,
        deviceName: 'Ноут',
        deviceId: 'dev-1',
        driveFileId: 'f1',
    });
    const ledger = { u10: createLedgerEntryFromManifest(entry, 5000) };

    assert.equal(getTabSyncBadgeState({ enabled: false, tab, globalStatus: 'synced', ledger, conflicts: [] }), null);
    assert.equal(getTabSyncBadgeState({ enabled: true, tab: makeTab({ id: 2, mode: 'epub', lines: [] }), globalStatus: 'synced', ledger, conflicts: [] }), null);
    assert.equal(getTabSyncBadgeState({ enabled: true, tab: makeTab({ id: 3, lines: [], stats: { chars: 0, words: 0, sentences: 0, time: 0 } }), globalStatus: 'synced', ledger, conflicts: [] }), null);

    const synced = getTabSyncBadgeState({ enabled: true, tab, globalStatus: 'synced', ledger, conflicts: [] });
    assert.equal(synced?.state, 'synced');
    assert.equal(synced?.rev, 4);

    const editedTab = makeTab({ id: 10, uid: 'u10', lines: ['one', 'two', 'three'] });
    assert.equal(getTabSyncBadgeState({ enabled: true, tab: editedTab, globalStatus: 'synced', ledger, conflicts: [] })?.state, 'pending');
    assert.equal(getTabSyncBadgeState({ enabled: true, tab: editedTab, globalStatus: 'error', ledger, conflicts: [] })?.state, 'error');
    assert.equal(getTabSyncBadgeState({ enabled: true, tab, globalStatus: 'synced', ledger, conflicts: [], syncingTabIds: new Set([10]) })?.state, 'syncing');
    assert.equal(getTabSyncBadgeState({ enabled: true, tab, globalStatus: 'disconnected', ledger, conflicts: [] })?.state, 'disconnected');

    const conflictBadge = getTabSyncBadgeState({
        enabled: true,
        tab,
        globalStatus: 'conflict',
        ledger,
        conflicts: [{ uid: 'u10', localTabId: 10 }],
    });
    assert.equal(conflictBadge?.state, 'conflict');
});
