import { addPlayerNote, subtitleScenes } from "../features/player/mining";
import { writeText as writeClipboardText } from '@tauri-apps/plugin-clipboard-manager';
import type { PlayerScene } from "../features/player/model";
import { createHoverScanQueue, findHoverTextPoint, sameHoverTextPoint, scanTextNodes, selectScanRange } from '../utils/hoverScan';
import { trackLookup } from '../utils/lookupStats';
﻿import React, { useEffect, useState } from "react";
import { invoke } from '@tauri-apps/api/core';
import { useCallback, useMemo, useRef } from "react";
import { AppSettings } from "./SettingsModal";
import { checkWordsStatusMulti, addNote, browseAnkiCards } from "../utils/anki";
import { captureMobileScreen, hasMobileScreenCapture } from "../utils/mobileFiles";
import { getTranslator } from "../utils/i18n";
import { CaptureSourceBinding } from "../utils/constants";
import { selectActiveLookupResult } from '../utils/lookupResults';
import { isMobilePlatform } from '../utils/platform';
import { isTapGesture, isTouchModeActive, useTouchMode } from '../utils/touchMode';
import { withReadableCyrillic } from '../utils/cyrillicFace';
import { TokenizedLine } from './TextContainer';
import { audioPreviewUrl, resolveDictionaryAudio } from '../utils/dictionaryAudio';
import { canRequestCaptureSource, requestCaptureSource } from '../utils/captureRequest';


export interface DeinflectReason { rule: any; desc: any; in_suffix?: string; out_suffix?: string; }
export interface FrequencyData { dict_name: string; display_value: string; value: number; }
export interface PitchData { dict_name: string; reading: string; position: number; }
export interface PronunciationData { dict_name: string; reading: string; ipa: string; tags: string; }
export interface DictEntry {
    term: string; reading: string; definition?: string; definitions?: string[]; dict_name: string;
    tags: string; deinflection_reasons: DeinflectReason[]; frequencies: FrequencyData[]; pitches: PitchData[]; pronunciations: PronunciationData[]; source_length: number;
}
export interface LookupData {
    rect: DOMRect;
    entries: DictEntry[];
    word: string;
    sentence: string;
    isKanjiLookup?: boolean;
    playerScene?: PlayerScene;
    source?: 'internal' | 'external';
    screenPoint?: { x: number; y: number };
    externalScreenshot?: string | null;
    /** Character range of the looked-up word inside `sentence` (phone sheet). */
    match?: { start: number; length: number };
    /** No dictionary is installed: the popup explains that instead of showing nothing. */
    noDictionaries?: boolean;
}

/** Sent by the "no dictionaries" card; App opens Settings → Lookup → Dictionaries. */
export const OPEN_SETTINGS_EVENT = 'setsuna:open-settings';
export type LookupScreenshotSource =
    | { kind: 'internal' }
    | { kind: 'process'; captureSource: CaptureSourceBinding }
    | { kind: 'region'; dataUrl: string }
    | { kind: 'callback'; capture: () => Promise<string | null>; unavailableMessage?: string }
    | { kind: 'none' };

export interface LookuperProps {
    stack?: LookupData[]; 
    onAppend?: (data: LookupData) => void; 
    onReplace?: (data: LookupData) => void;
    onReplaceAt?: (index: number, data: LookupData) => void;
    onSlice?: (idx: number) => void; 
    settings?: AppSettings; 

    captureSource?: CaptureSourceBinding | null;
    screenshotSource?: LookupScreenshotSource;
    ankiDeck?: string;
    onClose?: () => void;
    /** Phone sheet: tapping a word in the sentence card above the sheet. */
    onSentenceLookup?: (word: string, sentence: string, cursor?: number, boundaries?: number[], lemma?: string) => unknown;
    /** Phone sheet: render the sentence context card vertically when reading in vertical-rl mode. */
    verticalContext?: boolean;
}

const normalizeCodeUnitOffset = (text: string, offset: number) => {
    let bounded = Math.max(0, Math.min(offset, text.length));
    if (
        bounded > 0
        && bounded < text.length
        && text.charCodeAt(bounded) >= 0xdc00
        && text.charCodeAt(bounded) <= 0xdfff
        && text.charCodeAt(bounded - 1) >= 0xd800
        && text.charCodeAt(bounded - 1) <= 0xdbff
    ) {
        bounded -= 1;
    }
    return bounded;
};

// DOM Range offsets are UTF-16 code units, while Rust string offsets are
// Unicode scalar indexes. Keep that conversion at the WebView boundary.
const codeUnitToCodePointOffset = (text: string, offset: number) => {
    const end = normalizeCodeUnitOffset(text, offset);
    let codeUnits = 0;
    let codePoints = 0;
    while (codeUnits < end) {
        const value = text.codePointAt(codeUnits);
        if (value === undefined) break;
        codeUnits += value > 0xffff ? 2 : 1;
        codePoints += 1;
    }
    return codePoints;
};

const codePointToCodeUnitOffset = (text: string, offset: number) => {
    const end = Math.max(0, offset);
    let codeUnits = 0;
    let codePoints = 0;
    while (codeUnits < text.length && codePoints < end) {
        const value = text.codePointAt(codeUnits);
        if (value === undefined) break;
        codeUnits += value > 0xffff ? 2 : 1;
        codePoints += 1;
    }
    return codeUnits;
};

export const IconAudio = () => <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z"></path><path d="M19.07 4.93a10 10 0 0 1 0 14.14M15.54 8.46a5 5 0 0 1 0 7.07"></path></svg>;
export const IconAudioOff = () => <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M11 5L6 9H2v6h4l5 4V5z"></path><line x1="23" y1="9" x2="17" y2="15"></line><line x1="17" y1="9" x2="23" y2="15"></line></svg>;
export const IconCamera = () => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"></path><circle cx="12" cy="13" r="4"></circle></svg>;
export const IconEye = () => <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>;

export const LOOKUP_DEFAULT_FONT_STACK = '"Segoe UI", "Noto Sans JP", "Yu Gothic UI", "Yu Gothic", "Meiryo", "BIZ UDPGothic", Arial, sans-serif';
/** `lookupFontFamily` value that makes the lookup follow the reader text font. */
export const LOOKUP_FONT_FOLLOW_TEXT = '__text__';
const LOOKUP_FONT_STACK = `var(--lookup-font-family, ${LOOKUP_DEFAULT_FONT_STACK})`;

/** Resolves the lookup popup font from settings; empty means the default sans stack. */
export const resolveLookupFontFamily = (settings: Partial<AppSettings> | null | undefined): string => {
    const choice = settings?.lookupFontFamily || '';
    if (!choice) return LOOKUP_DEFAULT_FONT_STACK;
    const family = choice === LOOKUP_FONT_FOLLOW_TEXT ? (settings?.fontFamily || '') : choice;
    return family ? withReadableCyrillic(`${family}, ${LOOKUP_DEFAULT_FONT_STACK}`) : LOOKUP_DEFAULT_FONT_STACK;
};

const normalizeSpacedCyrillic = (value: string) => value
    .split('\n')
    .map((line) => {
        const cyrillicLetters = line.match(/[\u0400-\u04FF]/g)?.length || 0;
        const spacedSingleLetters = line.match(/(?:^|\s)[\u0400-\u04FF](?=\s|[.,;:)\]])/g)?.length || 0;
        if (cyrillicLetters < 6 || spacedSingleLetters < Math.max(3, Math.floor(cyrillicLetters * 0.45))) {
            return line;
        }
        return line
            .replace(/([\u0400-\u04FF])\s+(?=[\u0400-\u04FF])/g, '$1')
            .replace(/([,;:])(?=\S)/g, '$1 ')
            .replace(/\(\s+/g, '(')
            .replace(/\s+\)/g, ')');
    })
    .join('\n');

const EN_PARTS_OF_SPEECH = [
    'auxiliary verb', 'phrasal verb', 'adjective', 'adverb', 'article',
    'conjunction', 'determiner', 'exclamation', 'interjection', 'noun',
    'number', 'particle', 'phrase', 'prefix', 'preposition', 'pronoun',
    'suffix', 'verb'
];

const decodeBasicEntities = (value: string) => value
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&apos;/gi, "'");

const extractLeadingIpaText = (value: string) => {
    const readings: string[] = [];
    let rest = value.trimStart();
    while (rest.startsWith('/')) {
        const end = rest.indexOf('/', 1);
        if (end < 0) break;
        const ipa = rest.slice(1, end).trim();
        if (ipa) readings.push(`/${ipa}/`);
        rest = rest.slice(end + 1).trimStart();
        if (rest.startsWith(',') || rest.startsWith(';')) rest = rest.slice(1).trimStart();
    }
    return { readings, rest: rest.trim() };
};

const splitEnglishLabels = (value: string) => {
    const labels: string[] = [];
    let rest = value.trim();
    const lower = rest.toLowerCase();
    const pos = EN_PARTS_OF_SPEECH.find(p => lower === p || lower.startsWith(`${p} `));
    if (pos) {
        labels.push(pos);
        rest = rest.slice(pos.length).trim();
    }
    while (rest.startsWith('(')) {
        const end = rest.indexOf(')');
        if (end < 0) break;
        const label = rest.slice(1, end).trim();
        if (!label || label.length > 48) break;
        labels.push(label);
        rest = rest.slice(end + 1).trim();
    }
    return { labels, rest };
};

const cleanupLegacyEnglishDefinition = (dictName: string, raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed || /^[\[{]/.test(trimmed)) return raw;

    const likelyLegacyEnglish = /freedict|wikdict|english-русский|eng-rus|en-ru/i.test(dictName)
        || /^\/[^/]+\/(?:\s*[,;]\s*\/[^/]+\/)*/.test(trimmed)
        || /<\/?(?:div|font|ol|li|br)\b/i.test(trimmed);
    if (!likelyLegacyEnglish) return raw;

    let text = decodeBasicEntities(trimmed)
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(?:div|p|li|ol|ul)>/gi, '\n')
        .replace(/<li\b[^>]*>/gi, '\n- ')
        .replace(/<[^>]+>/g, '')
        .replace(/竊陳|竊陳|/g, ' ');

    const lines = text.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean);
    if (lines.length === 0) return raw;

    const firstIpa = extractLeadingIpaText(lines[0]);
    const formatted: string[] = [];
    if (firstIpa.readings.length > 0) {
        formatted.push(firstIpa.readings.join(' '));
        lines[0] = firstIpa.rest;
    }

    const first = lines.shift() || '';
    const { labels, rest } = splitEnglishLabels(first);
    labels.forEach(label => formatted.push(`[${label}]`));
    if (rest) formatted.push(rest.replace(/\s-\s/g, '\n=> '));
    lines.forEach(line => formatted.push(line.replace(/\s-\s/g, '\n=> ')));

    return formatted.filter(Boolean).join('\n');
};

