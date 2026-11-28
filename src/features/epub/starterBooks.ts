import type { Tab } from "../../utils/constants";

/**
 * Curated public-domain (CC0) starter books from Standard Ebooks, hosted as
 * release assets of github.com/lambdawesta/setsuna-starter-books.
 * The Rust side (`epub_starter_download`) only accepts URLs under this release prefix.
 */
export const STARTER_BOOKS_RELEASE_URL =
    "https://github.com/lambdawesta/setsuna-starter-books/releases/download/v1";

export type StarterBookLevel = "A2–B1" | "B1" | "B1–B2" | "B2" | "B2–C1";

export interface StarterBook {
    /** Asset base name: `<id>.epub` and `<id>.jpg` in the release. */
    id: string;
    /** Exactly as in the EPUB's dc:title, used to detect books already in the library. */
    title: string;
    author: string;
    level: StarterBookLevel;
    sizeBytes: number;
    about: { ru: string; en: string };
}

export const STARTER_BOOKS: readonly StarterBook[] = [
    {
        id: "alice-in-wonderland",
        title: "Alice’s Adventures in Wonderland",
        author: "Lewis Carroll",
        level: "A2–B1",
        sizeBytes: 18_598_964,
        about: { ru: "Сказка с иллюстрациями Тенниела", en: "Fairy tale with Tenniel's illustrations" },
    },
    {
        id: "wizard-of-oz",
        title: "The Wonderful Wizard of Oz",
        author: "L. Frank Baum",
        level: "A2–B1",
        sizeBytes: 681_132,
        about: { ru: "Сказочное путешествие в страну Оз", en: "A fairy-tale journey to the Land of Oz" },
    },
    {
        id: "peter-and-wendy",
        title: "Peter and Wendy",
        author: "J. M. Barrie",
        level: "A2–B1",
        sizeBytes: 773_247,
        about: { ru: "История Питера Пэна", en: "The story of Peter Pan" },
    },
    {
        id: "call-of-the-wild",
        title: "The Call of the Wild",
        author: "Jack London",
        level: "B1",
        sizeBytes: 478_511,
        about: { ru: "Приключения пса на Аляске", en: "A dog's adventure in the Klondike" },
    },
    {
        id: "jekyll-and-hyde",
        title: "The Strange Case of Dr. Jekyll and Mr. Hyde",
        author: "Robert Louis Stevenson",
        level: "B1–B2",
        sizeBytes: 492_183,
        about: { ru: "Короткая готическая повесть", en: "A short gothic novella" },
    },
    {
        id: "time-machine",
        title: "The Time Machine",
        author: "H. G. Wells",
        level: "B1–B2",
        sizeBytes: 535_522,
        about: { ru: "Классика научной фантастики", en: "A science-fiction classic" },
    },
    {
        id: "sherlock-holmes",
        title: "The Adventures of Sherlock Holmes",
        author: "Arthur Conan Doyle",
        level: "B1–B2",
        sizeBytes: 742_061,
        about: { ru: "Двенадцать детективных рассказов", en: "Twelve detective stories" },
    },
    {
        id: "dorian-gray",
        title: "The Picture of Dorian Gray",
        author: "Oscar Wilde",
        level: "B2",
        sizeBytes: 634_140,
        about: { ru: "Роман о красоте и пороке", en: "A novel of beauty and corruption" },
    },
    {
        id: "pride-and-prejudice",
        title: "Pride and Prejudice",
        author: "Jane Austen",
        level: "B2–C1",
        sizeBytes: 831_931,
        about: { ru: "Классический роман нравов", en: "The classic novel of manners" },
    },
    {
        id: "frankenstein",
        title: "Frankenstein",
        author: "Mary Shelley",
        level: "B2–C1",
        sizeBytes: 685_768,
        about: { ru: "Первый научно-фантастический роман", en: "The first science-fiction novel" },
    },
];

export const starterBookEpubUrl = (book: StarterBook): string =>
    `${STARTER_BOOKS_RELEASE_URL}/${book.id}.epub`;

export const starterBookCoverUrl = (book: StarterBook): string =>
    `${STARTER_BOOKS_RELEASE_URL}/${book.id}.jpg`;

/** Letters and digits only, so curly vs straight apostrophes and punctuation never matter. */
export function normalizeStarterTitle(title: string): string {
    return title.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

/** The non-archived library tab holding this starter book, if it was already added. */
export function findStarterBookTab(book: StarterBook, tabs: readonly Tab[]): Tab | null {
    const wanted = normalizeStarterTitle(book.title);
    return tabs.find((tab) =>
        tab.mode === "epub"
        && !tab.archived
        && normalizeStarterTitle(tab.epub?.title || tab.name || "") === wanted,
    ) ?? null;
}

export function formatStarterBookSize(bytes: number, language: "ru" | "en"): string {
    const mb = bytes / (1024 * 1024);
    if (mb >= 1) {
        const value = mb >= 10 ? Math.round(mb).toString() : mb.toFixed(1);
        return language === "en" ? `${value} MB` : `${value.replace(".", ",")} МБ`;
    }
    const kb = Math.max(1, Math.round(bytes / 1024));
    return language === "en" ? `${kb} KB` : `${kb} КБ`;
}
