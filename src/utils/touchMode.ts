// Touch mode for desktop builds on convertible laptops and tablets.
// The desktop UI stays, but finger input gets phone behaviour: tap a word to
// look it up, the lookup opens as a bottom sheet, the menus have buttons.
// "auto" follows the last pointer: a finger switches touch mode on, a mouse,
// touchpad or pen switches it off again. Phones keep their own shell.
import { useSyncExternalStore } from 'react';
import { isMobilePlatform } from './platform';

export type TouchModeSetting = 'auto' | 'on' | 'off';

const LAST_POINTER_KEY = 'setsuna-last-pointer';
// A mouse has to really move before auto mode leaves touch: a finger tap also
// produces compatibility mouse events, and a resting hand jitters the touchpad.
const MOUSE_TRAVEL_PX = 24;

let setting: TouchModeSetting = 'auto';
let lastPointer: 'touch' | 'mouse' = (() => {
    try {
        return localStorage.getItem(LAST_POINTER_KEY) === 'touch' ? 'touch' : 'mouse';
    } catch {
        return 'mouse';
    }
})();
let mouseTravel = 0;
let installed = false;
let active = false;
const listeners = new Set<() => void>();

export function computeTouchMode(value: TouchModeSetting, pointer: 'touch' | 'mouse', mobile: boolean): boolean {
    if (mobile) return false;
    if (value === 'on') return true;
    if (value === 'off') return false;
    return pointer === 'touch';
}

function refresh() {
    const next = computeTouchMode(setting, lastPointer, isMobilePlatform());
    if (next === active) return;
    active = next;
    if (typeof document !== 'undefined') {
        if (active) document.documentElement.dataset.touch = 'true';
        else delete document.documentElement.dataset.touch;
    }
    listeners.forEach((listener) => listener());
}

function rememberPointer(pointer: 'touch' | 'mouse') {
    mouseTravel = 0;
    if (pointer === lastPointer) return;
    lastPointer = pointer;
    try {
        localStorage.setItem(LAST_POINTER_KEY, pointer);
    } catch {
        /* storage unavailable */
    }
    refresh();
}

function install() {
    if (installed || typeof window === 'undefined') return;
    installed = true;
    window.addEventListener('pointerdown', (event) => {
        if (event.pointerType === 'touch') rememberPointer('touch');
        else if (event.pointerType === 'mouse' || event.pointerType === 'pen') rememberPointer('mouse');
    }, { capture: true, passive: true });
    window.addEventListener('pointermove', (event) => {
        if (lastPointer !== 'touch' || event.pointerType === 'touch') return;
        mouseTravel += Math.abs(event.movementX) + Math.abs(event.movementY);
        if (mouseTravel >= MOUSE_TRAVEL_PX) rememberPointer('mouse');
    }, { capture: true, passive: true });
}

export function setTouchModeSetting(value: unknown) {
    setting = value === 'on' || value === 'off' ? value : 'auto';
    install();
    refresh();
}

export function isTouchModeActive(): boolean {
    return active;
}

export function subscribeTouchMode(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function useTouchMode(): boolean {
    return useSyncExternalStore(subscribeTouchMode, isTouchModeActive, () => false);
}

// A short, still finger press: a tap, not a scroll, swipe or long press.
export function isTapGesture(dx: number, dy: number, ms: number): boolean {
    return Math.hypot(dx, dy) <= 10 && ms <= 600;
}
