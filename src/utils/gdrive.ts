import { invoke } from '@tauri-apps/api/core';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';

const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID || '';
const CLIENT_SECRET = import.meta.env.VITE_GOOGLE_CLIENT_SECRET || '';
// drive.appdata: private backups. drive.file: dictionary packs shared by code
// (the app only ever sees files it created itself).
const SCOPE = 'https://www.googleapis.com/auth/drive.appdata https://www.googleapis.com/auth/drive.file';
export const DRIVE_SHARE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
const DEFAULT_REDIRECT_URI = 'http://127.0.0.1:1337';
const BACKUP_PREFIX = 'setsuna_backup_';
const LEGACY_BACKUP_PREFIX = 'txthk_backup_';

// Prefer Tauri's native client on every platform. In Android WebView, direct
// requests can be blocked by CORS and may hide the resumable upload Location
// header even when Google accepted the request.
const driveFetch: typeof globalThis.fetch = async (input, init) => {
    const options = { ...init, signal: init?.signal ?? AbortSignal.timeout(120_000) };
    if ('__TAURI_INTERNALS__' in window) {
        return await tauriFetch(input, { ...options, connectTimeout: 20_000 }) as Response;
    }
    return globalThis.fetch(input, options);
};

export interface GooglePkceSession {
    verifier: string;
    challenge: string;
    state: string;
}

export interface DriveFileInfo {
    id: string;
    name: string;
    createdTime?: string;
    modifiedTime?: string;
    size?: string;
    md5Checksum?: string;
    appProperties?: Record<string, string>;
}

export interface DriveQuotaInfo {
    limit: string | null;
    usage: string;
    usageInDrive: string;
    usageInDriveTrash: string;
    maxUploadSize: string | null;
    unlimited: boolean;
}

export interface NormalizedDriveBackup {
    schemaVersion: number;
    createdAt: string;
    metadata: Record<string, any>;
    settings?: Record<string, any>;
    tabs: any[];
    activeTabId?: number;
    archive: any[];
    oldFormat: boolean;
    warnings: string[];
}

const asRecord = (value: unknown): Record<string, any> | null => (
    value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, any>
        : null
);

const parseMaybeJson = (value: unknown): unknown => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed || (!trimmed.startsWith('{') && !trimmed.startsWith('['))) return value;
    try {
        return JSON.parse(trimmed);
    } catch {
        return value;
    }
};

const firstBackupValue = (sources: Record<string, any>[], keys: string[]) => {
    for (const source of sources) {
        for (const key of keys) {
            if (source[key] !== undefined && source[key] !== null) return parseMaybeJson(source[key]);
        }
    }
    return undefined;
};

const backupLines = (value: unknown): string[] => {
    const parsed = parseMaybeJson(value);
    if (typeof parsed === 'string') {
        return parsed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    }
    if (!Array.isArray(parsed)) return [];
    return parsed
        .flatMap((line) => {
            const text = typeof line === 'string'
                ? line
                : asRecord(line)?.text ?? asRecord(line)?.value ?? '';
            return String(text || '').split(/\r?\n/);
        })
        .map((line) => line.trim())
        .filter(Boolean);
};

const normalizeBackupTabs = (value: unknown, archived = false): any[] => {
    const parsed = parseMaybeJson(value);
    const source = Array.isArray(parsed)
        ? parsed
        : Array.isArray(asRecord(parsed)?.tabs)
            ? asRecord(parsed)!.tabs
            : [];
    const usedIds = new Set<number>();

    return source.flatMap((item: unknown, index: number) => {
        const tab = asRecord(item);
        if (!tab) return [];
        const lines = backupLines(
            tab.lines
            ?? tab.lineData
            ?? tab['bannou-texthooker-lineData'],
        );
        let id = Number(tab.id);
        if (!Number.isFinite(id) || id <= 0 || usedIds.has(id)) id = index + 1;
        while (usedIds.has(id)) id += 1;
        usedIds.add(id);
        const stats = asRecord(tab.stats) || {};
        return [{
            ...tab,
            id,
            name: typeof tab.name === 'string' && tab.name.trim() ? tab.name : `Backup ${index + 1}`,
            lines,
            stats: {
                chars: Number(stats.chars) || Array.from(lines.join('')).length,
                words: Number(stats.words) || 0,
                sentences: Number(stats.sentences) || 0,
                time: Number(stats.time) || 0,
            },
            ...(archived ? { archived: true } : {}),
        }];
    });
};