export const SCRenderer = ({ node, onLookup }: { node: any; onLookup: (e: React.MouseEvent, word: string, isKanji?: boolean) => void }): any => {
    if (node === null || node === undefined) return null;
    
    if (typeof node === 'string') {
        const parts = normalizeSpacedCyrillic(node).replace(/\\n/g, '\n').split('\n');
        if (parts.length === 1) return parts[0];
        return ( <>{parts.map((part, i) => <React.Fragment key={i}>{part}{i < parts.length - 1 && <br />}</React.Fragment>)}</> );
    }

    if (typeof node === 'number') return String(node);
    if (Array.isArray(node)) return <>{node.map((n, i) => <SCRenderer key={i} node={n} onLookup={onLookup} />)}</>;

    if (typeof node === 'object') {
        if (node.type === 'structured-content') return <SCRenderer node={node.content} onLookup={onLookup} />;
        if (node.type === 'text') return <SCRenderer node={node.text} onLookup={onLookup} />;

        const Tag: any = node.tag || 'span';
        const style: React.CSSProperties = { ...node.style };
        style.letterSpacing = 0;
        style.fontKerning = 'normal';

        const dataProps: any = {};
        if (node.data) { Object.entries(node.data).forEach(([key, val]) => { dataProps[`data-${key}`] = val; }); }

        let content = null;
        if (node.content !== undefined) content = <SCRenderer node={node.content} onLookup={onLookup} />;
        else if (node.text !== undefined) content = <SCRenderer node={node.text} onLookup={onLookup} />;

        if (Tag === 'a') {
            const href = node.href || '';
            const query = href.replace('?query=', '');
            return (
                <a
                    style={{ ...style, color: 'var(--accent-blue)', textDecoration: 'none', cursor: 'pointer', borderBottom: '1px solid rgba(79, 166, 255, 0.4)', display: 'inline-block', marginRight: '12px', marginBottom: '4px', lineHeight: '1.4' }}
                    onClick={(e) => { e.preventDefault(); e.stopPropagation(); const targetWord = query || (typeof node.content === 'string' ? node.content : ''); if (targetWord) onLookup(e, decodeURIComponent(targetWord)); }}
                    {...dataProps}
                >
                    {content}
                </a>
            );
        }

        const safeTags = ['span', 'div', 'p', 'ul', 'ol', 'li', 'table', 'tr', 'td', 'th', 'b', 'i', 'u', 'strong', 'em', 'ruby', 'rt', 'rp', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'dl', 'dt', 'dd', 'details', 'summary', 'code', 'blockquote'];
        if (safeTags.includes(Tag as string)) {
            if (Tag === 'br') return <br />;
            if (Tag === 'ul' || Tag === 'ol') { style.paddingLeft = style.paddingLeft || '24px'; style.margin = style.margin || '6px 0'; }
            if (Tag === 'li') { style.display = 'list-item'; style.marginBottom = '4px'; }
            if (['div', 'p', 'table', 'dl'].includes(Tag as string)) { style.display = style.display || 'block'; style.marginBottom = style.marginBottom || '4px'; }
            if (Tag === 'details') { style.display = 'block'; style.marginBottom = style.marginBottom || '6px'; }
            if (Tag === 'summary') { style.cursor = 'pointer'; style.color = style.color || 'var(--text-muted)'; }
            if (Tag === 'blockquote') { style.margin = style.margin || '6px 0 6px 12px'; style.paddingLeft = style.paddingLeft || '10px'; style.borderLeft = style.borderLeft || '2px solid var(--border-main)'; }
            // @ts-ignore
            return <Tag style={style} {...dataProps}>{content}</Tag>;
        }
        return <span style={style} {...dataProps}>{content}</span>;
    }
    return null;
};

export const isKanaChar = (char: string) => /[\u3040-\u309F\u30A0-\u30FF]/.test(char);
export const isKanjiChar = (char: string) => /[\u3400-\u4DBF\u4E00-\u9FAF々]/.test(char);
export const kataToHira = (text: string) => Array.from(text).map((char) => {
    const code = char.charCodeAt(0);
    if (code >= 0x30A1 && code <= 0x30F6) return String.fromCharCode(code - 0x60);
    return char;
}).join('');

export const splitOkurigana = (term: string, reading: string) => {
    if (!term || !reading || term === reading) {
        return [{ text: term, reading: null as string | null }];
    }

    const termChars = Array.from(term);
    const hasKanji = termChars.some(isKanjiChar);
    const hasLatinOrDigit = /[A-Za-z0-9Ａ-Ｚａ-ｚ０-９]/.test(term);
    if (hasKanji && hasLatinOrDigit) {
        return [{ text: term, reading: kataToHira(reading) }];
    }

    const chunks: { text: string; reading: string | null }[] = [];
    const normalizedReading = kataToHira(reading);
    let termIndex = 0;
    let readingIndex = 0;

    while (termIndex < termChars.length) {
        const current = termChars[termIndex];

        if (!isKanjiChar(current)) {
            let literal = "";

            while (termIndex < termChars.length && !isKanjiChar(termChars[termIndex])) {
                const char = termChars[termIndex];
                literal += char;

                if (
                    readingIndex < normalizedReading.length &&
                    kataToHira(char) === normalizedReading[readingIndex]
                ) {
                    readingIndex += 1;
                }

                termIndex += 1;
            }

            chunks.push({ text: literal, reading: null });
            continue;
        }

        let kanjiBlock = "";
        while (termIndex < termChars.length && isKanjiChar(termChars[termIndex])) {
            kanjiBlock += termChars[termIndex];
            termIndex += 1;
        }

        let nextLiteral = "";
        let probe = termIndex;
        while (probe < termChars.length && !isKanjiChar(termChars[probe])) {
            nextLiteral += termChars[probe];
            probe += 1;
        }

        const normalizedNextLiteral = kataToHira(nextLiteral);
        let blockReading = "";

        if (normalizedNextLiteral) {
            const isTrailingLiteral = probe >= termChars.length;
            const searchFrom = Math.min(
                normalizedReading.length,
                readingIndex + (isTrailingLiteral ? 0 : 1)
            );
            const nextPos = isTrailingLiteral
                ? normalizedReading.lastIndexOf(normalizedNextLiteral)
                : normalizedReading.indexOf(normalizedNextLiteral, searchFrom);
            if (nextPos >= readingIndex) {
                blockReading = normalizedReading.slice(readingIndex, nextPos);
                readingIndex = nextPos;
            } else {
                blockReading = normalizedReading.slice(readingIndex);
                readingIndex = normalizedReading.length;
            }
        } else {
            blockReading = normalizedReading.slice(readingIndex);
            readingIndex = normalizedReading.length;
        }

        chunks.push({ text: kanjiBlock, reading: blockReading || null });
    }

    return chunks.filter((chunk) => chunk.text.length > 0);
};

export const getMoras = (text: string) => {
    const moras: string[] = [];
    for (const char of text) {
        if (/[ゃゅょャュョぁぃぅぇぉァィゥェォ]/.test(char)) {
            if (moras.length > 0) moras[moras.length - 1] += char;
            else moras.push(char);
        } else { moras.push(char); }
    }
    return moras;
};

export const PitchGraph = ({ reading, position }: { reading: string, position: number }) => {
    if (!reading) return null;
    const moras = getMoras(reading);
    if (moras.length === 0) return null;
    
    const stepX = 22; const highY = 5; const lowY = 18;
    const svgWidth = (moras.length + 1) * stepX + 10;

    const points = moras.map((_, i) => {
        let isHigh = false;
        if (position === 0) isHigh = i > 0;
        else if (position === 1) isHigh = i === 0;
        else isHigh = i > 0 && i < position;
        return { x: i * stepX + 11, y: isHigh ? highY : lowY, isHigh };
    });

    const joshiHigh = position === 0;
    const joshiPoint = { x: moras.length * stepX + 11, y: joshiHigh ? highY : lowY, isHigh: joshiHigh };

    let pathD = `M ${points[0].x} ${points[0].y}`;
    for (let i = 1; i < points.length; i++) pathD += ` L ${points[i].x} ${points[i].y}`;
    pathD += ` L ${joshiPoint.x} ${joshiPoint.y}`;

    return (
        <div style={{ display: 'inline-flex', flexDirection: 'column', alignItems: 'flex-start', margin: '0 10px', verticalAlign: 'middle', fontFamily: 'sans-serif' }}>
            <svg width={svgWidth} height="24" viewBox={`0 0 ${svgWidth} 24`} xmlns="http://www.w3.org/2000/svg" style={{ overflow: 'visible' }}>
                <path d={pathD} stroke="var(--accent-blue)" strokeWidth="2" fill="none" />
                {points.map((p, i) => <circle key={i} cx={p.x} cy={p.y} r="3" fill={p.isHigh ? 'var(--accent-blue)' : 'var(--bg-main)'} stroke="var(--accent-blue)" strokeWidth="2" />)}
                <circle cx={joshiPoint.x} cy={joshiPoint.y} r="3" fill="var(--bg-main)" stroke="var(--accent-blue)" strokeWidth="2" strokeDasharray="2 2" />
            </svg>
            <div style={{ display: 'flex', color: 'var(--text-muted)', fontSize: '13px', marginTop: '2px' }}>
                {moras.map((m, i) => <div key={i} style={{ width: stepX, textAlign: 'center' }}>{m}</div>)}
            </div>
        </div>
    );
};

export const isDictActive = (dictName: string, settings: any) => {
    if (!settings?.dictionaries || settings.dictionaries.length === 0) return true;
    const found = settings.dictionaries.find((d: any) => d.name === dictName);
    if (found) return found.active;
    return true; 
};

export const getDictOrder = (dictName: string, settings: any) => {
    if (!settings?.dictionaries) return 999;
    const idx = settings.dictionaries.findIndex((d: any) => d.name === dictName);
    return idx === -1 ? 999 : idx;
};

const isEnglishCandidate = (word: string) => /^[A-Za-z][A-Za-z'’-]*(?: [A-Za-z][A-Za-z'’-]*)?$/.test(word.trim());

const normalizeEnglishWord = (word: string) => word.trim().replace(/’/g, "'").toLowerCase();

