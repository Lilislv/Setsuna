import { invoke } from "@tauri-apps/api/core";
import { readFlowCaptureSource, readFlowOverlayTargetExe } from "../../utils/flowCaptureSource";

// Invisible Flow: a transparent window laid on the game's own text, plus a
// Steam-style in-game HUD overlay toggled by a configurable hotkey (global
// default + per-game/window overrides).

/** [index of the character in the line, x, y, width, height], window device px. */
export type OverlayChar = [number, number, number, number, number];
export type OverlayStatus = "off" | "no_game" | "waiting" | "searching" | "placed" | "missed";

export const OVERLAY_HOTKEY_PRESETS: readonly string[] = ["Shift+Tab", "F8", "F9", "Alt+Z"];
export const OVERLAY_HOTKEY = "Shift+Tab";
export const OVERLAY_OCR_HOTKEY_PRESETS: readonly string[] = ["Alt+Q", "F4", "F7", "~"];
export const OVERLAY_OCR_HOTKEY = "Alt+Q";

export type OcrEnginePref = "auto" | "mokuro" | "windows";
export type OcrMode = "always" | "toggle" | "hold";
export type OcrScope = "full" | "region";
/** Normalized rectangle [x, y, width, height] in 0..1 relative to the game client area. */
export type OcrRegion = [number, number, number, number];

export interface OcrOverlayLine {
    text: string;
    chars: OverlayChar[];
}

export interface FlowOcrStatus {
    available: boolean;
    hasJapanese: boolean;
    hasMokuro: boolean;
    hasWindowsJapanese: boolean;
    languages: string[];
    activeLanguage: string;
    activeEngine: string;
    mokuroDevice?: string | null;
}

export type PersistedHudPanel = "tab" | "ocr" | "ai" | "board" | "flow" | "help" | null;
export type PersistedBoardFilter = "all" | "grammar" | "vocab" | "note";

export interface PersistedHudState {
    panel: PersistedHudPanel;
    inspectBinding: boolean;
    tabFontSize?: number;
    boardFilter: PersistedBoardFilter;
}

export interface PersistedOverlayAiMsg {
    id: string;
    role: "user" | "assistant";
    content: string;
    displayText?: string;
    error?: string;
}

export interface OverlayView {
    status: OverlayStatus;
    text: string;
    chars: OverlayChar[];
    hotkey: boolean;
    hotkeyLabel?: string;
    gameName?: string;
    gameTitle?: string;
    ocrLines?: OcrOverlayLine[];
    ocrActive?: boolean;
    ocrLoading?: boolean;
    ocrScanning?: boolean;
    ocrWarning?: string;
}
export interface Box { x: number; y: number; width: number; height: number }

const MODE_KEY = "setsuna-flow-overlay";

export interface OverlayMode {
    /** Flow opens on the game's text instead of its own window. */
    on: boolean;
    /** Resting on a word looks it up too, without a click. */
    hover: boolean;
    /** Global hotkey that opens/closes the Steam-style in-game overlay. */
    hotkey: string;
    /** Per-game/window hotkey overrides keyed by normalized process name (e.g. "impacto.exe"). */
    windowHotkeys: Record<string, string>;
    /** Draw subtle outlines around detected text rows for visual feedback. */
    showZones: boolean;
    /** Dimming over the game when the HUD overlay is open (0..85, percent). */
    backdropOpacity: number;
    /** Opacity of floating HUD bars and windows (35..100, percent). */
    panelOpacity: number;
    /** Optional extra screen/region OCR layer for unhooked text (never written to tab history). */
    ocrEnabled: boolean;
    /** Preferred OCR backend: Auto (Mokuro GPU when installed, else Windows OCR), Mokuro, or Windows. */
    ocrEngine: OcrEnginePref;
    /** How the extra OCR layer activates: always on, toggle by hotkey, or hold while pressed. */
    ocrMode: OcrMode;
    /** Scan the full game window or only a user-selected screen region. */
    ocrScope: OcrScope;
    /** Default normalized OCR region [x, y, width, height] in 0..1. */
    ocrRegion: OcrRegion | null;
    /** Per-game normalized OCR regions keyed by normalized process name. */
    ocrRegionsByGame: Record<string, OcrRegion>;
    /** Hotkey used for OCR toggle or hold-when-pressed modes. */
    ocrHotkey: string;
    /** Keep distinct amber frames always visible on OCR lines while OCR is active (vs hover only). */
    ocrShowZones: boolean;
}