export const normalizeDriveBackup = (rawValue: unknown): NormalizedDriveBackup => {
    const parsed = parseMaybeJson(rawValue);
    const root = Array.isArray(parsed) ? { tabs: parsed } : asRecord(parsed);
    if (!root) throw new Error('Backup has an unsupported format.');

    const nested = ['backup', 'payload', 'data', 'state']
        .map((key) => asRecord(parseMaybeJson(root[key])))
        .filter((value): value is Record<string, any> => Boolean(value));
    const sources = [root, ...nested];
    let tabs = normalizeBackupTabs(firstBackupValue(sources, [
        'tabs', 'windows', 'workspaces', 'txthk-tabs', 'txthk_tabs',
    ]));
    let archive = normalizeBackupTabs(firstBackupValue(sources, [
        'archive', 'archivedTabs', 'archived_tabs', 'txthk-archive',
    ]), true);

    const legacyLines = firstBackupValue(sources, [
        'bannou-texthooker-lineData', 'lineData', 'lines',
    ]);
    if (tabs.length === 0 && backupLines(legacyLines).length > 0) {
        const lines = backupLines(legacyLines);
        const legacyTime = Number(firstBackupValue(sources, [
            'bannou-texthooker-timeValue', 'timeValue', 'time',
        ])) || 0;
        tabs = [{
            id: 1,
            name: String(firstBackupValue(sources, ['name', 'title']) || 'Imported backup'),
            lines,
            stats: {
                chars: Array.from(lines.join('')).length,
                words: 0,
                sentences: 0,
                time: legacyTime,
            },
        }];
    }

    // A few early builds stored archived tabs in the main list only.
    const activeTabs: any[] = [];
    const archivedByFlag: any[] = [];
    for (const tab of tabs) {
        if (tab.archived) archivedByFlag.push({ ...tab, archived: true });
        else activeTabs.push(tab);
    }
    tabs = activeTabs;
    archive = [...archive, ...archivedByFlag];
    const usedIds = new Set(tabs.map((tab) => Number(tab.id)));
    archive = archive.map((tab, index) => {
        let id = Number(tab.id);
        if (!Number.isFinite(id) || id <= 0 || usedIds.has(id)) id = tabs.length + index + 1;
        while (usedIds.has(id)) id += 1;
        usedIds.add(id);
        return { ...tab, id, archived: true };
    });

    const settingsValue = firstBackupValue(sources, [
        'settings', 'appSettings', 'config', 'txthk-settings', 'txthk_settings',
    ]);
    const settings = asRecord(parseMaybeJson(settingsValue)) || undefined;
    const metadata = asRecord(firstBackupValue(sources, ['metadata'])) || {};
    const schemaVersion = Number(firstBackupValue(sources, ['schemaVersion', 'version'])) || 1;
    const createdAt = String(
        firstBackupValue(sources, ['createdAt'])
        || metadata.date
        || metadata.createdAt
        || new Date(0).toISOString(),
    );
    const requestedActiveId = Number(firstBackupValue(sources, [
        'activeTabId', 'active_tab_id', 'txthk-active-tab',
    ]));
    const allIds = new Set([...tabs, ...archive].map((tab) => tab.id));
    const activeTabId = Number.isFinite(requestedActiveId) && allIds.has(requestedActiveId)
        ? requestedActiveId
        : tabs[0]?.id;
    const warnings: string[] = [];
    if (!settings) warnings.push('settings-missing');
    if (tabs.length === 0 && archive.length === 0) warnings.push('tabs-missing');
    if (!settings && tabs.length === 0 && archive.length === 0) {
        throw new Error('Backup contains neither settings nor text tabs.');
    }

    return {
        schemaVersion,
        createdAt,
        metadata,
        settings,
        tabs,
        activeTabId,
        archive,
        oldFormat: schemaVersion < 3 || Array.isArray(parsed),
        warnings,
    };
};

export const getGoogleOAuthConfiguration = () => ({
    clientIdConfigured: Boolean(CLIENT_ID.trim()),
    clientSecretConfigured: Boolean(CLIENT_SECRET.trim()),
});