const extractEnglishWordAtCursor = (sentence: string, cursor: number) => {
    const isChar = (ch: string) => /[A-Za-z'’-]/.test(ch);
    let probe = Math.max(0, Math.min(cursor, sentence.length - 1));
    if (!isChar(sentence.charAt(probe)) && probe > 0 && isChar(sentence.charAt(probe - 1))) {
        probe -= 1;
    }
    if (!isChar(sentence.charAt(probe))) return null;

    let start = probe;
    while (start > 0 && isChar(sentence.charAt(start - 1))) start -= 1;
    let end = probe + 1;
    while (end < sentence.length && isChar(sentence.charAt(end))) end += 1;

    while (start < end && /['’ー-]/.test(sentence.charAt(start))) start += 1;
    while (end > start && /['’ー-]/.test(sentence.charAt(end - 1))) end -= 1;

    const word = sentence.slice(start, end);
    if (!isEnglishCandidate(word)) return null;
    return { word, start, len: end - start };
};

export const groupDictionaryEntries = (entries: any[], settings: any, isKanjiLookup: boolean = false) => {
    const groupedMap = new Map<string, any>();
    const allEntries = entries || [];
    const hasDefinition = (entry: any) => {
        const raw = String(entry?.definition || '').trim();
        if (!raw || raw === '[]' || raw === 'null' || raw === '""') return false;
        try {
            const parsed = JSON.parse(raw);
            return !(Array.isArray(parsed) && parsed.length === 0);
        } catch {
            return true;
        }
    };
    // A kanji article is usable when its dictionary is enabled and it has either
    // meanings or on/kun readings. KANJIDIC rows imported by old builds have empty
    // meanings but valid readings, and must still open the kanji card.
    const kanjiArticles = allEntries.filter((entry: any) =>
        String(entry?.dict_name || '').toUpperCase().includes('KANJI')
        && isDictActive(entry?.dict_name, settings)
        && (hasDefinition(entry) || String(entry?.reading || '').trim() !== ''),
    );
    // Some installations contain only term/frequency dictionaries. Keep a
    // useful ordinary article in that case instead of making a kanji click
    // appear to do nothing; use the dedicated KANJIDIC article whenever one
    // is actually installed and enabled.
    const sourceEntries = isKanjiLookup && kanjiArticles.length > 0
        ? kanjiArticles
        : allEntries.filter((entry: any) => !String(entry?.dict_name || '').toUpperCase().includes('KANJI'));
    
    sourceEntries.forEach((ent, resultIndex) => {
        // A kanji lookup has its own result type. The Rust lookup also carries
        // frequency/pitch metadata for the same character, but those metadata
        // rows are not dictionary articles and used to render as empty cards
        // above the KANJIDIC result. Yomitan shows one kanji article here.
        const isKanjidic = String(ent.dict_name || "").toUpperCase().includes("KANJI");
        if (isKanjiLookup && kanjiArticles.length > 0 && !isKanjidic) return;
        const key = `${ent.term || ""}|${ent.reading || ""}`;
        if (!groupedMap.has(key)) {
            groupedMap.set(key, { 
                term: ent.term || "", reading: ent.reading || "", reasons: ent.deinflection_reasons || [], 
                dictionaries: {}, frequencies: [], pitches: [], pronunciations: [], source_length: ent.source_length || 0,
                resultIndex,
            });
        }
        const existing = groupedMap.get(key);
        
        if (ent.frequencies) {
            ent.frequencies.forEach((f: any) => {
                if (isDictActive(f.dict_name, settings) && !existing.frequencies.some((xf:any) => xf.dict_name === f.dict_name && xf.display_value === f.display_value)) {
                    existing.frequencies.push(f);
                }
            });
        }
        if (ent.pitches) {
            ent.pitches.forEach((p: any) => {
                if (isDictActive(p.dict_name, settings) && !existing.pitches.some((xp:any) => xp.dict_name === p.dict_name && xp.reading === p.reading && xp.position === p.position)) {
                    existing.pitches.push(p);
                }
            });
        }
        if (ent.pronunciations) {
            ent.pronunciations.forEach((p: PronunciationData) => {
                if (isDictActive(p.dict_name, settings) && !existing.pronunciations.some((xp: PronunciationData) => xp.dict_name === p.dict_name && xp.reading === p.reading && xp.ipa === p.ipa && xp.tags === p.tags)) {
                    existing.pronunciations.push(p);
                }
            });
        }

        if (!isDictActive(ent.dict_name, settings)) return;

        const dictSetting = settings?.dictionaries?.find((d: any) => d.name === ent.dict_name);
        if (dictSetting && dictSetting.allowDeinflect === false && ent.deinflection_reasons && ent.deinflection_reasons.length > 0) return;

        if (!isKanjiLookup && isKanjidic) return;
        if (isKanjiLookup && kanjiArticles.length > 0 && !isKanjidic) return;

        // Both platforms return `definition` (JSON/text). Keep support for cached
        // entries from older Android builds with plain-text `definitions`,
        // otherwise every mobile entry is dropped and the popup renders empty.
        const defList: any[] = Array.isArray(ent.definitions)
            ? ent.definitions
            : (ent.definition && typeof ent.definition === 'string' ? [ent.definition] : []);
        if (defList.length > 0) {
            if (!existing.dictionaries[ent.dict_name]) existing.dictionaries[ent.dict_name] = [];
            defList.forEach((def: any) => {
                if (typeof def === 'string' && def.trim() !== "") {
                    existing.dictionaries[ent.dict_name].push({ definition: def, tags: ent.tags || [] });
                }
            });
        }
    });

    const groupedEntries = Array.from(groupedMap.values()).map(group => {
        const cleanDictionaries: Record<string, {content: any, tags: string[]}[]> = {};
        let totalDefs = 0;
        const sortedDictNames = Object.keys(group.dictionaries).sort((a, b) => getDictOrder(a, settings) - getDictOrder(b, settings));

        for (const dictName of sortedDictNames) {
            const defArray = group.dictionaries[dictName];
            const defs: {content: any, tags: string[]}[] = [];
            
            defArray.forEach((item: any) => {
                let parsedContent = item.definition;
                try { parsedContent = JSON.parse(item.definition); } catch {}
                if (typeof parsedContent === 'string') {
                    parsedContent = cleanupLegacyEnglishDefinition(dictName, parsedContent);
                }
                let tagsArr: string[] = [];
                if (Array.isArray(item.tags)) tagsArr = item.tags;
                else if (typeof item.tags === 'string') tagsArr = item.tags.split(' ').filter(Boolean);
                defs.push({ content: parsedContent, tags: tagsArr });
            });

            const uniqueDefsMap = new Map();
            defs.forEach(d => {
                const contentStr = JSON.stringify(d.content);
                if (!uniqueDefsMap.has(contentStr)) {
                    uniqueDefsMap.set(contentStr, { ...d, tags: [...d.tags] });
                } else {
                    const existing = uniqueDefsMap.get(contentStr);
                    d.tags.forEach((t: string) => { if (!existing.tags.includes(t)) existing.tags.push(t); });
                }
            });

            cleanDictionaries[dictName] = Array.from(uniqueDefsMap.values());
            totalDefs += uniqueDefsMap.size;
        }
        
        let bestFreq: number | null = null;
        (group.frequencies || []).forEach((f: FrequencyData) => { if (bestFreq === null || f.value < bestFreq) bestFreq = f.value; });

        return { ...group, cleanDictionaries, totalDefs, bestFreq, uniquePitches: group.pitches };
    }).filter(g => Object.keys(g.cleanDictionaries).length > 0 || g.frequencies.length > 0 || g.uniquePitches.length > 0 || g.pronunciations.length > 0);

    // Rust has the full source/deinflection/frequency context. Preserve that
    // ordering here; re-sorting by the first enabled dictionary used to turn a
    // correct Yomitan-style result into an unrelated headword in the popup.
    groupedEntries.sort((a, b) => a.resultIndex - b.resultIndex);

    return groupedEntries;
};

export const LookupEntryItem = ({ group, settings, sentence, onWordLookup, activeGrammarDesc, setActiveGrammarDesc, playAudio, audioFailed, playingAudio, isKanjidic, ankiStatus, onStatusChange, captureSource, lookupData, screenshotSource }: any) => {
    const [isAdding, setIsAdding] = useState(false);
    // Synchronous guard: two quick clicks can both run before `isAdding` disables the button.
    const addingRef = useRef(false);

    const fSize = Math.max(settings?.lookupFontSize || 17, 16);
    const tagSize = Math.max(settings?.lookupTagFontSize || 12, 11);

    const lang = settings?.appLanguage || 'ru';
    const t = getTranslator(lang);
    const getLoc = (val: any) => {
        if (!val) return "";
        if (typeof val === 'string') return val;
        if (typeof val === 'object') return val[lang] || val['ru'] || val['en'] || "";
        return "";
    };

    const filteredReasons = group.reasons.filter((r: DeinflectReason, _: number, arr: DeinflectReason[]) => {
        const getRuLoc = (val: any) => typeof val === 'object' ? (val.ru || "") : String(val || "");
        const hasObligation = arr.some((x: DeinflectReason) => getRuLoc(x.rule).includes('Необходимость'));
        if (hasObligation && getRuLoc(r.rule) === 'Отрицание') return false;
        return true;
    });

    const nodeToHtml = (node: any): string => {
        try {
            if (node === null || node === undefined) return '';
            if (typeof node === 'string') return node.replace(/\\n/g, '\n').replace(/\n/g, '<br/>');
            if (typeof node === 'number') return String(node);
            if (Array.isArray(node)) return node.map(nodeToHtml).join('');
            
            if (typeof node === 'object') {
                if (node.type === 'structured-content') return nodeToHtml(node.content);
                if (node.type === 'text') return nodeToHtml(node.text);
                
                const Tag = node.tag || 'span';
                let styleStr = '';
                if (node.style) {
                    styleStr = Object.entries(node.style).map(([k, v]) => `${k.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}:${v}`).join(';');
                }
                const styleAttr = styleStr ? ` style="${styleStr}"` : '';
                
                let contentHtml = '';
                if (node.content !== undefined) contentHtml = nodeToHtml(node.content);
                else if (node.text !== undefined) contentHtml = nodeToHtml(node.text);
                
                const safeTags = ['span', 'div', 'p', 'ul', 'ol', 'li', 'table', 'tr', 'td', 'th', 'b', 'i', 'u', 'strong', 'em', 'ruby', 'rt', 'rp', 'br', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'dl', 'dt', 'dd', 'a', 'details', 'summary', 'code', 'blockquote'];
                if (safeTags.includes(Tag as string)) {
                    if (Tag === 'br') return '<br/>';
                    return `<${Tag}${styleAttr}>${contentHtml}</${Tag}>`;
                }
                return `<span${styleAttr}>${contentHtml}</span>`;
            }
        } catch(e) {}
        return '';
    };

    const nodeToText = (node: any): string => {
        if (node === null || node === undefined) return '';
        if (typeof node === 'string' || typeof node === 'number') return String(node).replace(/\\n/g, '\n');
        if (Array.isArray(node)) return node.map(nodeToText).filter(Boolean).join(' ');
        if (typeof node === 'object') return nodeToText(node.content ?? node.text ?? '');
        return '';
    };

    const handleAddToAnki = async (dictName: string, cleanDictionaries: any, withScreenshot: boolean = false) => {
        if (addingRef.current) return;
        addingRef.current = true;
        try {
            await addToAnki(dictName, cleanDictionaries, withScreenshot);
        } finally {
            addingRef.current = false;
        }
    };
    const addToAnki = async (dictName: string, cleanDictionaries: any, withScreenshot: boolean = false) => {
        setIsAdding(true);
        let formattedMeaning = "";
        
        if (cleanDictionaries) {
            formattedMeaning = Object.entries(cleanDictionaries).map(([dName, defs]) => {
                const color = settings?.dictionaries?.find((d: any) => d.name === dName)?.color || '#4fa6ff';
                
                const defsHtml = (defs as any[]).map((d, j) => {
                    const numHtml = (defs as any[]).length > 1 ? `<span style="color:#888;margin-right:6px;font-weight:bold;">${j + 1}.</span>` : '';
                    const tagsHtml = d.tags && d.tags.length > 0 
                        ? `<div style="margin-bottom:4px;">${d.tags.map((t:string)=>`<span style="border:1px solid #555;border-radius:3px;padding:0 4px;font-size:11px;color:#aaa;">${t}</span>`).join(' ')}</div>` 
                        : '';

                    let contentHtml = "";
                    if (Array.isArray(d.content) && d.content.length > 1) {
                        contentHtml = `<div style="display:flex;flex-direction:column;gap:6px;">${d.content.map((n:any)=>`<div><span style="color:#4fa6ff;margin-right:6px;">▪</span>${nodeToHtml(n)}</div>`).join('')}</div>`;
                    } else {
                        contentHtml = nodeToHtml(Array.isArray(d.content) ? d.content[0] : d.content);
                    }

                    return `<div style="margin-bottom: 8px; display: flex; align-items: flex-start;">${numHtml}<div>${tagsHtml}<div style="line-height:1.4;">${contentHtml}</div></div></div>`;
                }).join('');

                return `<div style="margin-bottom: 15px;"><div style="margin-bottom: 6px;"><span style="background-color: ${color}; color: #fff; padding: 2px 6px; border-radius: 3px; font-size: 11px; font-weight: bold;">${dName}</span></div><div style="padding-left: 10px; border-left: 2px solid #444; color: #ccc;">${defsHtml}</div></div>`;
            }).join('');
        }

        let pitchText = "";
        if (group.uniquePitches && group.uniquePitches.length > 0) {
            pitchText = group.uniquePitches.map((p: any) => `<b>${p.dict_name}</b>: [${p.position}]`).join('<br>');
        }

        let freqText = "";
        if (group.frequencies && group.frequencies.length > 0) {
            freqText = group.frequencies.map((f: any) => `<b>${f.dict_name}</b>: ${f.display_value}`).join('<br>');
        }

        const plainReading = group.reading || group.term;
        const audioUrl = `https://assets.languagepod101.com/dictionary/japanese/audiomp3.php?kanji=${encodeURIComponent(group.term)}&kana=${encodeURIComponent(group.reading || group.term)}`;

        let screenshotData = null;

        let activeProcs: any[] = [];
        if (captureSource?.name) {
            activeProcs.push({
                name: captureSource.name,
                path: captureSource.path || "",
                pid: captureSource.pid,
                sourceType: captureSource.sourceType || "local",
                remoteUrl: captureSource.remoteUrl,
                remoteToken: captureSource.remoteToken,
            });
        } else if (Array.isArray(settings?.hookProcesses)) {
            activeProcs.push(...settings.hookProcesses.filter((p: any) => p.active).map((p: any) => ({ name: p.name, path: p.path || "", pid: p.pid })));
        } else if (typeof settings?.hookProcesses === 'string') {
            activeProcs.push(...settings.hookProcesses.split(',').map((p: string) => p.trim()).filter(Boolean));
        }

        // Screenshot capture errors should stop note creation before Anki is called.
        if (withScreenshot && !lookupData?.playerScene) {
            try {
                let b64: string | null = null;
                if (lookupData?.source === 'external') {
                    if (screenshotSource?.kind === 'region') {
                        b64 = screenshotSource.dataUrl || null;
                    } else if (screenshotSource?.kind === 'process' && screenshotSource.captureSource) {
                        const source = screenshotSource.captureSource;
                        const selectedProcess = [{
                            name: source.name,
                            path: source.path || '',
                            pid: source.pid,
                            sourceType: source.sourceType || 'local',
                            remoteUrl: source.remoteUrl,
                            remoteToken: source.remoteToken,
                        }];
                        b64 = source.sourceType === 'remote' && source.remoteUrl && source.remoteToken && source.pid
                            ? await invoke<string | null>('take_remote_capture_screenshot', {
                                  url: source.remoteUrl,
                                  token: source.remoteToken,
                                  pid: source.pid,
                              })
                            : await invoke<string | null>('take_smart_screenshot', { processes: selectedProcess });
                    } else {
                        alert(settings?.appLanguage === 'en'
                            ? 'Choose a screenshot process or select a screen area first.'
                            : 'Сначала выбери процесс для скриншота или выдели область экрана.');
                        setIsAdding(false);
                        return;
                    }
                } else {
                    if (screenshotSource?.kind === 'callback') {
                        b64 = await screenshotSource.capture();
                        if (!b64) {
                            alert(screenshotSource.unavailableMessage || t('anki.processNotFound'));
                            setIsAdding(false);
                            return;
                        }
                    } else if (hasMobileScreenCapture()) {
                        document.documentElement.classList.add('setsuna-capture-clean');
                        try {
                            await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
                            b64 = await captureMobileScreen();
                        } finally {
                            document.documentElement.classList.remove('setsuna-capture-clean');
                        }
                    } else {
                        if (activeProcs.length === 0 && canRequestCaptureSource()) {
                            // Nothing chosen yet: ask for the window once, it stays bound to the tab.
                            const picked = await requestCaptureSource();
                            if (!picked) {
                                setIsAdding(false);
                                return;
                            }
                            activeProcs.push({
                                name: picked.name,
                                path: picked.path || "",
                                pid: picked.pid,
                                sourceType: picked.sourceType || "local",
                                remoteUrl: picked.remoteUrl,
                                remoteToken: picked.remoteToken,
                            });
                        }
                        if (activeProcs.length === 0) {
                            alert(t('anki.noProcesses'));
                            setIsAdding(false);
                            return;
                        }
                        const remoteSource = activeProcs.find((proc: any) => proc.sourceType === "remote" && proc.remoteUrl && proc.remoteToken && proc.pid);
                        b64 = remoteSource
                            ? await invoke<string | null>('take_remote_capture_screenshot', {
                                url: remoteSource.remoteUrl,
                                token: remoteSource.remoteToken,
                                pid: remoteSource.pid,
                            })
                            : await invoke<string | null>('take_smart_screenshot', { processes: activeProcs });
                    }
                }
                if (b64) {
                    screenshotData = b64;
                } else {
                    alert(t('anki.processNotFound'));
                    setIsAdding(false);
                    return;
                }
            } catch (e) {
                console.error("Screenshot failed:", e);
                alert(t('anki.screenshotError', { error: String(e) }));
                setIsAdding(false);
                return;
            }
        }

        const note = {
            word: group.term, reading: plainReading, meaning: formattedMeaning, sentence,
            sentenceFurigana: sentence, dictionary: dictName, pitch: pitchText, frequency: freqText,
            audioUrl, screenshot: screenshotData,
        };
        const res = lookupData?.playerScene
            ? await addPlayerNote(settings, note, lookupData.playerScene, withScreenshot)
            : await addNote(settings, note);

        if (!res.error) {
            onStatusChange(group.term, group.reading, 'red');
            if (res.warning) alert(res.warning);
        } else {
            alert(t('anki.addError', { error: res.error }));
        }
        setIsAdding(false);
    };

    const firstDictName = Object.keys(group.cleanDictionaries)[0] || 'Unknown';
    const colorNew = settings?.ankiColorNew || '#4CAF50';
    const colorOther = settings?.ankiColorOther || 'var(--accent-blue)';
    const colorSame = settings?.ankiColorSame || '#ff4444';
    const allowOther = settings?.ankiAllowDuplicatesOther ?? true;
    const allowSame = settings?.ankiAllowDuplicatesSame ?? false;

    const borderColor = ankiStatus === 'red' ? colorSame : ankiStatus === 'blue' ? colorOther : ankiStatus === 'green' ? colorNew : 'var(--border-main)';
    const isBtnDisabled = isAdding || (ankiStatus === 'red' && !allowSame) || (ankiStatus === 'blue' && !allowOther);
    // A tab can route cards to its own deck; name it so a wrong binding is visible before adding.
    const deckHint = settings?.ankiDeck ? ` → ${settings.ankiDeck}` : '';
    const tooltipText = ankiStatus === 'red' ? t('anki.inDeck') : ankiStatus === 'blue' ? t('anki.inOtherDeck') : `${t('anki.add')}${deckHint}`;
    const cardExists = ankiStatus === 'red' || ankiStatus === 'blue';
    const openExistingCard = async () => {
        if (!cardExists || !settings?.ankiFieldWord) return;
        try {
            await browseAnkiCards(
                ankiStatus === 'red' ? (settings.ankiDeck || '') : '',
                settings.ankiFieldWord,
                group.term,
            );
        } catch (error) {
            alert(String(error));
        }
    };

    const renderAnkiButton = () => {
        const hasAnki = Boolean(settings?.ankiDeck && settings?.ankiModel);
        const showNormal = settings?.ankiShowButtonNormal ?? true;
        const showScreen = settings?.ankiShowButtonScreenshot ?? true;

        const baseBtnStyle = {
            flexShrink: 0, background: 'var(--bg-main)', border: 'none',
            color: (isBtnDisabled && hasAnki) ? 'var(--text-muted)' : 'var(--text-main)', 
            padding: '2px 10px', height: '28px',
            cursor: (isBtnDisabled && hasAnki) ? 'default' : 'pointer', fontSize: '18px', 
            fontWeight: 'normal', transition: '0.2s', display: 'flex', 
            alignItems: 'center', justifyContent: 'center', gap: '4px'
        };

        return (
            <div style={{ display: 'flex', marginLeft: '10px', border: '1px solid var(--border-main)', borderLeft: `4px solid ${hasAnki ? borderColor : 'var(--border-main)'}`, borderRadius: '4px', overflow: 'hidden' }}>
                {showNormal && (
                    <button 
                        onClick={() => {
                            if (!hasAnki) { alert(t('anki.configure')); return; }
                            handleAddToAnki(firstDictName, group.cleanDictionaries, false);
                        }} 
                        disabled={isBtnDisabled && hasAnki} title={hasAnki ? tooltipText : t('anki.configure')}
                        style={{ ...baseBtnStyle, borderRight: showScreen ? '1px solid var(--border-main)' : 'none' }}
                    >
                        {isAdding ? '...' : '+'}
                    </button>
                )}
                {showScreen && (
                    <button 
                        onClick={() => {
                            if (!hasAnki) { alert(t('anki.configure')); return; }
                            handleAddToAnki(firstDictName, group.cleanDictionaries, true);
                        }} 
                        disabled={isBtnDisabled && hasAnki} title={hasAnki ? `${t('anki.addScreenshot')}${deckHint}` : t('anki.configure')}
                        style={{ ...baseBtnStyle }}
                    >
                        {isAdding ? '...' : <><span style={{fontSize: '16px', marginTop:'-2px'}}>+</span><IconCamera /></>}
                    </button>
                )}
                <button
                    type="button"
                    onClick={openExistingCard}
                    disabled={!cardExists}
                    title={cardExists
                        ? (lang === 'en' ? 'Open card in Anki' : 'Открыть карточку в Anki')
                        : (ankiStatus === 'loading'
                            ? (lang === 'en' ? 'Checking Anki...' : 'Проверяю Anki...')
                            : (lang === 'en' ? 'Card is not in Anki' : 'Карточки нет в Anki'))}
                    aria-label={lang === 'en' ? 'Open card in Anki' : 'Открыть карточку в Anki'}
                    style={{
                        ...baseBtnStyle,
                        borderLeft: '1px solid var(--border-main)',
                        padding: '2px 8px',
                        cursor: cardExists ? 'pointer' : 'default',
                        opacity: cardExists ? 1 : 0.45,
                    }}
                >
                    <IconEye />
                </button>
            </div>
        );
    };

    return (
        <div className="dict-entry-container" style={{ paddingBottom: '10px' }}>
            {!isKanjidic && settings?.lookupShowTags !== false && filteredReasons && filteredReasons.length > 0 && (
                <div style={{ marginBottom: '12px' }}>
                    <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                        {filteredReasons.map((r: DeinflectReason, rIdx: number) => {
                            const reasonStr = getLoc(r.rule);
                            const descStr = getLoc(r.desc);
                            return (
                                <span key={rIdx} onClick={() => setActiveGrammarDesc(activeGrammarDesc === descStr ? null : descStr)} style={{ backgroundColor: 'var(--bg-side)', color: 'var(--text-main)', padding: '3px 8px', borderRadius: '4px', fontSize: `${tagSize}px`, fontWeight: 'bold', border: '1px solid var(--border-main)', cursor: 'pointer', transition: '0.2s' }}>« {reasonStr}</span>
                            );
                        })}
                    </div>
                    {activeGrammarDesc && <div style={{ marginTop: '6px', padding: '8px 10px', backgroundColor: 'var(--hover-bg)', color: 'var(--text-main)', fontSize: `${fSize * 0.85}px`, borderRadius: '4px', borderLeft: '3px solid var(--accent-blue)', lineHeight: '1.5', whiteSpace: 'pre-wrap' }}>{activeGrammarDesc}</div>}
                </div>
            )}

            {isKanjidic ? (
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: '20px', padding: '5px 0' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '10px', minWidth: '70px' }}>
                        <div style={{ fontSize: `${fSize * 4}px`, lineHeight: '1', color: 'var(--text-main)', fontWeight: 'normal', textShadow: '0 2px 4px rgba(0,0,0,0.2)' }}>{group.term}</div>
                        {settings?.lookupShowTags !== false && group.cleanDictionaries[firstDictName]?.[0]?.tags?.length > 0 && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', justifyContent: 'center' }}>
                                {group.cleanDictionaries[firstDictName][0].tags.map((t: string, tidx: number) => <span key={tidx} style={{ backgroundColor: 'var(--bg-side)', color: 'var(--text-muted)', padding: '2px 6px', borderRadius: '4px', fontSize: `${tagSize}px`, border: '1px solid var(--border-main)' }}>{t}</span>)}
                            </div>
                        )}
                    </div>
                    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: '12px' }}>
                        <div style={{ display: 'flex', justifyContent: 'flex-end', width: '100%' }}>
                            <span style={{ backgroundColor: settings?.dictionaries?.find((d:any)=>d.name===firstDictName)?.color || 'var(--accent-blue)', color: '#fff', padding: '2px 6px', borderRadius: '3px', fontSize: `${tagSize}px`, fontWeight: 'bold', display: 'flex', alignItems: 'center' }}>{firstDictName}</span>
                            {renderAnkiButton()}
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '70px 1fr', gap: '10px', fontSize: `${fSize}px` }}>
                            <div style={{ color: 'var(--text-muted)' }}>{t("lookup.meaning")}</div>
                            <div style={{ color: 'var(--text-main)', lineHeight: '1.4', wordBreak: 'break-word' }}>
                                {(group.cleanDictionaries[firstDictName] || []).map((d: any, idx: number) => (
                                    <React.Fragment key={idx}>
                                        {Array.isArray(d.content) ? (
                                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                                {d.content.map((n: any, j: number) => (
                                                    <div key={j}>
                                                        {d.content.length > 1 && <span style={{color: 'var(--accent-blue)', marginRight: '6px'}}>▪</span>}
                                                        <SCRenderer node={n} onLookup={onWordLookup} />
                                                    </div>
                                                ))}
                                            </div>
                                        ) : <SCRenderer node={d.content} onLookup={onWordLookup} />}
                                    </React.Fragment>
                                ))}
                            </div>
                            <div style={{ color: 'var(--text-muted)' }}>{t("lookup.readings")}</div>
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                {(() => {
                                    const readings = (group.reading || "").split(' ').filter(Boolean);
                                    const onyomi = readings.filter((r: string) => r.match(/[ア-ン]/));
                                    const kunyomi = readings.filter((r: string) => !r.match(/[ア-ン]/));
                                    return (
                                        <>
                                            {onyomi.length > 0 && <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}><span style={{ backgroundColor: 'var(--bg-side)', color: 'var(--text-muted)', border: '1px solid var(--border-main)', padding: '2px 4px', borderRadius: '3px', fontSize: `${tagSize - 1}px` }}>音</span>{onyomi.map((r: string, rIdx: number) => <span key={rIdx} style={{ color: '#ffb74d' }}>{r}</span>)}</div>}
                                            {kunyomi.length > 0 && <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' }}><span style={{ backgroundColor: 'var(--bg-side)', color: 'var(--text-muted)', border: '1px solid var(--border-main)', padding: '2px 4px', borderRadius: '3px', fontSize: `${tagSize - 1}px` }}>訓</span>{kunyomi.map((r: string, rIdx: number) => <span key={rIdx} style={{ color: '#81c784' }}>{r}</span>)}</div>}
                                        </>
                                    );
                                })()}
                            </div>
                        </div>
                    </div>
                </div>
            ) : (
                <div className="dict-header" style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'nowrap', marginBottom: '10px' }}>
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', flex: 1, minWidth: 0 }}>
                        <div style={{ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: '6px' }}>
                            <span style={{ fontSize: `${fSize * 2.0}px`, lineHeight: '1.45', fontWeight: 700, color: 'var(--text-main)', fontFamily: LOOKUP_FONT_STACK, letterSpacing: 0 }}>
                                {splitOkurigana(group.term, group.reading).map((chunk, i) => {
                                    if (!chunk.reading) {
                                        return <span key={i}>{Array.from(chunk.text).map((c: any, j) => {
                                            const isKanji = /[\u4e00-\u9faf]/.test(c);
                                            return isKanji ? <span key={j} onClick={(e) => onWordLookup(e, c, true)} style={{ cursor: 'pointer', borderBottom: '1px dashed var(--text-muted)', paddingBottom: '1px' }}>{c}</span> : <span key={j}>{c}</span>;
                                        })}</span>;
                                    }
                                    return (
                                        <ruby key={i} style={{ rubyPosition: 'over', WebkitRubyPosition: 'over', marginRight: 0 }}>
                                            {Array.from(chunk.text).map((c: any, j) => {
                                                const isKanji = /[\u4e00-\u9faf]/.test(c);
                                                return isKanji ? <span key={j} onClick={(e) => onWordLookup(e, c, true)} style={{ cursor: 'pointer', borderBottom: '1px dashed var(--text-muted)', paddingBottom: '1px' }}>{c}</span> : <span key={j}>{c}</span>;
                                            })}
                                            <rt style={{ fontSize: `${Math.max(14, fSize)}px`, color: 'var(--text-main)', opacity: 0.88, fontWeight: 700, userSelect: 'none', letterSpacing: '0.04em', lineHeight: 1.1, paddingBottom: '2px', textAlign: 'center', fontFamily: LOOKUP_FONT_STACK }}>{chunk.reading}</rt>
                                        </ruby>
                                    );
                                })}
                            </span>
                        </div>

                        {settings?.lookupShowTags !== false && group.uniquePitches && group.uniquePitches.length > 0 && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '10px', marginTop: '4px' }}>
                                {group.uniquePitches.map((pitch: any, pIdx: number) => <PitchGraph key={pIdx} reading={pitch.reading} position={pitch.position} />)}
                            </div>
                        )}

                        {settings?.lookupShowTags !== false && group.frequencies && group.frequencies.length > 0 && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '4px' }}>
                                {group.frequencies.map((freq: FrequencyData, fIdx: number) => (
                                    <span key={fIdx} style={{ backgroundColor: 'rgba(76, 175, 80, 0.1)', color: '#4CAF50', padding: '2px 6px', borderRadius: '3px', fontSize: `${tagSize}px`, border: '1px solid rgba(76, 175, 80, 0.2)' }}>{freq.dict_name}: {freq.display_value}</span>
                                ))}
                            </div>
                        )}

                        {group.pronunciations && group.pronunciations.length > 0 && (
                            <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px', marginTop: '4px' }}>
                                {group.pronunciations.map((pronunciation: PronunciationData, pIdx: number) => (
                                    <span key={pIdx} style={{ backgroundColor: 'rgba(79, 166, 255, 0.1)', color: 'var(--accent-blue)', padding: '2px 6px', borderRadius: '3px', fontSize: `${tagSize}px`, border: '1px solid rgba(79, 166, 255, 0.25)' }} title={pronunciation.dict_name}>
                                        {pronunciation.tags ? `${pronunciation.tags} ` : ''}{pronunciation.ipa}
                                    </span>
                                ))}
                            </div>
                        )}
                    </div>
                    
                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexShrink: 0 }}>
                        {settings?.lookupShowAudio !== false && (
                            <button 
                                onClick={(e) => playAudio(group.term, group.reading, e)} title={audioFailed[`${group.term}-${group.reading}`] ? t("lookup.audioUnavailable") : t("lookup.playAudio")}
                                style={{ 
                                    background: 'transparent', border: 'none', cursor: audioFailed[`${group.term}-${group.reading}`] ? 'default' : 'pointer', 
                                    padding: '4px', opacity: playingAudio === `${group.term}-${group.reading}` ? 1 : 0.6,
                                    transform: playingAudio === `${group.term}-${group.reading}` ? 'scale(1.1)' : 'scale(1)',
                                    transition: 'all 0.2s', color: audioFailed[`${group.term}-${group.reading}`] ? '#ff4444' : 'var(--text-main)',
                                    display: 'flex', alignItems: 'center', justifyContent: 'center'
                                }}
                                onMouseOver={(e) => { if (!audioFailed[`${group.term}-${group.reading}`]) e.currentTarget.style.opacity = '1'; }}
                                onMouseOut={(e) => { if (playingAudio !== `${group.term}-${group.reading}`) e.currentTarget.style.opacity = '0.6'; }}
                            >
                                {audioFailed[`${group.term}-${group.reading}`] ? <IconAudioOff /> : <IconAudio />}
                            </button>
                        )}
                        {renderAnkiButton()}
                    </div>
                </div>
            )}
            
            {!isKanjidic && Object.entries(group.cleanDictionaries).map(([dictName, defs], dictIdx) => {
                const definitions = defs as {content: any, tags: string[]}[];
                const dictColor = settings?.dictionaries?.find((d: any) => d.name === dictName)?.color || 'var(--accent-blue)';
                return (
                    <div key={dictIdx} className="dict-meaning" style={{ marginTop: dictIdx > 0 ? '12px' : '0', paddingTop: dictIdx > 0 ? '12px' : '0', borderTop: dictIdx > 0 ? '1px solid var(--border-main)' : 'none', fontSize: `${fSize}px`, fontFamily: LOOKUP_FONT_STACK, letterSpacing: 0 }}>
                        <div style={{ marginBottom: '8px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <span style={{ backgroundColor: dictColor, color: '#fff', padding: '2px 6px', borderRadius: '3px', fontSize: `${tagSize}px`, fontWeight: 'bold', display: 'inline-block' }}>{dictName}</span>
                        </div>
                        {definitions.map((def, j) => (
                            <div key={j} className="dict-def-item" style={{ marginBottom: j < definitions.length - 1 ? '10px' : '0', display: 'flex', alignItems: 'flex-start' }}>
                                {definitions.length > 1 && <span className="dict-def-index" style={{ marginRight: '6px', color: 'var(--text-muted)', fontSize: `${fSize * 0.9}px`, marginTop: '2px' }}>{j + 1}.</span>}
                                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px', width: '100%' }}>
                                    {settings?.lookupShowTags !== false && def.tags && def.tags.length > 0 && (
                                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '4px' }}>
                                            {def.tags.map((t: string, tidx: number) => <span key={tidx} style={{ color: 'var(--text-muted)', fontSize: `${tagSize}px`, border: '1px solid var(--border-main)', borderRadius: '3px', padding: '0px 4px' }}>{t}</span>)}
                                        </div>
                                    )}
                                    <div style={{ lineHeight: '1.55', wordBreak: 'break-word', color: 'var(--text-main)' }}>
                                        {Array.isArray(def.content) ? (
                                            <div style={{ display: 'flex', flexDirection: 'column', gap: '6px' }}>
                                                {def.content.map((n: any, idx: number) => (
                                                    <div key={idx}>
                                                        {def.content.length > 1 && <span style={{color: 'var(--accent-blue)', marginRight: '6px'}}>▪</span>}
                                                        <SCRenderer node={n} onLookup={onWordLookup} />
                                                    </div>
                                                ))}
                                            </div>
                                        ) : <SCRenderer node={def.content} onLookup={onWordLookup} />}
                                    </div>
                                </div>
                            </div>
                        ))}
                    </div>
                );
            })}
        </div>
    );
};