const SIMPLE_KEYS: Record<string, { label: string; allowBare: boolean }> = {
    tab: { label: "Tab", allowBare: false },
    space: { label: "Space", allowBare: false },
    insert: { label: "Insert", allowBare: true },
    ins: { label: "Insert", allowBare: true },
    delete: { label: "Delete", allowBare: false },
    del: { label: "Delete", allowBare: false },
    home: { label: "Home", allowBare: true },
    end: { label: "End", allowBare: true },
    pageup: { label: "PageUp", allowBare: true },
    pgup: { label: "PageUp", allowBare: true },
    pagedown: { label: "PageDown", allowBare: true },
    pgdn: { label: "PageDown", allowBare: true },
    pause: { label: "Pause", allowBare: true },
    scrolllock: { label: "ScrollLock", allowBare: true },
    backspace: { label: "Backspace", allowBare: false },
    up: { label: "Up", allowBare: false },
    arrowup: { label: "Up", allowBare: false },
    down: { label: "Down", allowBare: false },
    arrowdown: { label: "Down", allowBare: false },
    left: { label: "Left", allowBare: false },
    arrowleft: { label: "Left", allowBare: false },
    right: { label: "Right", allowBare: false },
    arrowright: { label: "Right", allowBare: false },
    "~": { label: "~", allowBare: true },
    "`": { label: "~", allowBare: true },
    backquote: { label: "~", allowBare: true },
    "-": { label: "-", allowBare: false },
    minus: { label: "-", allowBare: false },
    "=": { label: "=", allowBare: false },
    equal: { label: "=", allowBare: false },
    "[": { label: "[", allowBare: false },
    bracketleft: { label: "[", allowBare: false },
    "]": { label: "]", allowBare: false },
    bracketright: { label: "]", allowBare: false },
    "\\": { label: "\\", allowBare: false },
    backslash: { label: "\\", allowBare: false },
    ";": { label: ";", allowBare: false },
    semicolon: { label: ";", allowBare: false },
    "'": { label: "'", allowBare: false },
    quote: { label: "'", allowBare: false },
    ",": { label: ",", allowBare: false },
    comma: { label: ",", allowBare: false },
    ".": { label: ".", allowBare: false },
    period: { label: ".", allowBare: false },
    "/": { label: "/", allowBare: false },
    slash: { label: "/", allowBare: false },
    numpadmultiply: { label: "Num*", allowBare: true },
    "num*": { label: "Num*", allowBare: true },
    numpadadd: { label: "Num+", allowBare: true },
    "num+": { label: "Num+", allowBare: true },
    numpadsubtract: { label: "Num-", allowBare: true },
    "num-": { label: "Num-", allowBare: true },
    numpaddecimal: { label: "Num.", allowBare: true },
    "num.": { label: "Num.", allowBare: true },
    numpaddivide: { label: "Num/", allowBare: true },
    "num/": { label: "Num/", allowBare: true },
};

const parseKeyToken = (token: string): { label: string; allowBare: boolean } | null => {
    const lower = token.trim().toLowerCase();
    if (!lower) return null;
    const fnMatch = /^f([1-9]|1\d|2[0-4])$/.exec(lower);
    if (fnMatch) return { label: `F${fnMatch[1]}`, allowBare: true };
    const numpadMatch = /^(?:numpad|num)([0-9])$/.exec(lower);
    if (numpadMatch) return { label: `Num${numpadMatch[1]}`, allowBare: true };
    if (/^[a-z]$/.test(lower)) return { label: lower.toUpperCase(), allowBare: false };
    if (/^[0-9]$/.test(lower)) return { label: lower, allowBare: false };
    return SIMPLE_KEYS[lower] ?? null;
};

