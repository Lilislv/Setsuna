import { useState } from 'react';
import { createRoot } from 'react-dom/client';
import EpubLibrary from '../src/features/epub/EpubLibrary';
import { STARTER_BOOKS } from '../src/features/epub/starterBooks';
import { themes, type Tab } from '../src/utils/constants';
import '../src/index.css';
import '../src/App.css';
import '../src/features/epub/epub.css';

// Visual check for the free starter books catalog. Downloads and imports are mocked;
// covers load from the real release. ?lang=en, ?mobile=1, ?fail=1, ?books=1 (start with one book).
Object.entries(themes.dark).forEach(([key, value]) => document.documentElement.style.setProperty(key, String(value)));
const params = new URLSearchParams(location.search);
const failDownloads = params.get('fail') === '1';
(window as any).calls = [];
(window as any).__TAURI_INTERNALS__ = {
    transformCallback: () => 1,
    unregisterCallback: () => {},
    invoke: async (command: string, args: any) => {
        (window as any).calls.push([command, args]);
        if (command === 'epub_starter_download') {
            await new Promise((resolve) => setTimeout(resolve, 900));
            if (failDownloads) throw new Error('HTTP 503');
            return `C:/staged/${String(args.url).split('/').pop()}`;
        }
        return null;
    },
};

const bookTab = (id: number, title: string): Tab => ({
    id, name: title, lines: [], status: 'reading', speedSamples: [], mode: 'epub', readerProgress: 0,
    epub: { title, author: 'Author', path: `C:/books/${id}.epub`, lines: [], progress: 0, chapterIndex: 0, chapterOffset: 0, addedAt: Date.now() },
} as unknown as Tab);

function Harness() {
    const [books, setBooks] = useState<Tab[]>(() => params.get('books') === '1' ? [bookTab(1, 'Frankenstein')] : []);
    const [opened, setOpened] = useState<string>('—');
    return <div style={{ minHeight: '100vh', background: 'var(--bg-main)', color: 'var(--text-main)' }}>
        <div id="opened" style={{ padding: 8, fontSize: 12 }}>opened: {opened}</div>
        <EpubLibrary
            books={books}
            coversByPath={{}}
            language={params.get('lang') === 'en' ? 'en' : 'ru'}
            isMobile={params.get('mobile') === '1'}
            onOpenFile={() => {}}
            onSelectBook={(id) => setOpened(books.find((b) => b.id === id)?.epub?.title || String(id))}
            onRemoveBook={() => {}}
            onImportStarterBook={async (path) => {
                const book = STARTER_BOOKS.find((b) => path.endsWith(`/${b.id}.epub`));
                if (!book) return null;
                const id = Date.now();
                setBooks((prev) => [...prev, bookTab(id, book.title)]);
                return id;
            }}
        />
    </div>;
}
createRoot(document.getElementById('root')!).render(<Harness />);