export const assertGoogleOAuthConfigured = () => {
    const config = getGoogleOAuthConfiguration();
    if (!config.clientIdConfigured || !config.clientSecretConfigured) {
        throw new Error(
            'Google Drive недоступен в этой сборке Setsuna: отсутствует конфигурация OAuth. Обновите приложение.',
        );
    }
};

const parseGoogleJson = async (res: Response, context: string) => {
    const text = await res.text();
    let data: any = {};
    if (text) {
        try {
            data = JSON.parse(text);
        } catch {
            data = { raw: text };
        }
    }
    if (!res.ok || data.error) {
        const details = data.error_description || data.error?.message || data.error || data.raw || `${res.status}`;
        throw Object.assign(new Error(`${context}: ${details}`), { status: res.status });
    }
    return data;
};

const escapeDriveQueryString = (value: string) => value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

const randomBase64Url = (byteLength: number) => {
    const bytes = new Uint8Array(byteLength);
    crypto.getRandomValues(bytes);
    let raw = '';
    bytes.forEach((byte) => { raw += String.fromCharCode(byte); });
    return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
};

const sha256Base64Url = async (value: string) => {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
    let raw = '';
    new Uint8Array(digest).forEach((byte) => { raw += String.fromCharCode(byte); });
    return btoa(raw).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
};

export async function createGooglePkceSession(): Promise<GooglePkceSession> {
    const verifier = randomBase64Url(64);
    return {
        verifier,
        challenge: await sha256Base64Url(verifier),
        state: randomBase64Url(32),
    };
}

const callbackData = (codeOrUrl: string, fallbackRedirectUri = DEFAULT_REDIRECT_URI) => {
    const value = codeOrUrl.trim();
    if (!value) return { code: '', redirectUri: fallbackRedirectUri, state: '' };
    if (!value.startsWith('http')) return { code: value, redirectUri: fallbackRedirectUri, state: '' };

    const url = new URL(value);
    const error = url.searchParams.get('error');
    if (error) throw new Error(url.searchParams.get('error_description') || error);
    return {
        code: url.searchParams.get('code') || '',
        state: url.searchParams.get('state') || '',
        redirectUri: `${url.protocol}//${url.host}`,
    };
};

export function getAuthUrl(redirectUri = DEFAULT_REDIRECT_URI, pkce?: Pick<GooglePkceSession, 'challenge' | 'state'>) {
    assertGoogleOAuthConfigured();
    const params = new URLSearchParams({
        client_id: CLIENT_ID,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope: SCOPE,
        access_type: 'offline',
        prompt: 'consent',
        include_granted_scopes: 'true',
    });
    if (pkce?.challenge) {
        params.set('code_challenge', pkce.challenge);
        params.set('code_challenge_method', 'S256');
    }
    if (pkce?.state) params.set('state', pkce.state);
    return `https://accounts.google.com/o/oauth2/v2/auth?${params.toString()}`;
}

export async function exchangeCodeForToken(
    codeOrUrl: string,
    fallbackRedirectUri?: string,
    codeVerifier?: string,
    expectedState?: string,
) {
    assertGoogleOAuthConfigured();
    const { code, redirectUri, state } = callbackData(codeOrUrl, fallbackRedirectUri);
    if (!code) throw new Error('Google did not return an authorization code.');
    if (expectedState && state !== expectedState) throw new Error('OAuth state mismatch. Start sign-in again.');

    const body = new URLSearchParams({
        client_id: CLIENT_ID,
        code,
        grant_type: 'authorization_code',
        redirect_uri: redirectUri,
    });
    // Google still requires the secret for some Desktop OAuth clients. Native app
    // secrets are not confidential, but including the configured value keeps both
    // the approved legacy client and PKCE-based sign-in working.
    body.set('client_secret', CLIENT_SECRET);
    if (codeVerifier) body.set('code_verifier', codeVerifier);
    const res = await driveFetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
    });
    return parseGoogleJson(res, 'Token exchange failed');
}

export async function getAccessToken(refreshToken: string) {
    assertGoogleOAuthConfigured();
    const body = new URLSearchParams({
        client_id: CLIENT_ID,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
    });
    body.set('client_secret', CLIENT_SECRET);
    const res = await driveFetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
    });
    const data = await parseGoogleJson(res, 'Access token refresh failed');
    return data.access_token as string;
}