/** Validates and canonicalizes a keybind string; returns null for invalid/unsafe bare keys. */
export const tryNormalizeOverlayHotkey = (raw: unknown): string | null => {
    if (typeof raw !== "string") return null;
    let ctrl = false;
    let alt = false;
    let shift = false;
    let keyToken = "";
    for (const part of raw.split("+").map((p) => p.trim()).filter(Boolean)) {
        const lower = part.toLowerCase();
        if (lower === "ctrl" || lower === "control") ctrl = true;
        else if (lower === "alt") alt = true;
        else if (lower === "shift") shift = true;
        else keyToken = part;
    }
    const parsed = parseKeyToken(keyToken);
    if (!parsed) return null;
    const hasMod = ctrl || alt || shift;
    if (!hasMod && !parsed.allowBare) return null;
    const parts: string[] = [];
    if (ctrl) parts.push("Ctrl");
    if (alt) parts.push("Alt");
    if (shift) parts.push("Shift");
    parts.push(parsed.label);
    return parts.join("+");
};

export const normalizeOverlayHotkey = (raw: unknown): string =>
    tryNormalizeOverlayHotkey(raw) ?? OVERLAY_HOTKEY;

/** Converts a DOM KeyboardEvent (using layout-independent `code`) into a canonical hotkey string. */
export const hotkeyFromKeyboardEvent = (
    event: Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "shiftKey">,
): string | null => {
    const code = event.code || "";
    if (/^(Control|Shift|Alt|Meta)(Left|Right)$/.test(code)) return null;
    let token = "";
    if (/^Key([A-Z])$/.test(code)) token = code.slice(3);
    else if (/^Digit([0-9])$/.test(code)) token = code.slice(5);
    else if (code) token = code;
    else token = event.key || "";

    const parts: string[] = [];
    if (event.ctrlKey) parts.push("Ctrl");
    if (event.altKey) parts.push("Alt");
    if (event.shiftKey) parts.push("Shift");
    parts.push(token);
    return tryNormalizeOverlayHotkey(parts.join("+"));
};

export const normalizeWindowKey = (gameName: string | null | undefined): string =>
    typeof gameName === "string" ? gameName.trim().toLowerCase() : "";

const sanitizeWindowHotkeys = (raw: unknown): Record<string, string> => {
    const out: Record<string, string> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const normKey = normalizeWindowKey(key);
        const normHotkey = tryNormalizeOverlayHotkey(value);
        if (normKey && normHotkey) out[normKey] = normHotkey;
    }
    return out;
};

const clampOpacity = (value: unknown, min: number, max: number, fallback: number): number => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : fallback;
};

const normalizeOcrEngine = (raw: unknown): OcrEnginePref =>
    raw === "mokuro" || raw === "windows" ? raw : "auto";

const normalizeOcrMode = (raw: unknown): OcrMode =>
    raw === "toggle" || raw === "hold" ? raw : "always";

const normalizeOcrScope = (raw: unknown): OcrScope =>
    raw === "region" ? "region" : "full";

export const sanitizeOcrRegion = (raw: unknown): OcrRegion | null => {
    if (!Array.isArray(raw) || raw.length !== 4) return null;
    const nums = raw.map(Number);
    if (nums.some((n) => !Number.isFinite(n))) return null;
    const x = Math.max(0, Math.min(0.98, nums[0]));
    const y = Math.max(0, Math.min(0.98, nums[1]));
    const w = Math.max(0, Math.min(1 - x, nums[2]));
    const h = Math.max(0, Math.min(1 - y, nums[3]));
    if (w < 0.02 || h < 0.02) return null;
    return [
        Math.round(x * 10000) / 10000,
        Math.round(y * 10000) / 10000,
        Math.round(w * 10000) / 10000,
        Math.round(h * 10000) / 10000,
    ];
};

const sanitizeOcrRegionsMap = (raw: unknown): Record<string, OcrRegion> => {
    const out: Record<string, OcrRegion> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        const normKey = normalizeWindowKey(key);
        const clean = sanitizeOcrRegion(value);
        if (normKey && clean) out[normKey] = clean;
    }
    return out;
};

