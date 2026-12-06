export interface HariBinding {
    enabled: boolean;
    /** Target executable filename (e.g. "game.exe") */
    exeName: string;
    /** Optional full path to the executable on disk */
    exePath?: string;
    /** Relative path inside Agent scripts/ (e.g. "PC_Cartagra_FHD.js") or absolute path to custom .js */
    scriptPath: string;
    /** Optional clean display name */
    scriptName?: string;
    /** Frida JS runtime: QuickJS (default) or V8 */
    runtime?: 'qjs' | 'v8';
}

export type TabHookSource =
    | { kind: 'hari' }
    | { kind: 'ws'; id: string }
    | { kind: 'clipboard' };

export type HariStateKind =
    | 'disabled'
    | 'runtime_missing'
    | 'script_not_found'
    | 'exe_not_open'
    | 'connecting'
    | 'connected'
    | 'error';

export interface HariLogEntry {
    level: 'info' | 'warn' | 'error' | string;
    message: string;
    at: number;
}

export interface HariStatusSnapshot {
    state: HariStateKind;
    tabId: number | null;
    exeName: string | null;
    scriptPath: string | null;
    scriptName: string | null;
    pid: number | null;
    error: string | null;
    agentDir: string | null;
    scriptsDir: string | null;
    runtimeInstalled: boolean;
    scriptCount: number;
    downloading: boolean;
    logs: HariLogEntry[];
}

export interface HariScriptItem {
    key: string;
    name: string;
    relativePath: string;
    fullPath: string;
    category: string;
    favorite: boolean;
    emulator: string;
}

export interface HariDownloadProgress {
    phase: 'engine' | 'scripts' | 'extract' | 'done' | 'error' | string;
    downloaded: number;
    total: number;
    message: string;
}

export interface TopBarWsConfig {
    id: string;
    name: string;
    url: string;
    active: boolean;
}

export type ResolvedTopBarSource =
    | {
        kind: 'hari';
        state: HariStateKind;
        configured: boolean;
        exeName: string;
        scriptName: string;
    }
    | {
        kind: 'ws';
        ws: TopBarWsConfig;
        connected: boolean;
        pending: boolean;
    }
    | {
        kind: 'clipboard';
        active: boolean;
    };

export const EMPTY_HARI_STATUS: HariStatusSnapshot = {
    state: 'disabled',
    tabId: null,
    exeName: null,
    scriptPath: null,
    scriptName: null,
    pid: null,
    error: null,
    agentDir: null,
    scriptsDir: null,
    runtimeInstalled: false,
    scriptCount: 0,
    downloading: false,
    logs: [],
};

export function isHariConfigured(binding: HariBinding | null | undefined): boolean {
    return Boolean(binding && binding.exeName.trim() && binding.scriptPath.trim());
}

export function shortExeLabel(exeName?: string | null): string {
    const raw = (exeName || '').trim();
    if (!raw) return '';
    const leaf = raw.split(/[\\/]/).pop() || raw;
    const stem = leaf.replace(/\.exe$/i, '');
    return stem.length > 18 ? `${stem.slice(0, 17)}…` : stem;
}

/**
 * Resolves the active tab's effective Hari visual state.
 */
export function resolveTabHariState(
    tabId: number | undefined,
    binding: HariBinding | null | undefined,
    liveStatus: HariStatusSnapshot | null | undefined,
): HariStateKind {
    if (!binding || !binding.enabled) {
        return 'disabled';
    }
    if (liveStatus && liveStatus.tabId === tabId) {
        return liveStatus.state;
    }
    if (liveStatus && !liveStatus.runtimeInstalled) {
        return 'runtime_missing';
    }
    if (!binding.scriptPath.trim()) {
        return 'script_not_found';
    }
    if (!binding.exeName.trim()) {
        return 'exe_not_open';
    }
    return 'connecting';
}

/**
 * Resolves which hook source the desktop top bar should display for the active tab.
 * Never forces a "main/primary" source — strictly follows the tab's active Hari hook
 * or whichever source this tab used most recently.
 */
