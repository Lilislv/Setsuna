import { useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { IconPin } from "./components/Icons";
import type { AppSettings } from "./components/SettingsModal";
import type { DictEntry, LookupData } from "./components/Lookuper";
import { loadCustomFont } from "./utils/customFonts";
import "./styles/design.css";
import { installAutoHideScrollbars } from "./utils/autoScrollbars";
installAutoHideScrollbars();
import "./styles/motion.css";
import "./jl-window.css";
import { disableNativeContextMenu } from "./utils/nativeContextMenu";
import { hasFlowOverlayGame, readOverlayMode, saveOverlayMode, startFlowOverlay } from "./features/flow-overlay/overlayModel";
import { FLOW_CAPTURE_SOURCE_KEY, FLOW_OVERLAY_TARGET_EXE_KEY } from "./utils/flowCaptureSource";
import { isTapGesture, setTouchModeSetting, useTouchMode } from "./utils/touchMode";

disableNativeContextMenu();

type ResizeEdge = "East" | "North" | "NorthEast" | "NorthWest" | "South" | "SouthEast" | "SouthWest" | "West";
type CursorLookupResult = { entries: DictEntry[]; match_start: number; match_len: number; word: string };
type FlowStats = {
    tabName: string;
    chars: number;
    words: number;
    sentences: number;
    time: number;
    running: boolean;
    speedMetric: "chars" | "words" | "sentences";
    speedTimeframe: "minute" | "hour";
};

const formatClock = (seconds: number) => {
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    return `${h > 0 ? `${h}:` : ""}${String(m).padStart(h > 0 ? 2 : 1, "0")}:${String(sec).padStart(2, "0")}`;
};
type CaretDocument = Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

const SETTINGS_KEY = "txthk-settings";
const LAST_LINE_KEY = "setsuna-jl-mode-last-line";
const BACKLOG_KEY = "setsuna-jl-mode-backlog-v2";
const windowApi = "__TAURI_INTERNALS__" in window ? getCurrentWindow() : null;

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));
// Collapsed Flow is this small round window (logical px, as in main.rs).
const BUBBLE_SIZE = 56;
// Where the bubble was last time when it lives apart from the window ({x, y}, screen logical px).
const BUBBLE_HOME_KEY = "setsuna-flow-bubble-home";
// The one-time explanation of folding into the bubble was dismissed.
const BUBBLE_HINT_KEY = "setsuna-flow-bubble-hint-seen";

const readBubbleHome = (): { x: number; y: number } | null => {
    try {
        const home = JSON.parse(localStorage.getItem(BUBBLE_HOME_KEY) || "null");
        return home && Number.isFinite(home.x) && Number.isFinite(home.y) ? home : null;
    } catch {
        return null;
    }
};

const readSettings = (): AppSettings => {
    try {
        return JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") as AppSettings;
    } catch {
        return {} as AppSettings;
    }
};

const decodeInitialLine = () => {
    const value = new URLSearchParams(window.location.search).get("line");
    if (!value) return "";
    try {
        const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
        const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
        return new TextDecoder().decode(Uint8Array.from(atob(padded), (char) => char.charCodeAt(0))).trim();
    } catch {
        return "";
    }
};

const readBacklog = () => {
    try {
        const parsed = JSON.parse(localStorage.getItem(BACKLOG_KEY) || "[]");
        return Array.isArray(parsed) ? parsed.filter((line): line is string => typeof line === "string" && line.trim().length > 0) : [];
    } catch {
        return [] as string[];
    }
};

const normalizeLine = (value: unknown) => String(value || "").replace(/\r\n?/g, "\n").trim();

