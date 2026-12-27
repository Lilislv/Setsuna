import { useEffect, useRef, useState, type HTMLAttributes, type ReactNode } from 'react';
import { useTouchMode } from '../utils/touchMode';
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors, type DragEndEvent, type Modifier } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Tab } from '../utils/constants';
import { getTranslator } from '../utils/i18n';
import { getDecks } from '../utils/anki';
import AppMenu, { MenuIcons, type AppMenuSource } from './AppMenu';
import DeckPicker from './DeckPicker';
import { COACH_ACTIVE_EVENT } from '../features/onboarding/Coachmarks';
import TourHelpButton from '../features/onboarding/TourHelpButton';
import { IconBookTab, IconPlayerTab } from './Icons';
import { useJelly } from '../utils/jelly';
import { IconSparkle } from './Icons';
import { sharedBadge, sharedBadgeClass } from './sharedLiveBadge';
import type { ShareStatus } from '../utils/useSharedReading';
import { HariIcon } from '../features/hari/HariIcon';
import { TabSyncBadge } from '../features/tab-sync/TabSyncModals';
import {
    formatHariStatusText,
    formatHariTileHint,
    formatHariTopBarLabel,
    resolveTabHariState,
    resolveTopBarSource,
} from '../features/hari/hariTypes';

type TabStatus = NonNullable<Tab['status']>;

const lockToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 });
const ISLAND_PIN_KEY = 'setsuna-reader-island-pinned';

/** One draggable tab row: dnd-kit moves it, the jelly hook squishes it. */
/** "LIVE · 2" on a broadcast tab, "LIVE" on a followed one, grey once the room ended. */
function LiveMark({ tab, status, isEn }: { tab: Tab; status?: { state: string; viewers: number; hostOnline: boolean }; isEn: boolean }) {
    const share = tab.shared!;
    if (share.role === 'host') {
        const live = status?.state === 'live';
        return (
            <span className={`tab-live ${live ? 'is-host' : 'is-ended'}`} title={isEn ? `On air, code ${share.code}` : `В эфире, код ${share.code}`}>
                {live ? `LIVE${status?.viewers ? ` · ${status.viewers}` : ''}` : '…'}
            </span>
        );
    }
    // A viewer is LIVE only while it actually hears the host.
    const badge = sharedBadge(tab, status as ShareStatus | undefined, isEn)!;
    return (
        <span className={`tab-live ${sharedBadgeClass(badge)}`} title={badge.title}>
            {badge.kind === 'ended' ? (isEn ? 'ended' : 'конец') : badge.label}
        </span>
    );
}

function SortableTabRow({ id, index, className, rowProps, children }: {
    id: number;
    index: number;
    className: string;
    rowProps: HTMLAttributes<HTMLDivElement>;
    children: ReactNode;
}) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id });
    const nodeRef = useRef<HTMLDivElement | null>(null);
    useJelly(() => nodeRef.current, isDragging, { axis: 'y' });
    return (
        <div
            ref={(node) => { nodeRef.current = node; setNodeRef(node); }}
            {...attributes}
            {...listeners}
            {...rowProps}
            data-tab-id={id}
            className={`${className}${isDragging ? ' is-dragging' : ''}`}
            style={{
                ['--i' as any]: Math.min(index, 12),
                transform: `${CSS.Transform.toString(transform) || ''} var(--jelly-transform, scale(1))`,
                transition: transition || undefined,
                zIndex: isDragging ? 3 : undefined,
            }}
        >
            {children}
        </div>
    );
}

/**
 * Desktop reader chrome: the Esc menu that holds tabs, text sources and every
 * toolbar action. Nothing is drawn over the text until Esc is pressed.
 */