// Keep rich dictionary HTML bounded even when a common reading has thousands of hits.
function LookupPage({ entries, english, children }: { entries: any[]; english: boolean; children: (entry: any, index: number) => React.ReactNode }) {
    const [page, setPage] = useState(0);
    useEffect(() => setPage(0), [entries]);
    const lastPage = Math.max(0, Math.ceil(entries.length / 20) - 1);
    const current = Math.min(page, lastPage);
    return <>
        {entries.slice(current * 20, (current + 1) * 20).map((entry, index) => children(entry, current * 20 + index))}
        {lastPage > 0 && <nav aria-label={english ? 'Dictionary results' : 'Результаты поиска'} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '12px', gap: '12px' }}>
            <button disabled={current === 0} onClick={(event) => { event.stopPropagation(); setPage(current - 1); event.currentTarget.closest('.dict-popup')?.scrollTo({ top: 0 }); }}>{english ? 'Previous' : 'Назад'}</button>
            <span>{current + 1} / {lastPage + 1}</span>
            <button disabled={current === lastPage} onClick={(event) => { event.stopPropagation(); setPage(current + 1); event.currentTarget.closest('.dict-popup')?.scrollTo({ top: 0 }); }}>{english ? 'Next' : 'Далее'}</button>
        </nav>}
    </>;
}

