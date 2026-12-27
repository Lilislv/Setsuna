export type BoardNoteKind = 'grammar' | 'vocab' | 'note';
export type TabSubView = 'text' | 'board';

export type TabBoardNote = {
    id: string;
    /** Main grammar point, expression, or heading */
    title: string;
    /** Explanation, nuance, or important note */
    body: string;
    /** Optional example sentence (supports Setsuna dictionary lookup) */
    example?: string;
    kind: BoardNoteKind;
    pinned?: boolean;
    /** Display name of the person who created the note */
    authorName: string;
    /** Accent color of the author */
    authorColor: string;
    createdAt: number;
    updatedAt: number;
    /** Set when edited by someone other than the original author in co-op */
    editedByName?: string;
};

const VALID_KINDS = new Set<BoardNoteKind>(['grammar', 'vocab', 'note']);
const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;

export function createBoardNoteId(): string {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return crypto.randomUUID();
    }
    return `bn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function sanitizeBoardNote(raw: unknown): TabBoardNote | null {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Record<string, unknown>;
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : '';
    const title = typeof obj.title === 'string' ? obj.title.trim().slice(0, 240) : '';
    const body = typeof obj.body === 'string' ? obj.body.trim().slice(0, 4000) : '';
    const example = typeof obj.example === 'string' ? obj.example.trim().slice(0, 1000) : '';
    if (!id || (!title && !body)) return null;

    const rawKind = typeof obj.kind === 'string' ? (obj.kind as BoardNoteKind) : 'grammar';
    const kind: BoardNoteKind = VALID_KINDS.has(rawKind) ? rawKind : 'grammar';
    const authorName =
        typeof obj.authorName === 'string' && obj.authorName.trim()
            ? obj.authorName.trim().slice(0, 28)
            : 'Reader';
    const authorColor =
        typeof obj.authorColor === 'string' && HEX_COLOR_RE.test(obj.authorColor)
            ? obj.authorColor
            : '#4fa6ff';
    const now = Date.now();
    const createdAt =
        typeof obj.createdAt === 'number' && Number.isFinite(obj.createdAt) && obj.createdAt > 0
            ? obj.createdAt
            : now;
    const updatedAt =
        typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt > 0
            ? obj.updatedAt
            : createdAt;
    const editedByName =
        typeof obj.editedByName === 'string' && obj.editedByName.trim()
            ? obj.editedByName.trim().slice(0, 28)
            : undefined;

    return {
        id,
        title,
        body,
        ...(example ? { example } : {}),
        kind,
        pinned: Boolean(obj.pinned),
        authorName,
        authorColor,
        createdAt,
        updatedAt,
        ...(editedByName && editedByName !== authorName ? { editedByName } : {}),
    };
}

export function sortBoardNotes(notes: readonly TabBoardNote[]): TabBoardNote[] {
    return [...notes].sort((a, b) => {
        const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
        if (pinDiff !== 0) return pinDiff;
        if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
        return b.updatedAt - a.updatedAt;
    });
}

export function createBoardNote(
    input: { title: string; body: string; example?: string; kind?: BoardNoteKind; pinned?: boolean },
    author: { name: string; color: string },
    now = Date.now(),
): TabBoardNote {
    const title = input.title.trim().slice(0, 240);
    const body = input.body.trim().slice(0, 4000);
    const example = (input.example || '').trim().slice(0, 1000);
    const kind: BoardNoteKind = input.kind && VALID_KINDS.has(input.kind) ? input.kind : 'grammar';
    const authorName = author.name.trim().slice(0, 28) || 'Reader';
    const authorColor = HEX_COLOR_RE.test(author.color) ? author.color : '#4fa6ff';
    return {
        id: createBoardNoteId(),
        title,
        body,
        ...(example ? { example } : {}),
        kind,
        pinned: Boolean(input.pinned),
        authorName,
        authorColor,
        createdAt: now,
        updatedAt: now,
    };
}

export function applyBoardNoteUpsert(
    notes: readonly TabBoardNote[] | undefined,
    incoming: TabBoardNote,
): TabBoardNote[] {
    const list = notes ? [...notes] : [];
    const idx = list.findIndex((item) => item.id === incoming.id);
    if (idx >= 0) {
        const prev = list[idx];
        // Ignore stale out-of-order updates in co-op
        if (incoming.updatedAt < prev.updatedAt) {
            return list;
        }
        list[idx] = {
            ...incoming,
            // Preserve original author identity when edited by another participant
            authorName: prev.authorName || incoming.authorName,
            authorColor: prev.authorColor || incoming.authorColor,
            createdAt: prev.createdAt || incoming.createdAt,
        };
    } else {
        list.push(incoming);
    }
    return sortBoardNotes(list);
}

export function applyBoardNoteDelete(
    notes: readonly TabBoardNote[] | undefined,
    id: string,
): TabBoardNote[] {
    if (!notes || notes.length === 0) return [];
    return notes.filter((item) => item.id !== id);
}

export function mergeBoardNotes(
    existing: readonly TabBoardNote[] | undefined,
    incoming: readonly TabBoardNote[] | undefined,
): TabBoardNote[] {
    const byId = new Map<string, TabBoardNote>();
    for (const item of existing || []) {
        const clean = sanitizeBoardNote(item);
        if (clean) byId.set(clean.id, clean);
    }
    for (const item of incoming || []) {
        const clean = sanitizeBoardNote(item);
        if (!clean) continue;
        const prev = byId.get(clean.id);
        if (!prev || clean.updatedAt >= prev.updatedAt) {
            byId.set(clean.id, prev ? { ...clean, authorName: prev.authorName, authorColor: prev.authorColor, createdAt: prev.createdAt } : clean);
        }
    }
    return sortBoardNotes(Array.from(byId.values()));
}

export function filterBoardNotes(
    notes: readonly TabBoardNote[],
    query: string,
    kindFilter: BoardNoteKind | 'all',
): TabBoardNote[] {
    const q = query.trim().toLowerCase();
    return sortBoardNotes(
        notes.filter((note) => {
            if (kindFilter !== 'all' && note.kind !== kindFilter) return false;
            if (!q) return true;
            return (
                note.title.toLowerCase().includes(q)
                || note.body.toLowerCase().includes(q)
                || (note.example ? note.example.toLowerCase().includes(q) : false)
                || note.authorName.toLowerCase().includes(q)
            );
        }),
    );
}
