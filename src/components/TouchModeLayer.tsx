import './TouchModeLayer.css';

// Workspaces open their menu with Esc. In touch mode there may be no keyboard
// (tablet posture), so this button sends the same key: it closes what is open,
// or opens the workspace menu.
export function TouchMenuButton({ language }: { language: 'ru' | 'en' }) {
    const label = language === 'en' ? 'Menu' : 'Меню';
    return (
        <button
            type="button"
            className="touch-menu-btn"
            aria-label={label}
            title={label}
            onClick={(event) => {
                event.stopPropagation();
                window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
            }}
        >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
                <path d="M4 7h16M4 12h16M4 17h16" />
            </svg>
        </button>
    );
}
