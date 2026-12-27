import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { invoke } from "@tauri-apps/api/core";
import { emit, listen } from "@tauri-apps/api/event";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import type { AppSettings } from "../../components/SettingsModal";
import Lookuper, { type DictEntry, type LookupData } from "../../components/Lookuper";
import type { CaptureSourceBinding } from "../../utils/constants";
import { getDecks } from "../../utils/anki";
import type { FlowTabContext } from "../../utils/flowCaptureSource";
import {
    aiErrorText,
    aiExplainPrompt,
    aiMemoryPrompt,
    aiSystemPrompt,
    readAiConnection,
    readAiPromptSettings,
    sendAiChat,
    type AiMemoryItem,
} from "../../utils/aiAssistant";
import {
    createBoardNote,
    filterBoardNotes,
    type BoardNoteKind,
    type TabBoardNote,
} from "../board/boardTypes";
import KeybindRecorder from "./KeybindRecorder";
import {
    getFlowOcrStatus,
    openFlowOcrLanguageSettings,
    OVERLAY_OCR_HOTKEY_PRESETS,
    readPersistedHudState,
    resolveEffectiveOcrRegion,
    resolveEffectiveOverlayHotkey,
    resolveOverlayTabKey,
    rowBoxes,
    savePersistedHudState,
    updateGameOcrRegion,
    updateGlobalOverlayHotkey,
    updateOverlayOcrMode,
    updateWindowOverlayHotkey,
    type FlowOcrStatus,
    type OcrEnginePref,
    type OcrMode,
    type OcrRegion,
    type OverlayMode,
    type OverlayView,
    type PersistedHudPanel,
} from "./overlayModel";
import "./FlowOverlayHud.css";

export type FlowOverlayStats = {
    tabName: string;
    chars: number;
    words: number;
    sentences: number;
    time: number;
    running: boolean;
    speedMetric: "chars" | "words" | "sentences";
    speedTimeframe: "minute" | "hour";
};

type HudPanel = PersistedHudPanel;
type CursorLookupResult = { entries: DictEntry[]; match_start: number; match_len: number; word: string };
type CaretDocument = Document & {
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null;
    caretRangeFromPoint?: (x: number, y: number) => Range | null;
};

export type OverlayAiMsg = {
    id: string;
    role: "user" | "assistant";
    content: string;
    displayText?: string;
    error?: string;
    streaming?: boolean;
};

const formatClock = (seconds: number) => {
    const total = Math.max(0, Math.floor(seconds));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const sec = total % 60;
    return `${h > 0 ? `${h}:` : ""}${String(m).padStart(h > 0 ? 2 : 1, "0")}:${String(sec).padStart(2, "0")}`;
};

const formatWallTime = (date: Date) =>
    `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

const renderInlineMd = (text: string, keyBase: string): ReactNode[] => {
    const out: ReactNode[] = [];
    const pattern = /(\*\*[^*]+\*\*|`[^`]+`|\*[^*\s][^*]*\*)/g;
    let last = 0;
    let match: RegExpExecArray | null;
    let idx = 0;
    while ((match = pattern.exec(text))) {
        if (match.index > last) out.push(text.slice(last, match.index));
        const token = match[0];
        if (token.startsWith("**")) out.push(<strong key={`${keyBase}-${idx++}`}>{token.slice(2, -2)}</strong>);
        else if (token.startsWith("`")) out.push(<code key={`${keyBase}-${idx++}`}>{token.slice(1, -1)}</code>);
        else out.push(<em key={`${keyBase}-${idx++}`}>{token.slice(1, -1)}</em>);
        last = match.index + token.length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
};