export const TopBar = ({
    tabs,
    activeTabId,
    switchTab,
    editingTabId,
    setEditingTabId,
    setTabs,
    closeTab,
    cycleTabStatus,
    addNewTab,
    settings,
    wsStatuses,
    wsIntents,
    toggleWs,
    useClipboard,
    toggleClipboard,
    hariStatus,
    openHariModal,
    toggleHari,
    openSearch,
    openImport,
    openExport,
    activeTab,
    openCaptureSourcePicker,
    openSharedReading,
    sharedStatus,
    openJlModeWindow,
    flowOpen,
    toggleFlow,
    aiAvailable,
    aiOpen,
    toggleAi,
    clearAll,
    openHome,
    openSettings,
    tabSubView,
    onToggleBoard,
    boardCount,
    boardUnread,
    tabSync,
    openCloudSettings,
    lookupOpen,
    closeLookup,
    escMenuBlocked,
}: any) => {
    const isEn = settings?.appLanguage === 'en';
    const t = getTranslator(settings?.appLanguage || 'ru');
    const [isMenuOpen, setIsMenuOpen] = useState(false);
    const [tabMenu, setTabMenu] = useState<{ x: number; y: number; tabId: number } | null>(null);
    const [tabDecks, setTabDecks] = useState<string[]>([]);
    const [deckPickerOpen, setDeckPickerOpen] = useState(false);
    const suppressClickRef = useRef(false);
    const visibleTabs: Tab[] = tabs.filter((tab: Tab) => !tab.archived);
    const archivedTabs: Tab[] = tabs.filter((tab: Tab) => tab.archived);
    const [archiveView, setArchiveView] = useState(false);
    useEffect(() => {
        if (isMenuOpen) setArchiveView(Boolean(tabs.find((tab: Tab) => tab.id === activeTabId)?.archived));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isMenuOpen]);
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }));

    const statusMeta = (status?: Tab['status']) => {
        if (status === 'reading') return { label: isEn ? 'Reading' : 'Читаю', color: '#4CAF50' };
        if (status === 'paused') return { label: isEn ? 'Paused' : 'На паузе', color: '#d6a84f' };
        if (status === 'completed') return { label: isEn ? 'Completed' : 'Прочитано', color: '#8bdeff' };
        return { label: isEn ? 'Planned' : 'В планах', color: '#8b8f98' };
    };
    const tabTypeIcon = (tab: Tab) => {
        if (tab.mode === 'epub') return { icon: <IconBookTab />, title: 'EPUB', color: '#d6a84f' };
        if (tab.mode === 'player') return { icon: <IconPlayerTab />, title: isEn ? 'Player' : 'Плеер', color: '#ff6b6b' };
        return null;
    };
    const getTabById = (id: number) => tabs.find((tab: Tab) => tab.id === id);

    const moveTab = (fromId: number, toId: number) => {
        if (fromId === toId) return;
        setTabs((prev: Tab[]) => {
            const fromIndex = prev.findIndex((tab) => tab.id === fromId);
            const toIndex = prev.findIndex((tab) => tab.id === toId);
            if (fromIndex < 0 || toIndex < 0) return prev;
            const next = [...prev];
            const [moved] = next.splice(fromIndex, 1);
            next.splice(toIndex, 0, moved);
            return next;
        });
    };
    const handleDragEnd = ({ active, over }: DragEndEvent) => {
        if (over && active.id !== over.id) moveTab(Number(active.id), Number(over.id));
        window.setTimeout(() => { suppressClickRef.current = false; }, 0);
    };

    const setTabStatus = (id: number, status: TabStatus) => {
        setTabs((prev: Tab[]) => prev.map((tab) => tab.id === id ? { ...tab, status } : tab));
        setTabMenu(null);
    };
    const setTabDeck = (id: number, deck: string) => {
        setTabs((prev: Tab[]) => prev.map((tab) => tab.id === id ? { ...tab, ankiDeck: deck || null } : tab));
    };
    const renameTab = (id: number) => {
        setEditingTabId(id);
        setTabMenu(null);
    };
    const duplicateTab = (id: number) => {
        const source = getTabById(id);
        if (!source) return;
        const copy: Tab = {
            ...source,
            id: Date.now(),
            uid: undefined,
            shared: undefined,
            name: `${source.name} copy`,
            stats: { ...source.stats },
            lines: [...source.lines],
            speedSamples: source.speedSamples ? [...source.speedSamples] : undefined,
            boardNotes: source.boardNotes ? source.boardNotes.map((n: NonNullable<Tab['boardNotes']>[number]) => ({ ...n })) : undefined,
            archived: false,
        };
        setTabs((prev: Tab[]) => {
            const index = prev.findIndex((tab) => tab.id === id);
            const next = [...prev];
            next.splice(index + 1, 0, copy);
            return next;
        });
        setTabMenu(null);
    };
    const archiveTab = (id: number) => {
        if (visibleTabs.length <= 1) return;
        setTabs((prev: Tab[]) => prev.map((tab) => tab.id === id ? { ...tab, archived: true } : tab));
        if (activeTabId === id) {
            const next = visibleTabs.find((tab) => tab.id !== id);
            if (next) switchTab(next.id);
        }
        setTabMenu(null);
    };
    const restoreTab = (id: number) => {
        setTabs((prev: Tab[]) => prev.map((tab) => tab.id === id ? { ...tab, archived: false } : tab));
        setTabMenu(null);
    };
    const deleteTab = (id: number) => {
        if (!getTabById(id)?.archived && visibleTabs.length <= 1) return;
        const next = tabs.filter((tab: Tab) => tab.id !== id);
        setTabs(next);
        if (activeTabId === id) {
            const nextVisible = next.find((tab: Tab) => !tab.archived);
            if (nextVisible) switchTab(nextVisible.id);
        }
        setTabMenu(null);
    };

    useEffect(() => {
        if (!tabMenu) return;
        getDecks().then(setTabDecks).catch(() => setTabDecks(settings?.ankiDeck ? [settings.ankiDeck] : []));
        const close = () => setTabMenu(null);
        window.addEventListener('click', close);
        window.addEventListener('resize', close);
        return () => {
            window.removeEventListener('click', close);
            window.removeEventListener('resize', close);
        };
    }, [tabMenu]);

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.repeat || event.defaultPrevented) return;
            if (tabMenu) {
                event.preventDefault();
                setTabMenu(null);
                return;
            }
            const target = event.target;
            const inField = target instanceof Element && target.closest('input, textarea, select, [contenteditable="true"]');
            if (isMenuOpen) {
                if (inField) return;
                event.preventDefault();
                setIsMenuOpen(false);
                return;
            }
            if (inField) return;
            if (lookupOpen) {
                event.preventDefault();
                closeLookup?.();
                return;
            }
            if (escMenuBlocked || document.querySelector('.modal-overlay, .settings-window, .onb-coach-layer, .onb-backdrop')) return;
            event.preventDefault();
            setIsMenuOpen(true);
        };
        window.addEventListener('keydown', handleKeyDown);
        return () => window.removeEventListener('keydown', handleKeyDown);
    }, [isMenuOpen, tabMenu, lookupOpen, closeLookup, escMenuBlocked]);

    const activeWebSockets: any[] = settings?.websockets || [];
    const activeHariState = resolveTabHariState(activeTab?.id, activeTab?.hari, hariStatus);
    const hariTileTone: 'connected' | 'connecting' | 'warning' | 'error' | 'off' =
        activeHariState === 'connected'
            ? 'connected'
            : activeHariState === 'connecting'
                ? 'connecting'
                : activeHariState === 'exe_not_open'
                    ? 'warning'
                    : activeHariState === 'script_not_found' || activeHariState === 'runtime_missing' || activeHariState === 'error'
                        ? 'error'
                        : 'off';

    const menuSources: AppMenuSource[] = [
        ...activeWebSockets.map((ws: any) => ({
            id: `ws:${ws.id}`,
            label: ws.name,
            active: Boolean(wsStatuses?.[ws.id]),
            pending: Boolean(wsIntents?.[ws.id] && !wsStatuses?.[ws.id]),
            onToggle: () => toggleWs(ws.id),
        })),
        { id: 'clipboard', label: t('topbar.clipboard'), active: Boolean(useClipboard), onToggle: toggleClipboard },
    ];
    const menuTiles = [
        {
            id: 'hari',
            label: 'Hari',
            hint: formatHariTileHint(activeTab?.hari, hariStatus, activeTab?.id, isEn),
            icon: <HariIcon size={19} />,
            iconTone: hariTileTone,
            onSelect: () => openHariModal?.(activeTab?.id),
        },
        { id: 'capture', label: isEn ? 'Capture' : 'Захват', hint: activeTab?.captureSource?.name || t('topbar.captureSource'), icon: <MenuIcons.IconPin />, onSelect: openCaptureSourcePicker },
        { id: 'deck', label: isEn ? 'Anki deck' : 'Колода', hint: activeTab?.ankiDeck || (isEn ? `As in settings: ${settings?.ankiDeck || '-'}` : `Как в настройках: ${settings?.ankiDeck || '-'}`), icon: <MenuIcons.IconDeck />, onSelect: () => setDeckPickerOpen(true) },
        { id: 'shared', label: isEn ? 'Read together' : 'Читать вместе', hint: activeTab?.shared ? (activeTab.shared.role === 'host' ? (isEn ? `On air · ${activeTab.shared.code}` : `В эфире · ${activeTab.shared.code}`) : (isEn ? `Following · ${activeTab.shared.code}` : `Смотрю эфир · ${activeTab.shared.code}`)) : (isEn ? 'Broadcast or join by code' : 'Эфир вкладки или вход по коду'), icon: <MenuIcons.IconShare />, onSelect: () => openSharedReading?.(activeTab?.id) },
        {
            id: 'board',
            label: isEn ? 'Grammar board' : 'Доска',
            hint: boardCount > 0
                ? (isEn ? `${boardCount} notes in this tab` : `Записей во вкладке: ${boardCount}`)
                : (isEn ? 'Grammar & tab notes' : 'Грамматика и заметки'),
            icon: <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M8 9h8M8 13h5M8 17h3" /></svg>,
            onSelect: () => onToggleBoard?.(),
        },
        { id: 'flow', label: 'Flow', hint: isEn ? 'Floating reader' : 'Окно поверх игры', icon: <MenuIcons.IconLayers />, onSelect: openJlModeWindow },
        { id: 'search', label: t('common.search'), hint: 'Ctrl + F', icon: <MenuIcons.IconSearch />, onSelect: openSearch },
        { id: 'settings', label: t('topbar.settings'), hint: isEn ? 'Sources, lookup, Anki' : 'Источники, лукап, Anki', icon: <MenuIcons.IconSettings />, onSelect: openSettings },
    ];
    const activeStatus = statusMeta(activeTab?.status);
    const formatChars = (value: number) => Math.round(value || 0).toLocaleString('ru-RU');
    const charsLabel = isEn ? 'chars' : 'симв.';
    const activeChars = activeTab?.stats?.chars || 0;
    // Single click switches the tab after a short wait so a double click can rename it instead.
    const tabClickTimer = useRef(0);
    useEffect(() => () => window.clearTimeout(tabClickTimer.current), []);
    useEffect(() => {
        if (!isMenuOpen) setEditingTabId(null);
    }, [isMenuOpen]);

    // Top island: hidden while reading, revealed when the pointer reaches the
    // top edge of the window and briefly after switching tabs — unless pinned.
    const [islandPinned, setIslandPinned] = useState<boolean>(() => {
        try { return localStorage.getItem(ISLAND_PIN_KEY) === '1'; } catch { return false; }
    });
    const islandPinnedRef = useRef(islandPinned);
    islandPinnedRef.current = islandPinned;
    const toggleIslandPin = () => {
        setIslandPinned((prev) => {
            const next = !prev;
            try { localStorage.setItem(ISLAND_PIN_KEY, next ? '1' : '0'); } catch {}
            return next;
        });
    };
    useEffect(() => {
        document.documentElement.classList.toggle('reader-island-pinned', islandPinned);
        if (islandPinned) {
            window.clearTimeout(islandHideTimer.current);
            islandHidePending.current = false;
            islandVisibleRef.current = true;
            setIslandVisible(true);
        }
        return () => {
            document.documentElement.classList.remove('reader-island-pinned');
        };
    }, [islandPinned]);

    const [islandVisible, setIslandVisible] = useState(islandPinned);
    const islandVisibleRef = useRef(islandPinned);
    const islandHoverRef = useRef(false);
    // While tips run the island never hides: moving the mouse to a tip used to
    // count as leaving the island and slid it away from under the tip.
    const coachActiveRef = useRef(false);
    const islandHideTimer = useRef(0);
    const islandHidePending = useRef(false);
    const hideIslandLater = (delayMs: number) => {
        if (coachActiveRef.current || islandPinnedRef.current) return;
        window.clearTimeout(islandHideTimer.current);
        islandHidePending.current = true;
        islandHideTimer.current = window.setTimeout(() => {
            islandHidePending.current = false;
            if (islandHoverRef.current || coachActiveRef.current || islandPinnedRef.current) return;
            islandVisibleRef.current = false;
            setIslandVisible(false);
        }, delayMs);
    };
    /** Shows the island; with `holdMs` it hides again after that delay. */
    const showIsland = (holdMs: number | null) => {
        window.clearTimeout(islandHideTimer.current);
        islandHidePending.current = false;
        islandVisibleRef.current = true;
        setIslandVisible(true);
        if (holdMs != null) hideIslandLater(holdMs);
    };
    useEffect(() => {
        const onMove = (event: PointerEvent) => {
            if (event.clientY <= 64) {
                if (!islandVisibleRef.current || islandHidePending.current) showIsland(null);
            } else if (event.clientY > 120 && islandVisibleRef.current && !islandHoverRef.current && !islandHidePending.current) {
                hideIslandLater(450);
            }
        };
        const onLeave = () => {
            if (islandVisibleRef.current && !islandHoverRef.current) hideIslandLater(300);
        };
        // Button tips point at the island: keep it out while a tour runs.
        const onCoach = (event: Event) => {
            const active = Boolean((event as CustomEvent<boolean>).detail);
            coachActiveRef.current = active;
            if (active) showIsland(null); else hideIslandLater(600);
        };
        window.addEventListener('pointermove', onMove, { passive: true });
        document.addEventListener('pointerleave', onLeave);
        window.addEventListener(COACH_ACTIVE_EVENT, onCoach);
        return () => {
            window.removeEventListener('pointermove', onMove);
            document.removeEventListener('pointerleave', onLeave);
            window.removeEventListener(COACH_ACTIVE_EVENT, onCoach);
            window.clearTimeout(islandHideTimer.current);
        };
    }, []);
    const firstTabRef = useRef(true);
    useEffect(() => {
        if (firstTabRef.current) { firstTabRef.current = false; return; }
        showIsland(2200);
    }, [activeTabId]);
    // While the menu is open, follow the active tab: "+" adds a tab at the end
    // of the list and the list scrolls to it.
    useEffect(() => {
        if (!isMenuOpen) return;
        const frame = requestAnimationFrame(() => {
            document.querySelector('.app-menu .app-menu-tab.is-active')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        });
        return () => cancelAnimationFrame(frame);
    }, [activeTabId, tabs.length, isMenuOpen]);
    const topSource = resolveTopBarSource({
        tabId: activeTab?.id,
        hari: activeTab?.hari,
        lastHookSource: activeTab?.lastHookSource,
        hariStatus,
        activeWebSockets,
        wsStatuses,
        wsIntents,
        useClipboard,
    });
    // The lookup popup often opens at the top of the window (first lines), right
    // where the island appears; keep the island out of its way while it is open
    // unless the user explicitly pinned it. Touch mode has no hover, so it stays visible.
    const touchInput = useTouchMode();
    const islandHidden = (!islandPinned && !islandVisible && !touchInput) || isMenuOpen || (!islandPinned && Boolean(lookupOpen));

    // Archived tabs: opening one shows it read-only, nothing moves it out of the archive.
    const archiveList = (
        <div className="app-menu-tabs app-menu-archive-list" role="listbox" aria-label={isEn ? 'Archived tabs' : 'Архивные вкладки'}>
            {archivedTabs.length === 0 && (
                <div className="app-menu-archive-empty">{isEn ? 'The archive is empty. Archive a tab from its right-click menu.' : 'Архив пуст. Отправить вкладку в архив можно через её меню по правому клику.'}</div>
            )}
            {archivedTabs.map((tab) => {
                const isActive = tab.id === activeTabId;
                return (
                    <div
                        key={tab.id}
                        role="option"
                        aria-selected={isActive}
                        tabIndex={0}
                        className={`app-menu-tab is-archived${isActive ? ' is-active' : ''}`}
                        onClick={() => { switchTab(tab.id); setIsMenuOpen(false); }}
                        onKeyDown={(e) => { if (e.key === 'Enter') { switchTab(tab.id); setIsMenuOpen(false); } }}
                        onContextMenu={(e) => { e.preventDefault(); e.stopPropagation(); setTabMenu({ x: e.clientX, y: e.clientY, tabId: tab.id }); }}
                    >
                        <span className="app-menu-archive-icon" aria-hidden="true">
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" /></svg>
                        </span>
                        <span className="app-menu-tab-name">{tab.name || (isEn ? 'Unnamed tab' : 'Без названия')}</span>
                        <TabSyncBadge
                            badge={tabSync?.getTabBadge?.(tab)}
                            language={isEn ? 'en' : 'ru'}
                            onClick={() => {
                                const b = tabSync?.getTabBadge?.(tab);
                                if (b?.state === 'conflict') { setIsMenuOpen(false); tabSync.setConflictModalOpen(true); }
                                else if (b?.state === 'error' || b?.state === 'disconnected') { setIsMenuOpen(false); openCloudSettings?.(); }
                                else void tabSync?.syncNow?.({ openConflictsOnDetect: true });
                            }}
                        />
                        <span className="app-menu-tab-meta">{formatChars(tab.stats?.chars || 0)}</span>
                    </div>
                );
            })}
        </div>
    );

    const tabList = (
        <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            modifiers={[lockToVerticalAxis]}
            onDragStart={() => { suppressClickRef.current = true; }}
            onDragEnd={handleDragEnd}
            onDragCancel={() => { suppressClickRef.current = false; }}
        >
        <SortableContext items={visibleTabs.map((tab) => tab.id)} strategy={verticalListSortingStrategy}>
        <div className="app-menu-tabs" role="listbox" aria-label={isEn ? 'Tabs' : 'Вкладки'}>
            {visibleTabs.map((tab, index) => {
                const status = statusMeta(tab.status);
                const type = tabTypeIcon(tab);
                const isActive = tab.id === activeTabId;
                return (
                    <SortableTabRow
                        key={tab.id}
                        id={tab.id}
                        index={index}
                        className={`app-menu-tab${isActive ? ' is-active' : ''}`}
                        rowProps={{
                        role: 'option',
                        'aria-selected': isActive,
                        tabIndex: 0,
                        onClick: (event) => {
                            if (suppressClickRef.current) { suppressClickRef.current = false; return; }
                            if (editingTabId === tab.id || event.detail > 1) return;
                            window.clearTimeout(tabClickTimer.current);
                            tabClickTimer.current = window.setTimeout(() => {
                                switchTab(tab.id);
                                setIsMenuOpen(false);
                            }, 230);
                        },
                        onKeyDown: (e) => {
                            if (e.key === 'Enter' && editingTabId !== tab.id) { switchTab(tab.id); setIsMenuOpen(false); }
                            if (e.key === 'F2') { e.preventDefault(); setEditingTabId(tab.id); }
                        },
                        onDoubleClick: () => { window.clearTimeout(tabClickTimer.current); setEditingTabId(tab.id); },
                        onAuxClick: (e) => { if (e.button === 1 && visibleTabs.length > 1) closeTab(e, tab.id); },
                        onContextMenu: (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            setTabMenu({ x: e.clientX, y: e.clientY, tabId: tab.id });
                        },
                        }}
                    >
                        <button
                            type="button"
                            className={`tab-status tab-status-${tab.status || 'planned'}`}
                            onClick={(e) => { e.stopPropagation(); cycleTabStatus?.(e, tab.id); }}
                            title={`${status.label} · ${isEn ? 'click to change' : 'клик — сменить статус'}`}
                            aria-label={status.label}
                            style={{ ['--status-color' as any]: status.color }}
                        />
                        {editingTabId === tab.id ? (
                            <input
                                autoFocus
                                className="tab-rename"
                                defaultValue={tab.name}
                                onClick={(e) => e.stopPropagation()}
                                onBlur={(e) => {
                                    const name = e.target.value.trim() || tab.name;
                                    setTabs((prev: Tab[]) => prev.map((item) => item.id === tab.id ? { ...item, name } : item));
                                    setEditingTabId(null);
                                }}
                                onKeyDown={(e) => {
                                    e.stopPropagation();
                                    if (e.key === 'Enter') e.currentTarget.blur();
                                    else if (e.key === 'Escape') { e.preventDefault(); setEditingTabId(null); }
                                }}
                            />
                        ) : (
                            <span className="app-menu-tab-name">{tab.name || (isEn ? 'Unnamed tab' : 'Без названия')}</span>
                        )}
                        {tab.shared && <LiveMark tab={tab} status={sharedStatus?.[tab.id]} isEn={isEn} />}
                        {type && <span className="app-menu-tab-type" title={type.title} style={{ color: type.color }}>{type.icon}</span>}
                        <TabSyncBadge
                            badge={tabSync?.getTabBadge?.(tab)}
                            language={isEn ? 'en' : 'ru'}
                            onClick={() => {
                                const b = tabSync?.getTabBadge?.(tab);
                                if (b?.state === 'conflict') { setIsMenuOpen(false); tabSync.setConflictModalOpen(true); }
                                else if (b?.state === 'error' || b?.state === 'disconnected') { setIsMenuOpen(false); openCloudSettings?.(); }
                                else void tabSync?.syncNow?.({ openConflictsOnDetect: true });
                            }}
                        />
                        <span className="app-menu-tab-meta" title={isEn ? 'Characters read' : 'Прочитано символов'}>{formatChars(tab.stats?.chars || 0)}</span>
                        {visibleTabs.length > 1 && (
                            <button
                                type="button"
                                className="tab-close"
                                title={isEn ? 'Close tab' : 'Закрыть вкладку'}
                                aria-label={isEn ? 'Close tab' : 'Закрыть вкладку'}
                                onClick={(e) => { e.stopPropagation(); closeTab(e, tab.id); }}
                            >
                                ×
                            </button>
                        )}
                    </SortableTabRow>
                );
            })}
        </div>
        </SortableContext>
        </DndContext>
    );

    const contextTab = tabMenu ? getTabById(tabMenu.tabId) : null;

    return (
        <>
            <div
                className={`reader-island${islandHidden ? ' is-hidden' : ''}${islandPinned ? ' is-pinned' : ''}${activeTab?.archived ? ' is-archived' : ''}`}
                aria-hidden={islandHidden}
                onPointerEnter={() => { islandHoverRef.current = true; showIsland(null); }}
                onPointerLeave={() => { islandHoverRef.current = false; hideIslandLater(600); }}
            >
                <button
                    type="button"
                    className="reader-island-tab"
                    data-coach="tab"
                    tabIndex={islandHidden ? -1 : 0}
                    onClick={() => setIsMenuOpen(true)}
                    title={activeTab?.archived
                        ? (isEn ? 'Archived tab: read-only' : 'Архивная вкладка: только чтение')
                        : (isEn ? 'Tabs and actions' : 'Вкладки и действия')}
                >
                    {activeTab?.archived ? (
                        <span className="reader-island-archive-icon" aria-label={isEn ? 'Archived, read-only' : 'Архив, только чтение'}>
                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="4" rx="1" /><path d="M5 8v11a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8M10 12h4" /></svg>
                        </span>
                    ) : (
                        <span className={`tab-status tab-status-${activeTab?.status || 'planned'}`} style={{ ['--status-color' as any]: activeStatus.color }} aria-hidden="true" />
                    )}
                    <span key={activeTab?.id} className="reader-island-name">{activeTab?.name || (isEn ? 'Reading' : 'Чтение')}</span>
                    {activeTab?.shared && <LiveMark tab={activeTab} status={sharedStatus?.[activeTab.id]} isEn={isEn} />}
                    <span className="reader-island-meta">{formatChars(activeChars)} {charsLabel}</span>
                </button>
                <span className="reader-island-divider" aria-hidden="true" />
                {topSource.kind === 'hari' ? (() => {
                    const st = topSource.state;
                    const needsConfig = !topSource.configured || st === 'script_not_found' || st === 'runtime_missing';
                    const badgeChar =
                        st === 'script_not_found' || st === 'runtime_missing' || st === 'error'
                            ? '!'
                            : st === 'exe_not_open'
                                ? '…'
                                : st === 'connected'
                                    ? '✓'
                                    : null;
                    const tooltipParts = [
                        `Hari (針): ${formatHariStatusText(st, isEn)}`,
                        topSource.exeName ? `exe: ${topSource.exeName}` : '',
                        topSource.scriptName ? `${isEn ? 'script' : 'скрипт'}: ${topSource.scriptName}` : '',
                        needsConfig
                            ? (isEn ? 'Click to configure' : 'Клик — настроить')
                            : (isEn ? 'Click to toggle · Right-click to configure' : 'Клик — вкл/выкл · ПКМ — настройки'),
                    ].filter(Boolean);
                    return (
                        <button
                            type="button"
                            className={`reader-island-source is-hari is-hari-${st}`}
                            data-coach="source"
                            tabIndex={islandHidden ? -1 : 0}
                            onClick={() => (needsConfig ? openHariModal?.(activeTab?.id) : toggleHari?.())}
                            onContextMenu={(e) => {
                                e.preventDefault();
                                openHariModal?.(activeTab?.id);
                            }}
                            title={tooltipParts.join(' · ')}
                        >
                            <span className="reader-island-hari-icon" aria-hidden="true">
                                <HariIcon size={14} />
                                {badgeChar && <span className="reader-island-hari-badge">{badgeChar}</span>}
                            </span>
                            <span>{formatHariTopBarLabel(st, isEn, topSource.exeName)}</span>
                        </button>
                    );
                })() : (
                    <button
                        type="button"
                        className={`reader-island-source${topSource.kind === 'ws' ? (topSource.connected ? ' is-active' : '') + (topSource.pending ? ' is-pending' : '') : (topSource.active ? ' is-active' : '')}`}
                        data-coach="source"
                        tabIndex={islandHidden ? -1 : 0}
                        onClick={() => (topSource.kind === 'ws' ? toggleWs(topSource.ws.id) : toggleClipboard())}
                        title={topSource.kind === 'ws'
                            ? `${topSource.ws.name}: ${topSource.connected ? (isEn ? 'connected' : 'подключён') : (isEn ? 'disconnected' : 'отключён')}`
                            : `${t('topbar.clipboard')}: ${topSource.active ? (isEn ? 'enabled' : 'включён') : (isEn ? 'disabled' : 'выключен')}`}
                    >
                        <span className="reader-island-dot" aria-hidden="true" />
                        {topSource.kind === 'ws' ? topSource.ws.name : t('topbar.clipboard')}
                    </button>
                )}
                <button
                    type="button"
                    className={`reader-island-flow reader-island-board${tabSubView === 'board' ? ' is-active' : ''}`}
                    tabIndex={islandHidden ? -1 : 0}
                    onClick={() => onToggleBoard?.()}
                    aria-pressed={tabSubView === 'board'}
                    title={tabSubView === 'board'
                        ? (isEn ? 'Return to text' : 'Вернуться к тексту')
                        : (isEn ? 'Open this tab’s grammar & notes board' : 'Открыть доску грамматики и заметок вкладки')}
                >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2.5" /><path d="M8 9h8M8 13h5" /></svg>
                    <span>{isEn ? 'Board' : 'Доска'}</span>
                    {boardCount > 0 && <span className="reader-island-board-badge">{boardCount}</span>}
                    {boardUnread && tabSubView !== 'board' && <span className="reader-island-board-unread" aria-hidden="true" />}
                </button>
                <button
                    type="button"
                    className={`reader-island-flow${flowOpen ? ' is-active' : ''}`}
                    data-coach="flow"
                    tabIndex={islandHidden ? -1 : 0}
                    onClick={() => toggleFlow?.()}
                    aria-pressed={Boolean(flowOpen)}
                    title={flowOpen
                        ? (isEn ? 'Close the Flow window over the game' : 'Закрыть окно Flow поверх игры')
                        : (isEn ? 'Open the Flow window over the game' : 'Открыть окно Flow поверх игры')}
                >
                    <MenuIcons.IconLayers />
                    <span>Flow</span>
                </button>
                {aiAvailable && (
                    <button
                        type="button"
                        className={`reader-island-flow${aiOpen ? ' is-active' : ''}`}
                        data-coach="ai"
                        tabIndex={islandHidden ? -1 : 0}
                        onClick={() => toggleAi?.()}
                        aria-pressed={Boolean(aiOpen)}
                        title={aiOpen
                            ? (isEn ? 'Hide AI explanations' : 'Скрыть ИИ-объяснения')
                            : (isEn ? 'Show AI explanations' : 'Показать ИИ-объяснения')}
                    >
                        <IconSparkle />
                        <span>{isEn ? 'AI' : 'ИИ'}</span>
                    </button>
                )}
                {tabSync?.enabled && (() => {
                    const conflictCount = tabSync.conflicts?.length || 0;
                    const syncStatus = tabSync.status;
                    const title = conflictCount > 0
                        ? (isEn ? `Tab sync conflicts (${conflictCount}) — click to choose` : `Конфликты автосинка (${conflictCount}) — нажми для выбора`)
                        : syncStatus === 'syncing'
                            ? (isEn ? 'Syncing tabs with Google Drive…' : 'Синхронизация вкладок с Google Drive…')
                            : syncStatus === 'error'
                                ? (tabSync.error || (isEn ? 'Tab sync error' : 'Ошибка автосинка'))
                                : syncStatus === 'disconnected'
                                    ? (isEn ? 'Google Drive disconnected' : 'Google Drive не подключён')
                                    : tabSync.lastSyncedAt
                                        ? (isEn
                                            ? `Tabs synced at ${new Date(tabSync.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} — click to sync now`
                                            : `Вкладки синхронизированы в ${new Date(tabSync.lastSyncedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} — нажми для синка`)
                                        : (isEn ? 'Auto-sync tabs with Google Drive' : 'Автосинк вкладок с Google Drive');
                    return (
                        <button
                            type="button"
                            className={`reader-island-flow reader-island-sync${conflictCount > 0 ? ' is-conflict' : syncStatus === 'syncing' ? ' is-syncing' : syncStatus === 'error' ? ' is-error' : ''}`}
                            tabIndex={islandHidden ? -1 : 0}
                            onClick={() => {
                                if (conflictCount > 0) tabSync.setConflictModalOpen(true);
                                else if (syncStatus === 'disconnected' || syncStatus === 'error') openCloudSettings?.();
                                else void tabSync.syncNow({ openConflictsOnDetect: true });
                            }}
                            title={title}
                            aria-label={title}
                        >
                            {syncStatus === 'syncing' ? (
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.64-6.36" /><polyline points="21 3 21 9 15 9" /></svg>
                            ) : (
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" /></svg>
                            )}
                            {conflictCount > 0 && <span>{conflictCount}</span>}
                        </button>
                    );
                })()}
                <button
                    type="button"
                    className="reader-island-menu"
                    data-coach="menu"
                    tabIndex={islandHidden ? -1 : 0}
                    onClick={() => setIsMenuOpen(true)}
                    aria-label={isEn ? 'Open menu' : 'Открыть меню'}
                >
                    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h10" /></svg>
                    <kbd>Esc</kbd>
                </button>
                <button
                    type="button"
                    className={`reader-island-flow reader-island-pin${islandPinned ? ' is-active' : ''}`}
                    tabIndex={islandHidden ? -1 : 0}
                    onClick={toggleIslandPin}
                    aria-pressed={islandPinned}
                    title={islandPinned
                        ? (isEn ? 'Unpin top bar (auto-hide)' : 'Открепить панель (скрывать автоматически)')
                        : (isEn ? 'Pin top bar so it stays visible' : 'Закрепить панель сверху')}
                    aria-label={islandPinned
                        ? (isEn ? 'Unpin top bar' : 'Открепить панель')
                        : (isEn ? 'Pin top bar' : 'Закрепить панель')}
                >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill={islandPinned ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <path d="M12 17v5" />
                        <path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z" />
                    </svg>
                </button>
                <TourHelpButton surface="mode:texthooker" language={isEn ? 'en' : 'ru'} className="reader-island-flow reader-island-help" />
            </div>

            <AppMenu
                open={isMenuOpen}
                onClose={() => { setIsMenuOpen(false); setEditingTabId(null); }}
                english={isEn}
                title={activeTab?.name || (isEn ? 'Reading' : 'Чтение')}
                subtitle={`${activeStatus.label} · ${formatChars(activeChars)} ${charsLabel}`}
                tabs={archiveView ? archiveList : tabList}
                tabCount={visibleTabs.length}
                onAddTab={() => addNewTab()}
                archiveView={archiveView}
                archiveCount={archivedTabs.length}
                onToggleArchive={() => setArchiveView((value) => !value)}
                sources={menuSources}
                tiles={menuTiles}
                onImport={openImport}
                onExport={openExport}
                onHome={openHome}
                onClear={clearAll}
            />

            {tabMenu && contextTab && (() => {
                const menuX = Math.min(tabMenu.x, window.innerWidth - 230);
                const menuY = Math.min(tabMenu.y, window.innerHeight - 320);
                return (
                    <div className="tab-context-menu" onClick={(e) => e.stopPropagation()} style={{ left: menuX, top: menuY }}>
                        <div className="tab-context-title">{contextTab.name}</div>
                        {contextTab.archived ? (
                            <>
                                <button className="tab-context-item" onClick={() => { switchTab(contextTab.id); setTabMenu(null); setIsMenuOpen(false); }}>{isEn ? 'Open (read-only)' : 'Открыть для чтения'}</button>
                                <button className="tab-context-item" onClick={() => restoreTab(contextTab.id)}>{isEn ? 'Restore from archive' : 'Вернуть из архива'}</button>
                                <div className="tab-context-divider" />
                                <button className="tab-context-item is-danger" onClick={() => deleteTab(contextTab.id)}>{isEn ? 'Delete tab' : 'Удалить вкладку'}</button>
                            </>
                        ) : (<>
                        <button className="tab-context-item" onClick={() => renameTab(contextTab.id)}>{isEn ? 'Rename' : 'Переименовать'}</button>
                        <button className="tab-context-item" onClick={() => duplicateTab(contextTab.id)}>{isEn ? 'Duplicate' : 'Дублировать'}</button>
                        <button className="tab-context-item" onClick={() => { openHariModal?.(contextTab.id); setTabMenu(null); setIsMenuOpen(false); }}>
                            {contextTab.hari?.enabled
                                ? `針 Hari · ${contextTab.hari.exeName || (isEn ? 'active' : 'активна')}`
                                : (isEn ? '針 Configure Hari…' : '針 Настроить Hari…')}
                        </button>
                        <button className="tab-context-item" onClick={() => { openSharedReading?.(contextTab.id); setTabMenu(null); }}>
                            {contextTab.shared?.role === 'host' ? (isEn ? `On air · ${contextTab.shared.code}` : `В эфире · ${contextTab.shared.code}`)
                                : contextTab.shared?.role === 'viewer' ? (isEn ? 'Broadcast you follow…' : 'Эфир, который смотришь…')
                                : (isEn ? 'Read together…' : 'Читать вместе…')}
                        </button>
                        {(
                            <label className="tab-context-field">
                                <span>{isEn ? 'Anki deck' : 'Колода Anki'}</span>
                                <select
                                    className="modern-select"
                                    value={contextTab.ankiDeck || ''}
                                    onChange={(event) => setTabDeck(contextTab.id, event.target.value)}
                                    onClick={(event) => event.stopPropagation()}
                                >
                                    <option value="">{isEn ? `As in settings: ${settings?.ankiDeck || '-'}` : `Как в настройках: ${settings?.ankiDeck || '-'}`}</option>
                                    {contextTab.ankiDeck && !tabDecks.includes(contextTab.ankiDeck) && <option value={contextTab.ankiDeck}>{contextTab.ankiDeck}</option>}
                                    {tabDecks.map((deck) => <option key={deck} value={deck}>{deck}</option>)}
                                </select>
                            </label>
                        )}
                        <div className="tab-context-divider" />
                        <div className="tab-context-title">{isEn ? 'Status' : 'Статус'}</div>
                        {(['planned', 'reading', 'paused', 'completed'] as const).map((value) => {
                            const meta = statusMeta(value);
                            return (
                                <button key={value} className="tab-context-item has-icon" onClick={() => setTabStatus(contextTab.id, value)}>
                                    <span className={`tab-status tab-status-${value}`} style={{ ['--status-color' as any]: meta.color }} />
                                    <span style={{ flex: 1 }}>{meta.label}</span>
                                    {(contextTab.status || 'planned') === value && <span style={{ color: 'var(--accent-blue)' }}>✓</span>}
                                </button>
                            );
                        })}
                        <div className="tab-context-divider" />
                        <button className="tab-context-item" disabled={visibleTabs.length <= 1} onClick={() => archiveTab(contextTab.id)}>{isEn ? 'Archive tab' : 'В архив'}</button>
                        <button className="tab-context-item is-danger" disabled={visibleTabs.length <= 1} onClick={() => deleteTab(contextTab.id)}>{isEn ? 'Delete tab' : 'Удалить вкладку'}</button>
                        </>)}
                    </div>
                );
            })()}

            <DeckPicker
                open={deckPickerOpen}
                tabName={activeTab?.name || ''}
                current={activeTab?.ankiDeck}
                defaultDeck={settings?.ankiDeck || ''}
                en={isEn}
                onPick={(deck) => { if (activeTab) setTabDeck(activeTab.id, deck || ''); setDeckPickerOpen(false); }}
                onClose={() => setDeckPickerOpen(false)}
            />
        </>
    );
};
