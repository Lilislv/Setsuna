import { useEffect, useRef } from "react";
import type { HariStatusSnapshot } from "./hariTypes";

/** Hari lost the game it was hooked into: it was connected and now the same
 *  binding reports that its .exe is not open (the game was closed). */
export function hariLostGame(
    previous: Pick<HariStatusSnapshot, "state" | "tabId"> | null | undefined,
    next: Pick<HariStatusSnapshot, "state" | "tabId">,
): boolean {
    return previous?.state === "connected" && next.state === "exe_not_open" && previous.tabId === next.tabId;
}

/** Pauses the reading timer when the hooked game closes. */
export function useHariAutoPause(status: HariStatusSnapshot, enabled: boolean, pause: () => void) {
    const previousRef = useRef<HariStatusSnapshot | null>(null);
    const pauseRef = useRef(pause);
    pauseRef.current = pause;
    useEffect(() => {
        const previous = previousRef.current;
        previousRef.current = status;
        if (enabled && hariLostGame(previous, status)) pauseRef.current();
    }, [status, enabled]);
}