export const normalizeOcrHotkey = (raw: unknown): string =>
    tryNormalizeOverlayHotkey(raw) ?? OVERLAY_OCR_HOTKEY;

export const readOverlayMode = (): OverlayMode => {
    try {
        const mode = JSON.parse(localStorage.getItem(MODE_KEY) || "{}");
        return {
            on: mode?.on === true,
            hover: mode?.hover === true,
            hotkey: normalizeOverlayHotkey(mode?.hotkey),
            windowHotkeys: sanitizeWindowHotkeys(mode?.windowHotkeys),
            showZones: mode?.showZones === true,
            backdropOpacity: clampOpacity(mode?.backdropOpacity, 0, 85, 34),
            panelOpacity: clampOpacity(mode?.panelOpacity, 35, 100, 86),
            ocrEnabled: mode?.ocrEnabled === true,
            ocrEngine: normalizeOcrEngine(mode?.ocrEngine),
            ocrMode: normalizeOcrMode(mode?.ocrMode),
            ocrScope: normalizeOcrScope(mode?.ocrScope),
            ocrRegion: sanitizeOcrRegion(mode?.ocrRegion),
            ocrRegionsByGame: sanitizeOcrRegionsMap(mode?.ocrRegionsByGame),
            ocrHotkey: normalizeOcrHotkey(mode?.ocrHotkey),
            ocrShowZones: mode?.ocrShowZones !== false,
        };
    } catch {
        return {
            on: false,
            hover: false,
            hotkey: OVERLAY_HOTKEY,
            windowHotkeys: {},
            showZones: false,
            backdropOpacity: 34,
            panelOpacity: 86,
            ocrEnabled: false,
            ocrEngine: "auto",
            ocrMode: "always",
            ocrScope: "full",
            ocrRegion: null,
            ocrRegionsByGame: {},
            ocrHotkey: OVERLAY_OCR_HOTKEY,
            ocrShowZones: true,
        };
    }
};

export const saveOverlayMode = (patch: Partial<OverlayMode>) => {
    const prev = readOverlayMode();
    const next: OverlayMode = {
        ...prev,
        ...patch,
        hotkey: normalizeOverlayHotkey(patch.hotkey ?? prev.hotkey),
        windowHotkeys: sanitizeWindowHotkeys(patch.windowHotkeys ?? prev.windowHotkeys),
        backdropOpacity: clampOpacity(patch.backdropOpacity ?? prev.backdropOpacity, 0, 85, 34),
        panelOpacity: clampOpacity(patch.panelOpacity ?? prev.panelOpacity, 35, 100, 86),
        ocrEnabled: (patch.ocrEnabled ?? prev.ocrEnabled) === true,
        ocrEngine: normalizeOcrEngine(patch.ocrEngine ?? prev.ocrEngine),
        ocrMode: normalizeOcrMode(patch.ocrMode ?? prev.ocrMode),
        ocrScope: normalizeOcrScope(patch.ocrScope ?? prev.ocrScope),
        ocrRegion: patch.ocrRegion !== undefined ? sanitizeOcrRegion(patch.ocrRegion) : prev.ocrRegion,
        ocrRegionsByGame: sanitizeOcrRegionsMap(patch.ocrRegionsByGame ?? prev.ocrRegionsByGame),
        ocrHotkey: normalizeOcrHotkey(patch.ocrHotkey ?? prev.ocrHotkey),
        ocrShowZones: (patch.ocrShowZones ?? prev.ocrShowZones) !== false,
    };
    localStorage.setItem(MODE_KEY, JSON.stringify(next));
    return next;
};

export const buildOcrConfigPayload = (mode: OverlayMode) => ({
    enabled: mode.ocrEnabled,
    engine: mode.ocrEngine,
    mode: mode.ocrMode,
    scope: mode.ocrScope,
    region: mode.ocrRegion,
    regionsByGame: mode.ocrRegionsByGame,
    hotkey: mode.ocrHotkey,
});