const renderMarkdown = (raw: string): ReactNode => {
    const lines = raw.replace(/\r\n?/g, "\n").split("\n");
    const blocks: ReactNode[] = [];
    let list: string[] = [];
    const flushList = (key: string) => {
        if (!list.length) return;
        blocks.push(
            <ul key={key}>
                {list.map((item, i) => <li key={`${key}-${i}`}>{renderInlineMd(item, `${key}-${i}`)}</li>)}
            </ul>,
        );
        list = [];
    };
    lines.forEach((line, index) => {
        const trimmed = line.trim();
        if (!trimmed) {
            flushList(`ul-${index}`);
            return;
        }
        if (/^#{1,4}\s+/.test(trimmed)) {
            flushList(`ul-${index}`);
            blocks.push(<h3 key={`h-${index}`}>{renderInlineMd(trimmed.replace(/^#{1,4}\s+/, ""), `h-${index}`)}</h3>);
            return;
        }
        if (/^[-*•]\s+/.test(trimmed)) {
            list.push(trimmed.replace(/^[-*•]\s+/, ""));
            return;
        }
        flushList(`ul-${index}`);
        blocks.push(<p key={`p-${index}`}>{renderInlineMd(trimmed, `p-${index}`)}</p>);
    });
    flushList("ul-end");
    return <div className="fo-ai-md">{blocks}</div>;
};

const caretOffsetInElement = (host: HTMLElement, x: number, y: number): number | null => {
    const doc = document as CaretDocument;
    const pos = doc.caretPositionFromPoint?.(x, y);
    const range = !pos ? doc.caretRangeFromPoint?.(x, y) : null;
    const node = pos?.offsetNode || range?.startContainer || null;
    let offset = pos?.offset ?? range?.startOffset ?? 0;
    if (!node || !host.contains(node)) return null;
    if (node.nodeType === Node.TEXT_NODE) {
        const len = node.textContent?.length || 0;
        const contains = (idx: number) => {
            if (idx < 0 || idx >= len) return false;
            const r = document.createRange();
            r.setStart(node, idx);
            r.setEnd(node, idx + 1);
            return Array.from(r.getClientRects()).some(
                (rect) => rect.width > 0 && x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom,
            );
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
};

interface FlowOverlayHudProps {
    view: OverlayView;
    mode: OverlayMode;
    settings: AppSettings;
    stats: FlowOverlayStats | null;
    timerPaused: boolean;
    tabContext: FlowTabContext | null;
    captureSource: CaptureSourceBinding | null;
    effectiveAnkiDeck: string;
    english: boolean;
    aiMessages: OverlayAiMsg[];
    onChangeAiMessages: (updater: OverlayAiMsg[] | ((prev: OverlayAiMsg[]) => OverlayAiMsg[])) => void;
    onClose: () => void;
    onReplaceMode: (next: OverlayMode) => void;
    onUpdateMode: (patch: Partial<OverlayMode>) => void;
    onUpdateSetting: (patch: Partial<AppSettings>) => void;
    onToggleTimer: () => void;
    onRescan: () => void;
    onSwitchToUsualWindow: () => void;
    onShowMain: (openAiSettings?: boolean) => void;
    onCloseFlow: () => void;
}

export default function FlowOverlayHud({
    view,
    mode,
    settings,
    stats,
    timerPaused,
    tabContext,
    captureSource,
    effectiveAnkiDeck,
    english,
    aiMessages,
    onChangeAiMessages,
    onClose,
    onReplaceMode,
    onUpdateMode,
    onUpdateSetting,
    onToggleTimer,
    onRescan,
    onSwitchToUsualWindow,
    onShowMain,
    onCloseFlow,
}: FlowOverlayHudProps) {
    const L = useCallback((en: string, ru: string) => (english ? en : ru), [english]);
    const tabStateKey = resolveOverlayTabKey(tabContext?.tabUid, tabContext?.tabId);
    const fallbackTabId = tabContext?.tabId ?? null;
    const defaultFontSize = Math.max(14, Math.min(42, Number(settings.fontSize) || 22));
    const initialHud = useMemo(
        () => readPersistedHudState(tabStateKey, fallbackTabId),
        [tabStateKey, fallbackTabId],
    );

    // Remember open panel, binding inspector, font size & board filter per tab
    // across overlay closes AND full Setsuna restarts.
    const [panel, setPanelState] = useState<HudPanel>(initialHud.panel);
    const [inspectBinding, setInspectBindingState] = useState(initialHud.inspectBinding);
    const [pickingOcrRegion, setPickingOcrRegion] = useState(false);
    const [dragStart, setDragStart] = useState<{ x: number; y: number } | null>(null);
    const [dragNow, setDragNow] = useState<{ x: number; y: number } | null>(null);
    const [ocrStatus, setOcrStatus] = useState<FlowOcrStatus | null>(null);
    const [opacityMenuOpen, setOpacityMenuOpen] = useState(false);
    const [search, setSearch] = useState("");
    const [copiedKey, setCopiedKey] = useState("");
    const [recordingKeybind, setRecordingKeybind] = useState(false);
    const [tabFontSize, setTabFontSizeState] = useState(() => initialHud.tabFontSize ?? defaultFontSize);
    const [boardFilter, setBoardFilterState] = useState<BoardNoteKind | "all">(initialHud.boardFilter);
    const tabScrollRef = useRef<HTMLDivElement>(null);

    // Sync persisted panel state whenever the active tab changes.
    useEffect(() => {
        const saved = readPersistedHudState(tabStateKey, fallbackTabId);
        setPanelState(saved.panel);
        setInspectBindingState(saved.inspectBinding);
        setTabFontSizeState(saved.tabFontSize ?? defaultFontSize);
        setBoardFilterState(saved.boardFilter);
    }, [tabStateKey, fallbackTabId, defaultFontSize]);

    const setPanel = useCallback((next: HudPanel | ((curr: HudPanel) => HudPanel)) => {
        setPanelState((curr) => {
            const resolved = typeof next === "function" ? next(curr) : next;
            savePersistedHudState(tabStateKey, { panel: resolved }, fallbackTabId);
            return resolved;
        });
    }, [tabStateKey, fallbackTabId]);

    const setInspectBinding = useCallback((next: boolean | ((curr: boolean) => boolean)) => {
        setInspectBindingState((curr) => {
            const resolved = typeof next === "function" ? next(curr) : next;
            savePersistedHudState(tabStateKey, { inspectBinding: resolved }, fallbackTabId);
            return resolved;
        });
    }, [tabStateKey, fallbackTabId]);

    const setTabFontSize = useCallback((updater: (curr: number) => number) => {
        setTabFontSizeState((curr) => {
            const resolved = Math.max(14, Math.min(42, updater(curr)));
            savePersistedHudState(tabStateKey, { tabFontSize: resolved }, fallbackTabId);
            return resolved;
        });
    }, [tabStateKey, fallbackTabId]);

    const setBoardFilter = useCallback((next: BoardNoteKind | "all") => {
        setBoardFilterState(next);
        savePersistedHudState(tabStateKey, { boardFilter: next }, fallbackTabId);
    }, [tabStateKey, fallbackTabId]);

    // Embedded Setsuna Lookuper popup inside the HUD (supports BOTH click/touch tap AND Shift+hover!).
    const [lookupStack, setLookupStack] = useState<LookupData[]>([]);
    const [activeHighlight, setActiveHighlight] = useState<{ key: string; start: number; len: number } | null>(null);
    const [inlineNotice, setInlineNotice] = useState("");
    const lookupSerialRef = useRef(0);
    const lastHoverKeyRef = useRef("");
    const shiftHeldRef = useRef(false);

    const clearInlineLookup = useCallback(() => {
        setLookupStack([]);
        setActiveHighlight(null);
        lastHoverKeyRef.current = "";
    }, []);

    const renderHighlightable = useCallback((text: string, key: string): ReactNode => {
        if (!activeHighlight || activeHighlight.key !== key || activeHighlight.len <= 0) {
            return text;
        }
        const chars = Array.from(text);
        const start = Math.max(0, Math.min(chars.length, activeHighlight.start));
        const end = Math.max(start, Math.min(chars.length, start + activeHighlight.len));
        if (end <= start) return text;
        return (
            <>
                {chars.slice(0, start).join("")}
                <mark className="fo-lookup-hl">{chars.slice(start, end).join("")}</mark>
                {chars.slice(end).join("")}
            </>
        );
    }, [activeHighlight]);

    useEffect(() => {
        const nativeAlert = window.alert;
        window.alert = (msg?: unknown) => setInlineNotice(String(msg ?? ""));
        return () => { window.alert = nativeAlert; };
    }, []);

    useEffect(() => {
        if (!inlineNotice) return;
        const timer = window.setTimeout(() => setInlineNotice(""), 4500);
        return () => window.clearTimeout(timer);
    }, [inlineNotice]);

    const matchesLookupModifier = useCallback((event: { shiftKey: boolean; ctrlKey: boolean; altKey: boolean }) => {
        const hk = (settings.lookupHotkey || "Shift").toLowerCase();
        if (hk === "none") return true;
        if (hk === "control" || hk === "ctrl") return event.ctrlKey;
        if (hk === "alt") return event.altKey;
        return event.shiftKey;
    }, [settings.lookupHotkey]);

    useEffect(() => {
        const onDown = (e: KeyboardEvent) => { if (e.key === "Shift") shiftHeldRef.current = true; };
        const onUp = (e: KeyboardEvent) => { if (e.key === "Shift") { shiftHeldRef.current = false; lastHoverKeyRef.current = ""; } };
        window.addEventListener("keydown", onDown);
        window.addEventListener("keyup", onUp);
        return () => {
            window.removeEventListener("keydown", onDown);
            window.removeEventListener("keyup", onUp);
        };
    }, []);

    // Live wall clock + smooth local timer ticking while running
    const [wallClock, setWallClock] = useState(() => formatWallTime(new Date()));
    const [liveSeconds, setLiveSeconds] = useState(() => stats?.time ?? 0);
    const running = stats ? stats.running : !timerPaused;

    useEffect(() => {
        if (typeof stats?.time === "number") setLiveSeconds(stats.time);
    }, [stats?.time]);

    useEffect(() => {
        const tick = window.setInterval(() => {
            setWallClock(formatWallTime(new Date()));
            if (running) setLiveSeconds((s) => s + 1);
        }, 1000);
        return () => window.clearInterval(tick);
    }, [running]);

    // Anki deck quick switcher
    const [deckMenuOpen, setDeckMenuOpen] = useState(false);
    const [decks, setDecks] = useState<string[]>([]);
    const [decksLoading, setDecksLoading] = useState(false);

    // AI panel state (messages persisted in parent FlowOverlay per tab across overlay toggles)
    const setAiMessages = onChangeAiMessages;
    const [aiInput, setAiInput] = useState("");
    const [aiThink, setAiThink] = useState(() => localStorage.getItem("setsuna-ai-think") === "1");
    const [aiBusy, setAiBusy] = useState(false);
    const aiRequestRef = useRef<string | null>(null);
    const aiScrollRef = useRef<HTMLDivElement>(null);
    const aiMemoryRef = useRef<AiMemoryItem[]>([]);

    // Grammar Board state
    const [boardSearch, setBoardSearch] = useState("");
    const [boardFormOpen, setBoardFormOpen] = useState(false);
    const [noteTitle, setNoteTitle] = useState("");
    const [noteBody, setNoteBody] = useState("");
    const [noteExample, setNoteExample] = useState("");
    const [noteKind, setNoteKind] = useState<BoardNoteKind>("grammar");

    const ratio = window.devicePixelRatio || 1;
    const gameKey = view.gameName || "";
    const effectiveBind = resolveEffectiveOverlayHotkey(mode, gameKey);
    const effectiveOcrRegion = resolveEffectiveOcrRegion(mode, gameKey);
    const hotkeyLabel = view.hotkeyLabel || effectiveBind.hotkey;

    const refreshOcrStatus = useCallback(() => {
        void getFlowOcrStatus().then(setOcrStatus).catch(() => setOcrStatus(null));
    }, []);

    useEffect(() => {
        if (panel === "ocr" || mode.ocrEnabled) {
            refreshOcrStatus();
        }
    }, [panel, mode.ocrEnabled, refreshOcrStatus]);

    const ocrDetectedRows = useMemo(() => {
        const out: Array<{ lineIndex: number; text: string; box: { x: number; y: number; width: number; height: number } }> = [];
        (view.ocrLines || []).forEach((line, lineIndex) => {
            for (const box of rowBoxes(line.chars)) {
                out.push({ lineIndex, text: line.text, box });
            }
        });
        return out;
    }, [view.ocrLines]);

    const updateOcr = useCallback((patch: Partial<OverlayMode>) => {
        onReplaceMode(updateOverlayOcrMode(patch));
    }, [onReplaceMode]);

    const startRegionPick = () => {
        setLookupStack([]);
        setInspectBinding(false);
        setPanel(null);
        setDragStart(null);
        setDragNow(null);
        setPickingOcrRegion(true);
    };

    const finishRegionPick = (start: { x: number; y: number }, end: { x: number; y: number }) => {
        const w = Math.abs(end.x - start.x);
        const h = Math.abs(end.y - start.y);
        setDragStart(null);
        setDragNow(null);
        if (w < 24 || h < 16) return;
        const vw = Math.max(1, window.innerWidth);
        const vh = Math.max(1, window.innerHeight);
        const rect: OcrRegion = [
            Math.min(start.x, end.x) / vw,
            Math.min(start.y, end.y) / vh,
            w / vw,
            h / vh,
        ];
        onReplaceMode(updateGameOcrRegion(gameKey, rect));
        setPickingOcrRegion(false);
        setPanel("ocr");
    };

    // Only real lines from the active tab (chronological, newest at bottom — never stale lines from other tabs!).
    const tabLines = useMemo(() => {
        const base = (tabContext?.recentLines || []).map((l) => l.trim()).filter(Boolean);
        const total = Math.max(base.length, tabContext?.totalLineCount ?? base.length);
        const offset = total - base.length;
        const items = base.map((text, idx) => ({
            num: offset + idx + 1,
            text,
            liveOnly: false,
        }));
        const live = view.text.trim();
        if (live && items[items.length - 1]?.text !== live) {
            items.push({ num: total + 1, text: live, liveOnly: true });
        }
        return items;
    }, [tabContext?.recentLines, tabContext?.totalLineCount, view.text]);

    const currentLine = view.text.trim() || tabLines[tabLines.length - 1]?.text || "";

    const filteredTabLines = useMemo(() => {
        const q = search.trim().toLowerCase();
        if (!q) return tabLines;
        return tabLines.filter((item) => item.text.toLowerCase().includes(q));
    }, [tabLines, search]);

    // Auto-scroll the big Tab window to the newest line at the bottom when opened.
    useEffect(() => {
        if (panel === "tab" && !search && tabScrollRef.current) {
            tabScrollRef.current.scrollTop = tabScrollRef.current.scrollHeight;
        }
    }, [panel, tabLines.length, search]);

    const boardNotes = tabContext?.boardNotes || [];
    const filteredBoardNotes = useMemo(
        () => filterBoardNotes(boardNotes, boardSearch, boardFilter),
        [boardNotes, boardSearch, boardFilter],
    );

    const detectedRows = useMemo(() => rowBoxes(view.chars), [view.chars]);
    const bindingBounds = useMemo(() => {
        if (!detectedRows.length) return null;
        const left = Math.min(...detectedRows.map((b) => b.x));
        const top = Math.min(...detectedRows.map((b) => b.y));
        const right = Math.max(...detectedRows.map((b) => b.x + b.width));
        const bottom = Math.max(...detectedRows.map((b) => b.y + b.height));
        return { left, top, width: right - left, height: bottom - top };
    }, [detectedRows]);

    const speedText = useMemo(() => {
        const elapsed = Math.max(liveSeconds, stats?.time ?? 0);
        if (!stats || elapsed < 60) return "";
        const amount = stats.speedMetric === "words" ? stats.words : stats.speedMetric === "sentences" ? stats.sentences : stats.chars;
        const perMinute = stats.speedTimeframe === "minute";
        const value = Math.round((amount / elapsed) * (perMinute ? 60 : 3600));
        const unit = stats.speedMetric === "words" ? L("words", "слов") : stats.speedMetric === "sentences" ? L("sent.", "предл.") : L("ch", "с");
        return `${value.toLocaleString(english ? "en-US" : "ru-RU")} ${unit}/${perMinute ? L("min", "мин") : L("h", "ч")}`;
    }, [stats, liveSeconds, english, L]);

    const statusInfo = useMemo(() => {
        switch (view.status) {
            case "placed": return { dot: "is-placed", label: L("Locked on text", "На тексте") };
            case "searching": return { dot: "is-searching", label: L("Scanning…", "Ищет текст…") };
            case "missed": return { dot: "is-missed", label: L("Text not found", "Текст не найден") };
            case "waiting": return { dot: "", label: L("Waiting for hook", "Ждёт строку") };
            default: return { dot: "", label: L("Active", "Активен") };
        }
    }, [view.status, L]);

    const togglePanel = (next: Exclude<HudPanel, null>) => {
        clearInlineLookup();
        void invoke("hide_jl_lookup_window").catch(() => {});
        setInspectBinding(false);
        setPanel((curr) => (curr === next ? null : next));
    };

    const toggleInspectBinding = () => {
        clearInlineLookup();
        void invoke("hide_jl_lookup_window").catch(() => {});
        setInspectBinding((prev) => {
            const next = !prev;
            if (next) setPanel(null);
            return next;
        });
    };

    const handleRecordingChange = useCallback((active: boolean) => {
        setRecordingKeybind(active);
        void invoke("flow_overlay_pause_hotkey", { paused: active }).catch(() => {});
    }, []);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (recordingKeybind) return;
            if (event.key === "Escape") {
                event.preventDefault();
                if (pickingOcrRegion) {
                    setPickingOcrRegion(false);
                    setDragStart(null);
                    setDragNow(null);
                    setPanel("ocr");
                    return;
                }
                if (lookupStack.length > 0) {
                    clearInlineLookup();
                    return;
                }
                if (deckMenuOpen || opacityMenuOpen) {
                    setDeckMenuOpen(false);
                    setOpacityMenuOpen(false);
                    return;
                }
                onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [pickingOcrRegion, lookupStack.length, deckMenuOpen, opacityMenuOpen, recordingKeybind, onClose, clearInlineLookup, setPanel]);

    // Load tab memory for AI context once per tab.
    useEffect(() => {
        if (tabContext?.tabId == null) return;
        const key = `tab:${tabContext.tabId}`;
        void invoke<any>("ai_history_load")
            .then((data) => {
                const chats = Array.isArray(data?.chats) ? data.chats : [];
                const found = chats.find((c: any) => c?.key === key);
                aiMemoryRef.current = Array.isArray(found?.memory) ? found.memory : [];
            })
            .catch(() => {});
    }, [tabContext?.tabId]);

    // Stream AI chunks for our overlay requests only.
    useEffect(() => {
        let disposed = false;
        let stop: (() => void) | undefined;
        void listen<{ requestId: string; content?: string }>("ai://chunk", ({ payload }) => {
            if (disposed || !payload || payload.requestId !== aiRequestRef.current || !payload.content) return;
            setAiMessages((prev) =>
                prev.map((m) => (m.id === payload.requestId ? { ...m, content: m.content + payload.content } : m)),
            );
        }).then((fn) => {
            if (disposed) fn();
            else stop = fn;
        });
        return () => {
            disposed = true;
            stop?.();
        };
    }, []);

    useEffect(() => {
        if (panel === "ai" && aiScrollRef.current) {
            aiScrollRef.current.scrollTop = aiScrollRef.current.scrollHeight;
        }
    }, [aiMessages, panel]);

    const openDeckMenu = () => {
        setOpacityMenuOpen(false);
        const next = !deckMenuOpen;
        setDeckMenuOpen(next);
        if (next) {
            setDecksLoading(true);
            void getDecks(true)
                .then((list) => setDecks(list))
                .catch(() => setDecks(effectiveAnkiDeck ? [effectiveAnkiDeck] : []))
                .finally(() => setDecksLoading(false));
        }
    };

    const selectTabDeck = (deck: string | null) => {
        setDeckMenuOpen(false);
        if (tabContext?.tabId == null) return;
        void emit("setsuna://flow-action", { type: "set-tab-deck", tabId: tabContext.tabId, deck });
    };

    const copyLine = async (line: string, key: string) => {
        if (!line) return;
        try { await writeText(line); } catch { await navigator.clipboard.writeText(line); }
        setCopiedKey(key);
        window.setTimeout(() => setCopiedKey((curr) => (curr === key ? "" : curr)), 1100);
    };

    const runInlineLookup = useCallback(async (host: HTMLElement, clientX: number, clientY: number, line: string, lineKey: string, dedupHover: boolean) => {
        const offset = caretOffsetInElement(host, clientX, clientY);
        if (offset === null) return;
        const hoverKey = `${lineKey}|${offset}`;
        if (dedupHover && hoverKey === lastHoverKeyRef.current) return;
        lastHoverKeyRef.current = hoverKey;
        const mine = ++lookupSerialRef.current;
        try {
            const result = await invoke<CursorLookupResult>("scan_cursor", { sentence: line, cursor: offset });
            if (mine !== lookupSerialRef.current) return;
            if (!result?.entries?.length || !result.word) return;
            setActiveHighlight({ key: lineKey, start: result.match_start, len: result.match_len });
            setLookupStack([
                {
                    entries: result.entries,
                    word: result.word,
                    sentence: line,
                    rect: new DOMRect(clientX, clientY, 1, 22),
                    source: "internal",
                },
            ]);
        } catch {
            // No dictionary match under cursor.
        }
    }, []);

    const lookupInLine = (event: React.MouseEvent<HTMLElement>, line: string, lineKey: string) => {
        event.stopPropagation();
        const selection = window.getSelection();
        if (selection && !selection.isCollapsed) return;
        void runInlineLookup(event.currentTarget, event.clientX, event.clientY, line, lineKey, false);
    };

    const hoverLookupInLine = (event: React.MouseEvent<HTMLElement>, line: string, lineKey: string) => {
        if (!matchesLookupModifier(event) && !shiftHeldRef.current) return;
        void runInlineLookup(event.currentTarget, event.clientX, event.clientY, line, lineKey, true);
    };

    const appendLookup = useCallback((data: LookupData) => setLookupStack((prev) => [...prev, data]), []);
    const replaceLookup = useCallback((data: LookupData) => setLookupStack([data]), []);
    const replaceLookupAt = useCallback((index: number, data: LookupData) => setLookupStack((prev) => [...prev.slice(0, index + 1), data]), []);
    const sliceLookup = useCallback((index: number) => setLookupStack((prev) => prev.slice(0, index + 1)), []);

    const stopAi = () => {
        const id = aiRequestRef.current;
        if (!id) return;
        void invoke("ai_cancel", { requestId: id }).catch(() => {});
    };

    const runAiRequest = async (promptText: string, displayText?: string) => {
        const connection = readAiConnection(settings);
        const promptSettings = readAiPromptSettings(settings);
        const memoryBlock = aiMemoryPrompt(aiMemoryRef.current, promptSettings.explainLanguage);
        const system = aiSystemPrompt(promptSettings, memoryBlock);
        const reqId = `overlay-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

        const historyMsgs = aiMessages
            .filter((m) => !m.error && m.content.trim())
            .slice(-8)
            .map((m) => ({ role: m.role, content: m.content }));

        const userMsg: OverlayAiMsg = {
            id: `${reqId}-u`,
            role: "user",
            content: promptText,
            displayText: displayText || promptText,
        };
        const assistantMsg: OverlayAiMsg = {
            id: reqId,
            role: "assistant",
            content: "",
            streaming: true,
        };

        aiRequestRef.current = reqId;
        setAiBusy(true);
        setAiMessages((prev) => [...prev, userMsg, assistantMsg]);

        try {
            const result = await sendAiChat(connection, {
                requestId: reqId,
                messages: [
                    { role: "system", content: system },
                    ...historyMsgs,
                    { role: "user", content: promptText },
                ],
                think: aiThink,
            });
            setAiMessages((prev) =>
                prev.map((m) =>
                    m.id === reqId
                        ? { ...m, content: result.content || m.content, streaming: false }
                        : m,
                ),
            );
        } catch (err) {
            const text = aiErrorText(err, english);
            setAiMessages((prev) =>
                prev.map((m) => (m.id === reqId ? { ...m, error: text, streaming: false } : m)),
            );
        } finally {
            if (aiRequestRef.current === reqId) aiRequestRef.current = null;
            setAiBusy(false);
        }
    };

    const explainLineWithAi = (line: string) => {
        if (!line.trim()) return;
        setInspectBinding(false);
        setPanel("ai");
        if (!tabContext?.aiReady || aiBusy) return;
        const promptSettings = readAiPromptSettings(settings);
        const prompt = aiExplainPrompt(
            { tabId: tabContext.tabId, tabName: tabContext.tabName, lines: [line] },
            promptSettings,
        );
        void runAiRequest(prompt, line);
    };

    const openBoardWithExample = (line: string) => {
        setInspectBinding(false);
        setNoteExample(line);
        setBoardFormOpen(true);
        setPanel("board");
    };

    const saveBoardNote = () => {
        if (tabContext?.tabId == null) return;
        if (!noteTitle.trim() && !noteBody.trim()) return;
        const note = createBoardNote(
            { title: noteTitle, body: noteBody, example: noteExample, kind: noteKind },
            { name: tabContext.authorName || "Reader", color: tabContext.authorColor || "#4fa6ff" },
        );
        void emit("setsuna://flow-action", { type: "upsert-board-note", tabId: tabContext.tabId, note });
        setNoteTitle("");
        setNoteBody("");
        setNoteExample("");
        setBoardFormOpen(false);
    };

    const togglePinNote = (note: TabBoardNote) => {
        if (tabContext?.tabId == null) return;
        void emit("setsuna://flow-action", {
            type: "upsert-board-note",
            tabId: tabContext.tabId,
            note: { ...note, pinned: !note.pinned, updatedAt: Date.now() },
        });
    };

    const deleteBoardNote = (noteId: string) => {
        if (tabContext?.tabId == null) return;
        void emit("setsuna://flow-action", { type: "delete-board-note", tabId: tabContext.tabId, noteId });
    };

    const aiConnection = readAiConnection(settings);

    const hudStyle = {
        "--fo-jp-font": settings.fontFamily || settings.jlModeFontFamily || "'Noto Serif JP', 'Yu Mincho', 'Meiryo', serif",
        "--fo-backdrop-alpha": String(mode.backdropOpacity / 100),
        "--fo-panel-alpha": String(mode.panelOpacity / 100),
        "--fo-tab-font-size": `${tabFontSize}px`,
    } as React.CSSProperties;

    return (
        <div
            className={`fo-hud-backdrop${pickingOcrRegion ? " is-picking-region" : ""}`}
            style={hudStyle}
            onClick={() => {
                if (pickingOcrRegion) return;
                if (deckMenuOpen) setDeckMenuOpen(false);
                if (opacityMenuOpen) setOpacityMenuOpen(false);
                if (lookupStack.length > 0) {
                    clearInlineLookup();
                    return;
                }
                void invoke("hide_jl_lookup_window").catch(() => {});
                // Never auto-close the overlay or open panels on empty-space click;
                // user closes the overlay explicitly via hotkey / Esc / "Back to game".
            }}
        >
            {/* Interactive OCR Screen Region Picker */}
            {pickingOcrRegion && (() => {
                const dragRect = dragStart && dragNow ? {
                    left: Math.min(dragStart.x, dragNow.x),
                    top: Math.min(dragStart.y, dragNow.y),
                    width: Math.abs(dragNow.x - dragStart.x),
                    height: Math.abs(dragNow.y - dragStart.y),
                } : null;
                return (
                    <div
                        className="fo-region-picker"
                        onPointerDown={(event) => {
                            if (event.button !== 0) return;
                            event.stopPropagation();
                            const pt = { x: event.clientX, y: event.clientY };
                            setDragStart(pt);
                            setDragNow(pt);
                        }}
                        onPointerMove={(event) => {
                            if (!dragStart) return;
                            setDragNow({ x: event.clientX, y: event.clientY });
                        }}
                        onPointerUp={(event) => {
                            if (!dragStart) return;
                            event.stopPropagation();
                            finishRegionPick(dragStart, { x: event.clientX, y: event.clientY });
                        }}
                    >
                        <div className="fo-region-toolbar" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
                            <span>⬚ {L("Drag a rectangle on the game screen for extra OCR", "Зажми и выдели область на экране игры для OCR")}</span>
                            <button
                                type="button"
                                className="fo-btn"
                                onClick={() => {
                                    onReplaceMode(updateGameOcrRegion(gameKey, null));
                                    setPickingOcrRegion(false);
                                    setPanel("ocr");
                                }}
                            >
                                {L("Full screen", "Весь экран")}
                            </button>
                            <button
                                type="button"
                                className="fo-btn is-danger"
                                onClick={() => {
                                    setPickingOcrRegion(false);
                                    setDragStart(null);
                                    setDragNow(null);
                                    setPanel("ocr");
                                }}
                            >
                                {L("Cancel", "Отмена")} <kbd className="fo-kbd">Esc</kbd>
                            </button>
                        </div>
                        {!dragRect && effectiveOcrRegion.region && (
                            <div
                                className="fo-region-saved"
                                style={{
                                    left: `${effectiveOcrRegion.region[0] * 100}%`,
                                    top: `${effectiveOcrRegion.region[1] * 100}%`,
                                    width: `${effectiveOcrRegion.region[2] * 100}%`,
                                    height: `${effectiveOcrRegion.region[3] * 100}%`,
                                }}
                            >
                                <span>{L("Current OCR region", "Текущая область OCR")}</span>
                            </div>
                        )}
                        {dragRect && (
                            <div
                                className="fo-region-drag"
                                style={{
                                    left: dragRect.left,
                                    top: dragRect.top,
                                    width: dragRect.width,
                                    height: dragRect.height,
                                }}
                            >
                                <span>{Math.round(dragRect.width)} × {Math.round(dragRect.height)} px</span>
                            </div>
                        )}
                    </div>
                );
            })()}

            {/* Live Text-Binding Visualizer Layer (shows exact locked rows & OCR boxes) */}
            {!pickingOcrRegion && inspectBinding && (
                <div className="fo-bind-layer">
                    {mode.ocrEnabled && mode.ocrScope === "region" && effectiveOcrRegion.region && (
                        <div
                            className="fo-bind-ocr-region"
                            style={{
                                left: `${effectiveOcrRegion.region[0] * 100}%`,
                                top: `${effectiveOcrRegion.region[1] * 100}%`,
                                width: `${effectiveOcrRegion.region[2] * 100}%`,
                                height: `${effectiveOcrRegion.region[3] * 100}%`,
                            }}
                        >
                            <span className="fo-bind-ocr-region-tag">OCR</span>
                        </div>
                    )}
                    {ocrDetectedRows.map((entry, idx) => (
                        <div
                            key={`ocr-r-${idx}-${entry.box.x}-${entry.box.y}`}
                            className="fo-bind-ocr-row"
                            style={{
                                left: entry.box.x / ratio,
                                top: entry.box.y / ratio,
                                width: entry.box.width / ratio,
                                height: entry.box.height / ratio,
                            }}
                        >
                            <span className="fo-bind-ocr-tag">OCR</span>
                        </div>
                    ))}
                    {view.status === "placed" && view.chars.length > 0 && bindingBounds ? (
                        <>
                            {view.chars.map(([idx, x, y, w, h]) => (
                                <i
                                    key={`c-${idx}-${x}-${y}`}
                                    className="fo-bind-char"
                                    style={{ left: x / ratio, top: y / ratio, width: w / ratio, height: h / ratio }}
                                />
                            ))}
                            {detectedRows.map((box, rowIdx) => (
                                <div
                                    key={`r-${rowIdx}-${box.x}-${box.y}`}
                                    className="fo-bind-row"
                                    style={{ left: box.x / ratio, top: box.y / ratio, width: box.width / ratio, height: box.height / ratio }}
                                >
                                    <span className="fo-bind-row-tag">{rowIdx + 1}</span>
                                </div>
                            ))}
                            <div
                                className="fo-bind-badge"
                                style={{
                                    left: Math.max(16, Math.min(window.innerWidth - 420, bindingBounds.left / ratio)),
                                    top: bindingBounds.top / ratio > 116
                                        ? bindingBounds.top / ratio - 52
                                        : Math.min(window.innerHeight - 110, (bindingBounds.top + bindingBounds.height) / ratio + 10),
                                }}
                                onClick={(event) => event.stopPropagation()}
                            >
                                <div className="fo-bind-badge-copy">
                                    <strong>
                                        🎯 {L(
                                            `Hook: ${view.chars.length} ch · ${detectedRows.length} rows`,
                                            `Хук: ${view.chars.length} симв. · ${detectedRows.length} строк`,
                                        )}
                                        {ocrDetectedRows.length > 0 && (
                                            <span className="fo-ocr-badge-count">
                                                {` · OCR: ${view.ocrLines?.length ?? 0}`}
                                            </span>
                                        )}
                                    </strong>
                                    <span>
                                        {`(${Math.round(bindingBounds.left)}, ${Math.round(bindingBounds.top)}) · ${Math.round(bindingBounds.width)}×${Math.round(bindingBounds.height)} px · ${view.text.slice(0, 48)}`}
                                    </span>
                                </div>
                                <button type="button" className="fo-btn is-primary" onClick={onRescan}>
                                    ⟳ {L("Rescan", "Скан")}
                                </button>
                                <button type="button" className="fo-btn" onClick={() => setInspectBinding(false)}>
                                    ✕
                                </button>
                            </div>
                        </>
                    ) : (
                        <div className="fo-bind-badge is-centered" onClick={(event) => event.stopPropagation()}>
                            <div className="fo-bind-badge-copy">
                                <strong className="is-warn">
                                    🎯 {view.status === "waiting"
                                        ? L("Waiting for a hooked line from the game", "Жду строку из хука")
                                        : view.status === "searching"
                                            ? L("Searching for the hooked line on screen…", "Ищу захуканный текст на экране…")
                                            : L("Hooked line is not matched on screen right now", "Сейчас захуканный текст не найден на экране")}
                                    {ocrDetectedRows.length > 0 && (
                                        <span className="fo-ocr-badge-count">
                                            {` · OCR: ${view.ocrLines?.length ?? 0}`}
                                        </span>
                                    )}
                                </strong>
                                {view.text && (
                                    <span>{L("Looking for:", "Ищет:")} {view.text.slice(0, 72)}</span>
                                )}
                            </div>
                            <button type="button" className="fo-btn is-primary" onClick={onRescan}>
                                ⟳ {L("Rescan", "Пересканировать")}
                            </button>
                            <button type="button" className="fo-btn" onClick={() => setInspectBinding(false)}>
                                ✕
                            </button>
                        </div>
                    )}
                </div>
            )}

            {/* Top Floating Steam-Style Islands */}
            {!pickingOcrRegion && <header className="fo-hud-top">
                <div className="fo-island fo-hud-brand" onClick={(event) => event.stopPropagation()}>
                    <div className="fo-hud-logo" aria-hidden="true">刹</div>
                    <div className="fo-hud-title-wrap">
                        <div className="fo-hud-title">
                            {tabContext?.tabName || stats?.tabName || view.gameTitle || "Setsuna Flow"}
                        </div>
                        <div className="fo-hud-sub">
                            <span className="fo-status-pill">
                                <span className={`fo-status-dot ${statusInfo.dot}`} />
                                {statusInfo.label}
                            </span>
                            {tabContext && tabContext.hariState && tabContext.hariState !== "disabled" && (
                                <span className={`fo-hari-tag${tabContext.hariState === "connected" ? " is-connected" : ""}`}>
                                    針 {tabContext.hariState === "connected" ? (tabContext.hariExeName || L("Connected", "Ок")) : tabContext.hariState}
                                </span>
                            )}
                        </div>
                    </div>
                </div>

                {/* Prominent Reading Session Timer + Speed + Real Clock */}
                <div className="fo-island fo-timer-island" onClick={(event) => event.stopPropagation()}>
                    <button
                        type="button"
                        className={`fo-timer-btn${running ? " is-running" : ""}`}
                        onClick={onToggleTimer}
                        title={running ? L("Pause reading timer", "Поставить таймер на паузу") : L("Start reading timer", "Запустить таймер чтения")}
                    >
                        <span className="fo-timer-icon" aria-hidden="true">{running ? "❚❚" : "▶"}</span>
                        <span className="fo-timer-clock">{formatClock(liveSeconds)}</span>
                        <span className="fo-timer-state-label">
                            {running ? L("Live", "Идёт") : L("Paused", "Пауза")}
                        </span>
                    </button>
                    {stats && (
                        <div className="fo-timer-metrics">
                            <span><strong>{Math.round(stats.chars).toLocaleString(english ? "en-US" : "ru-RU")}</strong> {L("chars", "симв.")}</span>
                            {speedText && <span>{speedText}</span>}
                        </div>
                    )}
                    <span className="fo-wall-clock" title={L("Current time", "Текущее время")}>{wallClock}</span>
                </div>

                {/* Top-Right: Anki Deck + Opacity + Per-Window Keybind + Resume */}
                <div className="fo-island fo-hud-right" onClick={(event) => event.stopPropagation()}>
                    <div className="fo-popover-wrap">
                        <button
                            type="button"
                            className="fo-top-btn fo-deck-btn"
                            onClick={openDeckMenu}
                            title={L("Anki deck for this tab", "Колода Anki для этой вкладки")}
                        >
                            <span aria-hidden="true">🃏</span>
                            <span className="fo-deck-name">
                                {effectiveAnkiDeck || L("No deck", "Нет колоды")}
                            </span>
                            <span aria-hidden="true">▾</span>
                        </button>
                        {deckMenuOpen && (
                            <div className="fo-popover" onClick={(event) => event.stopPropagation()}>
                                <div className="fo-popover-title">{L("Tab Anki Deck", "Колода этой вкладки")}</div>
                                <button
                                    type="button"
                                    className={`fo-deck-item${!tabContext?.ankiDeck ? " is-active" : ""}`}
                                    onClick={() => selectTabDeck(null)}
                                >
                                    {L(`Default (${settings.ankiDeck || "not set"})`, `По умолчанию (${settings.ankiDeck || "не выбрана"})`)}
                                </button>
                                {decksLoading && <div className="fo-popover-title">{L("Loading decks…", "Загрузка колод…")}</div>}
                                {decks.map((deck) => (
                                    <button
                                        key={deck}
                                        type="button"
                                        className={`fo-deck-item${tabContext?.ankiDeck === deck ? " is-active" : ""}`}
                                        onClick={() => selectTabDeck(deck)}
                                    >
                                        {deck}
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>

                    <div className="fo-popover-wrap">
                        <button
                            type="button"
                            className={`fo-top-btn${opacityMenuOpen ? " is-active" : ""}`}
                            onClick={() => {
                                setDeckMenuOpen(false);
                                setOpacityMenuOpen((open) => !open);
                            }}
                            title={L("Overlay transparency", "Прозрачность оверлея")}
                        >
                            <span aria-hidden="true">◐</span>
                        </button>
                        {opacityMenuOpen && (
                            <div className="fo-popover" onClick={(event) => event.stopPropagation()}>
                                <div className="fo-popover-title">{L("Overlay opacity", "Прозрачность оверлея")}</div>
                                <label className="fo-slider-row">
                                    <div className="fo-slider-head">
                                        {L("Game dimming", "Затемнение игры")}
                                        <span>{mode.backdropOpacity}%</span>
                                    </div>
                                    <input
                                        type="range"
                                        className="fo-range"
                                        min={0}
                                        max={85}
                                        value={mode.backdropOpacity}
                                        onChange={(e) => onUpdateMode({ backdropOpacity: Number(e.target.value) })}
                                    />
                                </label>
                                <label className="fo-slider-row">
                                    <div className="fo-slider-head">
                                        {L("Panels opacity", "Непрозрачность окон")}
                                        <span>{mode.panelOpacity}%</span>
                                    </div>
                                    <input
                                        type="range"
                                        className="fo-range"
                                        min={35}
                                        max={100}
                                        value={mode.panelOpacity}
                                        onChange={(e) => onUpdateMode({ panelOpacity: Number(e.target.value) })}
                                    />
                                </label>
                            </div>
                        )}
                    </div>

                    <button
                        type="button"
                        className={`fo-top-btn${effectiveBind.isOverride ? " is-override" : ""}`}
                        onClick={() => togglePanel("flow")}
                        title={
                            effectiveBind.isOverride
                                ? L(`Per-window bind active for ${gameKey}: ${hotkeyLabel}`, `Свой бинд для окна ${gameKey}: ${hotkeyLabel}`)
                                : L("Overlay keybind & per-window override", "Кейбинд оверлея и оверрайд для этого окна")
                        }
                    >
                        <span aria-hidden="true">⌨</span>
                        <kbd className="fo-kbd">{hotkeyLabel}</kbd>
                    </button>

                    <button type="button" className="fo-resume-btn" onClick={onClose}>
                        <span className="fo-resume-text">{L("Back to game", "В игру")}</span>
                        <kbd className="fo-kbd">Esc</kbd>
                    </button>
                </div>
            </header>}

            {/* Stage — Centered Spacious Tab Window OR Compact Right Side Drawer */}
            {!pickingOcrRegion && <main className={`fo-hud-stage${panel === "tab" ? " is-centered" : ""}`}>
                {panel === "tab" && (
                    <section
                        className="fo-panel is-tab-window"
                        onClick={(event) => {
                            event.stopPropagation();
                            clearInlineLookup();
                            void invoke("hide_jl_lookup_window").catch(() => {});
                        }}
                    >
                        <div className="fo-panel-head">
                            <div className="fo-panel-title">
                                <span>📄 {tabContext?.tabName || L("Active tab", "Активная вкладка")}</span>
                                <span className="fo-panel-hint">
                                    {L(
                                        `${tabContext?.totalLineCount ?? tabLines.length} lines · click or Shift+hover a word`,
                                        `${tabContext?.totalLineCount ?? tabLines.length} строк · клик или Shift+наведение для словаря`,
                                    )}
                                </span>
                            </div>
                            <div className="fo-panel-tools">
                                <input
                                    type="search"
                                    className="fo-input fo-tab-search"
                                    value={search}
                                    onChange={(event) => setSearch(event.target.value)}
                                    placeholder={L("Search tab…", "Поиск по вкладке…")}
                                />
                                <button
                                    type="button"
                                    className="fo-btn"
                                    onClick={() => setTabFontSize((s) => Math.max(14, s - 2))}
                                    title={L("Smaller font", "Меньше шрифт")}
                                >
                                    A−
                                </button>
                                <button
                                    type="button"
                                    className="fo-btn"
                                    onClick={() => setTabFontSize((s) => Math.min(42, s + 2))}
                                    title={L("Larger font", "Больше шрифт")}
                                >
                                    A+
                                </button>
                                <button
                                    type="button"
                                    className="fo-btn"
                                    onClick={() => {
                                        if (tabScrollRef.current) tabScrollRef.current.scrollTop = tabScrollRef.current.scrollHeight;
                                    }}
                                    title={L("Scroll to latest line", "К последней строке")}
                                >
                                    ↓
                                </button>
                                <button type="button" className="fo-panel-close" onClick={() => setPanel(null)} aria-label="Close">×</button>
                            </div>
                        </div>

                        <div className="fo-panel-body" ref={tabScrollRef}>
                            {filteredTabLines.length === 0 ? (
                                <div className="fo-empty">
                                    {search
                                        ? L("No lines match your search.", "Ничего не найдено по запросу.")
                                        : L("No lines in this tab yet. Advance the dialogue in the game.", "В этой вкладке пока нет строк.")}
                                </div>
                            ) : (
                                <div className="fo-tab-stream">
                                    {filteredTabLines.map((item, idx) => {
                                        const isLatest = !search && idx === filteredTabLines.length - 1;
                                        const key = `${item.num}-${idx}`;
                                        return (
                                            <div key={key} className={`fo-tab-line${isLatest ? " is-latest" : ""}`}>
                                                <div
                                                    className="fo-tab-line-body"
                                                    onClick={(event) => lookupInLine(event, item.text, key)}
                                                    onMouseMove={(event) => hoverLookupInLine(event, item.text, key)}
                                                >
                                                    {renderHighlightable(item.text, key)}
                                                </div>
                                                <div className="fo-tab-line-side">
                                                    <span className="fo-line-num">
                                                        {item.liveOnly ? L("live", "сейчас") : `#${item.num}`}
                                                    </span>
                                                    <button
                                                        type="button"
                                                        className="fo-mini-btn"
                                                        onClick={(e) => { e.stopPropagation(); explainLineWithAi(item.text); }}
                                                        title={L("Explain with AI", "Объяснить через ИИ")}
                                                    >
                                                        ✨
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="fo-mini-btn"
                                                        onClick={(e) => { e.stopPropagation(); openBoardWithExample(item.text); }}
                                                        title={L("Add to Board", "На доску")}
                                                    >
                                                        📌
                                                    </button>
                                                    <button
                                                        type="button"
                                                        className="fo-mini-btn"
                                                        onClick={(e) => { e.stopPropagation(); void copyLine(item.text, key); }}
                                                        title={L("Copy line", "Копировать")}
                                                    >
                                                        {copiedKey === key ? "✓" : "⧉"}
                                                    </button>
                                                </div>
                                            </div>
                                        );
                                    })}
                                </div>
                            )}
                        </div>
                    </section>
                )}

                {panel === "ocr" && (
                    <section className="fo-panel" onClick={(event) => event.stopPropagation()}>
                        <div className="fo-panel-head">
                            <div className="fo-panel-title">
                                <span style={{ color: "#ffd278" }}>👁 {L("Extra Screen OCR", "Доп. OCR экрана")}</span>
                                {mode.ocrEnabled && (
                                    <span className="fo-panel-hint">
                                        {view.ocrActive
                                            ? L(`${view.ocrLines?.length ?? 0} lines`, `${view.ocrLines?.length ?? 0} строк`)
                                            : mode.ocrMode === "toggle"
                                                ? L(`Off · ${mode.ocrHotkey}`, `Выкл · ${mode.ocrHotkey}`)
                                                : L(`Hold ${mode.ocrHotkey}`, `Зажми ${mode.ocrHotkey}`)}
                                    </span>
                                )}
                            </div>
                            <button type="button" className="fo-panel-close" onClick={() => setPanel(null)} aria-label="Close">×</button>
                        </div>
                        <div className="fo-panel-body">
                            <div className="fo-setting-row fo-ocr-accent-card">
                                <div className="fo-setting-label">
                                    <strong>{L("Enable extra OCR layer", "Включить доп. OCR слой")}</strong>
                                    <span>
                                        {L(
                                            "Recognizes unhooked text (menus, signs, route names) in amber. Lookup-only — never added to tab history or stats.",
                                            "Находит нехукаемый текст (меню, вывески, названия) и выделяет его янтарным цветом. Только для словаря — в историю и статистику не пишется.",
                                        )}
                                    </span>
                                </div>
                                <button
                                    type="button"
                                    className={`fo-toggle fo-toggle-amber${mode.ocrEnabled ? " is-on" : ""}`}
                                    aria-pressed={mode.ocrEnabled}
                                    onClick={() => updateOcr({ ocrEnabled: !mode.ocrEnabled })}
                                />
                            </div>

                            {ocrStatus && (
                                mode.ocrEngine === "windows"
                                    ? !ocrStatus.hasWindowsJapanese
                                    : (!ocrStatus.hasMokuro && !ocrStatus.hasWindowsJapanese)
                            ) ? (
                                <div className="fo-ocr-warn-box">
                                    <strong>
                                        {mode.ocrEngine === "windows"
                                            ? L("Japanese Windows OCR pack is not installed", "Не установлен японский пакет Windows OCR")
                                            : L("No Japanese OCR engine found yet", "Японский OCR-движок ещё не установлен")}
                                    </strong>
                                    <span>
                                        {L(
                                            `Windows OCR languages: ${ocrStatus.languages.join(", ") || "none"}. Install Mokuro in Reader settings or the ~15 MB Windows Japanese OCR pack.`,
                                            `Языки Windows OCR: ${ocrStatus.languages.join(", ") || "нет"}. Поставь Mokuro в настройках читалки или пакет Windows OCR (японский, ~15 МБ).`,
                                        )}
                                    </span>
                                    <div className="fo-ocr-warn-actions">
                                        <button
                                            type="button"
                                            className="fo-btn fo-btn-amber"
                                            onClick={() => void openFlowOcrLanguageSettings(true).catch((e) => setInlineNotice(String(e)))}
                                        >
                                            {L("Install Windows ja-JP OCR", "Поставить Windows OCR")}
                                        </button>
                                        <button
                                            type="button"
                                            className="fo-btn"
                                            onClick={() => void openFlowOcrLanguageSettings(false).catch((e) => setInlineNotice(String(e)))}
                                        >
                                            {L("Windows Languages", "Языки Windows")}
                                        </button>
                                        <button
                                            type="button"
                                            className="fo-btn"
                                            onClick={() => {
                                                refreshOcrStatus();
                                                void invoke("flow_overlay_ocr_rescan").catch(() => {});
                                            }}
                                        >
                                            ⟳ {L("Check", "Проверить")}
                                        </button>
                                    </div>
                                </div>
                            ) : ocrStatus?.hasJapanese ? (
                                <div className="fo-ocr-ok-pill">
                                    ✓ {mode.ocrEngine === "windows" || (!ocrStatus.hasMokuro && ocrStatus.hasWindowsJapanese)
                                        ? L(`Windows OCR ready (${ocrStatus.activeLanguage})`, `Windows OCR готов (${ocrStatus.activeLanguage})`)
                                        : L(
                                            `Setsuna Mokuro / Manga-OCR ready${ocrStatus.mokuroDevice ? ` (${ocrStatus.mokuroDevice.toUpperCase()})` : ""}`,
                                            `Встроенный Mokuro / Manga-OCR готов${ocrStatus.mokuroDevice ? ` (${ocrStatus.mokuroDevice.toUpperCase()})` : ""}`,
                                        )}
                                    {view.ocrLoading
                                        ? ` · ${L("loading GPU model…", "загрузка GPU модели…")}`
                                        : view.ocrScanning
                                            ? ` · ${L("scanning…", "сканирует…")}`
                                            : view.ocrActive && (view.ocrLines?.length ?? 0) > 0
                                                ? ` · ${L(`${view.ocrLines?.length} lines`, `${view.ocrLines?.length} строк`)}`
                                                : ""}
                                </div>
                            ) : null}
                            {view.ocrWarning && view.ocrWarning !== "no_japanese" && (
                                <div className="fo-ocr-warn-box">
                                    <strong>{L("OCR error", "Ошибка OCR")}</strong>
                                    <span>{view.ocrWarning}</span>
                                </div>
                            )}

                            <div className="fo-setting-card" style={{ opacity: mode.ocrEnabled ? 1 : 0.55 }}>
                                <div className="fo-setting-label">
                                    <strong>{L("OCR engine", "Движок OCR")}</strong>
                                    <span>
                                        {mode.ocrEngine === "auto"
                                            ? L("Auto uses Setsuna's built-in Mokuro / Manga-OCR (GPU) if installed, else Windows OCR.", "Авто использует уже установленный Mokuro / Manga-OCR (GPU), иначе Windows OCR.")
                                            : mode.ocrEngine === "mokuro"
                                                ? L("Uses Setsuna's Mokuro + Manga-OCR (horizontal & vertical Japanese, no Windows pack needed).", "Использует Mokuro + Manga-OCR (горизонтальный и вертикальный японский, без пакетов Windows).")
                                                : L("Uses native Windows OCR (very fast on CPU; requires Windows ja-JP language pack).", "Использует нативный Windows OCR (очень быстрый на CPU; нужен пакет ja-JP в Windows).")}
                                    </span>
                                </div>
                                <div className="fo-seg-group">
                                    {([
                                        ["auto", L("Auto", "Авто")],
                                        ["mokuro", "Mokuro (GPU)"],
                                        ["windows", "Windows OCR"],
                                    ] as Array<[OcrEnginePref, string]>).map(([eng, label]) => (
                                        <button
                                            key={eng}
                                            type="button"
                                            disabled={!mode.ocrEnabled}
                                            className={`fo-seg-btn${mode.ocrEngine === eng ? " is-amber" : ""}`}
                                            onClick={() => updateOcr({ ocrEngine: eng })}
                                        >
                                            {label}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            <div className="fo-setting-card" style={{ opacity: mode.ocrEnabled ? 1 : 0.55 }}>
                                <div className="fo-setting-label">
                                    <strong>{L("OCR activation mode", "Режим показа OCR")}</strong>
                                    <span>
                                        {mode.ocrMode === "always"
                                            ? L("Always active: scans automatically when the game screen changes.", "Постоянно активен: сам обновляет OCR-рамки при смене экрана.")
                                            : mode.ocrMode === "toggle"
                                                ? L(`Press ${mode.ocrHotkey} in-game to toggle OCR on and off.`, `Нажми ${mode.ocrHotkey} в игре, чтобы включать и выключать OCR.`)
                                                : L(`Hold ${mode.ocrHotkey} in-game to show OCR while pressed (stays open if you open dictionary).`, `Пока зажата ${mode.ocrHotkey} в игре, OCR активен (не пропадет, пока открыт словарь).`)}
                                    </span>
                                </div>
                                <div className="fo-seg-group">
                                    {([
                                        ["always", L("Always", "Постоянно")],
                                        ["toggle", L("Toggle", "Toggle")],
                                        ["hold", L("When pressed", "При удержании")],
                                    ] as Array<[OcrMode, string]>).map(([m, label]) => (
                                        <button
                                            key={m}
                                            type="button"
                                            disabled={!mode.ocrEnabled}
                                            className={`fo-seg-btn${mode.ocrMode === m ? " is-amber" : ""}`}
                                            onClick={() => updateOcr({ ocrMode: m })}
                                        >
                                            {label}
                                        </button>
                                    ))}
                                </div>
                                {mode.ocrEnabled && mode.ocrMode === "toggle" && (
                                    <button
                                        type="button"
                                        className={`fo-btn${view.ocrActive ? " fo-btn-amber" : ""}`}
                                        onClick={() => void invoke("flow_overlay_ocr_toggle").catch(() => {})}
                                    >
                                        {view.ocrActive
                                            ? L("Turn OCR overlay OFF now", "Выключить OCR-слой сейчас")
                                            : L("Turn OCR overlay ON now", "Включить OCR-слой сейчас")}
                                    </button>
                                )}
                            </div>

                            {mode.ocrMode !== "always" && (
                                <div className="fo-setting-card" style={{ opacity: mode.ocrEnabled ? 1 : 0.55 }}>
                                    <div className="fo-setting-label">
                                        <strong>
                                            {mode.ocrMode === "toggle"
                                                ? L("OCR toggle keybind", "Клавиша переключения (Toggle) OCR")
                                                : L("OCR hold keybind", "Клавиша удержания (When pressed) OCR")}
                                        </strong>
                                        <span>{L("Active only while the game is focused.", "Работает только пока окно игры в фокусе.")}</span>
                                    </div>
                                    <KeybindRecorder
                                        value={mode.ocrHotkey}
                                        presets={OVERLAY_OCR_HOTKEY_PRESETS}
                                        english={english}
                                        compact
                                        disabled={!mode.ocrEnabled}
                                        onRecordingChange={handleRecordingChange}
                                        onChange={(hotkey) => updateOcr({ ocrHotkey: hotkey })}
                                    />
                                </div>
                            )}

                            <div className="fo-setting-row" style={{ opacity: mode.ocrEnabled ? 1 : 0.55 }}>
                                <div className="fo-setting-label">
                                    <strong>{L("Always highlight OCR boxes (amber)", "Всегда подсвечивать OCR-текст (янтарным)")}</strong>
                                    <span>{L("Show distinct amber frames on every OCR line while active (off = only on hover/lookup).", "Постоянные янтарные рамки вокруг OCR-текста (выкл = только при наведении/клике).")}</span>
                                </div>
                                <button
                                    type="button"
                                    disabled={!mode.ocrEnabled}
                                    className={`fo-toggle fo-toggle-amber${mode.ocrShowZones ? " is-on" : ""}`}
                                    aria-pressed={mode.ocrShowZones}
                                    onClick={() => updateOcr({ ocrShowZones: !mode.ocrShowZones })}
                                />
                            </div>

                            <div className="fo-setting-card" style={{ opacity: mode.ocrEnabled ? 1 : 0.55 }}>
                                <div className="fo-setting-label">
                                    <strong>{L("Scan area", "Область сканирования")}</strong>
                                    <span>
                                        {mode.ocrScope === "region" && effectiveOcrRegion.region
                                            ? L(
                                                `Custom region: ${Math.round(effectiveOcrRegion.region[0] * 100)}%, ${Math.round(effectiveOcrRegion.region[1] * 100)}% · ${Math.round(effectiveOcrRegion.region[2] * 100)}%×${Math.round(effectiveOcrRegion.region[3] * 100)}%`,
                                                `Выбранная область: ${Math.round(effectiveOcrRegion.region[0] * 100)}%, ${Math.round(effectiveOcrRegion.region[1] * 100)}% · ${Math.round(effectiveOcrRegion.region[2] * 100)}%×${Math.round(effectiveOcrRegion.region[3] * 100)}%`,
                                            )
                                            : L("Scans the entire game client area.", "Сканирует всё окно игры целиком.")}
                                    </span>
                                </div>
                                <div className="fo-seg-group">
                                    <button
                                        type="button"
                                        disabled={!mode.ocrEnabled}
                                        className={`fo-seg-btn${mode.ocrScope === "full" ? " is-amber" : ""}`}
                                        onClick={() => updateOcr({ ocrScope: "full" })}
                                    >
                                        {L("Full screen", "Весь экран")}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={!mode.ocrEnabled}
                                        className={`fo-seg-btn${mode.ocrScope === "region" ? " is-amber" : ""}`}
                                        onClick={() => {
                                            if (effectiveOcrRegion.region) updateOcr({ ocrScope: "region" });
                                            else startRegionPick();
                                        }}
                                    >
                                        {L("Custom region", "Область")}
                                    </button>
                                </div>
                                <div className="fo-actions-row">
                                    <button
                                        type="button"
                                        disabled={!mode.ocrEnabled}
                                        className="fo-btn fo-btn-amber"
                                        onClick={startRegionPick}
                                    >
                                        ⬚ {L("Draw region", "Выбрать область")}
                                    </button>
                                    <button
                                        type="button"
                                        disabled={!mode.ocrEnabled}
                                        className="fo-btn"
                                        onClick={() => {
                                            void invoke("flow_overlay_ocr_rescan").catch(() => {});
                                            onClose();
                                        }}
                                    >
                                        ⟳ {L("Scan now", "Сканировать")}
                                    </button>
                                </div>
                            </div>
                        </div>
                    </section>
                )}

                {panel === "ai" && (
                    <section className="fo-panel" onClick={(event) => event.stopPropagation()}>
                        <div className="fo-panel-head">
                            <div className="fo-panel-title">
                                <span>✨ {L("AI", "ИИ-разбор")}</span>
                                {aiConnection.model && <span className="fo-panel-hint">{aiConnection.model}</span>}
                            </div>
                            <div className="fo-panel-tools">
                                <button
                                    type="button"
                                    className={`fo-pill${aiThink ? " is-active" : ""}`}
                                    onClick={() => {
                                        const next = !aiThink;
                                        setAiThink(next);
                                        localStorage.setItem("setsuna-ai-think", next ? "1" : "0");
                                    }}
                                >
                                    {L("Deep", "Глубже")}
                                </button>
                                <button type="button" className="fo-panel-close" onClick={() => setPanel(null)} aria-label="Close">×</button>
                            </div>
                        </div>

                        <div className="fo-panel-body" ref={aiScrollRef}>
                            {!tabContext?.aiReady ? (
                                <div className="fo-empty">
                                    <div>
                                        {L(
                                            "Connect an AI API key in Setsuna Settings to explain lines right over the game.",
                                            "Подключи API-ключ в настройках Setsuna, чтобы разбирать строки прямо поверх игры.",
                                        )}
                                    </div>
                                    <button type="button" className="fo-btn is-primary" onClick={() => onShowMain(true)}>
                                        {L("Open AI Settings", "Открыть настройки ИИ")}
                                    </button>
                                </div>
                            ) : aiMessages.length === 0 ? (
                                <div className="fo-empty">
                                    <div>{L("Break down the current line or ask any question below.", "Разбери текущую строку или задай вопрос ниже.")}</div>
                                    {currentLine && (
                                        <button type="button" className="fo-btn is-primary" disabled={aiBusy} onClick={() => explainLineWithAi(currentLine)}>
                                            ✨ {L("Explain current line", "Объяснить текущую строку")}
                                        </button>
                                    )}
                                </div>
                            ) : (
                                <div className="fo-ai-messages">
                                    {aiMessages.map((msg) => (
                                        <div
                                            key={msg.id}
                                            className={`fo-ai-msg ${msg.role === "user" ? "is-user" : "is-assistant"}${msg.error ? " is-error" : ""}`}
                                        >
                                            {msg.error ? msg.error
                                                : msg.role === "user" ? (msg.displayText || msg.content)
                                                    : msg.content ? renderMarkdown(msg.content)
                                                        : <span style={{ opacity: 0.65 }}>{L("Thinking…", "Думаю…")}</span>}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>

                        {tabContext?.aiReady && (
                            <form
                                className="fo-ai-composer"
                                onSubmit={(event) => {
                                    event.preventDefault();
                                    const text = aiInput.trim();
                                    if (!text || aiBusy) return;
                                    setAiInput("");
                                    void runAiRequest(text);
                                }}
                            >
                                <input
                                    type="text"
                                    className="fo-input"
                                    value={aiInput}
                                    onChange={(event) => setAiInput(event.target.value)}
                                    placeholder={L("Ask a question…", "Задай вопрос…")}
                                    disabled={aiBusy}
                                />
                                {aiBusy ? (
                                    <button type="button" className="fo-btn is-danger" onClick={stopAi}>{L("Stop", "Стоп")}</button>
                                ) : (
                                    <button type="submit" className="fo-btn is-primary" disabled={!aiInput.trim()}>{L("Send", "→")}</button>
                                )}
                            </form>
                        )}
                    </section>
                )}

                {panel === "board" && (
                    <section className="fo-panel" onClick={(event) => {
                        event.stopPropagation();
                        clearInlineLookup();
                        void invoke("hide_jl_lookup_window").catch(() => {});
                    }}>
                        <div className="fo-panel-head">
                            <div className="fo-panel-title">
                                <span>📝 {L("Board", "Доска")}</span>
                                <span className="fo-panel-hint">({boardNotes.length})</span>
                            </div>
                            <div className="fo-panel-tools">
                                <button type="button" className="fo-btn is-primary" onClick={() => setBoardFormOpen((open) => !open)}>
                                    {boardFormOpen ? L("Cancel", "Отмена") : L("+ Note", "+ Заметка")}
                                </button>
                                <button type="button" className="fo-panel-close" onClick={() => setPanel(null)} aria-label="Close">×</button>
                            </div>
                        </div>

                        <div className="fo-panel-body">
                            <input
                                type="search"
                                className="fo-input"
                                value={boardSearch}
                                onChange={(event) => setBoardSearch(event.target.value)}
                                placeholder={L("Filter notes…", "Фильтр заметок…")}
                            />
                            <div className="fo-board-pills">
                                {([
                                    ["all", L("All", "Все")],
                                    ["grammar", L("Grammar", "Грамматика")],
                                    ["vocab", L("Vocab", "Слова")],
                                    ["note", L("Notes", "Заметки")],
                                ] as const).map(([kind, label]) => (
                                    <button key={kind} type="button" className={`fo-pill${boardFilter === kind ? " is-active" : ""}`} onClick={() => setBoardFilter(kind)}>
                                        {label}
                                    </button>
                                ))}
                            </div>

                            {boardFormOpen && (
                                <div className="fo-board-form">
                                    <div className="fo-board-pills">
                                        {([
                                            ["grammar", L("Grammar", "Грамматика")],
                                            ["vocab", L("Vocab", "Слово")],
                                            ["note", L("Note", "Заметка")],
                                        ] as const).map(([kind, label]) => (
                                            <button key={kind} type="button" className={`fo-pill${noteKind === kind ? " is-active" : ""}`} onClick={() => setNoteKind(kind)}>
                                                {label}
                                            </button>
                                        ))}
                                    </div>
                                    <input type="text" className="fo-input" value={noteTitle} onChange={(e) => setNoteTitle(e.target.value)} placeholder={L("Grammar point or title…", "Конструкция или заголовок…")} />
                                    <textarea className="fo-textarea" rows={2} value={noteBody} onChange={(e) => setNoteBody(e.target.value)} placeholder={L("Explanation or note…", "Объяснение или заметка…")} />
                                    <div style={{ display: "flex", gap: 6 }}>
                                        <input type="text" className="fo-input" value={noteExample} onChange={(e) => setNoteExample(e.target.value)} placeholder={L("Example (optional)…", "Пример (необязательно)…")} />
                                        {currentLine && (
                                            <button type="button" className="fo-btn" onClick={() => setNoteExample(currentLine)}>
                                                {L("Line", "Строка")}
                                            </button>
                                        )}
                                    </div>
                                    <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
                                        <button type="button" className="fo-btn" onClick={() => setBoardFormOpen(false)}>{L("Cancel", "Отмена")}</button>
                                        <button type="button" className="fo-btn is-primary" disabled={!noteTitle.trim() && !noteBody.trim()} onClick={saveBoardNote}>
                                            {L("Save", "Сохранить")}
                                        </button>
                                    </div>
                                </div>
                            )}

                            {filteredBoardNotes.length === 0 ? (
                                <div className="fo-empty">{L("No notes yet.", "Заметок пока нет.")}</div>
                            ) : (
                                filteredBoardNotes.map((note) => (
                                    <article key={note.id} className="fo-note-card">
                                        <div className="fo-note-head">
                                            <div className="fo-note-title">{note.pinned ? "📌 " : ""}{note.title || L("(Untitled)", "(Без заголовка)")}</div>
                                            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                                                <span className="fo-note-author">
                                                    <span className="fo-author-dot" style={{ background: note.authorColor }} />
                                                    {note.authorName}
                                                </span>
                                                <button type="button" className="fo-mini-btn" onClick={() => togglePinNote(note)}>📌</button>
                                                <button type="button" className="fo-mini-btn" onClick={() => deleteBoardNote(note.id)}>✕</button>
                                            </div>
                                        </div>
                                        {note.body && <div className="fo-note-body">{note.body}</div>}
                                        {note.example && (
                                            <div
                                                className="fo-note-example"
                                                onClick={(event) => lookupInLine(event, note.example!, `note-${note.id}`)}
                                                onMouseMove={(event) => hoverLookupInLine(event, note.example!, `note-${note.id}`)}
                                            >
                                                {renderHighlightable(note.example, `note-${note.id}`)}
                                            </div>
                                        )}
                                    </article>
                                ))
                            )}
                        </div>
                    </section>
                )}

                {panel === "flow" && (
                    <section className="fo-panel" onClick={(event) => event.stopPropagation()}>
                        <div className="fo-panel-head">
                            <div className="fo-panel-title">
                                <span>⚙ {L("Flow & Keybinds", "Flow и кейбинды")}</span>
                            </div>
                            <button type="button" className="fo-panel-close" onClick={() => setPanel(null)} aria-label="Close">×</button>
                        </div>
                        <div className="fo-panel-body">
                            {gameKey && (
                                <div className="fo-setting-card is-highlight">
                                    <div className="fo-setting-label">
                                        <strong>{L("Keybind for this window only", "Бинд только для этого окна")}</strong>
                                        <span>
                                            {view.gameTitle ? `${view.gameTitle} (${gameKey})` : gameKey}
                                            {" · "}
                                            {effectiveBind.isOverride
                                                ? L("Custom override active", "Активен отдельный бинд")
                                                : L(`Using global (${mode.hotkey})`, `Используется общий (${mode.hotkey})`)}
                                        </span>
                                    </div>
                                    <KeybindRecorder
                                        value={effectiveBind.isOverride ? effectiveBind.hotkey : ""}
                                        placeholder={L(`Override (${mode.hotkey})`, `Переопределить (${mode.hotkey})`)}
                                        english={english}
                                        compact
                                        onRecordingChange={handleRecordingChange}
                                        onChange={(hotkey) => onReplaceMode(updateWindowOverlayHotkey(gameKey, hotkey))}
                                        onClear={effectiveBind.isOverride ? () => onReplaceMode(updateWindowOverlayHotkey(gameKey, null)) : undefined}
                                        clearLabel={L("Use global", "Как общий")}
                                    />
                                </div>
                            )}

                            <div className="fo-setting-card">
                                <div className="fo-setting-label">
                                    <strong>{L("Global overlay keybind", "Общий бинд оверлея (для всех игр)")}</strong>
                                    <span>{L("Active only while a game is focused.", "Работает только пока игра в фокусе.")}</span>
                                </div>
                                <KeybindRecorder
                                    value={mode.hotkey}
                                    english={english}
                                    compact
                                    onRecordingChange={handleRecordingChange}
                                    onChange={(hotkey) => onReplaceMode(updateGlobalOverlayHotkey(hotkey))}
                                />
                            </div>

                            <div className="fo-setting-card">
                                <div className="fo-setting-label">
                                    <strong>{L("Overlay transparency", "Прозрачность оверлея")}</strong>
                                </div>
                                <label className="fo-slider-row">
                                    <div className="fo-slider-head">
                                        {L("Game dimming", "Затемнение игры")}
                                        <span>{mode.backdropOpacity}%</span>
                                    </div>
                                    <input
                                        type="range"
                                        className="fo-range"
                                        min={0}
                                        max={85}
                                        value={mode.backdropOpacity}
                                        onChange={(e) => onUpdateMode({ backdropOpacity: Number(e.target.value) })}
                                    />
                                </label>
                                <label className="fo-slider-row">
                                    <div className="fo-slider-head">
                                        {L("Panels opacity", "Непрозрачность окон")}
                                        <span>{mode.panelOpacity}%</span>
                                    </div>
                                    <input
                                        type="range"
                                        className="fo-range"
                                        min={35}
                                        max={100}
                                        value={mode.panelOpacity}
                                        onChange={(e) => onUpdateMode({ panelOpacity: Number(e.target.value) })}
                                    />
                                </label>
                            </div>

                            <div className="fo-setting-row">
                                <div className="fo-setting-label">
                                    <strong>{L("Look up on hover", "Лукап по наведению")}</strong>
                                    <span>{L("Open dictionary by hovering over a word in the game.", "Словарь открывается при наведении на слово без клика.")}</span>
                                </div>
                                <button type="button" className={`fo-toggle${mode.hover ? " is-on" : ""}`} aria-pressed={mode.hover} onClick={() => onUpdateMode({ hover: !mode.hover })} />
                            </div>

                            <div className="fo-setting-row">
                                <div className="fo-setting-label">
                                    <strong>{L("Always highlight text rows in-game", "Всегда показывать рамку текста в игре")}</strong>
                                    <span>{L("Keep subtle outlines visible even when the overlay is closed.", "Оставлять лёгкую рамку вокруг текста даже когда оверлей закрыт.")}</span>
                                </div>
                                <button type="button" className={`fo-toggle${mode.showZones ? " is-on" : ""}`} aria-pressed={mode.showZones} onClick={() => onUpdateMode({ showZones: !mode.showZones })} />
                            </div>

                            <div className="fo-setting-row">
                                <div className="fo-setting-label">
                                    <strong>{L("Hide dictionary on new line", "Скрывать словарь на новой строке")}</strong>
                                    <span>{L("Auto-close lookup when dialogue advances.", "Автозакрытие словаря при следующей реплике.")}</span>
                                </div>
                                <button
                                    type="button"
                                    className={`fo-toggle${settings.jlModeHideLookupOnNewText !== false ? " is-on" : ""}`}
                                    aria-pressed={settings.jlModeHideLookupOnNewText !== false}
                                    onClick={() => onUpdateSetting({ jlModeHideLookupOnNewText: settings.jlModeHideLookupOnNewText === false })}
                                />
                            </div>

                            <div className="fo-actions-row">
                                <button type="button" className="fo-btn is-primary" onClick={onRescan}>
                                    ⟳ {L("Re-scan screen", "Пересканировать")}
                                </button>
                                <button type="button" className="fo-btn" onClick={onSwitchToUsualWindow}>
                                    🪟 {L("Usual Flow", "Обычное окно")}
                                </button>
                                <button type="button" className="fo-btn" onClick={() => onShowMain(false)}>
                                    🏠 {L("Open Setsuna", "Открыть Setsuna")}
                                </button>
                                <button type="button" className="fo-btn is-danger" onClick={onCloseFlow}>
                                    ✕ {L("Close Flow", "Выключить Flow")}
                                </button>
                            </div>
                        </div>
                    </section>
                )}

                {panel === "help" && (
                    <section className="fo-panel" onClick={(event) => event.stopPropagation()}>
                        <div className="fo-panel-head">
                            <div className="fo-panel-title">
                                <span>? {L("How Invisible Flow works", "Как работает бесшовный Flow")}</span>
                            </div>
                            <button type="button" className="fo-panel-close" onClick={() => setPanel(null)} aria-label="Close">×</button>
                        </div>
                        <div className="fo-panel-body">
                            <div className="fo-guide-list">
                                <div className="fo-guide-item">
                                    <strong>{L("1. Click words right inside the game", "1. Кликай по словам прямо в игре")}</strong>
                                    {L(
                                        "Flow detects where the hooked Japanese line is drawn and makes only those rows clickable. Everything else passes straight to the game.",
                                        "Flow находит строку из хука на экране и делает кликабельными только строки текста. Все остальные клики и колесо уходят в игру.",
                                    )}
                                </div>
                                <div className="fo-guide-item">
                                    <strong>{L("2. Check text lock with 🎯 Binding", "2. Проверка привязки кнопкой 🎯 Привязка")}</strong>
                                    {L(
                                        "Click 🎯 Binding in the bottom dock to see the exact row frames and character hitboxes matched on the game screen right now.",
                                        "Нажми 🎯 Привязка в нижнем доке, чтобы прямо на экране увидеть, к каким строкам и символам сейчас привязался захуканный текст.",
                                    )}
                                </div>
                                <div className="fo-guide-item">
                                    <strong>{L("3. Active tab window & opacity", "3. Окно вкладки и прозрачность")}</strong>
                                    {L(
                                        "Click 📄 Tab to open the active tab's text in a spacious overlay window with word lookup. Use ◐ at the top to adjust dimming and window opacity.",
                                        "Кнопка 📄 Вкладка открывает большое окно с текстом текущей вкладки и словарём по клику. Кнопка ◐ сверху регулирует затемнение игры и прозрачность окон.",
                                    )}
                                </div>
                                <div className="fo-guide-item">
                                    <strong>{L("4. Per-window keybind override", "4. Свой бинд для конкретного окна")}</strong>
                                    {L(
                                        "Playing a Steam game where Shift+Tab opens Steam Overlay? Click ⌨ at the top or open Flow to set a separate shortcut (like F8) just for this game window.",
                                        "Играешь через Steam, где Shift+Tab открывает Steam Overlay? Нажми ⌨ сверху или открой «Flow» и задай отдельный бинд (например F8) только для этого окна.",
                                    )}
                                </div>
                                <div className="fo-guide-item">
                                    <strong>{L("5. Extra Screen / Region OCR (amber)", "5. Доп. OCR экрана / области (янтарный)")}</strong>
                                    {L(
                                        "Open 👁 OCR in the dock to enable extra OCR for text that isn't hooked (menus, signs, route select). Recognized OCR boxes appear in amber, support Always / Toggle / Hold modes, whole screen or drawn region, and never pollute tab history.",
                                        "Кнопка 👁 OCR в доке включает дополнительный OCR для текста, который не попадает в хукер (меню, вывески, выбор рута). OCR-текст выделяется янтарным цветом, поддерживает режимы Постоянно / Toggle / При удержании, весь экран или выбранную область и не записывается в историю вкладки.",
                                    )}
                                </div>
                            </div>
                        </div>
                    </section>
                )}
            </main>}

            {/* Bottom Steam-Style Floating Dock */}
            {!pickingOcrRegion && <footer className="fo-hud-dock-wrap">
                <nav className="fo-hud-dock" aria-label={L("Overlay tools", "Инструменты оверлея")} onClick={(event) => event.stopPropagation()}>
                    <button type="button" className={`fo-dock-btn${panel === "tab" ? " is-active" : ""}`} onClick={() => togglePanel("tab")}>
                        <span>📄 {L("Tab", "Вкладка")}</span>
                        {tabLines.length > 0 && <span className="fo-dock-count">{tabContext?.totalLineCount ?? tabLines.length}</span>}
                    </button>
                    <button type="button" className={`fo-dock-btn${inspectBinding ? " is-inspect" : ""}`} onClick={toggleInspectBinding} title={L("Show where hooked text is currently locked on screen", "Показать, куда и как сейчас привязался захуканный текст на экране")}>
                        <span>🎯 {L("Binding", "Привязка")}</span>
                    </button>
                    <button
                        type="button"
                        className={`fo-dock-btn${panel === "ocr" ? " is-ocr-open" : mode.ocrEnabled ? " is-ocr-on" : ""}`}
                        onClick={() => togglePanel("ocr")}
                        title={L("Extra OCR layer for unhooked screen/region text (amber highlight, never logged to history)", "Доп. OCR экрана/области для нехукаемого текста (янтарная подсветка, не пишется в историю)")}
                    >
                        <span>👁 OCR</span>
                        {mode.ocrEnabled && (
                            <span className="fo-dock-count is-amber">
                                {mode.ocrMode === "always"
                                    ? L("ON", "ВКЛ")
                                    : mode.ocrHotkey}
                            </span>
                        )}
                    </button>
                    <button type="button" className={`fo-dock-btn${panel === "ai" ? " is-active" : ""}`} onClick={() => togglePanel("ai")}>
                        <span>✨ {L("AI", "ИИ")}</span>
                    </button>
                    <button type="button" className={`fo-dock-btn${panel === "board" ? " is-active" : ""}`} onClick={() => togglePanel("board")}>
                        <span>📝 {L("Board", "Доска")}</span>
                        {boardNotes.length > 0 && <span className="fo-dock-count">{boardNotes.length}</span>}
                    </button>
                    <button type="button" className={`fo-dock-btn${panel === "flow" ? " is-active" : ""}`} onClick={() => togglePanel("flow")}>
                        <span>⚙ Flow</span>
                    </button>

                    <span className="fo-dock-sep" aria-hidden="true" />

                    <button type="button" className="fo-dock-btn" onClick={onRescan} title={L("Re-scan text on screen", "Пересканировать текст на экране")}>
                        <span>⟳ {L("Rescan", "Скан")}</span>
                    </button>
                    <button type="button" className="fo-dock-btn" onClick={onSwitchToUsualWindow} title={L("Switch to usual Flow window", "Перейти к обычному окну Flow")}>
                        <span>🪟 {L("Window", "Окно")}</span>
                    </button>
                    <button type="button" className="fo-dock-btn" onClick={() => onShowMain(false)} title={L("Open main Setsuna window", "Открыть главное окно Setsuna")}>
                        <span>🏠 Setsuna</span>
                    </button>
                    <button type="button" className={`fo-dock-btn${panel === "help" ? " is-active" : ""}`} onClick={() => togglePanel("help")} title={L("Quick guide", "Справка по Flow")}>
                        <span>?</span>
                    </button>
                    <button type="button" className="fo-dock-btn is-danger" onClick={onCloseFlow} title={L("Turn off Flow", "Выключить Flow")}>
                        <span>✕</span>
                    </button>
                </nav>
            </footer>}
            {/* Embedded Setsuna Lookuper popup inside HUD (works for click/tap AND Shift+hover) */}
            {lookupStack.length > 0 && (
                <div onClick={(event) => event.stopPropagation()}>
                    <Lookuper
                        stack={lookupStack}
                        onAppend={appendLookup}
                        onReplace={replaceLookup}
                        onReplaceAt={replaceLookupAt}
                        onSlice={sliceLookup}
                        settings={settings}
                        ankiDeck={effectiveAnkiDeck}
                        captureSource={captureSource}
                        screenshotSource={{ kind: "internal" }}
                        onClose={clearInlineLookup}
                    />
                </div>
            )}
            {inlineNotice && (
                <div className="fo-inline-notice" role="status" onClick={(e) => { e.stopPropagation(); setInlineNotice(""); }}>
                    {inlineNotice}
                </div>
            )}
        </div>
    );
}
