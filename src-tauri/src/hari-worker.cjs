'use strict';

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const AGENT_DIR = process.env.HARI_AGENT_DIR || process.cwd();
const SCRIPTS_DIR = process.env.HARI_SCRIPTS_DIR || path.join(AGENT_DIR, 'data', 'scripts');
const STORAGE_FILE = process.env.HARI_STORAGE_FILE || '';

function emit(obj) {
    try {
        process.stdout.write(JSON.stringify(obj) + '\n');
    } catch {
        // stdout closed
    }
}

function log(level, message) {
    emit({ type: 'log', level, message: String(message ?? '') });
}

function loadFridaBinding() {
    const candidates = [
        path.join(AGENT_DIR, 'resources', 'app', 'build', 'Release', 'frida_binding.node'),
        path.join(AGENT_DIR, 'resources', 'app', 'build', 'frida_binding.node'),
        path.join(AGENT_DIR, 'build', 'Release', 'frida_binding.node'),
    ];
    for (const candidate of candidates) {
        if (fs.existsSync(candidate)) {
            return require(candidate);
        }
    }
    throw new Error('frida_binding.node not found in ' + AGENT_DIR);
}

let binding;
try {
    binding = loadFridaBinding();
} catch (err) {
    emit({ type: 'error', code: 'BINDING_LOAD_FAILED', message: err && err.message ? err.message : String(err) });
    process.exit(2);
}

// Persistent localStorage shim for Agent scripts
let persistedStore = Object.create(null);
if (STORAGE_FILE) {
    try {
        if (fs.existsSync(STORAGE_FILE)) {
            const parsed = JSON.parse(fs.readFileSync(STORAGE_FILE, 'utf8'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                persistedStore = Object.assign(Object.create(null), parsed);
            }
        }
    } catch {
        // ignore corrupt localStorage file
    }
}
function flushPersistedStore() {
    if (!STORAGE_FILE) return;
    try {
        fs.mkdirSync(path.dirname(STORAGE_FILE), { recursive: true });
        const tmp = STORAGE_FILE + '.tmp';
        fs.writeFileSync(tmp, JSON.stringify(persistedStore, null, 2), 'utf8');
        fs.renameSync(tmp, STORAGE_FILE);
    } catch {
        // ignore persistence errors
    }
}

const sessionStorages = Object.create(null);
function createMemStore(id) {
    const dict = new Map();
    return {
        id,
        dict,
        getItem(k) { return dict.has(k) ? dict.get(k) : null; },
        setItem(k, v) { dict.set(k, v); },
        removeItem(k) { dict.delete(k); },
        clear() { dict.clear(); },
        key(i) { return Array.from(dict.keys())[i] ?? null; },
        get length() { return dict.size; },
    };
}
function getSessionStorage(key, pid) {
    let store = sessionStorages[key];
    if (!store || store.id !== pid) {
        store = sessionStorages[key] = createMemStore(pid);
    }
    return store;
}

function initSharedFunctions(loaderDir, missionPath) {
    const shared = Object.create(null);
    shared.__dirname = () => loaderDir;
    shared.__mission = () => missionPath;
    shared.fs_readFileSync = function (filePath, encoding) {
        try {
            const resolved = path.resolve(loaderDir, filePath);
            if (!fs.existsSync(resolved)) return null;
            return fs.readFileSync(resolved, encoding);
        } catch {
            return null;
        }
    };
    shared.fs_writeFileSync = function (filePath, data, options) {
        try {
            const resolved = path.resolve(loaderDir, filePath);
            fs.writeFileSync(resolved, data, options);
            return true;
        } catch {
            return null;
        }
    };
    shared.path_dirname = function (p) {
        return path.dirname(p);
    };
    shared.fs_realpathSync = function (p, options) {
        try {
            return fs.realpathSync(p, options);
        } catch {
            return null;
        }
    };
    shared._statPath = function (p, base) {
        const resolved = path.resolve(base || loaderDir, p);
        const info = { path: resolved, isFile: false, isDir: false };
        try {
            const st = fs.statSync(resolved);
            info.isFile = st.isFile();
            info.isDir = st.isDirectory();
        } catch {
            info.errno = true;
        }
        return info;
    };
    shared.evalJs = function (code) {
        try {
            const res = eval(code);
            return res !== undefined ? res : false;
        } catch {
            return null;
        }
    };
    shared._ipc = Object.create(null);
    shared._ipcOn = Object.create(null);
    return shared;
}

function listScriptsInDir(dir) {
    const out = [];
    try {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isFile()) continue;
            if (!entry.name.endsWith('.js')) continue;
            if (entry.name.startsWith('lib')) continue;
            out.push({ name: entry.name, fullPath: path.join(dir, entry.name) });
        }
    } catch {
        // ignore
    }
    return out;
}

