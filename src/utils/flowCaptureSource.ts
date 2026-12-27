import { useEffect, useState } from "react";
import type { CaptureSourceBinding } from "./constants";
import type { HariStatusSnapshot } from "../features/hari/hariTypes";
import type { TabBoardNote } from "../features/board/boardTypes";

// The Flow lookup and overlay are their own windows with no React access to
// tabs, so the main window publishes the active tab's screenshot binding, Anki
// deck override, and overlay context here (localStorage is shared across
// Setsuna's windows).

export const FLOW_CAPTURE_SOURCE_KEY = "setsuna-flow-capture-source";
export const FLOW_OVERLAY_TARGET_EXE_KEY = "setsuna-flow-overlay-exe";
export const FLOW_ANKI_DECK_KEY = "setsuna-flow-anki-deck";
export const FLOW_TAB_CONTEXT_KEY = "setsuna-flow-tab-context";

interface TabLike {
    id: number;
    ankiDeck?: string | null;
    captureSource?: CaptureSourceBinding | null;
    hari?: { exePath?: string } | null;
}

export interface FlowTabContext {
    tabId: number | null;
    tabUid?: string;
    tabName: string;
    ankiDeck: string;
    defaultAnkiDeck: string;
    hariState: string;
    hariExeName: string;
    boardNotes: TabBoardNote[];
    recentLines: string[];
    totalLineCount?: number;
    authorName: string;
    authorColor: string;
    aiReady: boolean;
}

export const resolveFlowCaptureSource = (
    tab: TabLike | undefined,
    hari: Pick<HariStatusSnapshot, "state" | "tabId" | "exeName" | "pid"> | null | undefined,
): CaptureSourceBinding | null => {
    if (!tab) return null;
    if (tab.captureSource?.name) return tab.captureSource;
    if (hari && hari.state === "connected" && hari.tabId === tab.id && hari.pid && hari.exeName) {
        return { name: hari.exeName, path: tab.hari?.exePath || "", pid: hari.pid, active: true, sourceType: "local" };
    }
    return null;
};

/** Resolves the effective Anki deck for Flow: the active tab's deck override, else the global default. */
export const resolveFlowAnkiDeck = (
    tab: Pick<TabLike, "ankiDeck"> | undefined,
    defaultDeck?: string | null,
): string => {
    const tabDeck = typeof tab?.ankiDeck === "string" ? tab.ankiDeck.trim() : "";
    if (tabDeck) return tabDeck;
    return typeof defaultDeck === "string" ? defaultDeck.trim() : "";
};

/** Main window: keep the published binding in sync. */
export const usePublishFlowCaptureSource = (source: CaptureSourceBinding | null) => {
    const serialized = source ? JSON.stringify(source) : "";
    useEffect(() => {
        try {
            if (serialized) localStorage.setItem(FLOW_CAPTURE_SOURCE_KEY, serialized);
            else localStorage.removeItem(FLOW_CAPTURE_SOURCE_KEY);
        } catch {
            // Storage full or unavailable: the Flow lookup falls back to its hint.
        }
    }, [serialized]);
};

/** Main window: keep the active tab's configured Hari exe name published so Invisible Flow can auto-attach when the game opens later. */
export const usePublishFlowOverlayTargetExe = (exePath: string | null | undefined) => {
    const exeName = typeof exePath === "string"
        ? exePath.trim().split(/[\\/]/).pop()?.trim() || ""
        : "";
    useEffect(() => {
        try {
            if (exeName) localStorage.setItem(FLOW_OVERLAY_TARGET_EXE_KEY, exeName);
            else localStorage.removeItem(FLOW_OVERLAY_TARGET_EXE_KEY);
        } catch {
            // Ignore storage errors.
        }
    }, [exeName]);
};

export const readFlowOverlayTargetExe = (): string => {
    try {
        return (localStorage.getItem(FLOW_OVERLAY_TARGET_EXE_KEY) || "").trim();
    } catch {
        return "";
    }
};

/** Main window: keep the active tab's Anki deck override in sync for Flow lookups. */
export const usePublishFlowAnkiDeck = (tabAnkiDeck: string | null | undefined) => {
    const normalized = typeof tabAnkiDeck === "string" ? tabAnkiDeck.trim() : "";
    useEffect(() => {
        try {
            if (normalized) localStorage.setItem(FLOW_ANKI_DECK_KEY, normalized);
            else localStorage.removeItem(FLOW_ANKI_DECK_KEY);
        } catch {
            // Storage full or unavailable.
        }
    }, [normalized]);
};

