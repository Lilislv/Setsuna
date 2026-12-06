import type { SVGProps } from 'react';

/**
 * Hand-crafted, optically centered 10-stroke vector SVG for the kanji 針 (Hari).
 * Using a dedicated SVG glyph guarantees crisp stroke alignment and zero vertical
 * metric drift across Windows, macOS, and Linux Japanese system fonts.
 */
export function HariIcon({
    size = 18,
    className,
    ...rest
}: SVGProps<SVGSVGElement> & { size?: number }) {
    return (
        <svg
            width={size}
            height={size}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            className={className}
            {...rest}
        >
            {/* 金 (metal radical) */}
            <path d="M8.2 3.3 L3.2 9.8" />
            <path d="M8.2 3.3 L12.5 7.4" />
            <path d="M5.4 9.5 H11.4" />
            <path d="M4.2 13.2 H12.2" />
            <path d="M8.2 9.5 V19.1" />
            <path d="M5.0 15.5 L6.0 17.8" />
            <path d="M11.3 15.3 L10.3 17.7" />
            <path d="M3.6 20.3 L12.5 18.2" />
            {/* 十 (needle shaft) */}
            <path d="M13.8 11.2 H21.3" />
            <path d="M17.6 3.4 V20.9" />
        </svg>
    );
}