export default function Lookuper({ stack = [], onAppend, onReplace, onReplaceAt, onSlice, settings: baseSettings, captureSource, screenshotSource = { kind: 'internal' }, ankiDeck, onClose, onSentenceLookup, verticalContext = false }: LookuperProps) {
  const settings = useMemo(
      () => baseSettings ? { ...baseSettings, ankiDeck: ankiDeck || baseSettings.ankiDeck } : baseSettings,
      [baseSettings, ankiDeck],
  );
  const [activeGrammarDesc, setActiveGrammarDesc] = useState<string | null>(null);
  const [contextCopied, setContextCopied] = useState(false);
  const [playingAudio, setPlayingAudio] = useState<string | null>(null);
  const [audioFailed, setAudioFailed] = useState<Record<string, boolean>>({});
  const audioSerial = useRef(0);
  const audioCleanup = useRef<(() => void) | null>(null);
  useEffect(() => {
      setAudioFailed({});
      return () => { audioSerial.current++; audioCleanup.current?.(); };
  }, [settings?.dictionaryAudioSource, settings?.localAudioDatabasePath, settings?.localAudioPreferredSource]);
  const [ankiStatuses, setAnkiStatuses] = useState<Record<string, 'green' | 'red' | 'blue' | 'loading'>>({});
  const previousPopupKeysRef = useRef<string[]>([]);
  useEffect(() => {
    setActiveGrammarDesc(null);
    setContextCopied(false);

    if (!(stack.length > 0 && settings?.ankiDeck && settings?.ankiFieldWord && settings.ankiFieldWord !== 'none')) {
        setAnkiStatuses({});
        return;
    }

    let cancelled = false;
    const current = stack[stack.length - 1];
    const uniquePairs = Array.from(
        new Map(
            (current.entries || [])
                .filter((entry) => entry?.term)
                .map((entry) => {
                    const word = entry.term || "";
                    const reading = entry.reading || "";
                    return [`${word}__${reading}`, { word, reading }];
                })
        ).values()
    );

    const loadingStatus: Record<string, 'green' | 'red' | 'blue' | 'loading'> = {};
    uniquePairs.forEach(({ word, reading }) => {
        loadingStatus[`${word}__${reading || ""}`] = 'loading';
    });
    setAnkiStatuses(loadingStatus);

    const timer = setTimeout(() => {
        checkWordsStatusMulti(
            settings.ankiDeck,
            settings.ankiFieldWord,
            settings.ankiFieldReading && settings.ankiFieldReading !== 'none' ? settings.ankiFieldReading : null,
            uniquePairs
        ).then((res) => {
            if (!cancelled) {
                setAnkiStatuses(res as Record<string, 'green' | 'red' | 'blue' | 'loading'>);
            }
        }).catch(() => {
            if (!cancelled) {
                const errRes: Record<string, 'green'> = {};
                uniquePairs.forEach(({ word, reading }) => {
                    errRes[`${word}__${reading || ""}`] = 'green';
                });
                setAnkiStatuses(errRes);
            }
        });
    }, 40);

    return () => {
        cancelled = true;
        clearTimeout(timer);
    };
  }, [stack, settings?.ankiDeck, settings?.ankiFieldWord, settings?.ankiFieldReading]);

  const popupScrollKey = useMemo(() => {
      return stack.map((data) => {
          const firstEntry = data.entries?.[0];
          return [
              data.word || "",
              firstEntry?.term || "",
              firstEntry?.reading || "",
              data.entries?.length || 0,
          ].join("__");
      }).join("||");
  }, [stack]);

  useEffect(() => {
      const previousKeys = previousPopupKeysRef.current;
      const nextKeys = stack.map((data) => {
          const firstEntry = data.entries?.[0];
          return [
              data.word || "",
              firstEntry?.term || "",
              firstEntry?.reading || "",
              data.entries?.length || 0,
          ].join("__");
      });

      previousPopupKeysRef.current = nextKeys;
      requestAnimationFrame(() => {
          nextKeys.forEach((key, index) => {
              if (previousKeys[index] === key) return;
              const popup = document.querySelector<HTMLElement>(`.dict-popup[data-popup-index="${index}"]`);
              if (popup) popup.scrollTop = 0;
          });
      });
  }, [popupScrollKey, stack]);

  const updateSingleStatus = (term: string, reading: string, status: 'green'|'red'|'blue') => { 
      const key = `${term}__${reading || ""}`;
      setAnkiStatuses(prev => ({ ...prev, [key]: status })); 
  };

  const playAudio = async (term: string, reading: string, e?: React.MouseEvent) => {
      if (e) e.stopPropagation();
      const audioKey = `${term}-${reading}`;
      setAudioFailed(previous => { const next = { ...previous }; delete next[audioKey]; return next; });
      
      const serial = ++audioSerial.current;
      audioCleanup.current?.();
      setPlayingAudio(audioKey);
      const failed = () => {
          if (serial !== audioSerial.current) return;
          setAudioFailed(previous => ({ ...Object.fromEntries(Object.entries(previous).slice(-100)), [audioKey]: true }));
          setPlayingAudio(null); audioCleanup.current?.();
      };
      try {
          const result = await resolveDictionaryAudio(settings || {}, term, reading);
          if (serial !== audioSerial.current) return;
          if (result.kind === 'none') { failed(); return; }
          const source = audioPreviewUrl(result);
          const audio = new Audio();
          audioCleanup.current = () => {
              audio.onloadedmetadata = null; audio.onerror = null; audio.onended = null;
              audio.pause(); audio.removeAttribute('src'); audio.load(); source.dispose();
          };
          audio.onloadedmetadata = () => {
              if (result.kind === 'online' && audio.duration > 3.5) failed();
              else void audio.play().catch(failed);
          };
          audio.onerror = failed;
          audio.onended = () => { if (serial === audioSerial.current) setPlayingAudio(null); source.dispose(); };
          audio.src = source.url;
      } catch { failed(); }
  };

  useEffect(() => {
      if (stack.length === 0) { audioSerial.current++; audioCleanup.current?.(); setPlayingAudio(null); }
      if (settings?.autoPlayAudio && stack.length > 0) {
          const latestData = stack[stack.length - 1];
          const firstValidEntry = latestData.entries.find(e => isDictActive(e.dict_name, settings) && !e.dict_name.toUpperCase().includes("KANJI"));
          if (firstValidEntry) playAudio(firstValidEntry.term, firstValidEntry.reading);
      }
  }, [stack, settings?.autoPlayAudio, settings?.dictionaryAudioSource, settings?.localAudioDatabasePath, settings?.localAudioPreferredSource]);

  const touchMode = useTouchMode();
  const scanPointer = useRef<{ x: number; y: number } | null>(null);
  const scanLive = useRef({ settings, stack, onReplace, onReplaceAt });
  scanLive.current = { settings, stack, onReplace, onReplaceAt };
  useEffect(() => {
      const queue = createHoverScanQueue(sameHoverTextPoint, async (point, isCurrent) => {
          if (!point.node.isConnected) return;
          const nodes = scanTextNodes(point.container);
          let fullSentence = ''; let absoluteCursor = -1;
          for (const node of nodes) {
              if (node === point.node) absoluteCursor = fullSentence.length + point.offset;
              fullSentence += node.data;
          }
          if (absoluteCursor < 0) return;
          const playerScene = subtitleScenes.get(point.container);
          const cursorCodePoint = codeUnitToCodePointOffset(fullSentence, absoluteCursor);
          const baseCodePoint = Math.max(0, cursorCodePoint - 600);
          const base = codePointToCodeUnitOffset(fullSentence, baseCodePoint);
          const end = codePointToCodeUnitOffset(fullSentence, cursorCodePoint + 600);
          const sentence = fullSentence.slice(base, end);
          const cursor = cursorCodePoint - baseCodePoint;
          const popup = point.node.parentElement?.closest('.dict-popup');
          const popupIndex = popup ? Number(popup.getAttribute('data-popup-index')) : -1;
          const publish = (entries: DictEntry[], word: string, start: number, length: number, unit: 'codePoint' | 'codeUnit' = 'codePoint') => {
              if (!isCurrent() || !point.node.isConnected || point.node.data !== point.text) return;
              const startUnit = unit === 'codePoint' ? codePointToCodeUnitOffset(sentence, start) : start;
              const endUnit = unit === 'codePoint' ? codePointToCodeUnitOffset(sentence, start + length) : start + length;
              selectScanRange(nodes, base + startUnit, entries.length ? endUnit - startUnit : 0);
              const current = scanLive.current;
              const parent = popup ? current.stack[popupIndex] : undefined;
              const sceneContext = playerScene ?? parent?.playerScene;
              const noDictionaries = entries.length === 0 && !popup && !(current.settings?.dictionaries?.length);
              const data: LookupData = { rect: point.rect, entries, word, sentence: parent?.playerScene ? parent.sentence : sentence, playerScene: sceneContext, source: parent?.source,
                  screenPoint: parent?.screenPoint, externalScreenshot: parent?.externalScreenshot, noDictionaries };
              if (isTouchModeActive() && unit === 'codePoint' && entries.length && !parent?.playerScene) data.match = { start, length };
              if (popup) current.onReplaceAt?.(popupIndex, data);
              else current.onReplace?.(data);
          };
          const english = extractEnglishWordAtCursor(sentence, codePointToCodeUnitOffset(sentence, cursor));
          try {
              const scanned = await trackLookup(() => invoke<any>('scan_cursor', { sentence, cursor }), (r) => Boolean(r?.entries?.length));
              const result = selectActiveLookupResult(scanned, sentence, scanLive.current.settings);
              if (!isCurrent()) return;
              if (result?.entries?.length) {
                  const entries = result.entries;
                  publish(entries, result.word, result.match_start, result.match_len);
                  return;
              }
              if (english) {
                  const query = normalizeEnglishWord(english.word);
                  const local = await invoke<DictEntry[]>('lookup_word', { word: query }).catch(() => []);
                  if (!isCurrent()) return;
                  const entries = local;
                  if (entries.length) { publish(entries, english.word, english.start, english.len, 'codeUnit'); return; }
              }
          } catch {
              if (!isCurrent()) return;

          }
          publish([], '', cursor, 0);
      });
      const hotkey = String(settings?.lookupHotkey || 'Shift');
      const parts = hotkey.split('+').map(part => part.trim()).filter(Boolean);
      const trigger = parts.find(part => !/^(ctrl|control|alt|shift)$/i.test(part)) || '';
      const normalize = (code: string) => code.toLowerCase().replace(/^key/, '').replace(/^digit/, '');
      let triggerHeld = false;
      const matches = (event: MouseEvent | KeyboardEvent) => hotkey !== '__disabled__'
          && event.ctrlKey === parts.some(part => /^(ctrl|control)$/i.test(part))
          && event.altKey === parts.some(part => /^alt$/i.test(part))
          && event.shiftKey === parts.some(part => /^shift$/i.test(part))
          && (!trigger || triggerHeld);
      const requestAtPointer = () => {
          const point = scanPointer.current;
          if (point) queue.request(findHoverTextPoint(point.x, point.y));
      };
      const handleMouseMove = (event: MouseEvent) => {
          scanPointer.current = { x: event.clientX, y: event.clientY };
          if (matches(event)) requestAtPointer(); else queue.request(null);
      };
      const handleKeyDown = (event: KeyboardEvent) => {
          if (event.repeat || (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"], [data-shortcut-recorder="true"]'))) return;
          if (trigger && normalize(event.code) === normalize(trigger)) triggerHeld = true;
          if (!matches(event)) { queue.request(null); return; }
          event.preventDefault(); event.stopPropagation(); requestAtPointer();
      };
      const handleKeyUp = (event: KeyboardEvent) => {
          if (trigger && normalize(event.code) === normalize(trigger)) triggerHeld = false;
          if (!matches(event)) queue.request(null);
      };
      const handleBlur = () => { triggerHeld = false; queue.request(null); };
      // With Shift as the lookup key, a click (or touchpad tap) while it is held made
      // Chromium extend a native selection from the top of the page over the text.
      // Over scannable text it is a lookup instead.
      const handleMouseDown = (event: MouseEvent) => {
          if (event.button !== 0 || !matches(event)) return;
          const target = event.target instanceof Element ? event.target : null;
          if (!target || target.closest('input, textarea, select, button, a, [contenteditable="true"]')) return;
          const point = findHoverTextPoint(event.clientX, event.clientY);
          if (!point) return;
          event.preventDefault();
          scanPointer.current = { x: event.clientX, y: event.clientY };
          queue.request(point);
      };
      // Touch mode: a finger tap on scannable text looks it up, as Shift+hover
      // does with a mouse. Scrolls, swipes and long presses are not taps.
      let tapStart: { id: number; x: number; y: number; at: number } | null = null;
      const handlePointerDown = (event: PointerEvent) => {
          tapStart = event.pointerType === 'touch' && event.isPrimary
              ? { id: event.pointerId, x: event.clientX, y: event.clientY, at: performance.now() }
              : null;
      };
      const handlePointerUp = (event: PointerEvent) => {
          const start = tapStart;
          tapStart = null;
          if (!start || event.pointerId !== start.id || !isTouchModeActive()) return;
          if (!isTapGesture(event.clientX - start.x, event.clientY - start.y, performance.now() - start.at)) return;
          const target = event.target instanceof Element ? event.target : null;
          if (!target || target.closest('a, label, [role="button"], .lookup-word, .dict-mobile-context')) return;
          const point = findHoverTextPoint(event.clientX, event.clientY);
          if (!point) return;
          scanPointer.current = { x: event.clientX, y: event.clientY };
          queue.request(null);
          queue.request(point);
      };
      const handlePointerCancel = () => { tapStart = null; };
      window.addEventListener('pointerdown', handlePointerDown, { capture: true, passive: true });
      window.addEventListener('pointerup', handlePointerUp, { capture: true, passive: true });
      window.addEventListener('pointercancel', handlePointerCancel, { capture: true, passive: true });
      window.addEventListener('mousedown', handleMouseDown, { capture: true });
      window.addEventListener('mousemove', handleMouseMove);
      window.addEventListener('keydown', handleKeyDown, { capture: true });
      window.addEventListener('keyup', handleKeyUp, { capture: true });
      window.addEventListener('blur', handleBlur);
      return () => {
          queue.dispose();
          window.removeEventListener('pointerdown', handlePointerDown, { capture: true });
          window.removeEventListener('pointerup', handlePointerUp, { capture: true });
          window.removeEventListener('pointercancel', handlePointerCancel, { capture: true });
          window.removeEventListener('mousedown', handleMouseDown, { capture: true });
          window.removeEventListener('mousemove', handleMouseMove);
          window.removeEventListener('keydown', handleKeyDown, { capture: true });
          window.removeEventListener('keyup', handleKeyUp, { capture: true });
          window.removeEventListener('blur', handleBlur);
      };
  }, [settings?.lookupHotkey, settings?.dictionaries]);

  const handleWordLookup = async (e: React.MouseEvent, word: string, isKanji: boolean = false) => {
      e.stopPropagation();
      e.preventDefault();
      if (onAppend) {
          try {
              const localEntries: DictEntry[] = await invoke("lookup_word", { word });
              const entries = localEntries || [];
              if (entries && entries.length > 0) {
                  const target = (e.target as HTMLElement);
                  const parentLookup = stack[stack.length - 1];
                  onAppend({
                      rect: target.getBoundingClientRect(),
                      entries,
                      word,
                      sentence: parentLookup?.sentence || "",
                      isKanjiLookup: isKanji,
                      playerScene: parentLookup?.playerScene,
                      source: parentLookup?.source,
                      screenPoint: parentLookup?.screenPoint,
                      externalScreenshot: parentLookup?.externalScreenshot,
                  });
              }
          } catch (err) {}
      }
  };

  // Keep the last stack on screen for a moment after it is cleared so the
  // popup can animate out instead of vanishing.
  // This is decided during render: deciding it in an effect left one commit
  // with nothing rendered, so every node was unmounted and remounted for the
  // exit animation (the sheet jumped back up, the blur flickered).
  const lastStackRef = useRef<LookupData[]>(stack || []);
  if (stack && stack.length > 0) lastStackRef.current = stack;
  const [finishedExit, setFinishedExit] = React.useState<LookupData[] | null>(null);
  const reducedMotion = typeof window !== 'undefined'
      && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  const isLeaving = (!stack || stack.length === 0)
      && lastStackRef.current.length > 0
      && finishedExit !== lastStackRef.current
      && !reducedMotion;
  React.useEffect(() => {
      if (!isLeaving) return;
      const leaving = lastStackRef.current;
      // The phone sheet, its sentence card and the blurred backdrop slide/fade
      // out for 220ms; keep them mounted until that finishes.
      const timer = window.setTimeout(() => setFinishedExit(leaving), (isMobilePlatform() || (!/(jl-popup|lookup-window)/.test(window.location.pathname) && (window.innerWidth < 640 || window.innerHeight < 480))) ? 260 : 170);
      return () => window.clearTimeout(timer);
  }, [isLeaving]);
  const renderStack = isLeaving ? lastStackRef.current : (stack || []);

  const groupedStack = useMemo(() => {
      return renderStack.map((data) => {
          const groupedEntries = groupDictionaryEntries(data.entries, settings, data.isKanjiLookup);
          return { data, groupedEntries };
      });
  }, [renderStack, settings]);

  const sheetDrag = useRef<{ y: number; dy: number; at: number } | null>(null);
  // Vertical (tate) reading on a phone: the sheet comes from the left and is swiped back left.
  const sideDrag = useRef<{ x: number; y: number; dx: number; at: number; horizontal: boolean | null } | null>(null);
  // The sentence card sits right above the phone sheet, so it needs the sheet height.
  const [sheetHeight, setSheetHeight] = useState(0);
  const sheetObserver = useRef<ResizeObserver | null>(null);
  const sheetNodeRef = useRef<HTMLDivElement | null>(null);
  const measureSheet = useCallback((node: HTMLDivElement | null) => {
      sheetNodeRef.current = node;
      sheetObserver.current?.disconnect();
      sheetObserver.current = null;
      if (!node) return;
      setSheetHeight(node.offsetHeight);
      if (typeof ResizeObserver === 'undefined') return;
      const observer = new ResizeObserver(() => setSheetHeight(node.offsetHeight));
      observer.observe(node);
      sheetObserver.current = observer;
  }, []);
  useEffect(() => () => sheetObserver.current?.disconnect(), []);
  const contextCardRef = useRef<HTMLDivElement | null>(null);
  // Article shown in each popup the last time its scroll was reset to the top.
  const scrolledArticleRef = useRef<Record<number, string>>({});
  // A lookup opened while the previous sheet is still leaving reuses its nodes;
  // drop the offset a swipe left on them so the new sheet slides in normally.
  useEffect(() => {
      if (!stack?.length) return;
      for (const node of [sheetNodeRef.current, contextCardRef.current]) {
          if (!node) continue;
          node.style.translate = '';
          node.style.transition = '';
          node.style.opacity = '';
      }
  }, [stack]);

  if (renderStack.length === 0) return null;

  // On phones, render the lookup as a bottom sheet (leaves the tapped word visible above).
  // In a very small desktop window a floating popup covers most of it (and
  // the text it was opened from); use the bottom sheet there as on phones.
  const isLookupOnlyWindow = typeof window !== 'undefined' && /(jl-popup|lookup-window)/.test(window.location.pathname);
  const isCompactWindow = typeof window !== 'undefined' && !isLookupOnlyWindow && (window.innerWidth < 640 || window.innerHeight < 480);
  const isMobileSheet = isMobilePlatform() || isCompactWindow || (touchMode && !isLookupOnlyWindow);
  // Vertical text with its sentence card: dictionary on the left, the sentence
  // stays readable in a tall column on the right (tate reads right to left).
  const isSideSheet = isMobileSheet && verticalContext && Boolean(onSentenceLookup);

  // Swipe-down-to-close for the phone sheet. Only starts when the sheet is
  // scrolled to the top and follows the finger directly on the DOM nodes (no
  // re-renders). The offset uses the separate `translate` property so it never
  // fights the enter/leave keyframes, which animate `transform`.
  const dragTargets = (sheet: HTMLElement) => [sheet, contextCardRef.current].filter(Boolean) as HTMLElement[];
  const sheetTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
      const el = event.currentTarget;
      if (el.scrollTop > 0 || event.touches.length !== 1 || isLeaving) {
          sheetDrag.current = null;
          return;
      }
      sheetDrag.current = { y: event.touches[0].clientY, dy: 0, at: performance.now() };
  };
  const sheetTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
      const drag = sheetDrag.current;
      if (!drag) return;
      const el = event.currentTarget;
      const dy = event.touches[0].clientY - drag.y;
      if (dy <= 0 || (drag.dy === 0 && el.scrollTop > 0)) {
          if (drag.dy > 0) {
              drag.dy = 0;
              dragTargets(el).forEach((node) => { node.style.translate = ''; });
          }
          return;
      }
      drag.dy = dy;
      dragTargets(el).forEach((node) => {
          node.style.transition = 'none';
          node.style.translate = `0 ${dy}px`;
      });
  };
  const sideTouchStart = (event: React.TouchEvent<HTMLDivElement>) => {
      if (event.touches.length !== 1 || isLeaving) {
          sideDrag.current = null;
          return;
      }
      sideDrag.current = { x: event.touches[0].clientX, y: event.touches[0].clientY, dx: 0, at: performance.now(), horizontal: null };
  };
  const sideTouchMove = (event: React.TouchEvent<HTMLDivElement>) => {
      const drag = sideDrag.current;
      if (!drag) return;
      const dx = event.touches[0].clientX - drag.x;
      const dy = event.touches[0].clientY - drag.y;
      if (drag.horizontal === null) {
          if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
          drag.horizontal = Math.abs(dx) > Math.abs(dy);
      }
      if (!drag.horizontal) return;
      const el = event.currentTarget;
      drag.dx = Math.min(0, dx);
      el.style.transition = 'none';
      el.style.translate = `${drag.dx}px 0`;
  };
  const sideTouchEnd = (event: React.TouchEvent<HTMLDivElement>) => {
      const drag = sideDrag.current;
      sideDrag.current = null;
      if (!drag || !drag.horizontal || drag.dx >= 0) return;
      const el = event.currentTarget;
      const velocity = -drag.dx / Math.max(1, performance.now() - drag.at);
      if (-drag.dx > Math.min(120, el.offsetWidth * 0.3) || velocity > 0.6) {
          el.style.transition = 'translate 200ms cubic-bezier(0.4, 0, 1, 1), opacity 200ms ease';
          el.style.translate = `${-(el.offsetWidth + 24)}px 0`;
          if (contextCardRef.current) contextCardRef.current.style.opacity = '0';
          window.setTimeout(() => onClose?.(), 190);
      } else {
          el.style.transition = 'translate 420ms var(--ease-spring)';
          el.style.translate = '';
          window.setTimeout(() => { el.style.transition = ''; }, 440);
      }
  };
  const sheetTouchEnd = (event: React.TouchEvent<HTMLDivElement>) => {
      const drag = sheetDrag.current;
      sheetDrag.current = null;
      if (!drag || drag.dy <= 0) return;
      const el = event.currentTarget;
      const velocity = drag.dy / Math.max(1, performance.now() - drag.at);
      const targets = dragTargets(el);
      if (drag.dy > Math.min(140, el.offsetHeight * 0.3) || velocity > 0.6) {
          // Finish the throw from where the finger left it, then close.
          const distance = el.offsetHeight + 24;
          targets.forEach((node) => {
              node.style.transition = 'translate 200ms cubic-bezier(0.4, 0, 1, 1), opacity 200ms ease';
              node.style.translate = `0 ${distance}px`;
          });
          if (contextCardRef.current) contextCardRef.current.style.opacity = '0';
          window.setTimeout(() => onClose?.(), 190);
      } else {
          targets.forEach((node) => {
              node.style.transition = 'translate 420ms var(--ease-spring)';
              node.style.translate = '';
          });
          window.setTimeout(() => targets.forEach((node) => { node.style.transition = ''; }), 440);
      }
  };

  return (
    <>
        {isMobileSheet && <div className={`dict-mobile-scrim${onSentenceLookup ? '' : ' is-plain'}${isLeaving ? ' is-leaving' : ''}`} aria-hidden="true" />}
        {isMobileSheet && (() => {
            const top = renderStack[renderStack.length - 1];
            if (!top?.sentence || !onSentenceLookup) return null;
            return (
                <div
                    key={`${top.sentence}:${verticalContext ? 'v' : 'h'}`}
                    ref={(el) => {
                        contextCardRef.current = el;
                        if (el && verticalContext) {
                            requestAnimationFrame(() => {
                                const activeWord = el.querySelector<HTMLElement>('.lookup-word.active');
                                activeWord?.scrollIntoView({ block: 'nearest', inline: 'center' });
                            });
                        }
                    }}
                    lang="ja"
                    className={`dict-mobile-context${verticalContext ? ' is-vertical' : ''}${isSideSheet ? ' is-side' : ''}${isLeaving ? ' is-leaving' : ''}${sheetHeight || isSideSheet ? '' : ' is-measuring'}`}
                    style={isSideSheet ? undefined : { bottom: sheetHeight + 10 }}
                    onClick={(event) => event.stopPropagation()}
                >
                    <button
                        type="button"
                        className={`dict-mobile-context-copy${contextCopied ? ' is-copied' : ''}`}
                        title={settings?.appLanguage === 'en' ? 'Copy sentence' : 'Скопировать предложение'}
                        aria-label={settings?.appLanguage === 'en' ? 'Copy sentence' : 'Скопировать предложение'}
                        onClick={(event) => {
                            event.stopPropagation();
                            const text = top.sentence || '';
                            if (!text) return;
                            void writeClipboardText(text)
                                .catch(() => navigator.clipboard?.writeText(text))
                                .then(() => {
                                    setContextCopied(true);
                                    window.setTimeout(() => setContextCopied(false), 1500);
                                });
                        }}
                    >
                        {contextCopied ? '✓' : (
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                                <rect x="9" y="9" width="13" height="13" rx="2" />
                                <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                        )}
                    </button>
                    <TokenizedLine
                        text={top.sentence}
                        searchQuery=""
                        furiganaMode={settings?.furiganaMode || 'none'}
                        activeRange={top.match ?? null}
                        onLookupToken={(token: string, sentence: string, cursor: number, boundaries?: number[], lemma?: string) => {
                            void onSentenceLookup(token, sentence, cursor, boundaries, lemma);
                        }}
                    />
                </div>
            );
        })()}
        {groupedStack.map(({ data, groupedEntries }, index) => {
            if (groupedEntries.length === 0) {
                if (!data.noDictionaries || index !== 0) return null;
                const en = settings?.appLanguage === 'en';
                const width = Math.min(340, window.innerWidth - 20);
                const left = Math.max(10, Math.min((data.rect?.left || 0), window.innerWidth - width - 10));
                const below = (data.rect?.bottom || 0) + 8;
                const top = below + 150 > window.innerHeight ? Math.max(10, (data.rect?.top || 0) - 158) : below;
                return (
                    <div key="no-dictionaries" className="dict-popup dict-no-dictionaries" data-popup-index={0} style={{ left, top, width }} onClick={(e) => e.stopPropagation()}>
                        <div className="dict-no-dictionaries-title">{en ? 'No dictionaries yet' : 'Словари не загружены'}</div>
                        <p>{en
                            ? 'Setsuna looks words up in dictionaries you install. Add at least one (JMdict, for example) and this card will show the word.'
                            : 'Setsuna ищет слова в словарях, которые ты установишь. Добавь хотя бы один (например, JMdict), и здесь появится перевод слова.'}</p>
                        <button type="button" className="dict-no-dictionaries-link" onClick={() => {
                            window.dispatchEvent(new CustomEvent(OPEN_SETTINGS_EVENT, { detail: 'lookup-dicts' }));
                            onClose?.();
                        }}>
                            {en ? 'Open dictionary settings →' : 'Открыть настройки словарей →'}
                        </button>
                    </div>
                );
            }
            if (isMobileSheet && index !== groupedStack.length - 1) return null;

            const scale = settings?.lookupScale || 1.0;
            const baseWidth = settings?.lookupWidth || 420;
            const margin = 10;
            // CSS `zoom` scales every length on the popup, including left/top/width,
            // so positions are computed in screen px and divided by the scale.
            const scaledWidth = Math.min(baseWidth * scale, Math.max(160, window.innerWidth - margin * 2));

            const rightLimit = window.innerWidth - margin;
            let left = (data.rect?.left || 0) + (index * 15);
            if (left + scaledWidth > rightLimit) {
                left = (data.rect?.right || data.rect?.left || 0) - scaledWidth - (index * 15);
            }
            left = Math.max(margin, Math.min(left, rightLimit - scaledWidth));

            // The anchor can lie outside the window (a selection scrolled away,
            // an external screen point); clamp it so the popup stays on screen.
            const anchorTop = Math.min(window.innerHeight, Math.max(0, data.rect?.top || 0));
            const anchorBottom = Math.min(window.innerHeight, Math.max(0, data.rect?.bottom || 0));
            const spaceBelow = window.innerHeight - anchorBottom;
            const spaceAbove = anchorTop;

            let popupStyle: React.CSSProperties = {
                position: 'fixed',
                left: left / scale,
                zIndex: 10000 + index,
                width: `${scaledWidth / scale}px`,
                zoom: scale,
                ['--lookup-font-family' as any]: resolveLookupFontFamily(settings),
                fontFamily: LOOKUP_FONT_STACK,
                fontSize: `${Math.max(settings?.lookupFontSize || 17, 16)}px`,
                lineHeight: 1.55,
                letterSpacing: 0,
                fontKerning: 'normal',
                fontSynthesis: 'none',
            };

            const maxViewportHeight = (window.innerHeight - margin * 2) / scale;
            if (spaceBelow >= 450 * scale || spaceBelow > spaceAbove) {
                popupStyle.top = Math.min(anchorBottom + 5 + (index * 15), window.innerHeight - 160 - margin) / scale;
                popupStyle.maxHeight = Math.min(maxViewportHeight, Math.max(160, (spaceBelow - 5 - (index * 15) - margin) / scale));
            } else {
                popupStyle.bottom = Math.min(window.innerHeight - anchorTop + 5 - (index * 15), window.innerHeight - 160 - margin) / scale;
                popupStyle.maxHeight = Math.min(maxViewportHeight, Math.max(160, (spaceAbove - 5 - margin) / scale));
            }

            if (isMobileSheet) {
                popupStyle = {
                    position: 'fixed',
                    left: 0,
                    right: 0,
                    bottom: 0,
                    top: isSideSheet ? 0 : 'auto',
                    width: '100%',
                    maxHeight: isSideSheet ? 'none' : '80vh',
                    zIndex: 10000 + index,
                    ['--lookup-font-family' as any]: resolveLookupFontFamily(settings),
                    fontFamily: LOOKUP_FONT_STACK,
                    fontSize: `${Math.max(settings?.lookupFontSize || 17, 16)}px`,
                    lineHeight: 1.55,
                    letterSpacing: 0,
                    fontKerning: 'normal',
                    fontSynthesis: 'none',
                };
            }

            return (
                <div key={index} ref={isMobileSheet ? measureSheet : undefined} className={`${isMobileSheet ? "dict-popup dict-mobile-sheet" : "dict-popup"}${isSideSheet ? " is-side" : ""}${isLeaving ? " is-leaving" : ""}`} data-popup-index={index} style={popupStyle}
                    onTouchStart={isSideSheet ? sideTouchStart : isMobileSheet ? sheetTouchStart : undefined}
                    onTouchMove={isSideSheet ? sideTouchMove : isMobileSheet ? sheetTouchMove : undefined}
                    onTouchEnd={isSideSheet ? sideTouchEnd : isMobileSheet ? sheetTouchEnd : undefined}
                    onTouchCancel={isMobileSheet ? sheetTouchEnd : undefined}
                    onClick={(e) => {
                    e.stopPropagation();
                    if (onSlice && stack.length > index + 1) onSlice(index);
                }}>
                    {isMobileSheet && onClose && (
                        <button
                            type="button"
                            className="dict-mobile-close"
                            aria-label={settings?.appLanguage === 'en' ? 'Close lookup' : 'Закрыть лукап'}
                            onClick={(event) => {
                                event.stopPropagation();
                                onClose();
                            }}
                        >
                            ×
                        </button>
                    )}
                    {/* Keyed by the looked-up word: moving to another word swaps the
                        article with a short cross-fade instead of an instant jump. */}
                    <div
                        key={`${data.word}|${data.isKanjiLookup ? 'k' : 'w'}|${data.entries.length}`}
                        className="dict-popup-content"
                        ref={(node) => {
                            // An inline ref runs on every re-render (Anki status, audio…);
                            // only a new article may reset the scroll, not any re-render.
                            const articleKey = `${data.word}|${data.isKanjiLookup ? 'k' : 'w'}|${data.entries.length}`;
                            if (!node?.parentElement || scrolledArticleRef.current[index] === articleKey) return;
                            scrolledArticleRef.current[index] = articleKey;
                            node.parentElement.scrollTop = 0;
                        }}
                    >
                    <LookupPage entries={groupedEntries} english={settings?.appLanguage === 'en'}>{(group, i) => (
                        <LookupEntryItem 
                            key={i} group={group} settings={settings} sentence={data.sentence} onWordLookup={handleWordLookup}
                            activeGrammarDesc={activeGrammarDesc} setActiveGrammarDesc={setActiveGrammarDesc}
                            playAudio={playAudio} audioFailed={audioFailed} playingAudio={playingAudio}
                            isKanjidic={Object.keys(group.cleanDictionaries)[0]?.toUpperCase().includes("KANJI")}
                            ankiStatus={ankiStatuses[`${group.term}__${group.reading || ""}`] || 'loading'} onStatusChange={updateSingleStatus}
                            captureSource={captureSource}
                            lookupData={data}
                            screenshotSource={screenshotSource}
                        />
                    )}</LookupPage>
                    </div>
                </div>
            );
        })}
    </>
  );
}
