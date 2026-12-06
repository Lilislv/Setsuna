import { isMobilePlatform } from '../utils/platform';
import {
    installedUnstableInfo,
    normalizeUpdateChannel,
    unstableChangeEntries,
    type UpdateChannel,
} from '../utils/updateChannel';
import { formatUnstableEntry, unstableVersionLabel } from '../utils/unstableVersion';

/**
 * Update channel picker + the accumulated "unstable vs stable" list.
 * Desktop only: Android has no in-app updater.
 */
export function UpdateChannelSettings({
    channel,
    isEn,
    onChange,
    variant = 'desktop',
}: {
    channel: unknown;
    isEn: boolean;
    onChange: (channel: UpdateChannel) => void;
    variant?: 'desktop' | 'mobile';
}) {
    if (isMobilePlatform()) return null;
    const current = normalizeUpdateChannel(channel);
    const installed = installedUnstableInfo();
    const entries = installed ? unstableChangeEntries() : [];
    const mobile = variant === 'mobile';

    const select = (
        <select
            className={mobile ? undefined : 'modern-select'}
            value={current}
            onChange={(e) => onChange(normalizeUpdateChannel(e.target.value))}
        >
            <option value="stable">{isEn ? 'Stable (GitHub releases)' : 'Стабильный (релизы GitHub)'}</option>
            <option value="unstable">{isEn ? 'Unstable (micro-updates)' : 'Нестабильный (микро-обновления)'}</option>
        </select>
    );

    // An installed 0.6.1-unstable.N is semver-newer than stable 0.6.0, so switching back never
    // downgrades: the build stays until the next stable (0.6.1 / 0.7.0), which then installs normally.
    const switchBackNote = isEn
        ? 'Switching back to Stable does not downgrade: you stay on the current unstable build until the next stable release, which then installs automatically.'
        : 'Возврат на стабильный канал не откатывает версию: останется текущая нестабильная сборка, а следующий стабильный релиз установится автоматически.';
    const hint = current === 'unstable'
        ? `${isEn
            ? 'Every fresh test build arrives as a small update. It may contain bugs. When a stable release is newer, you get it too.'
            : 'Каждая свежая тестовая сборка приходит маленьким обновлением. Возможны баги. Если выйдет более новый стабильный релиз, он тоже придёт.'} ${switchBackNote}`
        : installed
            ? `${isEn ? 'Only public releases.' : 'Только публичные релизы.'} ${switchBackNote}`
            : (isEn
                ? 'Only public releases.'
                : 'Только публичные релизы.');

    const list = installed ? (
        <div style={{ marginTop: 12 }}>
            <div style={{ color: 'var(--text-main)', fontSize: 13, fontWeight: 700, marginBottom: 2 }} title={installed.raw}>
                {unstableVersionLabel(installed, isEn)}
            </div>
            <div style={{ color: 'var(--text-muted)', fontSize: 12, marginBottom: 6 }}>
                {isEn
                    ? `What differs from stable ${installed.base}:`
                    : `Чем отличается от стабильной ${installed.base}:`}
            </div>
            {entries.length === 0 ? (
                <div style={{ color: 'var(--text-muted)', fontSize: 12 }}>{isEn ? 'No entries yet.' : 'Пока пусто.'}</div>
            ) : (
                <ul style={{ margin: 0, paddingLeft: 18, maxHeight: 220, overflowY: 'auto', color: 'var(--text-muted)', fontSize: 12, lineHeight: 1.55 }}>
                    {entries.map((entry, index) => (
                        <li key={`${entry.build}-${index}`}>{formatUnstableEntry(entry)}</li>
                    ))}
                </ul>
            )}
        </div>
    ) : null;

    if (mobile) {
        return (
            <>
                <label className="mobile-setting-row">
                    <span>{isEn ? 'Update channel' : 'Канал обновлений'}</span>
                    {select}
                </label>
                <div className="mobile-settings-note">
                    {hint}
                    {list}
                </div>
            </>
        );
    }

    return (
        <div style={{ marginBottom: 14 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                <span style={{ color: 'var(--text-muted)', fontSize: 13 }}>{isEn ? 'Update channel' : 'Канал обновлений'}</span>
                {select}
            </div>
            <div style={{ color: 'var(--text-muted)', fontSize: 12, lineHeight: 1.5, marginTop: 6 }}>{hint}</div>
            {list}
        </div>
    );
}