/** Access token plus the scopes the user actually granted. */
export async function getAccessTokenInfo(refreshToken: string): Promise<{ token: string; scopes: string[] }> {
    assertGoogleOAuthConfigured();
    const body = new URLSearchParams({
        client_id: CLIENT_ID,
        refresh_token: refreshToken,
        grant_type: 'refresh_token',
    });
    body.set('client_secret', CLIENT_SECRET);
    const res = await driveFetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString(),
    });
    const data = await parseGoogleJson(res, 'Access token refresh failed');
    return { token: data.access_token as string, scopes: String(data.scope || '').split(/\s+/).filter(Boolean) };
}

export type DictionaryShareFile = { id: string; name: string; size?: string; createdTime?: string; description?: string; mimeType?: string };

/** Dictionary packs this user shared (files created by Setsuna in their Drive). */
export async function listDictionaryShares(accessToken: string): Promise<DictionaryShareFile[]> {
    const params = new URLSearchParams({
        q: "appProperties has { key='setsunaShare' and value='1' } and trashed=false",
        orderBy: 'createdTime desc',
        pageSize: '100',
        fields: 'files(id,name,size,createdTime,description,mimeType)',
    });
    const res = await driveFetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = await parseGoogleJson(res, 'Shared dictionaries list failed');
    return data.files || [];
}

/** Dictionary parts: each dictionary is stored once and reused by every share. */
export async function listDictionaryParts(accessToken: string): Promise<DictionaryShareFile[]> {
    const files: DictionaryShareFile[] = [];
    let pageToken = '';
    do {
        const params = new URLSearchParams({
            q: "appProperties has { key='setsunaPart' and value='1' } and trashed=false",
            pageSize: '1000',
            fields: 'nextPageToken,files(id,name,size,createdTime)',
        });
        if (pageToken) params.set('pageToken', pageToken);
        const res = await driveFetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        const data = await parseGoogleJson(res, 'Dictionary parts list failed');
        files.push(...(data.files || []));
        pageToken = data.nextPageToken || '';
    } while (pageToken);
    return files;
}

/**
 * Deletes dictionary parts that no remaining share lists. Run after a share is
 * deleted, so stopping one share never breaks another that uses the same parts.
 */
export async function cleanupUnusedDictionaryParts(accessToken: string): Promise<number> {
    const shares = await listDictionaryShares(accessToken);
    const used = new Set<string>();
    for (const share of shares) {
        if (share.mimeType !== 'application/json') continue;
        const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(share.id)}?alt=media`, {
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        // If a list can't be read, keep every part rather than risk breaking it.
        if (!res.ok) return 0;
        const manifest = await res.json().catch(() => null);
        if (!manifest || !Array.isArray(manifest.dictionaries)) return 0;
        for (const entry of manifest.dictionaries) if (entry?.file) used.add(String(entry.file));
    }
    let removed = 0;
    for (const part of await listDictionaryParts(accessToken)) {
        if (used.has(part.id)) continue;
        await deleteDriveFile(accessToken, part.id);
        removed += 1;
    }
    return removed;
}

export const loadStoredGoogleRefreshToken = () => invoke<string | null>('load_google_refresh_token');
export const storeGoogleRefreshToken = (refreshToken: string) => invoke<void>('store_google_refresh_token', { refreshToken });
export const deleteStoredGoogleRefreshToken = () => invoke<void>('delete_google_refresh_token');
/**
 * Desktop keeps the refresh token in the OS keychain; Android has no keychain
 * command and keeps it in `settings.gdriveRefreshToken`, passed as the fallback.
 */
export const resolveGoogleRefreshToken = async (fallback?: string | null): Promise<string | null> => {
    const stored = await loadStoredGoogleRefreshToken().catch(() => null);
    return (stored && stored.trim()) || fallback?.trim() || null;
};

export async function getDriveQuota(accessToken: string): Promise<DriveQuotaInfo> {
    const fields = 'storageQuota(limit,usage,usageInDrive,usageInDriveTrash),maxUploadSize';
    const res = await driveFetch(`https://www.googleapis.com/drive/v3/about?fields=${encodeURIComponent(fields)}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = await parseGoogleJson(res, 'Drive quota lookup failed');
    const storage = data.storageQuota || {};
    return {
        limit: storage.limit ?? null,
        usage: storage.usage ?? '0',
        usageInDrive: storage.usageInDrive ?? '0',
        usageInDriveTrash: storage.usageInDriveTrash ?? '0',
        maxUploadSize: data.maxUploadSize ?? null,
        unlimited: storage.limit == null,
    };
}