/** Main window: publish active tab snapshot for the Flow overlay HUD while Flow is open. */
export const usePublishFlowTabContext = (enabled: boolean, context: FlowTabContext | null) => {
    const serialized = enabled && context ? JSON.stringify(context) : "";
    useEffect(() => {
        if (!serialized) return;
        try {
            localStorage.setItem(FLOW_TAB_CONTEXT_KEY, serialized);
        } catch {
            // Ignore quota errors.
        }
    }, [serialized]);
};

export const readFlowCaptureSource = (): CaptureSourceBinding | null => {
    try {
        const raw = localStorage.getItem(FLOW_CAPTURE_SOURCE_KEY);
        const parsed = raw ? JSON.parse(raw) : null;
        return parsed && typeof parsed.name === "string" && parsed.name ? parsed : null;
    } catch {
        return null;
    }
};

export const readFlowAnkiDeck = (): string => {
    try {
        return (localStorage.getItem(FLOW_ANKI_DECK_KEY) || "").trim();
    } catch {
        return "";
    }
};

export const readFlowTabContext = (): FlowTabContext | null => {
    try {
        const raw = localStorage.getItem(FLOW_TAB_CONTEXT_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") return null;
        return {
            tabId: typeof parsed.tabId === "number" ? parsed.tabId : null,
            tabUid: typeof parsed.tabUid === "string" ? parsed.tabUid : "",
            tabName: typeof parsed.tabName === "string" ? parsed.tabName : "",
            ankiDeck: typeof parsed.ankiDeck === "string" ? parsed.ankiDeck : "",
            defaultAnkiDeck: typeof parsed.defaultAnkiDeck === "string" ? parsed.defaultAnkiDeck : "",
            hariState: typeof parsed.hariState === "string" ? parsed.hariState : "disabled",
            hariExeName: typeof parsed.hariExeName === "string" ? parsed.hariExeName : "",
            boardNotes: Array.isArray(parsed.boardNotes) ? parsed.boardNotes : [],
            recentLines: Array.isArray(parsed.recentLines) ? parsed.recentLines : [],
            totalLineCount: typeof parsed.totalLineCount === "number" ? parsed.totalLineCount : undefined,
            authorName: typeof parsed.authorName === "string" ? parsed.authorName : "Reader",
            authorColor: typeof parsed.authorColor === "string" ? parsed.authorColor : "#4fa6ff",
            aiReady: parsed.aiReady === true,
        };
    } catch {
        return null;
    }
};

/** Flow lookup: the binding published by the main window, updated live. */
export const useFlowCaptureSource = () => {
    const [source, setSource] = useState(readFlowCaptureSource);
    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key === null || event.key === FLOW_CAPTURE_SOURCE_KEY) setSource(readFlowCaptureSource());
        };
        window.addEventListener("storage", onStorage);
        return () => window.removeEventListener("storage", onStorage);
    }, []);
    return source;
};

/** Flow lookup: the active tab's Anki deck override published by the main window, updated live. */
export const useFlowAnkiDeck = () => {
    const [deck, setDeck] = useState(readFlowAnkiDeck);
    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key === null || event.key === FLOW_ANKI_DECK_KEY) setDeck(readFlowAnkiDeck());
        };
        window.addEventListener("storage", onStorage);
        return () => window.removeEventListener("storage", onStorage);
    }, []);
    return [deck, () => setDeck(readFlowAnkiDeck())] as const;
};

/** Flow overlay HUD: active tab context snapshot, updated live. */
export const useFlowTabContext = () => {
    const [context, setContext] = useState<FlowTabContext | null>(readFlowTabContext);
    useEffect(() => {
        const onStorage = (event: StorageEvent) => {
            if (event.key === null || event.key === FLOW_TAB_CONTEXT_KEY) setContext(readFlowTabContext());
        };
        window.addEventListener("storage", onStorage);
        return () => window.removeEventListener("storage", onStorage);
    }, []);
    return [context, () => setContext(readFlowTabContext())] as const;
};
