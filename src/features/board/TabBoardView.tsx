import { useMemo, useState } from 'react';
import type { Tab } from '../../utils/constants';
import { SHARED_PROFILE_COLORS, type SharedProfile } from '../../utils/sharedReading';
import type { ShareStatus } from '../../utils/useSharedReading';
import {
    createBoardNote,
    filterBoardNotes,
    type BoardNoteKind,
    type TabBoardNote,
} from './boardTypes';
import './TabBoardView.css';

interface TabBoardViewProps {
    tab: Tab;
    isEn: boolean;
    isMobile?: boolean;
    profile: SharedProfile;
    sharedStatus?: ShareStatus;
    onUpdateProfile: (next: SharedProfile) => void;
    onUpsertNote: (tabId: number, note: TabBoardNote) => void;
    onDeleteNote: (tabId: number, noteId: string) => void;
    onSwitchToText: () => void;
}

const KIND_ORDER: BoardNoteKind[] = ['grammar', 'vocab', 'note'];

function formatNoteTime(ts: number, isEn: boolean): string {
    const d = new Date(ts);
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay =
        d.getFullYear() === now.getFullYear()
        && d.getMonth() === now.getMonth()
        && d.getDate() === now.getDate();
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    if (sameDay) return `${hh}:${mm}`;
    const dd = String(d.getDate()).padStart(2, '0');
    const mo = String(d.getMonth() + 1).padStart(2, '0');
    return isEn ? `${mo}/${dd} ${hh}:${mm}` : `${dd}.${mo} ${hh}:${mm}`;
}