async function listAllAppDataFiles(accessToken: string): Promise<DriveFileInfo[]> {
    const files: DriveFileInfo[] = [];
    let pageToken = '';
    do {
        const params = new URLSearchParams({
            spaces: 'appDataFolder',
            q: 'trashed=false',
            orderBy: 'createdTime desc',
            pageSize: '1000',
            fields: 'nextPageToken,files(id,name,createdTime,modifiedTime,size,md5Checksum,appProperties)',
        });
        if (pageToken) params.set('pageToken', pageToken);
        const res = await driveFetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
            headers: { Authorization: `Bearer ${accessToken}` },
        });
        const data = await parseGoogleJson(res, 'App data list failed');
        files.push(...(data.files || []));
        pageToken = data.nextPageToken || '';
    } while (pageToken);
    return files;
}

export async function getAppDataFile(accessToken: string, name: string) {
    const q = `name='${escapeDriveQueryString(name)}' and trashed=false`;
    const params = new URLSearchParams({
        spaces: 'appDataFolder',
        q,
        orderBy: 'modifiedTime desc',
        pageSize: '10',
        fields: 'files(id,name,createdTime,modifiedTime,size,md5Checksum,appProperties)',
    });
    const res = await driveFetch(`https://www.googleapis.com/drive/v3/files?${params.toString()}`, {
        headers: { Authorization: `Bearer ${accessToken}` },
    });
    const data = await parseGoogleJson(res, `${name} metadata lookup failed`);
    return data.files?.[0] || null;
}

export async function createAppDataFileMetadata(
    accessToken: string,
    name: string,
    appProperties?: Record<string, string>,
) {
    const res = await driveFetch('https://www.googleapis.com/drive/v3/files?fields=id', {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, parents: ['appDataFolder'], appProperties }),
    });
    const data = await parseGoogleJson(res, `${name} metadata create failed`);
    if (!data.id) throw new Error(`${name} metadata create failed: Google Drive returned no file id.`);
    return data.id as string;
}

let appDataCache: { token: string; ids: Map<string, string> } | undefined;

async function withAppDataFile(
    accessToken: string,
    name: string,
    createIfMissing: boolean,
    request: (fileId: string) => Promise<Response>,
) {
    if (appDataCache?.token !== accessToken) {
        appDataCache = { token: accessToken, ids: new Map() };
    }
    const ids = appDataCache.ids;
    for (let attempt = 0; attempt < 2; attempt++) {
        let fileId: string | undefined = ids.get(name) ?? (await getAppDataFile(accessToken, name))?.id;
        if (!fileId) {
            if (!createIfMissing) return null;
            fileId = await createAppDataFileMetadata(accessToken, name);
        }
        ids.set(name, fileId);
        const response = await request(fileId);
        if (response.status !== 404) return { fileId, response };
        ids.delete(name);
    }
    if (createIfMissing) throw new Error(`${name} upload failed: file not found`);
    return null;
}

export async function uploadAppDataFile(accessToken: string, name: string, body: string, contentType = 'application/json') {
    const result = await withAppDataFile(accessToken, name, true, (id) =>
        driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=media`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': contentType },
            body,
        }),
    );
    if (!result) throw new Error(`${name} upload failed: file not found`);
    await parseGoogleJson(result.response, `${name} upload failed`);
    return result.fileId;
}

export async function downloadAppDataFileText(accessToken: string, name: string) {
    const result = await withAppDataFile(accessToken, name, false, (id) =>
        driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(id)}?alt=media`, {
            headers: { Authorization: `Bearer ${accessToken}` },
        }),
    );
    if (!result) return null;
    const res = result.response;
    if (!res.ok) {
        const details = await res.text().catch(() => '');
        throw Object.assign(new Error(`${name} download failed: ${details || res.status}`), { status: res.status });
    }
    return res.text();
}

export async function uploadAppDataJson(accessToken: string, name: string, data: any) {
    return uploadAppDataFile(accessToken, name, JSON.stringify(data), 'application/json');
}