function readPatchedLibLoader(loaderPath) {
    let source = fs.readFileSync(loaderPath, 'utf8');
    // Ensure Setsuna rich-text furigana forwarding works even with unmodified upstream libLoader.js
    if (!source.includes('__setsunaRichText')) {
        source = source.replace(
            '_copy(e){send({cmd:"copy",text:e})}',
            '_copy(e){e&&"object"==typeof e&&e.__setsunaRichText?send({cmd:"copy",text:e.text,furigana:e.furigana}):send({cmd:"copy",text:e})}'
        );
    }
    return source + ` //@ sourceURL=file:///${loaderPath.replace(/\\/g, '/')}`;
}

const deviceManager = new binding.DeviceManager();
let activeSession = null;
let activeScript = null;
let activeTarget = null;
let attachSeq = 0;

async function getLocalDevice() {
    const devices = await deviceManager.enumerateDevices();
    const local = devices.find((d) => d.type === 'local') || devices[0];
    if (!local) throw new Error('No local Frida device available');
    return local;
}

async function detachCurrent(silent) {
    const sess = activeSession;
    const scr = activeScript;
    activeSession = null;
    activeScript = null;
    activeTarget = null;
    if (scr) {
        try {
            await scr.unload();
        } catch {
            // ignore
        }
    }
    if (sess) {
        try {
            await sess.detach();
        } catch {
            // ignore
        }
    }
    if (!silent) {
        emit({ type: 'detached', reason: 'application-requested' });
    }
}