export default function TabBoardView({
    tab,
    isEn,
    isMobile = false,
    profile,
    sharedStatus,
    onUpdateProfile,
    onUpsertNote,
    onDeleteNote,
    onSwitchToText,
}: TabBoardViewProps) {
    const L = (en: string, ru: string) => (isEn ? en : ru);

    const notes = tab.boardNotes || [];
    const readOnly = Boolean(tab.archived || (tab.shared?.role === 'viewer' && tab.shared.ended));
    const isCoopLive = Boolean(tab.shared && !tab.shared.ended && sharedStatus?.state === 'live');
    const coopMembers = sharedStatus?.members || [];

    const [query, setQuery] = useState('');
    const [kindFilter, setKindFilter] = useState<BoardNoteKind | 'all'>('all');

    // Composer / edit state
    const [composerOpen, setComposerOpen] = useState(false);
    const [editingNote, setEditingNote] = useState<TabBoardNote | null>(null);
    const [draftKind, setDraftKind] = useState<BoardNoteKind>('grammar');
    const [draftTitle, setDraftTitle] = useState('');
    const [draftBody, setDraftBody] = useState('');
    const [draftExample, setDraftExample] = useState('');

    // Inline author signature editor
    const [editingProfile, setEditingProfile] = useState(false);
    const [profileNameDraft, setProfileNameDraft] = useState(profile.name);
    const [profileColorDraft, setProfileColorDraft] = useState(profile.color);

    const lastReadableLine = useMemo(() => {
        for (let i = tab.lines.length - 1; i >= 0; i -= 1) {
            const cleaned = tab.lines[i]?.trim();
            if (cleaned) return cleaned;
        }
        return '';
    }, [tab.lines]);

    const visibleNotes = useMemo(
        () => filterBoardNotes(notes, query, kindFilter),
        [notes, query, kindFilter],
    );

    const kindLabel = (kind: BoardNoteKind): string => {
        if (kind === 'grammar') return L('Grammar', 'Грамматика');
        if (kind === 'vocab') return L('Expression', 'Словарь');
        return L('Note', 'Заметка');
    };

    const openNewComposer = (kind: BoardNoteKind = 'grammar') => {
        if (readOnly) return;
        setEditingNote(null);
        setDraftKind(kind);
        setDraftTitle('');
        setDraftBody('');
        setDraftExample('');
        setComposerOpen(true);
    };

    const openEditComposer = (note: TabBoardNote) => {
        if (readOnly) return;
        setEditingNote(note);
        setDraftKind(note.kind);
        setDraftTitle(note.title);
        setDraftBody(note.body);
        setDraftExample(note.example || '');
        setComposerOpen(true);
    };

    const closeComposer = () => {
        setComposerOpen(false);
        setEditingNote(null);
        setDraftTitle('');
        setDraftBody('');
        setDraftExample('');
    };

    const handleSaveNote = () => {
        if (readOnly) return;
        const cleanTitle = draftTitle.trim();
        const cleanBody = draftBody.trim();
        const cleanExample = draftExample.trim();
        if (!cleanTitle && !cleanBody) return;

        const now = Date.now();
        if (editingNote) {
            const editedByOther =
                profile.name.trim() && profile.name.trim() !== editingNote.authorName
                    ? profile.name.trim()
                    : editingNote.editedByName;
            onUpsertNote(tab.id, {
                ...editingNote,
                title: cleanTitle,
                body: cleanBody,
                example: cleanExample || undefined,
                kind: draftKind,
                updatedAt: now,
                ...(editedByOther && editedByOther !== editingNote.authorName
                    ? { editedByName: editedByOther }
                    : { editedByName: undefined }),
            });
        } else {
            const created = createBoardNote(
                {
                    title: cleanTitle,
                    body: cleanBody,
                    example: cleanExample || undefined,
                    kind: draftKind,
                },
                profile,
                now,
            );
            onUpsertNote(tab.id, created);
        }
        closeComposer();
    };

    const handleTogglePin = (note: TabBoardNote) => {
        if (readOnly) return;
        onUpsertNote(tab.id, {
            ...note,
            pinned: !note.pinned,
            updatedAt: Date.now(),
        });
    };

    const handleSaveProfile = () => {
        const nextName = profileNameDraft.trim() || profile.name;
        onUpdateProfile({ name: nextName, color: profileColorDraft });
        setEditingProfile(false);
    };

    return (
        <div className={`tboard-root${isMobile ? ' is-mobile' : ''}`}>
            <div className="tboard-inner">
                <header className="tboard-head">
                    <div className="tboard-head-left">
                        <div className="tboard-subtabs" role="tablist" aria-label={L('Tab view', 'Вид вкладки')}>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={false}
                                className="tboard-subtab"
                                onClick={onSwitchToText}
                            >
                                ← {L('Text', 'Текст')}
                            </button>
                            <button
                                type="button"
                                role="tab"
                                aria-selected={true}
                                className="tboard-subtab is-active"
                            >
                                {L('Board', 'Доска')}
                                {notes.length > 0 && <span className="tboard-count">{notes.length}</span>}
                            </button>
                        </div>
                        <div className="tboard-title-wrap">
                            <h2>{tab.name || L('Reading', 'Чтение')}</h2>
                            {isCoopLive && (
                                <span className="tboard-coop-pill" title={L('Shared live board — everyone in the room can add and edit notes', 'Общая доска эфира — писать и править могут все участники')}>
                                    <span className="tboard-coop-dot" aria-hidden="true" />
                                    {L('Co-op live', 'Общая доска')}
                                    {coopMembers.length > 1 ? ` · ${coopMembers.length}` : ''}
                                </span>
                            )}
                            {readOnly && (
                                <span className="tboard-readonly-pill">
                                    {L('Read-only', 'Только чтение')}
                                </span>
                            )}
                        </div>
                    </div>

                    <div className="tboard-head-right">
                        <button
                            type="button"
                            className="tboard-author-btn"
                            onClick={() => {
                                setProfileNameDraft(profile.name);
                                setProfileColorDraft(profile.color);
                                setEditingProfile((v) => !v);
                            }}
                            title={L('Your signature on notes', 'Твоя подпись на карточках')}
                        >
                            <span className="tboard-author-dot" style={{ background: profile.color }} aria-hidden="true" />
                            <span>{profile.name}</span>
                            <span className="tboard-author-edit" aria-hidden="true">✎</span>
                        </button>
                        {!readOnly && (
                            <button
                                type="button"
                                className="tboard-add-btn"
                                onClick={() => (composerOpen && !editingNote ? closeComposer() : openNewComposer(kindFilter === 'all' ? 'grammar' : kindFilter))}
                            >
                                + {L('New note', 'Запись')}
                            </button>
                        )}
                    </div>
                </header>

                {editingProfile && (
                    <div className="tboard-profile-bar">
                        <span className="tboard-profile-label">{L('Sign notes as:', 'Подпись:')}</span>
                        <input
                            type="text"
                            className="tboard-profile-input"
                            value={profileNameDraft}
                            maxLength={24}
                            onChange={(e) => setProfileNameDraft(e.target.value)}
                            onKeyDown={(e) => {
                                if (e.key === 'Enter') handleSaveProfile();
                                if (e.key === 'Escape') setEditingProfile(false);
                            }}
                            placeholder={L('Your name…', 'Твоё имя…')}
                            autoFocus
                        />
                        <div className="tboard-profile-colors">
                            {SHARED_PROFILE_COLORS.map((color) => (
                                <button
                                    key={color}
                                    type="button"
                                    className={`tboard-color-swatch${profileColorDraft === color ? ' is-selected' : ''}`}
                                    style={{ background: color }}
                                    onClick={() => setProfileColorDraft(color)}
                                    aria-label={color}
                                />
                            ))}
                        </div>
                        <button type="button" className="tboard-btn is-primary" onClick={handleSaveProfile}>
                            {L('Save', 'Сохранить')}
                        </button>
                        <button type="button" className="tboard-btn" onClick={() => setEditingProfile(false)}>
                            {L('Cancel', 'Отмена')}
                        </button>
                    </div>
                )}

                <div className="tboard-toolbar">
                    <div className="tboard-filters" role="group" aria-label={L('Filter notes', 'Фильтр записей')}>
                        <button
                            type="button"
                            className={`tboard-filter-chip${kindFilter === 'all' ? ' is-active' : ''}`}
                            onClick={() => setKindFilter('all')}
                        >
                            {L('All', 'Все')}
                        </button>
                        {KIND_ORDER.map((kind) => (
                            <button
                                key={kind}
                                type="button"
                                className={`tboard-filter-chip is-${kind}${kindFilter === kind ? ' is-active' : ''}`}
                                onClick={() => setKindFilter(kind)}
                            >
                                {kindLabel(kind)}
                            </button>
                        ))}
                    </div>
                    <input
                        type="search"
                        className="tboard-search"
                        value={query}
                        onChange={(e) => setQuery(e.target.value)}
                        placeholder={L('Search grammar, notes, or author…', 'Поиск по грамматике, заметкам или автору…')}
                    />
                </div>

                {composerOpen && !readOnly && (
                    <section className="tboard-composer">
                        <div className="tboard-composer-top">
                            <div className="tboard-kind-picks">
                                {KIND_ORDER.map((kind) => (
                                    <button
                                        key={kind}
                                        type="button"
                                        className={`tboard-filter-chip is-${kind}${draftKind === kind ? ' is-active' : ''}`}
                                        onClick={() => setDraftKind(kind)}
                                    >
                                        {kindLabel(kind)}
                                    </button>
                                ))}
                            </div>
                            <span className="tboard-composer-sign">
                                <span className="tboard-author-dot" style={{ background: editingNote ? editingNote.authorColor : profile.color }} />
                                {editingNote
                                    ? L(`Editing note by ${editingNote.authorName}`, `Редактирование записи (${editingNote.authorName})`)
                                    : L(`Will be signed as ${profile.name}`, `Подпишется как ${profile.name}`)}
                            </span>
                        </div>

                        <input
                            type="text"
                            className="tboard-input"
                            value={draftTitle}
                            onChange={(e) => setDraftTitle(e.target.value)}
                            onKeyDown={(e) => {
                                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                    e.preventDefault();
                                    handleSaveNote();
                                } else if (e.key === 'Escape') {
                                    closeComposer();
                                }
                            }}
                            placeholder={
                                draftKind === 'grammar'
                                    ? L('Grammar pattern (e.g. 〜わけにはいかない)', 'Конструкция / грамматика (напр. 〜わけにはいかない)')
                                    : draftKind === 'vocab'
                                        ? L('Word or phrase', 'Слово или выражение')
                                        : L('Heading (optional)', 'Заголовок (необязательно)')
                            }
                            autoFocus
                        />

                        <textarea
                            className="tboard-textarea"
                            rows={3}
                            value={draftBody}
                            onChange={(e) => setDraftBody(e.target.value)}
                            onKeyDown={(e) => {
                                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                    e.preventDefault();
                                    handleSaveNote();
                                } else if (e.key === 'Escape') {
                                    closeComposer();
                                }
                            }}
                            placeholder={L('Meaning, nuance, or important note… (Ctrl+Enter to save)', 'Объяснение, нюанс или важная заметка… (Ctrl+Enter — сохранить)')}
                        />

                        <div className="tboard-example-row">
                            <input
                                type="text"
                                className="tboard-input tboard-example-input"
                                value={draftExample}
                                onChange={(e) => setDraftExample(e.target.value)}
                                onKeyDown={(e) => {
                                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                                        e.preventDefault();
                                        handleSaveNote();
                                    } else if (e.key === 'Escape') {
                                        closeComposer();
                                    }
                                }}
                                placeholder={L('Example sentence (optional)', 'Пример предложения (необязательно)')}
                            />
                            {lastReadableLine && (
                                <button
                                    type="button"
                                    className="tboard-btn"
                                    onClick={() => setDraftExample(lastReadableLine)}
                                    title={lastReadableLine}
                                >
                                    {L('Use last line', 'Из последней строки')}
                                </button>
                            )}
                        </div>

                        <div className="tboard-composer-actions">
                            <button type="button" className="tboard-btn" onClick={closeComposer}>
                                {L('Cancel', 'Отмена')}
                            </button>
                            <button
                                type="button"
                                className="tboard-btn is-primary"
                                disabled={!draftTitle.trim() && !draftBody.trim()}
                                onClick={handleSaveNote}
                            >
                                {editingNote ? L('Save changes', 'Сохранить') : L('Add to board', 'Добавить на доску')}
                            </button>
                        </div>
                    </section>
                )}

                <div className="tboard-scroll">
                    {visibleNotes.length === 0 ? (
                        <div className="tboard-empty">
                            <div className="tboard-empty-icon" aria-hidden="true">文</div>
                            <strong>
                                {notes.length === 0
                                    ? L('This tab’s grammar board is empty', 'Доска грамматики этой вкладки пока пуста')
                                    : L('Nothing matches your filter', 'По фильтру ничего не найдено')}
                            </strong>
                            <p>
                                {notes.length === 0
                                    ? L(
                                        'Jot down grammar patterns, expressions, or story notes. In co-op rooms, everyone can write here and each card shows who added it.',
                                        'Записывай сюда выученную грамматику, выражения или важные заметки по тексту. В кооп-режиме писать могут все участники, а каждая карточка подписывается автором.',
                                    )
                                    : L('Try clearing the search query or switching the category.', 'Попробуй очистить поиск или выбрать другую категорию.')}
                            </p>
                            {notes.length === 0 && !readOnly && !composerOpen && (
                                <button
                                    type="button"
                                    className="tboard-btn is-primary"
                                    onClick={() => openNewComposer('grammar')}
                                >
                                    + {L('Add first note', 'Добавить первую запись')}
                                </button>
                            )}
                        </div>
                    ) : (
                        <div className="tboard-grid">
                            {visibleNotes.map((note) => (
                                <article
                                    key={note.id}
                                    className={`tboard-card is-${note.kind}${note.pinned ? ' is-pinned' : ''}`}
                                >
                                    <div className="tboard-card-top">
                                        <span className={`tboard-kind-badge is-${note.kind}`}>
                                            {kindLabel(note.kind)}
                                        </span>
                                        {note.pinned && (
                                            <span className="tboard-pin-badge" title={L('Pinned', 'Закреплено')}>
                                                📌
                                            </span>
                                        )}
                                        {!readOnly && (
                                            <div className="tboard-card-actions">
                                                <button
                                                    type="button"
                                                    className={`tboard-icon-btn${note.pinned ? ' is-active' : ''}`}
                                                    onClick={() => handleTogglePin(note)}
                                                    title={note.pinned ? L('Unpin', 'Открепить') : L('Pin to top', 'Закрепить сверху')}
                                                    aria-label={note.pinned ? L('Unpin', 'Открепить') : L('Pin', 'Закрепить')}
                                                >
                                                    📌
                                                </button>
                                                <button
                                                    type="button"
                                                    className="tboard-icon-btn"
                                                    onClick={() => openEditComposer(note)}
                                                    title={L('Edit', 'Редактировать')}
                                                    aria-label={L('Edit', 'Редактировать')}
                                                >
                                                    ✎
                                                </button>
                                                <button
                                                    type="button"
                                                    className="tboard-icon-btn is-danger"
                                                    onClick={() => onDeleteNote(tab.id, note.id)}
                                                    title={L('Delete', 'Удалить')}
                                                    aria-label={L('Delete', 'Удалить')}
                                                >
                                                    ×
                                                </button>
                                            </div>
                                        )}
                                    </div>

                                    {note.title && (
                                        <h3 className="tboard-card-title text-line">{note.title}</h3>
                                    )}
                                    {note.body && (
                                        <p className="tboard-card-body">{note.body}</p>
                                    )}
                                    {note.example && (
                                        <blockquote className="tboard-card-example text-line">
                                            {note.example}
                                        </blockquote>
                                    )}

                                    <footer className="tboard-card-foot">
                                        <span className="tboard-card-author">
                                            <span
                                                className="tboard-author-dot"
                                                style={{ background: note.authorColor }}
                                                aria-hidden="true"
                                            />
                                            <strong>{note.authorName}</strong>
                                            {note.editedByName && note.editedByName !== note.authorName && (
                                                <span className="tboard-card-edited">
                                                    · {L(`ed. ${note.editedByName}`, `ред. ${note.editedByName}`)}
                                                </span>
                                            )}
                                        </span>
                                        <time className="tboard-card-time" dateTime={new Date(note.createdAt).toISOString()}>
                                            {formatNoteTime(note.createdAt, isEn)}
                                        </time>
                                    </footer>
                                </article>
                            ))}
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}