const HUD_STATE_KEY = "setsuna-flow-overlay-hud-state";
const HUD_AI_KEY = "setsuna-flow-overlay-hud-ai";
const VALID_HUD_PANELS = new Set(["tab", "ocr", "ai", "board", "flow", "help"]);
const VALID_BOARD_FILTERS = new Set(["all", "grammar", "vocab", "note"]);

/** Resolves a stable per-tab persistence key (prefers tab.uid, falls back to tabId). */
export const resolveOverlayTabKey = (
    tabUid?: string | null,
    tabId?: number | null,
): string => {
    const uid = typeof tabUid === "string" ? tabUid.trim() : "";
    if (uid) return `uid:${uid}`;
    if (typeof tabId === "number" && Number.isFinite(tabId)) return String(tabId);
    return "default";
};

const readAllHudStates = (): Record<string, Partial<PersistedHudState>> => {
    try {
        const parsed = JSON.parse(localStorage.getItem(HUD_STATE_KEY) || "{}");
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
};

export const readPersistedHudState = (
    tabKey: string | number | null | undefined,
    fallbackTabId?: number | null,
): PersistedHudState => {
    const key = tabKey != null && String(tabKey).trim() ? String(tabKey) : "default";
    const all = readAllHudStates();
    const entry = all[key] ?? (fallbackTabId != null ? all[String(fallbackTabId)] : undefined);
    const panel = typeof entry?.panel === "string" && VALID_HUD_PANELS.has(entry.panel)
        ? (entry.panel as PersistedHudPanel)
        : null;
    const fontSize = Number(entry?.tabFontSize);
    const boardFilter = typeof entry?.boardFilter === "string" && VALID_BOARD_FILTERS.has(entry.boardFilter)
        ? (entry.boardFilter as PersistedBoardFilter)
        : "all";
    return {
        panel,
        inspectBinding: entry?.inspectBinding === true,
        tabFontSize: Number.isFinite(fontSize) ? Math.max(14, Math.min(42, Math.round(fontSize))) : undefined,
        boardFilter,
    };
};

export const savePersistedHudState = (
    tabKey: string | number | null | undefined,
    patch: Partial<PersistedHudState>,
    fallbackTabId?: number | null,
): PersistedHudState => {
    const key = tabKey != null && String(tabKey).trim() ? String(tabKey) : "default";
    const all = readAllHudStates();
    const prev = readPersistedHudState(key, fallbackTabId);
    const next: PersistedHudState = {
        panel: patch.panel !== undefined ? patch.panel : prev.panel,
        inspectBinding: patch.inspectBinding !== undefined ? patch.inspectBinding : prev.inspectBinding,
        tabFontSize: patch.tabFontSize !== undefined
            ? Math.max(14, Math.min(42, Math.round(patch.tabFontSize)))
            : prev.tabFontSize,
        boardFilter: patch.boardFilter !== undefined ? patch.boardFilter : prev.boardFilter,
    };
    all[key] = next;
    try {
        localStorage.setItem(HUD_STATE_KEY, JSON.stringify(all));
    } catch { /* ignore */ }
    return next;
};

export const readPersistedOverlayAi = (
    tabKey: string | number | null | undefined,
    fallbackTabId?: number | null,
): PersistedOverlayAiMsg[] => {
    const key = tabKey != null && String(tabKey).trim() ? String(tabKey) : "default";
    try {
        const all = JSON.parse(localStorage.getItem(HUD_AI_KEY) || "{}");
        const list = all?.[key] ?? (fallbackTabId != null ? all?.[String(fallbackTabId)] : null);
        if (!Array.isArray(list)) return [];
        return list.filter(
            (m: unknown): m is PersistedOverlayAiMsg =>
                Boolean(m && typeof m === "object" && typeof (m as PersistedOverlayAiMsg).id === "string"
                    && ((m as PersistedOverlayAiMsg).role === "user" || (m as PersistedOverlayAiMsg).role === "assistant")
                    && typeof (m as PersistedOverlayAiMsg).content === "string"),
        );
    } catch {
        return [];
    }
};

export const savePersistedOverlayAi = (
    tabKey: string | number | null | undefined,
    messages: PersistedOverlayAiMsg[],
) => {
    const key = tabKey != null && String(tabKey).trim() ? String(tabKey) : "default";
    try {
        const all = JSON.parse(localStorage.getItem(HUD_AI_KEY) || "{}");
        const clean = messages
            .filter((m) => Boolean(m.content?.trim() || m.error))
            .slice(-24)
            .map(({ id, role, content, displayText, error }) => ({
                id,
                role,
                content,
                ...(displayText ? { displayText } : {}),
                ...(error ? { error } : {}),
            }));
        const nextAll = all && typeof all === "object" ? { ...all, [key]: clean } : { [key]: clean };
        localStorage.setItem(HUD_AI_KEY, JSON.stringify(nextAll));
    } catch { /* ignore */ }
};

export const syncFlowOverlayOcr = (mode: OverlayMode) => {
    void invoke("flow_overlay_set_ocr", { ocr: buildOcrConfigPayload(mode) }).catch(() => {});
};

/** Saves OCR-related OverlayMode changes and pushes them live to the Rust overlay worker. */
export const updateOverlayOcrMode = (patch: Partial<OverlayMode>): OverlayMode => {
    const next = saveOverlayMode(patch);
    syncFlowOverlayOcr(next);
    return next;
};

export const resolveEffectiveOcrRegion = (
    mode: Pick<OverlayMode, "ocrRegion" | "ocrRegionsByGame">,
    gameName?: string | null,
): { region: OcrRegion | null; isGameSpecific: boolean } => {
    const key = normalizeWindowKey(gameName);
    if (key && mode.ocrRegionsByGame[key]) {
        return { region: mode.ocrRegionsByGame[key], isGameSpecific: true };
    }
    return { region: mode.ocrRegion, isGameSpecific: false };
};

/** Saves or clears a custom OCR region (per game when known, else global) and syncs to Rust. */
export const updateGameOcrRegion = (gameName: string, region: OcrRegion | null): OverlayMode => {
    const prev = readOverlayMode();
    const key = normalizeWindowKey(gameName);
    const clean = sanitizeOcrRegion(region);
    const nextMap = { ...prev.ocrRegionsByGame };
    if (key) {
        if (clean) nextMap[key] = clean;
        else delete nextMap[key];
    }
    const next = saveOverlayMode({
        ocrRegionsByGame: nextMap,
        ocrRegion: key ? (clean ?? prev.ocrRegion) : clean,
        ocrScope: clean ? "region" : "full",
    });
    syncFlowOverlayOcr(next);
    return next;
};

export const getFlowOcrStatus = () =>
    invoke<FlowOcrStatus>("flow_overlay_ocr_status");

export const openFlowOcrLanguageSettings = (installElevated = false) =>
    invoke<void>("flow_overlay_open_ocr_settings", { installElevated });

/** Resolves the effective shortcut for a given game window (override if present, else global). */
export const resolveEffectiveOverlayHotkey = (
    mode: Pick<OverlayMode, "hotkey" | "windowHotkeys">,
    gameName?: string | null,
): { hotkey: string; isOverride: boolean } => {
    const key = normalizeWindowKey(gameName);
    if (key && mode.windowHotkeys[key]) {
        return { hotkey: mode.windowHotkeys[key], isOverride: true };
    }
    return { hotkey: normalizeOverlayHotkey(mode.hotkey), isOverride: false };
};

/** Sets or clears a per-window keybind override and syncs live to the Rust overlay worker. */
export const updateWindowOverlayHotkey = (gameName: string, hotkey: string | null): OverlayMode => {
    const key = normalizeWindowKey(gameName);
    const prev = readOverlayMode();
    const nextMap = { ...prev.windowHotkeys };
    if (key) {
        const clean = hotkey ? tryNormalizeOverlayHotkey(hotkey) : null;
        if (clean) nextMap[key] = clean;
        else delete nextMap[key];
    }
    const next = saveOverlayMode({ windowHotkeys: nextMap });
    void invoke("flow_overlay_set_hotkey", { hotkey: next.hotkey, windowHotkeys: next.windowHotkeys }).catch(() => {});
    return next;
};

/** Updates the global overlay shortcut and syncs live to the Rust overlay worker. */
export const updateGlobalOverlayHotkey = (hotkey: string): OverlayMode => {
    const next = saveOverlayMode({ hotkey });
    void invoke("flow_overlay_set_hotkey", { hotkey: next.hotkey, windowHotkeys: next.windowHotkeys }).catch(() => {});
    return next;
};

const buildOverlaySource = () => {
    const source = readFlowCaptureSource();
    if (source) {
        return source.sourceType !== "remote" ? { name: source.name, pid: source.pid || 0 } : null;
    }
    const targetExe = readFlowOverlayTargetExe();
    return targetExe ? { name: targetExe, pid: 0 } : null;
};

/** Checks whether a target game window for Invisible Flow is currently open. */
export const hasFlowOverlayGame = () =>
    invoke<boolean>("flow_overlay_has_game", { source: buildOverlaySource() });

/** Lays Flow on the text of the game the active tab is bound to. */
export const startFlowOverlay = () => {
    const mode = readOverlayMode();
    return invoke<void>("flow_overlay_start", {
        source: buildOverlaySource(),
        hotkey: mode.hotkey,
        windowHotkeys: mode.windowHotkeys,
        ocr: buildOcrConfigPayload(mode),
    });
};

/** The character under a point, with a little room above and below the rows. */
export const charAt = (chars: OverlayChar[], x: number, y: number): number | null => {
    const hit = chars.find(([, left, top, width, height]) =>
        x >= left && x < left + width && y >= top - height * 0.12 && y < top + height * 1.12);
    return hit ? hit[0] : null;
};

/** Finds which OCR line and character index lie under window device px (x, y). */
export const ocrHitAt = (
    lines: OcrOverlayLine[] | undefined,
    x: number,
    y: number,
): { line: OcrOverlayLine; lineIndex: number; charIndex: number } | null => {
    if (!lines?.length) return null;
    for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i];
        const charIndex = charAt(line.chars, x, y);
        if (charIndex !== null) {
            return { line, lineIndex: i, charIndex };
        }
    }
    return null;
};