export async function downloadAppDataJson<T>(accessToken: string, name: string, fallback: T): Promise<T> {
    const text = await downloadAppDataFileText(accessToken, name);
    if (!text) return fallback;
    try {
        return JSON.parse(text) as T;
    } catch (error: any) {
        throw new Error(`${name} parse failed: ${error?.message || String(error)}`);
    }
}

/** Uploads binary bytes (e.g. gzipped tab payload) to appDataFolder, creating a new file when `fileId` is absent. */
export async function uploadAppDataBytes(
    accessToken: string,
    name: string,
    bytes: Uint8Array,
    contentType = 'application/gzip',
    existingFileId?: string | null,
    appProperties?: Record<string, string>,
): Promise<string> {
    let targetId = existingFileId?.trim() || '';
    let createdHere = false;
    if (!targetId) {
        targetId = await createAppDataFileMetadata(accessToken, name, appProperties);
        createdHere = true;
    }
    const doUpload = (id: string) =>
        driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(id)}?uploadType=media&fields=id`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': contentType },
            body: bytes as unknown as BodyInit,
        });
    try {
        let res = await doUpload(targetId);
        if (res.status === 404 && !createdHere) {
            targetId = await createAppDataFileMetadata(accessToken, name, appProperties);
            createdHere = true;
            res = await doUpload(targetId);
        }
        await parseGoogleJson(res, `${name} binary upload failed`);
        return targetId;
    } catch (error) {
        if (createdHere && targetId) {
            await deleteDriveFile(accessToken, targetId).catch(() => undefined);
        }
        throw error;
    }
}

/** Downloads raw bytes of a Drive file by ID. */
export async function downloadDriveFileBytes(accessToken: string, fileId: string): Promise<Uint8Array> {
    const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
        headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok) {
        const details = await res.text().catch(() => '');
        throw Object.assign(new Error(`Drive file download failed: ${details || res.status}`), { status: res.status });
    }
    return new Uint8Array(await res.arrayBuffer());
}

/**
 * Uploads an automatic safety backup into the Drive backup archive and rotates
 * old automatic backups beyond `maxKeep` while leaving manual backups untouched.
 */
export async function uploadAutoBackupToDrive(
    accessToken: string,
    data: any,
    maxKeep = 7,
): Promise<DriveFileInfo> {
    const createdAt = new Date().toISOString();
    const dateStr = createdAt.replace(/[:.]/g, '-');
    const fileName = `${BACKUP_PREFIX}auto_${dateStr}.json`;
    const payload = {
        ...data,
        schemaVersion: 3,
        createdAt,
        metadata: {
            date: createdAt,
            platform: navigator.platform || 'unknown',
            autoSyncBackup: true,
            ...(data?.metadata || {}),
        },
    };
    const fileId = await createAppDataFileMetadata(accessToken, fileName, {
        setsunaKind: 'backup',
        setsunaAutoBackup: '1',
        schemaVersion: '3',
        platform: String(payload.metadata.platform).slice(0, 120),
    });
    let uploaded: DriveFileInfo;
    try {
        const uploadRes = await driveFetch(
            `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&fields=id,name,createdTime,modifiedTime,size,appProperties`,
            {
                method: 'PATCH',
                headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
                body: JSON.stringify(payload),
            },
        );
        uploaded = await parseGoogleJson(uploadRes, 'Auto-backup upload failed') as DriveFileInfo;
    } catch (error) {
        await deleteDriveFile(accessToken, fileId).catch(() => undefined);
        throw error;
    }
    try {
        const allBackups = await listBackups(accessToken);
        const autoBackups = allBackups.filter(
            (file) => file.appProperties?.setsunaAutoBackup === '1' || file.name.startsWith(`${BACKUP_PREFIX}auto_`),
        );
        for (const stale of autoBackups.slice(Math.max(1, maxKeep))) {
            if (stale.id !== uploaded.id) {
                await deleteDriveFile(accessToken, stale.id).catch(() => undefined);
            }
        }
    } catch {
        // Rotation is best-effort; never fail a completed auto-backup upload.
    }
    return uploaded;
}

export async function listBackups(accessToken: string): Promise<DriveFileInfo[]> {
    const files = await listAllAppDataFiles(accessToken);
    return files
        .filter((file) => file.appProperties?.setsunaKind === 'backup'
            || file.name.startsWith(BACKUP_PREFIX)
            || file.name.startsWith(LEGACY_BACKUP_PREFIX))
        .sort((a, b) => (b.createdTime || b.modifiedTime || '').localeCompare(a.createdTime || a.modifiedTime || ''));
}

export async function deleteDriveFile(accessToken: string, fileId: string) {
    const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (!res.ok && res.status !== 404) {
        const details = await res.text().catch(() => '');
        throw new Error(`Backup delete failed: ${details || res.status}`);
    }
}

export async function uploadToDrive(accessToken: string, data: any, onProgress?: (pct: number) => void) {
    onProgress?.(10);
    const createdAt = new Date().toISOString();
    const dateStr = createdAt.replace(/[:.]/g, '-');
    const fileName = `${BACKUP_PREFIX}${dateStr}.json`;
    const payload = {
        ...data,
        schemaVersion: 3,
        createdAt,
        metadata: {
            date: createdAt,
            platform: navigator.platform || 'unknown',
            ...(data?.metadata || {}),
        },
    };
    const fileId = await createAppDataFileMetadata(accessToken, fileName, {
        setsunaKind: 'backup',
        schemaVersion: '3',
        platform: String(payload.metadata.platform).slice(0, 120),
    });
    onProgress?.(35);
    try {
        const uploadRes = await driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=media&fields=id,name,createdTime,modifiedTime,size,appProperties`, {
            method: 'PATCH',
            headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
        });
        const uploaded = await parseGoogleJson(uploadRes, 'Backup upload failed');
        onProgress?.(100);
        return uploaded as DriveFileInfo;
    } catch (error) {
        await deleteDriveFile(accessToken, fileId).catch(() => undefined);
        throw error;
    }
}

