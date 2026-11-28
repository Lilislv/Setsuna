import { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import type { Tab } from "../../utils/constants";
import type { AppLanguage } from "../../utils/i18n";
import { IconBookTab, IconClose } from "../../components/Icons";
import { MOBILE_BACK_PRIORITY, useMobileBackHandler } from "../../utils/mobileBack";
import { discardStarterBookDownload, downloadStarterBook } from "./epubApi";
import {
    STARTER_BOOKS,
    findStarterBookTab,
    formatStarterBookSize,
    starterBookCoverUrl,
    starterBookEpubUrl,
    type StarterBook,
} from "./starterBooks";
import "./starterBooks.css";

interface StarterBooksModalProps {
    books: Tab[];
    language: AppLanguage;
    isMobile: boolean;
    /** Imports a local book file into the library; resolves to the new tab id. */
    onImportBook: (path: string) => Promise<number | null>;
    /** Opens a book; the tab may not be in `books` yet right after an import. */
    onOpenBook: (tabId: number) => void;
    onClose: () => void;
}

const STRINGS = {
    ru: {
        title: "Бесплатные книги",
        subtitle: "Классика на английском: скачай и сразу читай",
        credit: "Издания Standard Ebooks, общественное достояние (CC0)",
        read: "Читать",
        download: "Скачать и читать",
        downloading: "Скачиваю…",
        inLibrary: "В библиотеке",
        failed: "Не удалось скачать. Проверь интернет и попробуй ещё раз.",
        close: "Закрыть",
        level: "Уровень",
    },
    en: {
        title: "Free books",
        subtitle: "English classics: download and start reading",
        credit: "Standard Ebooks editions, public domain (CC0)",
        read: "Read",
        download: "Download & read",
        downloading: "Downloading…",
        inLibrary: "In library",
        failed: "Download failed. Check your connection and try again.",
        close: "Close",
        level: "Level",
    },
} as const;

function StarterCover({ book }: { book: StarterBook }) {
    const [failed, setFailed] = useState(false);
    if (failed) {
        return (
            <div className="starter-book-cover is-placeholder" aria-hidden="true">
                <IconBookTab />
            </div>
        );
    }
    return (
        <img
            className="starter-book-cover"
            src={starterBookCoverUrl(book)}
            alt=""
            loading="lazy"
            draggable={false}
            onError={() => setFailed(true)}
        />
    );
}

export default function StarterBooksModal({
    books,
    language,
    isMobile,
    onImportBook,
    onOpenBook,
    onClose,
}: StarterBooksModalProps) {
    const lang = language === "en" ? "en" : "ru";
    const s = STRINGS[lang];
    const [downloading, setDownloading] = useState<ReadonlySet<string>>(() => new Set());
    const [errors, setErrors] = useState<Record<string, boolean>>({});

    useMobileBackHandler(true, MOBILE_BACK_PRIORITY.MODAL, onClose);

    useEffect(() => {
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopPropagation();
            onClose();
        };
        window.addEventListener("keydown", onKeyDown, true);
        return () => window.removeEventListener("keydown", onKeyDown, true);
    }, [onClose]);

    const handleRead = useCallback(async (book: StarterBook) => {
        const existing = findStarterBookTab(book, books);
        if (existing) {
            onOpenBook(existing.id);
            return;
        }
        if (downloading.has(book.id)) return;
        setErrors((prev) => ({ ...prev, [book.id]: false }));
        setDownloading((prev) => new Set(prev).add(book.id));
        let stagedPath: string | null = null;
        let tabId: number | null = null;
        try {
            stagedPath = await downloadStarterBook(starterBookEpubUrl(book));
            tabId = await onImportBook(stagedPath);
        } catch (error) {
            console.warn("[starter-books] download failed", book.id, error);
        } finally {
            if (stagedPath) void discardStarterBookDownload(stagedPath).catch(() => {});
            setDownloading((prev) => {
                const next = new Set(prev);
                next.delete(book.id);
                return next;
            });
        }
        if (tabId === null) {
            setErrors((prev) => ({ ...prev, [book.id]: true }));
            return;
        }
        onOpenBook(tabId);
    }, [books, downloading, onImportBook, onOpenBook]);

    const modal = (
        <div className="epub-modal-backdrop" onClick={onClose}>
            <div
                className={`epub-modal-card starter-books-modal${isMobile ? " is-mobile" : ""}`}
                role="dialog"
                aria-modal="true"
                aria-label={s.title}
                onClick={(e) => e.stopPropagation()}
            >
                <div className="epub-modal-head">
                    <div className="starter-books-head-text">
                        <strong>{s.title}</strong>
                        <span className="epub-modal-sub">{s.subtitle}</span>
                    </div>
                    <button
                        type="button"
                        className="epub-glass-btn epub-glass-circle"
                        onClick={onClose}
                        aria-label={s.close}
                    >
                        <IconClose />
                    </button>
                </div>

                <ul className="starter-books-grid">
                    {STARTER_BOOKS.map((book) => {
                        const inLibrary = findStarterBookTab(book, books) !== null;
                        const busy = downloading.has(book.id);
                        return (
                            <li key={book.id} className="starter-book-card">
                                <StarterCover book={book} />
                                <div className="starter-book-info">
                                    <div className="starter-book-title">{book.title}</div>
                                    <div className="starter-book-author">{book.author}</div>
                                    <div className="starter-book-about">{book.about[lang]}</div>
                                    <div className="starter-book-meta">
                                        <span className="starter-book-level" title={s.level}>{book.level}</span>
                                        <span>{inLibrary ? s.inLibrary : formatStarterBookSize(book.sizeBytes, lang)}</span>
                                    </div>
                                    <button
                                        type="button"
                                        className={`starter-book-action${inLibrary ? " is-owned" : " btn-primary"}`}
                                        disabled={busy}
                                        aria-busy={busy}
                                        onClick={() => void handleRead(book)}
                                    >
                                        {busy ? s.downloading : inLibrary ? s.read : s.download}
                                    </button>
                                    {errors[book.id] && (
                                        <div className="starter-book-error" role="alert">{s.failed}</div>
                                    )}
                                </div>
                            </li>
                        );
                    })}
                </ul>

                <div className="starter-books-credit">{s.credit}</div>
            </div>
        </div>
    );

    return createPortal(modal, document.body);
}