/** One box per row for `length` characters of the line from `start`. */
export const rangeBoxes = (chars: OverlayChar[], start: number, length: number): Box[] => {
    const boxes: Box[] = [];
    for (const [index, x, y, width, height] of chars) {
        if (index < start || index >= start + length) continue;
        const last = boxes[boxes.length - 1];
        if (last && Math.abs(last.y - y) < height * 0.5) last.width = x + width - last.x;
        else boxes.push({ x, y, width, height });
    }
    return boxes;
};

/** Groups all detected characters into row bounding boxes (for zone preview). */
export const rowBoxes = (chars: OverlayChar[]): Box[] => {
    const boxes: Box[] = [];
    for (const [, x, y, width, height] of chars) {
        const last = boxes[boxes.length - 1];
        if (last && Math.abs(last.y - y) < height * 0.5) {
            const left = Math.min(last.x, x);
            const top = Math.min(last.y, y);
            const right = Math.max(last.x + last.width, x + width);
            const bottom = Math.max(last.y + last.height, y + height);
            last.x = left;
            last.y = top;
            last.width = right - left;
            last.height = bottom - top;
        } else {
            boxes.push({ x, y, width, height });
        }
    }
    return boxes;
};

/** What the lookup opens under or above: the whole text, so the line stays
 *  readable, but only the word itself on a page of narration. */
export const lookupSpan = (chars: OverlayChar[], word: Box[], screen: number) => {
    const span = (boxes: Box[]) => ({
        top: Math.min(...boxes.map((box) => box.y)),
        bottom: Math.max(...boxes.map((box) => box.y + box.height)),
    });
    const text = span(chars.map(([, x, y, width, height]) => ({ x, y, width, height })));
    return word.length && text.bottom - text.top > screen * 0.35 ? span(word) : text;
};