export async function downloadFromDrive(accessToken: string, fileId: string, onProgress?: (pct: number) => void) {
    onProgress?.(25);
    const res = await driveFetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
        headers: { Authorization: `Bearer ${accessToken}` },
    });
    const result = normalizeDriveBackup(await parseGoogleJson(res, 'Backup download failed'));
    onProgress?.(100);
    return result;
}

export async function getDictDriveInfo(accessToken: string): Promise<DriveFileInfo | null> {
    const files = await listAllAppDataFiles(accessToken);
    const dictionaries = files.filter((file) => file.appProperties?.setsunaKind === 'dictionary' || file.name === 'dictionary.db');
    // Metadata is created before upload. A failed upload can leave a newer empty file.
    dictionaries.sort((a, b) => (b.modifiedTime || b.createdTime || '').localeCompare(a.modifiedTime || a.createdTime || ''));
    return dictionaries.find((file) => Number(file.size) > 0) || dictionaries[0] || null;
}

export async function createDictFileMetadata(accessToken: string) {
    return createAppDataFileMetadata(accessToken, 'dictionary.db', {
        setsunaKind: 'dictionary',
        schemaVersion: '1',
    });
}

export async function startDictionaryResumableUpload(accessToken: string, fileId: string, fileSize: number) {
    const res = await driveFetch(`https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=resumable`, {
        method: 'PATCH',
        headers: {
            Authorization: `Bearer ${accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Type': 'application/octet-stream',
            'X-Upload-Content-Length': String(fileSize),
        },
        body: JSON.stringify({ appProperties: { setsunaKind: 'dictionary', schemaVersion: '1' } }),
    });
    if (!res.ok) await parseGoogleJson(res, 'Dictionary resumable upload start failed');
    const sessionUrl = res.headers.get('location');
    if (!sessionUrl) throw new Error('Google Drive did not return a resumable upload URL.');
    return sessionUrl;
}

export const bytesAvailableInDrive = (quota: DriveQuotaInfo) => {
    if (quota.unlimited || !quota.limit) return null;
    return Math.max(0, Number(quota.limit) - Number(quota.usage || 0));
};

export const hasDriveSpace = (quota: DriveQuotaInfo, incomingBytes: number, replacedBytes = 0) => {
    const available = bytesAvailableInDrive(quota);
    if (available == null) return true;
    const growth = Math.max(0, incomingBytes - replacedBytes);
    const safetyMargin = Math.max(32 * 1024 * 1024, Math.ceil(incomingBytes * 0.02));
    return available >= growth + safetyMargin;
};