async function handleAttach(msg) {
    const seq = ++attachSeq;
    const pid = Number(msg.pid);
    const exeName = String(msg.exeName || '');
    const scriptPath = path.resolve(String(msg.scriptPath || ''));
    const scriptsDir = msg.scriptsDir ? path.resolve(String(msg.scriptsDir)) : SCRIPTS_DIR;
    const runtime = msg.runtime === 'v8' ? 'v8' : 'qjs';
    const isEmu = Boolean(msg.isEmu);

    if (!Number.isInteger(pid) || pid <= 0) {
        emit({ type: 'error', code: 'INVALID_PID', message: 'Invalid process PID: ' + msg.pid });
        return;
    }
    if (!fs.existsSync(scriptPath)) {
        emit({ type: 'error', code: 'SCRIPT_NOT_FOUND', message: 'Script not found: ' + scriptPath });
        return;
    }
    const loaderPath = path.join(scriptsDir, 'libLoader.js');
    if (!fs.existsSync(loaderPath)) {
        emit({ type: 'error', code: 'LOADER_NOT_FOUND', message: 'libLoader.js not found in ' + scriptsDir });
        return;
    }

    await detachCurrent(true);
    if (seq !== attachSeq) return;

    log('info', `[Hari] Attaching to ${exeName || ('PID ' + pid)} (PID ${pid}) with ${path.basename(scriptPath)} [${runtime}]`);

    const device = await getLocalDevice();
    let session;
    try {
        session = await device.attach(pid, isEmu ? 'emulated' : 'native', null, null);
    } catch (err) {
        const message = err && err.message ? err.message : String(err);
        if (isEmu && message.startsWith('Emulated realm')) {
            log('warn', message);
            session = await device.attach(pid, null, null, null);
        } else {
            throw err;
        }
    }

    if (seq !== attachSeq) {
        try { await session.detach(); } catch {}
        return;
    }

    const loaderDir = path.dirname(loaderPath);
    const shared = initSharedFunctions(loaderDir, scriptPath);
    let currentTargetId = exeName || String(pid);
    let memStore = getSessionStorage(scriptPath, pid);

    const source = readPatchedLibLoader(loaderPath);
    const script = await session.createScript(source, 'agent', null, runtime, null);

    if (seq !== attachSeq) {
        try { await session.detach(); } catch {}
        return;
    }

    activeSession = session;
    activeScript = script;
    activeTarget = { pid, exeName, scriptPath, runtime };

    session.signals.connect('detached', (reason) => {
        if (activeSession !== session) return;
        activeSession = null;
        activeScript = null;
        activeTarget = null;
        const reasonStr = typeof reason === 'string' ? reason : String(reason ?? 'detached');
        log('info', `[Hari] Detached from ${exeName || pid} (${reasonStr})`);
        emit({ type: 'detached', reason: reasonStr, pid });
    });

    script.signals.connect('message', (message, data) => {
        if (!message) return;
        if (message.type === 'log') {
            const lvl = message.level === 'error' ? 'error' : message.level === 'warning' ? 'warn' : 'info';
            const text = String(message.payload ?? '').replace(/    at <anonymous> \(\/agent\.js\)\n/g, '');
            log(lvl, text);
            return;
        }
        if (message.type === 'error') {
            const errText = message.stack
                ? String(message.stack).replace(/    at <anonymous> \(\/agent\.js\)\n/g, '')
                : JSON.stringify(message);
            log('error', errText);
            return;
        }
        const payload = message.payload;
        if (!payload || typeof payload !== 'object') {
            if (Array.isArray(payload) && payload[0] === 'frida:rpc') return;
            log('warn', JSON.stringify(message));
            return;
        }

        const key = payload.key;
        switch (payload.cmd) {
            case 'copy': {
                const rawText = payload.text;
                if (rawText !== undefined && rawText !== null && String(rawText).length > 0) {
                    emit({
                        type: 'text',
                        text: String(rawText),
                        ...(payload.furigana !== undefined ? { furigana: payload.furigana } : {}),
                        target: currentTargetId,
                    });
                }
                break;
            }
            case 'eval': {
                const fn = shared[payload.func];
                let res = null;
                if (typeof fn === 'function') {
                    try {
                        res = fn.apply(null, Array.isArray(payload.args) ? payload.args : []);
                    } catch (e) {
                        log('error', 'eval ' + payload.func + ': ' + (e && e.message ? e.message : String(e)));
                        res = null;
                    }
                }
                if (Buffer.isBuffer(res)) {
                    script.post({ type: key }, res);
                } else {
                    script.post({ type: key, result: res }, null);
                }
                break;
            }
            case 'writeBytes': {
                const ok = shared.fs_writeFileSync(payload.path, data);
                script.post({ type: key, result: ok }, null);
                break;
            }
            case 'rpc_send': {
                const fn = shared._ipcOn[payload.func];
                if (typeof fn === 'function') {
                    const args = Array.isArray(payload.args) ? [...payload.args] : [];
                    if (data !== null && data !== undefined) args.push(data);
                    try { fn.apply(null, args); } catch (e) { log('error', String(e)); }
                }
                break;
            }
            case 'rpc_invoke': {
                const fn = shared._ipc[payload.func];
                if (typeof fn === 'function') {
                    const args = Array.isArray(payload.args) ? [...payload.args] : [];
                    if (data !== null && data !== undefined) args.push(data);
                    Promise.resolve()
                        .then(() => fn.apply(null, args))
                        .then((val) => {
                            if (Buffer.isBuffer(val)) script.post({ type: key }, val);
                            else script.post({ type: key, result: val }, null);
                        })
                        .catch((e) => {
                            script.post({ type: key, result: e && e.message ? e.message : String(e) }, null);
                        });
                } else {
                    script.post({ type: key, result: null }, null);
                }
                break;
            }
            case 'detach': {
                void detachCurrent(false);
                break;
            }
            case 're_attach': {
                if (payload.script) {
                    const nextScript = path.resolve(scriptsDir, String(payload.script));
                    void handleAttach({ ...msg, scriptPath: nextScript }).catch((e) => {
                        emit({ type: 'error', code: 'ATTACH_FAILED', message: e && e.message ? e.message : String(e) });
                    });
                }
                break;
            }
            case 'getScripts': {
                script.post({ type: key, result: listScriptsInDir(scriptsDir) }, null);
                break;
            }
            case 'setTargetID': {
                currentTargetId = String(payload.id || exeName || pid);
                memStore = getSessionStorage(currentTargetId, pid);
                break;
            }
            case 'loadHtml': {
                log('info', `[Hari] Script requested HTML panel (${payload.fileName || 'inline'})`);
                break;
            }
            case 'prompt': {
                script.post({ type: key, result: payload.default ?? null }, null);
                break;
            }
            case 'localStorage_setItem': {
                const [k, v] = payload.args || [];
                persistedStore[String(k)] = String(v);
                flushPersistedStore();
                break;
            }
            case 'localStorage_getItem': {
                const [k] = payload.args || [];
                const val = Object.prototype.hasOwnProperty.call(persistedStore, String(k))
                    ? persistedStore[String(k)]
                    : null;
                script.post({ type: key, result: val }, null);
                break;
            }
            case 'localStorage_removeItem': {
                const [k] = payload.args || [];
                delete persistedStore[String(k)];
                flushPersistedStore();
                break;
            }
            case 'localStorage_clear': {
                persistedStore = Object.create(null);
                flushPersistedStore();
                break;
            }
            case 'localStorage_key': {
                const [idx] = payload.args || [];
                const keys = Object.keys(persistedStore);
                script.post({ type: key, result: keys[idx] ?? null }, null);
                break;
            }
            case 'localStorage_length': {
                script.post({ type: key, result: Object.keys(persistedStore).length }, null);
                break;
            }
            case 'localStorage_keys': {
                script.post({ type: key, result: Object.keys(persistedStore) }, null);
                break;
            }
            case 'sessionStorage_setItem': {
                const [k, v] = payload.args || [];
                memStore.setItem(k, v);
                break;
            }
            case 'sessionStorage_getItem': {
                const [k] = payload.args || [];
                script.post({ type: key, result: memStore.getItem(k) }, null);
                break;
            }
            case 'sessionStorage_removeItem': {
                const [k] = payload.args || [];
                memStore.removeItem(k);
                break;
            }
            case 'sessionStorage_clear': {
                memStore.clear();
                break;
            }
            case 'sessionStorage_key': {
                const [idx] = payload.args || [];
                script.post({ type: key, result: memStore.key(idx) }, null);
                break;
            }
            case 'sessionStorage_length': {
                script.post({ type: key, result: memStore.length }, null);
                break;
            }
            case 'sessionStorage_keys': {
                script.post({ type: key, result: Array.from(memStore.dict.keys()) }, null);
                break;
            }
            default: {
                if (key !== undefined) {
                    script.post({ type: key }, null);
                }
                break;
            }
        }
    });

    await script.load();
    if (seq !== attachSeq) return;
    emit({ type: 'attached', pid, exeName, scriptPath });
}

let queue = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg;
    try {
        msg = JSON.parse(trimmed);
    } catch {
        return;
    }
    queue = queue.then(async () => {
        try {
            if (msg.cmd === 'ping') {
                emit({ type: 'pong', attached: Boolean(activeSession), target: activeTarget });
            } else if (msg.cmd === 'attach') {
                await handleAttach(msg);
            } else if (msg.cmd === 'detach') {
                await detachCurrent(false);
            } else if (msg.cmd === 'quit') {
                await detachCurrent(true);
                process.exit(0);
            }
        } catch (err) {
            emit({
                type: 'error',
                code: 'COMMAND_FAILED',
                message: err && err.message ? err.message : String(err),
            });
        }
    });
});

rl.on('close', () => {
    void detachCurrent(true).finally(() => process.exit(0));
});

process.on('uncaughtException', (err) => {
    log('error', 'Uncaught: ' + (err && err.stack ? err.stack : String(err)));
});

process.on('unhandledRejection', (err) => {
    log('error', 'Unhandled rejection: ' + (err && err.stack ? err.stack : String(err)));
});

emit({ type: 'ready', nodeVersion: process.version, agentDir: AGENT_DIR, scriptsDir: SCRIPTS_DIR });