export function resolveTopBarSource(params: {
    tabId?: number;
    hari?: HariBinding | null;
    lastHookSource?: TabHookSource | null;
    hariStatus?: HariStatusSnapshot | null;
    activeWebSockets: TopBarWsConfig[];
    wsStatuses?: Record<string, boolean>;
    wsIntents?: Record<string, boolean>;
    useClipboard?: boolean;
}): ResolvedTopBarSource {
    const {
        tabId,
        hari,
        lastHookSource,
        hariStatus,
        activeWebSockets,
        wsStatuses,
        wsIntents,
        useClipboard,
    } = params;

    const configured = isHariConfigured(hari);
    const exeName = hari?.exeName?.trim() || '';
    const scriptName = hari?.scriptName?.trim() || (hari?.scriptPath ? hari.scriptPath.split(/[\\/]/).pop()?.replace(/\.js$/i, '') || '' : '');

    // 1. Active Hari on this tab always takes the top bar slot with 針
    if (hari?.enabled) {
        return {
            kind: 'hari',
            state: resolveTabHariState(tabId, hari, hariStatus),
            configured,
            exeName,
            scriptName,
        };
    }

    // 2. Last explicitly used source on this tab
    if (lastHookSource?.kind === 'hari') {
        return {
            kind: 'hari',
            state: 'disabled',
            configured,
            exeName,
            scriptName,
        };
    }
    if (lastHookSource?.kind === 'ws') {
        const matched = activeWebSockets.find((ws) => ws.id === lastHookSource.id);
        if (matched) {
            return {
                kind: 'ws',
                ws: matched,
                connected: Boolean(wsStatuses?.[matched.id]),
                pending: Boolean(wsIntents?.[matched.id] && !wsStatuses?.[matched.id]),
            };
        }
    }
    if (lastHookSource?.kind === 'clipboard') {
        return {
            kind: 'clipboard',
            active: Boolean(useClipboard),
        };
    }

    // 3. Fallback for tabs without lastHookSource yet:
    //    configured Hari -> any connected/intended WS -> first active WS -> clipboard
    if (configured) {
        return {
            kind: 'hari',
            state: 'disabled',
            configured,
            exeName,
            scriptName,
        };
    }
    const liveWs =
        activeWebSockets.find((ws) => Boolean(wsStatuses?.[ws.id]))
        || activeWebSockets.find((ws) => Boolean(wsIntents?.[ws.id]))
        || activeWebSockets[0];
    if (liveWs) {
        return {
            kind: 'ws',
            ws: liveWs,
            connected: Boolean(wsStatuses?.[liveWs.id]),
            pending: Boolean(wsIntents?.[liveWs.id] && !wsStatuses?.[liveWs.id]),
        };
    }
    return {
        kind: 'clipboard',
        active: Boolean(useClipboard),
    };
}

export function formatHariTopBarLabel(state: HariStateKind, isEn: boolean, exeName?: string): string {
    switch (state) {
        case 'connected':
            return shortExeLabel(exeName) || 'Hari';
        case 'connecting':
            return 'Hari…';
        case 'exe_not_open':
            return isEn ? 'Exe not open' : 'Не открыт exe';
        case 'script_not_found':
            return isEn ? 'No script' : 'Нет скрипта';
        case 'runtime_missing':
            return isEn ? 'Set up Hari' : 'Настроить Hari';
        case 'error':
            return isEn ? 'Hari error' : 'Ошибка Hari';
        case 'disabled':
        default:
            return isEn ? 'Off' : 'Выключена';
    }
}

export function formatHariStatusText(state: HariStateKind, isEn: boolean): string {
    switch (state) {
        case 'connected':
            return isEn ? 'Connected' : 'Подключена';
        case 'connecting':
            return isEn ? 'Connecting…' : 'Подключение…';
        case 'exe_not_open':
            return isEn ? 'Game .exe is not open' : 'Не открыт exe';
        case 'script_not_found':
            return isEn ? 'Script not found' : 'Не найден скрипт';
        case 'runtime_missing':
            return isEn ? 'Engine not set up' : 'Движок не настроен';
        case 'error':
            return isEn ? 'Hook error' : 'Ошибка хука';
        case 'disabled':
        default:
            return isEn ? 'Disabled' : 'Выключена';
    }
}

export function formatHariTileHint(
    binding: HariBinding | null | undefined,
    liveStatus: HariStatusSnapshot | null | undefined,
    tabId: number | undefined,
    isEn: boolean,
): string {
    if (!binding || !binding.enabled) {
        if (binding && isHariConfigured(binding)) {
            return isEn
                ? `Off · ${shortExeLabel(binding.exeName)}`
                : `Выключена · ${shortExeLabel(binding.exeName)}`;
        }
        return isEn ? 'VN Hooker' : 'Захват ВН';
    }
    const state = resolveTabHariState(tabId, binding, liveStatus);
    if (state === 'connected') {
        return shortExeLabel(binding.exeName) || (isEn ? 'Connected' : 'Подключена');
    }
    return formatHariStatusText(state, isEn);
}
