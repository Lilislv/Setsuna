import releaseInfo from "../release-info.json";
import { isMobilePlatform } from "./platform";
import { installedUnstableInfo } from "./updateChannel";
import { unstableVersionLabel } from "./unstableVersion";

/**
 * Human-readable version: the desktop and Android builds have separate lines.
 * Unstable builds show "Unstable #N · на базе 0.6.0" (raw semver: appVersionDetail()).
 */
export const appVersionLabel = (isEn = false) => {
    const info = releaseInfo as { displayVersion: string; desktopLabel?: string; mobileLabel?: string };
    if (isMobilePlatform()) return info.mobileLabel || info.displayVersion;
    // Builds made by scripts/publish-unstable.mjs carry their own version.
    const unstable = installedUnstableInfo();
    if (unstable) return unstableVersionLabel(unstable, isEn);
    return info.desktopLabel || info.displayVersion;
};

/** Raw internal version for a tooltip/secondary line on unstable builds (e.g. 0.6.1-unstable.7), else null. */
export const appVersionDetail = (): string | null => installedUnstableInfo()?.raw ?? null;