function JlWindow() {
    const initialLine = decodeInitialLine() || normalizeLine(localStorage.getItem(LAST_LINE_KEY));
    const [settings, setSettings] = useState(readSettings);
    const [backlog, setBacklog] = useState<string[]>(() => {
        const stored = readBacklog();
        if (initialLine && stored[stored.length - 1] !== initialLine) stored.push(initialLine);
        return stored.length > 0 ? stored : (initialLine ? [initialLine] : []);
    });
    const [historyIndex, setHistoryIndex] = useState(() => Math.max(0, backlog.length - 1));
    const [frozen, setFrozen] = useState(false);
    const [copied, setCopied] = useState(false);
    const [timerPaused, setTimerPaused] = useState(true);
    const [appearanceOpen, setAppearanceOpen] = useState(false);
    const [flashKey, setFlashKey] = useState(0);
    // Lines that arrived while an older line was on screen.
    const [newCount, setNewCount] = useState(0);
    const [stats, setStats] = useState<FlowStats | null>(null);
    // The control bar shows only when the pointer goes to the top edge.
    const [barVisible, setBarVisible] = useState(false);
    const barTimerRef = useRef(0);
    const emptyHoverTimerRef = useRef(0);
    const wheelRef = useRef({ delta: 0, at: 0 });
    const textRef = useRef<HTMLDivElement>(null);
    const backlogRef = useRef(backlog);
    const historyIndexRef = useRef(historyIndex);
    const frozenRef = useRef(frozen);
    const hoverTimerRef = useRef<number | null>(null);
    const lookupSerialRef = useRef(0);
    const lastLookupRef = useRef("");
    const settingsRawRef = useRef(localStorage.getItem(SETTINGS_KEY) || "{}");
    // Collapsed into the bubble: the window shrinks so the game gets its
    // clicks and taps back. Lines keep arriving; the bubble blinks.
    const [collapsed, setCollapsed] = useState(false);
    const collapsedRef = useRef(false);
    const [bubblePing, setBubblePing] = useState(0);
    const [unseen, setUnseen] = useState(0);
    const activityRef = useRef(performance.now());
    const lookupShownRef = useRef(false);
    const mouseInsideRef = useRef(false);
    const swipeRef = useRef<{ id: number; x: number; y: number; at: number } | null>(null);
    const dragRef = useRef<Drag | null>(null);
    const nudgeRef = useRef({ dw: 0, dh: 0, busy: false });

    const currentLine = backlog[historyIndex] || "";
    const language = settings.appLanguage === "en" ? "en" : "ru";
    // "scan": dwelling on a word looks it up (no key needed — keys would go to
    // the game, which keeps focus); moving to the next word follows it, like
    // Shift-scanning. "click": a click on the word.
    const lookupMode = settings.jlModeLookupMode === "click" ? "click" : "scan";
    // Touch mode (convertibles): no hover, so a tap looks up, the bar stays
    // on screen, swipes walk the lines and the window moves with a finger.
    useEffect(() => { setTouchModeSetting(settings.touchMode); }, [settings.touchMode]);
    const touch = useTouchMode();
    const canHover = lookupMode === "scan" && !touch;
    // Unset: on in touch mode (where Flow covers the game you tap), off with a mouse.
    const autoCollapse = settings.jlModeAutoCollapse ?? touch;
    const bubbleDetached = settings.jlModeBubbleDetached === true;
    const [bubbleHint, setBubbleHint] = useState(() => localStorage.getItem(BUBBLE_HINT_KEY) !== "1");
    const showBubbleHint = bubbleHint && autoCollapse;
    const dismissBubbleHint = useCallback(() => {
        localStorage.setItem(BUBBLE_HINT_KEY, "1");
        setBubbleHint(false);
    }, []);
    const collapseDelayMs = clamp(Number(settings.jlModeAutoCollapseDelay) || 6, 2, 60) * 1000;
    const markActivity = useCallback(() => { activityRef.current = performance.now(); }, []);
    const canClick = true;
    const scanDelay = clamp(Number(settings.jlModeScanDelay ?? 200), 0, 1000);

    useEffect(() => { backlogRef.current = backlog; }, [backlog]);
    useEffect(() => { historyIndexRef.current = historyIndex; }, [historyIndex]);
    useEffect(() => { frozenRef.current = frozen; }, [frozen]);

    useEffect(() => {
        const root = document.documentElement;
        void loadCustomFont(settings);
        root.style.setProperty("--jl-font", settings.jlModeFontFamily || settings.fontFamily || "'Noto Serif JP', 'Yu Mincho', 'Meiryo', serif");
        root.style.setProperty("--jl-font-size", `${clamp(Number(settings.jlModeFontSize) || 42, 12, 160)}px`);
        root.style.setProperty("--jl-padding", `${clamp(Number(settings.jlModePadding) || 18, 4, 80)}px`);
        root.style.setProperty("--jl-opacity", `${clamp(Number(settings.jlModeOpacity) || 72, 5, 100) / 100}`);
        root.style.setProperty("--jl-bg-rgb", hexToRgb(settings.jlModeBackgroundColor || "#050505"));
        root.style.setProperty("--jl-text", settings.jlModeTextColor || "#f4f4f4");
        root.style.setProperty("--jl-border", settings.jlModeBorderColor || "#5f5f5f");
        if (windowApi) void windowApi.setAlwaysOnTop(settings.jlModeAlwaysOnTop !== false);
    }, [settings]);

    useEffect(() => {
        const capacity = clamp(Number(settings.jlModeBacklogCapacity) || 300, 20, 5000);
        const trimmed = backlog.slice(-capacity);
        localStorage.setItem(BACKLOG_KEY, JSON.stringify(trimmed));
        if (trimmed.length !== backlog.length) {
            setBacklog(trimmed);
            setHistoryIndex((index) => Math.max(0, index - (backlog.length - trimmed.length)));
        }
    }, [backlog, settings.jlModeBacklogCapacity]);

    const hideLookup = useCallback(() => {
        lastLookupRef.current = "";
        lookupShownRef.current = false;
        window.getSelection()?.removeAllRanges();
        void invoke("hide_jl_lookup_window").catch(() => {});
    }, []);

    const persistSettings = useCallback((patch: Partial<AppSettings>) => {
        setSettings((current) => {
            const next = { ...current, ...patch };
            const raw = JSON.stringify(next);
            settingsRawRef.current = raw;
            localStorage.setItem(SETTINGS_KEY, raw);
            return next;
        });
    }, []);

    const appendLine = useCallback((raw: unknown) => {
        const line = normalizeLine(raw);
        if (!line) return;
        const lines = backlogRef.current;
        if (lines[lines.length - 1] === line) return;
        const capacity = clamp(Number(readSettings().jlModeBacklogCapacity) || 300, 20, 5000);
        const next = [...lines, line].slice(-capacity);
        backlogRef.current = next;
        setBacklog(next);
        localStorage.setItem(LAST_LINE_KEY, line);
        // Follow new text only while the newest line is shown; when an older
        // line is on screen (scrolled back with the wheel) or the line is
        // pinned, keep it and count the new ones instead.
        const wasLive = historyIndexRef.current >= lines.length - 1;
        if (!frozenRef.current && wasLive) {
            historyIndexRef.current = next.length - 1;
            setHistoryIndex(next.length - 1);
            setFlashKey((key) => key + 1);
        } else {
            setNewCount((count) => count + 1);
        }
        if (collapsedRef.current) {
            setBubblePing((value) => value + 1);
            setUnseen((count) => count + 1);
        }
        if (readSettings().jlModeHideLookupOnNewText !== false) hideLookup();
    }, [hideLookup]);

    // Flow's windows exist (hidden) from startup. While hidden it polls nothing:
    // every timer tick and IPC call wakes the CPU of a laptop on battery.
    const [flowVisible, setFlowVisible] = useState(false);
    // Flow lies on the game's own text (src/flow-overlay.tsx) and this window is hidden.
    const overlayRef = useRef(false);
    const [overlayError, setOverlayError] = useState("");
    useEffect(() => {
        const stops: Array<() => void> = [];
        let disposed = false;
        const on = (event: string, run: (payload: unknown) => void) =>
            void listen(event, ({ payload }) => run(payload)).then((stop) => { if (disposed) stop(); else stops.push(stop); });
        on("flow_overlay_active", (active) => {
            overlayRef.current = active === true;
            if (active) {
                setFlowVisible(false);
                setOverlayError("");
            }
        });
        // The user went back to this window: Flow opens as a window from now on.
        on("flow_overlay_returned", (reason) => {
            if (reason === "no_game") setOverlayError("no_game");
            else {
                setOverlayError("");
                saveOverlayMode({ on: false });
            }
        });
        return () => {
            disposed = true;
            stops.forEach((stop) => stop());
        };
    }, []);
    const layOnGame = useCallback(() => {
        setOverlayError("");
        saveOverlayMode({ on: true });
        void startFlowOverlay().catch((error) => setOverlayError(String(error)));
    }, []);

    // If Flow was opened before the game launched, auto-attach to Invisible Flow
    // the moment the game window appears (or Hari connects / first line arrives).
    useEffect(() => {
        if (!flowVisible || overlayError !== "no_game" || !readOverlayMode().on) return;
        let disposed = false;
        let checking = false;
        const tryAttach = async () => {
            if (disposed || checking || overlayRef.current || !readOverlayMode().on) return;
            checking = true;
            try {
                const found = await hasFlowOverlayGame();
                if (!disposed && found && !overlayRef.current && readOverlayMode().on) {
                    setOverlayError("");
                    await startFlowOverlay();
                }
            } catch {
                // Keep waiting quietly until the game window opens.
            } finally {
                checking = false;
            }
        };
        const timer = window.setInterval(() => void tryAttach(), 1800);
        const onStorage = (event: StorageEvent) => {
            if (event.key === null || event.key === FLOW_CAPTURE_SOURCE_KEY || event.key === FLOW_OVERLAY_TARGET_EXE_KEY) {
                void tryAttach();
            }
        };
        let unlistenLine: (() => void) | undefined;
        void listen("jl_mode_line", () => void tryAttach()).then((fn) => {
            if (disposed) fn();
            else unlistenLine = fn;
        });
        window.addEventListener("storage", onStorage);
        return () => {
            disposed = true;
            window.clearInterval(timer);
            unlistenLine?.();
            window.removeEventListener("storage", onStorage);
        };
    }, [flowVisible, overlayError]);
    useEffect(() => {
        let disposed = false;
        let unlisten: (() => void) | undefined;
        invoke<boolean>("is_jl_mode_window_open").then((open) => { if (!disposed) setFlowVisible(Boolean(open)); }).catch(() => {});
        listen<boolean>("setsuna://flow-visibility", (event) => setFlowVisible(Boolean(event.payload)))
            .then((fn) => { if (disposed) fn(); else unlisten = fn; });
        return () => {
            disposed = true;
            unlisten?.();
        };
    }, []);

    useEffect(() => {
        let unlisten: (() => void) | undefined;
        listen<string>("jl_mode_line", (event) => appendLine(event.payload)).then((fn) => { unlisten = fn; });
        invoke<string>("get_jl_mode_line").then(appendLine).catch(() => {});
        if (!flowVisible) return () => unlisten?.();
        if (localStorage.getItem(SETTINGS_KEY) !== settingsRawRef.current) {
            settingsRawRef.current = localStorage.getItem(SETTINGS_KEY) || "{}";
            setSettings(readSettings());
        }
        const settingsTimer = window.setInterval(() => {
            const raw = localStorage.getItem(SETTINGS_KEY) || "{}";
            if (raw === settingsRawRef.current) return;
            settingsRawRef.current = raw;
            setSettings(readSettings());
        }, 700);
        const lineTimer = window.setInterval(() => invoke<string>("get_jl_mode_line").then(appendLine).catch(() => {}), 900);
        return () => {
            unlisten?.();
            window.clearInterval(settingsTimer);
            window.clearInterval(lineTimer);
        };
    }, [appendLine, flowVisible]);

    useEffect(() => {
        let unlisten: (() => void) | undefined;
        listen<FlowStats>("flow_stats", (event) => setStats(event.payload)).then((fn) => { unlisten = fn; });
        return () => unlisten?.();
    }, []);

    useEffect(() => {
        let disposed = false;
        const syncTimer = () => {
            void invoke<boolean>("get_flow_timer_state")
                .then((paused) => {
                    if (!disposed) setTimerPaused(paused);
                })
                .catch(() => {});
        };
        syncTimer();
        let unlisten: (() => void) | undefined;
        listen<boolean>("flow_timer_state", (event) => {
            if (!disposed) setTimerPaused(event.payload);
        }).then((fn) => { if (disposed) fn(); else unlisten = fn; });
        return () => {
            disposed = true;
            unlisten?.();
        };
    }, []);

    const caretIndexFromPoint = useCallback((x: number, y: number) => {
        const host = textRef.current;
        if (!host) return null;
        const caretDocument = document as CaretDocument;
        const position = caretDocument.caretPositionFromPoint?.(x, y);
        const range = !position ? caretDocument.caretRangeFromPoint?.(x, y) : null;
        const node = position?.offsetNode || range?.startContainer || null;
        let offset = position?.offset ?? range?.startOffset ?? 0;
        if (!node || !host.contains(node)) return null;
        // The caret sits between characters: over the right half of a character
        // it lands after it. Use the character whose box actually contains the
        // pointer (the one after the caret, else the one before it).
        if (node.nodeType === Node.TEXT_NODE) {
            const length = node.textContent?.length || 0;
            const contains = (index: number) => {
                if (index < 0 || index >= length) return false;
                const charRange = document.createRange();
                charRange.setStart(node, index);
                charRange.setEnd(node, index + 1);
                return Array.from(charRange.getClientRects()).some((rect) =>
                    rect.width > 0 && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom);
            };
            if (!contains(offset) && contains(offset - 1)) offset -= 1;
        }
        const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        let consumed = 0;
        for (let current = walker.nextNode(); current; current = walker.nextNode()) {
            if (current === node) return consumed + offset;
            consumed += current.textContent?.length || 0;
        }
        return null;
    }, []);

    const pointTouchesText = useCallback((x: number, y: number) => {
        const host = textRef.current;
        if (!host) return false;
        const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            if (!node.textContent?.trim()) continue;
            const range = document.createRange();
            range.selectNodeContents(node);
            for (const rect of Array.from(range.getClientRects())) {
                if (x >= rect.left - 3 && x <= rect.right + 3 && y >= rect.top - 3 && y <= rect.bottom + 3) {
                    return true;
                }
            }
        }
        return false;
    }, []);

    const selectMatch = useCallback((start: number, length: number) => {
        const host = textRef.current;
        const selection = window.getSelection();
        if (!host || !selection || start < 0 || length <= 0) return null;
        const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
        let consumed = 0;
        let startNode: Node | null = null;
        let endNode: Node | null = null;
        let startOffset = 0;
        let endOffset = 0;
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const nodeLength = node.textContent?.length || 0;
            if (!startNode && consumed + nodeLength > start) {
                startNode = node;
                startOffset = start - consumed;
            }
            if (startNode && consumed + nodeLength >= start + length) {
                endNode = node;
                endOffset = start + length - consumed;
                break;
            }
            consumed += nodeLength;
        }
        if (!startNode || !endNode) return null;
        const range = document.createRange();
        range.setStart(startNode, startOffset);
        range.setEnd(endNode, endOffset);
        selection.removeAllRanges();
        selection.addRange(range);
        return range.getBoundingClientRect();
    }, []);

    const showLookup = useCallback(async (result: CursorLookupResult, fallbackX: number, fallbackY: number) => {
        if (!result?.entries?.length || !result.word) return;
        const key = `${historyIndexRef.current}|${result.match_start}|${result.match_len}|${result.word}`;
        if (key === lastLookupRef.current) return;
        lastLookupRef.current = key;
        const rect = selectMatch(result.match_start, result.match_len) || new DOMRect(fallbackX, fallbackY, 1, 1);
        const payload: Omit<LookupData, "rect"> = {
            entries: result.entries,
            word: result.word,
            sentence: currentLine,
            source: "internal",
        };
        // Screen position of the word; the backend fits the lookup window
        // under it (or above when there is no room) within the monitor.
        // Place the lookup under (or above) the whole Flow card, not just under
        // the word, so it never covers the line being scanned.
        const card = document.querySelector(".flow-card")?.getBoundingClientRect();
        const anchor = {
            x: window.screenX + rect.left,
            top: window.screenY + (card?.top ?? rect.top),
            bottom: window.screenY + (card?.bottom ?? rect.bottom),
        };
        await invoke("show_jl_lookup_window", { payload, anchor });
        lookupShownRef.current = true;
        activityRef.current = performance.now();
    }, [currentLine, selectMatch]);

    const runLookupAt = useCallback(async (x: number, y: number, explicitCursor?: number) => {
        if (!currentLine) return;
        const cursor = explicitCursor ?? caretIndexFromPoint(x, y);
        if (cursor === null || cursor < 0) return;
        const serial = ++lookupSerialRef.current;
        try {
            const result = await invoke<CursorLookupResult>("scan_cursor", { sentence: currentLine, cursor });
            if (serial !== lookupSerialRef.current) return;
            await showLookup(result, x, y);
        } catch {
            // No dictionary result is a normal state while moving over punctuation.
        }
    }, [caretIndexFromPoint, currentLine, showLookup]);

    useEffect(() => {
        lastLookupRef.current = "";
        if (overlayRef.current || !currentLine || settings.jlModeAutoLookupFirstWord !== true || historyIndex !== backlog.length - 1) return;
        const first = currentLine.search(/[A-Za-z\u3040-\u30ff\u3400-\u9fff]/);
        if (first >= 0) window.setTimeout(() => void runLookupAt(30, 44, first), 80);
    }, [currentLine, historyIndex, backlog.length, settings.jlModeAutoLookupFirstWord, runLookupAt]);

    const collapse = useCallback(() => {
        if (collapsedRef.current) return;
        hideLookup();
        const card = document.querySelector(".flow-card")?.getBoundingClientRect();
        const bubbleX = card ? card.right - BUBBLE_SIZE - 10 : window.innerWidth - BUBBLE_SIZE;
        const bubbleY = card ? card.top + 10 : 0;
        collapsedRef.current = true;
        setUnseen(0);
        setAppearanceOpen(false);
        setCollapsed(true);
        const detached = readSettings().jlModeBubbleDetached === true;
        const home = detached ? readBubbleHome() : null;
        void invoke("set_flow_collapsed", { collapsed: true, bubbleX, bubbleY, detached, homeX: home?.x, homeY: home?.y }).catch(() => {
            collapsedRef.current = false;
            setCollapsed(false);
        });
    }, [hideLookup]);

    const expand = useCallback(() => {
        if (!collapsedRef.current) return;
        collapsedRef.current = false;
        activityRef.current = performance.now();
        const rememberHome = async () => {
            // A bubble with its own place comes back there next time.
            if (!windowApi || readSettings().jlModeBubbleDetached !== true) return;
            const [position, scale] = await Promise.all([windowApi.outerPosition(), windowApi.scaleFactor()]);
            localStorage.setItem(BUBBLE_HOME_KEY, JSON.stringify({ x: position.x / scale, y: position.y / scale }));
        };
        void rememberHome()
            .catch(() => {})
            .then(() => invoke("set_flow_collapsed", { collapsed: false }))
            .catch(() => {})
            .finally(() => setCollapsed(false));
    }, []);

    // A reloaded page must not stay tiny; opening Flow again shows it whole.
    useEffect(() => {
        void invoke("set_flow_collapsed", { collapsed: false }).catch(() => {});
        let unlistenVisible: (() => void) | undefined;
        let unlistenHidden: (() => void) | undefined;
        listen<boolean>("setsuna://flow-visibility", (event) => { if (event.payload) expand(); }).then((fn) => { unlistenVisible = fn; });
        listen("jl_lookup_hidden", () => {
            // Closed from outside too (a tap on the game): drop the word highlight.
            lookupShownRef.current = false;
            lastLookupRef.current = "";
            window.getSelection()?.removeAllRanges();
            activityRef.current = performance.now();
        }).then((fn) => { unlistenHidden = fn; });
        return () => {
            unlistenVisible?.();
            unlistenHidden?.();
        };
    }, [expand]);

    // Auto-collapse after a while without lookups. It waits while a lookup is
    // open, the opacity popover is open or a mouse rests over the window.
    useEffect(() => {
        if (!flowVisible || !autoCollapse || collapsed || appearanceOpen || showBubbleHint) return;
        activityRef.current = performance.now();
        const timer = window.setInterval(() => {
            if (collapsedRef.current || lookupShownRef.current || mouseInsideRef.current) return;
            if (performance.now() - activityRef.current >= collapseDelayMs) collapse();
        }, 400);
        return () => window.clearInterval(timer);
    }, [flowVisible, autoCollapse, collapsed, appearanceOpen, showBubbleHint, collapseDelayMs, collapse]);

    // Finger drag (and the bubble, also with a mouse). Moving: the grabbed
    // point must stay under the finger, so each step moves the window by the
    // finger's offset from that point in window (client) coordinates. screenX
    // is not used: while the window moves, Chromium reports it against the old
    // window position for a moment and the window jumped back and forth.
    // Events hit-tested before the last move landed are dropped for the same
    // reason. Resizing keeps the window origin, so client deltas are exact.
    type Drag = {
        id: number; mode: "move" | "resize"; onTap?: () => void; moved: boolean;
        grabX: number; grabY: number; lastX: number; lastY: number;
        busy: boolean; settledAt: number; pending: { x: number; y: number; t: number } | null;
    };
    const flushNudge = useCallback(() => {
        const nudge = nudgeRef.current;
        if (nudge.busy || (!nudge.dw && !nudge.dh)) return;
        const { dw, dh } = nudge;
        nudge.dw = 0; nudge.dh = 0;
        nudge.busy = true;
        void invoke("nudge_flow_window", { dx: 0, dy: 0, dw, dh })
            .catch(() => {})
            .finally(() => {
                nudge.busy = false;
                flushNudge();
            });
    }, []);
    const pumpMove = (drag: Drag) => {
        if (drag.busy || !drag.pending) return;
        const next = drag.pending;
        drag.pending = null;
        if (next.t < drag.settledAt) return;
        const dx = next.x - drag.grabX;
        const dy = next.y - drag.grabY;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
        drag.busy = true;
        void invoke("nudge_flow_window", { dx, dy, dw: 0, dh: 0 })
            .catch(() => {})
            .finally(() => {
                drag.busy = false;
                drag.settledAt = performance.now();
                if (dragRef.current === drag) pumpMove(drag);
            });
    };
    const startDrag = (event: React.PointerEvent<HTMLElement>, mode: "move" | "resize", onTap?: () => void) => {
        if (event.button !== 0) return;
        try { event.currentTarget.setPointerCapture(event.pointerId); } catch { /* pointer already gone */ }
        dragRef.current = {
            id: event.pointerId, mode, onTap, moved: false,
            grabX: event.clientX, grabY: event.clientY, lastX: event.clientX, lastY: event.clientY,
            busy: false, settledAt: 0, pending: null,
        };
    };
    const moveDrag = (event: React.PointerEvent<HTMLElement>) => {
        const drag = dragRef.current;
        if (!drag || drag.id !== event.pointerId) return;
        if (!drag.moved && Math.hypot(event.clientX - drag.grabX, event.clientY - drag.grabY) < 6) return;
        drag.moved = true;
        activityRef.current = performance.now();
        if (drag.mode === "resize") {
            const nudge = nudgeRef.current;
            nudge.dw += event.clientX - drag.lastX;
            nudge.dh += event.clientY - drag.lastY;
            drag.lastX = event.clientX;
            drag.lastY = event.clientY;
            flushNudge();
            return;
        }
        drag.pending = { x: event.clientX, y: event.clientY, t: event.timeStamp };
        pumpMove(drag);
    };
    const endDrag = (event: React.PointerEvent<HTMLElement>) => {
        const drag = dragRef.current;
        if (!drag || drag.id !== event.pointerId) return;
        dragRef.current = null;
        if (!drag.moved && event.type === "pointerup") drag.onTap?.();
    };
    const dragHandlers = (mode: "move" | "resize", onTap?: () => void) => ({
        onPointerDown: (event: React.PointerEvent<HTMLElement>) => startDrag(event, mode, onTap),
        onPointerMove: moveDrag,
        onPointerUp: endDrag,
        onPointerCancel: endDrag,
    });

    const changeFont = (delta: number) => {
        persistSettings({ jlModeFontSize: clamp((Number(settings.jlModeFontSize) || 42) + delta, 12, 160) });
    };

    const navigate = (delta: number) => {
        hideLookup();
        setHistoryIndex((index) => {
            const next = clamp(index + delta, 0, Math.max(0, backlogRef.current.length - 1));
            if (next >= backlogRef.current.length - 1) setNewCount(0);
            return next;
        });
    };

    const showBarSoon = () => {
        window.clearTimeout(barTimerRef.current);
        barTimerRef.current = window.setTimeout(() => setBarVisible(true), 140);
    };
    const hideBarSoon = () => {
        window.clearTimeout(barTimerRef.current);
        barTimerRef.current = window.setTimeout(() => setBarVisible(false), 650);
    };
    useEffect(() => () => window.clearTimeout(barTimerRef.current), []);

    const goLatest = () => {
        hideLookup();
        setFrozen(false);
        setNewCount(0);
        setHistoryIndex(Math.max(0, backlogRef.current.length - 1));
    };

    // Mouse wheel over the window walks through the lines; Ctrl+wheel resizes text.
    const onWheel = (event: React.WheelEvent) => {
        if (event.ctrlKey) {
            event.preventDefault();
            changeFont(event.deltaY > 0 ? -2 : 2);
            return;
        }
        const text = textRef.current;
        // Let a long line scroll first; switch lines only at its edges.
        if (text && text.scrollHeight > text.clientHeight + 2) {
            const atTop = text.scrollTop <= 0;
            const atBottom = text.scrollTop + text.clientHeight >= text.scrollHeight - 2;
            if ((event.deltaY < 0 && !atTop) || (event.deltaY > 0 && !atBottom)) return;
        }
        const now = performance.now();
        const wheel = wheelRef.current;
        if (now - wheel.at > 400) wheel.delta = 0;
        wheel.at = now;
        wheel.delta += event.deltaY;
        if (Math.abs(wheel.delta) < 60) return;
        navigate(wheel.delta > 0 ? 1 : -1);
        wheel.delta = 0;
    };

    const copyCurrent = async () => {
        if (!currentLine) return;
        try { await writeText(currentLine); } catch { await navigator.clipboard.writeText(currentLine); }
        setCopied(true);
        window.setTimeout(() => setCopied(false), 900);
    };

    const toggleTimer = () => {
        const optimisticState = !timerPaused;
        setTimerPaused(optimisticState);
        void invoke<boolean>("toggle_flow_timer")
            .then(setTimerPaused)
            .catch(() => setTimerPaused(!optimisticState));
    };

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") { hideLookup(); return; }
            if (event.ctrlKey && event.key === "ArrowUp") { event.preventDefault(); navigate(-1); }
            if (event.ctrlKey && event.key === "ArrowDown") { event.preventDefault(); navigate(1); }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [backlog.length, hideLookup]);

    const isEn = language === "en";
    const L = (en: string, ru: string) => (isEn ? en : ru);
    const isLive = historyIndex >= backlog.length - 1;
    const counter = backlog.length > 0 ? `${historyIndex + 1} / ${backlog.length}` : "0 / 0";
    const controlsVisible = settings.jlModeShowControls !== false;
    const running = stats ? stats.running : !timerPaused;
    const speedText = (() => {
        if (!stats || stats.time < 60) return "";
        const amount = stats.speedMetric === "words" ? stats.words : stats.speedMetric === "sentences" ? stats.sentences : stats.chars;
        const perMinute = stats.speedTimeframe === "minute";
        const value = Math.round((amount / stats.time) * (perMinute ? 60 : 3600));
        const unit = stats.speedMetric === "words" ? L("words", "слов") : stats.speedMetric === "sentences" ? L("sent.", "предл.") : L("ch", "с");
        return `${value.toLocaleString(isEn ? "en-US" : "ru-RU")} ${unit}/${perMinute ? L("min", "мин") : L("h", "ч")}`;
    })();
    const charsText = stats ? `${Math.round(stats.chars).toLocaleString(isEn ? "en-US" : "ru-RU")} ${L("chars", "симв.")}` : "";

    if (collapsed) {
        return (
            <button
                type="button"
                key={bubblePing}
                className={`flow-bubble${bubblePing ? " is-ping" : ""}`}
                title={L("Show Flow", "Показать Flow")}
                aria-label={L("Show Flow", "Показать Flow")}
                {...dragHandlers("move", expand)}
            >
                <span aria-hidden="true">刹</span>
                {unseen > 0 && <i className="flow-bubble-dot" aria-hidden="true" />}
            </button>
        );
    }

    return (
        <main
            className={`flow-shell${isLive ? "" : " is-history"}${frozen ? " is-pinned" : ""}${controlsVisible ? "" : " no-controls"}${barVisible || appearanceOpen || touch ? " is-bar" : ""}${touch ? " is-touch" : ""}`}
            data-flash={flashKey}
            onWheel={(event) => { markActivity(); onWheel(event); }}
            onPointerDown={markActivity}
            onPointerMove={(event) => { if (event.pointerType === "mouse") markActivity(); }}
            onPointerEnter={(event) => { if (event.pointerType === "mouse") mouseInsideRef.current = true; }}
            onPointerLeave={(event) => { if (event.pointerType === "mouse") mouseInsideRef.current = false; }}
        >
            {controlsVisible && (
                <header
                    className="flow-bar"
                    data-tauri-drag-region
                    onMouseEnter={() => { window.clearTimeout(barTimerRef.current); setBarVisible(true); }}
                    onMouseLeave={hideBarSoon}
                    onPointerDown={(event) => {
                        if (event.pointerType !== "touch" || (event.target as HTMLElement).closest("button")) return;
                        startDrag(event, "move");
                    }}
                    onPointerMove={moveDrag}
                    onPointerUp={endDrag}
                    onPointerCancel={endDrag}
                >
                    <div className="flow-group" >
                        <button onClick={() => navigate(-1)} disabled={historyIndex <= 0} title={L("Previous line (wheel up)", "Предыдущая строка (колесо вверх)")}>‹</button>
                        <span className="flow-counter">{counter}</span>
                        <button onClick={() => navigate(1)} disabled={isLive} title={L("Next line (wheel down)", "Следующая строка (колесо вниз)")}>›</button>
                    </div>
                    <button className={`flow-timer${running ? " is-running" : ""}`} onClick={toggleTimer} title={running ? L("Pause the reading timer", "Остановить таймер чтения") : L("Start the reading timer", "Запустить таймер чтения")}>
                        <span aria-hidden="true">{running ? "❚❚" : "▶"}</span>
                        {stats ? formatClock(stats.time) : (running ? L("Running", "Идёт") : L("Start", "Старт"))}
                    </button>
                    {(charsText || speedText) && (
                        <span className="flow-stats" data-tauri-drag-region>
                            {charsText}{charsText && speedText ? " · " : ""}{speedText && <b>{speedText}</b>}
                        </span>
                    )}
                    <span className="flow-spacer" data-tauri-drag-region />
                    <div className="flow-group">
                        <button className={frozen ? "active" : ""} onClick={() => setFrozen((value) => !value)} title={L("Pin this line", "Закрепить строку")}><IconPin /></button>
                        <button onClick={copyCurrent} title={L("Copy line", "Копировать строку")}>{copied ? "✓" : "⧉"}</button>
                    </div>
                    <div className="flow-group">
                        <button onClick={() => changeFont(-2)} title={L("Smaller text (Ctrl+wheel)", "Меньше текст (Ctrl+колесо)")}>A−</button>
                        <button onClick={() => changeFont(2)} title={L("Larger text (Ctrl+wheel)", "Больше текст (Ctrl+колесо)")}>A+</button>
                        <button
                            className={appearanceOpen ? "active" : ""}
                            onClick={(event) => { event.stopPropagation(); setAppearanceOpen((value) => !value); }}
                            title={L("Background opacity", "Прозрачность фона")}
                        >◐</button>
                    </div>
                    <div className="flow-group">
                        <button onClick={layOnGame} title={L(`Lie on the game's own text, invisible: click words right in the game (${readOverlayMode().hotkey} opens the in-game overlay)`, `Лечь на текст в игре и стать невидимым: слова кликаются прямо в игре (${readOverlayMode().hotkey} открывает игровой оверлей)`)}>
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 8V5h3M17 5h3v3M20 16v3h-3M7 19H4v-3M8 10h8M8 14h5" /></svg>
                        </button>
                        <button className="flow-collapse-btn" onClick={collapse} title={L("Fold into a bubble (tap it to bring Flow back)", "Свернуть в пузырь (тап по нему вернёт Flow)")}>
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="12" cy="12" r="5.5" /></svg>
                        </button>
                        <button onClick={() => { if (windowApi) void windowApi.minimize(); }} title={L("Minimize", "Свернуть")}>−</button>
                        <button className="danger" onClick={() => void invoke("close_jl_mode_window")} title={L("Close Flow", "Закрыть Flow")}>×</button>
                    </div>
                </header>
            )}

            {controlsVisible && (
                <div className="flow-bar-zone" onMouseEnter={showBarSoon} onMouseLeave={hideBarSoon} aria-hidden="true">
                    <span className="flow-bar-grip" />
                </div>
            )}
            <section className="flow-card">
                <div
                    ref={textRef}
                    key={`${historyIndex}|${flashKey}`}
                    className={`flow-text ${currentLine ? "" : "empty"}`}
                    onMouseMove={(event) => {
                        if (!canHover || !currentLine) return;
                        if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
                        const x = event.clientX;
                        const y = event.clientY;
                        if (!pointTouchesText(x, y)) {
                            // Resting on empty space for a while puts the lookup away.
                            if (!emptyHoverTimerRef.current) {
                                emptyHoverTimerRef.current = window.setTimeout(() => {
                                    emptyHoverTimerRef.current = 0;
                                    hideLookup();
                                }, 1200);
                            }
                            return;
                        }
                        window.clearTimeout(emptyHoverTimerRef.current);
                        emptyHoverTimerRef.current = 0;
                        hoverTimerRef.current = window.setTimeout(() => void runLookupAt(x, y), scanDelay);
                    }}
                    onMouseLeave={() => {
                        if (hoverTimerRef.current !== null) window.clearTimeout(hoverTimerRef.current);
                        window.clearTimeout(emptyHoverTimerRef.current);
                        emptyHoverTimerRef.current = 0;
                    }}
                    onPointerDown={(event) => {
                        swipeRef.current = event.pointerType === "touch" && event.isPrimary
                            ? { id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now() }
                            : null;
                    }}
                    onPointerUp={(event) => {
                        // A sideways swipe walks the lines: left to the newer one, right to the older.
                        const start = swipeRef.current;
                        swipeRef.current = null;
                        if (!start || start.id !== event.pointerId) return;
                        const dx = event.clientX - start.x;
                        const dy = event.clientY - start.y;
                        if (isTapGesture(dx, dy, performance.now() - start.at)) return;
                        if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.4 && performance.now() - start.at < 700) {
                            navigate(dx < 0 ? 1 : -1);
                        }
                    }}
                    onPointerCancel={() => { swipeRef.current = null; }}
                    onClick={(event) => {
                        setAppearanceOpen(false);
                        if (!canClick || !pointTouchesText(event.clientX, event.clientY)) {
                            hideLookup();
                            return;
                        }
                        void runLookupAt(event.clientX, event.clientY);
                    }}
                >
                    {currentLine || L("Waiting for text from the game…", "Жду текст из игры…")}
                </div>

                {showBubbleHint && (
                    <div className="flow-hint" role="note">
                        <span>
                            {L(
                                `With no lookups for ${collapseDelayMs / 1000} s Flow folds into a bubble so the game gets its taps back. Tap the bubble to bring Flow back; drag it to move it. Delay, a bubble with its own place, or off: ◐ here or Settings → Flow.`,
                                `Если ${collapseDelayMs / 1000} с ничего не лукапить, Flow свернётся в пузырь, чтобы игра снова получала касания. Тап по пузырю вернёт окно, перетаскивание двигает его. Время, отдельное место для пузыря или выключить: ◐ здесь или Настройки → Flow.`,
                            )}
                        </span>
                        <button type="button" onClick={(event) => { event.stopPropagation(); dismissBubbleHint(); }}>{L("Got it", "Понятно")}</button>
                    </div>
                )}

                {overlayError && (
                    <div className="flow-hint" role="alert">
                        <span>
                            {overlayError === "no_game"
                                ? L("Waiting for the game window to start Invisible Flow automatically…", "Жду окно игры — как только откроешь игру, бесшовный Flow включится сам…")
                                : overlayError}
                        </span>
                        {overlayError === "no_game" && (
                            <button type="button" onClick={(event) => { event.stopPropagation(); layOnGame(); }}>{L("Retry", "Проверить")}</button>
                        )}
                        <button type="button" onClick={(event) => { event.stopPropagation(); setOverlayError(""); }}>{L("Stay here", "Остаться в окне")}</button>
                    </div>
                )}

                {/* Always-visible corner status: reading time, and where in the history you are. */}
                <div className="flow-status" aria-hidden="true">
                    {!isLive && <span className="flow-status-history">{L("History", "История")} {counter}</span>}
                    {stats && (
                        <span className={`flow-status-timer${running ? " is-running" : ""}`}>
                            <i />{formatClock(stats.time)}
                        </span>
                    )}
                </div>

                {!isLive && (
                    <button type="button" className="flow-latest" onClick={goLatest} title={L("Back to the newest line", "Вернуться к последней строке")}>
                        <span aria-hidden="true">↓</span>
                        {newCount > 0 ? L(`Latest · +${newCount}`, `К последней · +${newCount}`) : L("Latest", "К последней")}
                    </button>
                )}

                {appearanceOpen && (
                    <section className="flow-appearance" onMouseDown={(event) => event.stopPropagation()}>
                        <div className="flow-appearance-label">
                            <span>{L("Background", "Фон")}</span>
                            <strong>{clamp(Number(settings.jlModeOpacity) || 72, 5, 100)}%</strong>
                        </div>
                        <input
                            type="range"
                            min="5"
                            max="100"
                            step="1"
                            value={clamp(Number(settings.jlModeOpacity) || 72, 5, 100)}
                            onChange={(event) => persistSettings({ jlModeOpacity: Number(event.target.value) })}
                            aria-label={L("Background opacity", "Прозрачность фона")}
                        />
                        <label className="flow-appearance-check">
                            <input
                                type="checkbox"
                                checked={autoCollapse}
                                onChange={(event) => persistSettings({ jlModeAutoCollapse: event.target.checked })}
                            />
                            <span>{L("Fold into a bubble when idle", "Сворачивать в пузырь без лукапов")}</span>
                        </label>
                        {autoCollapse && (
                            <div className="flow-appearance-delays" role="radiogroup" aria-label={L("After", "Через")}>
                                {[3, 6, 10, 20].map((seconds) => (
                                    <button
                                        key={seconds}
                                        type="button"
                                        role="radio"
                                        aria-checked={collapseDelayMs === seconds * 1000}
                                        className={collapseDelayMs === seconds * 1000 ? "active" : ""}
                                        onClick={() => persistSettings({ jlModeAutoCollapseDelay: seconds })}
                                    >{L(`${seconds} s`, `${seconds} с`)}</button>
                                ))}
                            </div>
                        )}
                        {autoCollapse && (
                            <label className="flow-appearance-check" title={L("Off: the bubble appears where Flow was and Flow opens around it. On: the bubble remembers its own place and Flow opens where it was.", "Выкл.: пузырь появляется на месте окна, и окно открывается вокруг него. Вкл.: у пузыря своё место, а окно открывается там, где было.")}>
                                <input
                                    type="checkbox"
                                    checked={bubbleDetached}
                                    onChange={(event) => persistSettings({ jlModeBubbleDetached: event.target.checked })}
                                />
                                <span>{L("The bubble has its own place", "У пузыря своё место")}</span>
                            </label>
                        )}
                    </section>
                )}

                {(["North", "East", "South", "West", "NorthWest", "NorthEast", "SouthWest", "SouthEast"] as ResizeEdge[]).map((edge) => (
                    <div key={edge} className={`jl-resize ${edge.toLowerCase()}`} onMouseDown={() => { if (windowApi) void windowApi.startResizeDragging(edge); }} />
                ))}
                {touch && (
                    <div className="flow-resize-grip" aria-label={L("Resize", "Размер")} {...dragHandlers("resize")}>
                        <svg viewBox="0 0 16 16" aria-hidden="true"><path d="M14 6 6 14M14 11l-3 3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" /></svg>
                    </div>
                )}
            </section>
        </main>
    );
}

const hexToRgb = (hex: string) => {
    const clean = hex.replace("#", "").trim();
    const full = clean.length === 3 ? clean.split("").map((char) => char + char).join("") : clean;
    const value = Number.parseInt(full, 16);
    if (!Number.isFinite(value)) return "5, 5, 5";
    return `${(value >> 16) & 255}, ${(value >> 8) & 255}, ${value & 255}`;
};

createRoot(document.getElementById("root")!).render(<JlWindow />);
