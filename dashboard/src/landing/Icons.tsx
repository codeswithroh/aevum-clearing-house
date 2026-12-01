import type { AgentId } from "./live";

/** Small line icons, one per agent role. 24×24, drawn with currentColor. */
export function AgentIcon({ id, size = 22 }: { id: AgentId | "claude"; size?: number }) {
  const p = { fill: "none", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      {id === "atlas" && (
        <g {...p}>
          <circle cx="10.5" cy="10.5" r="5.5" />
          <path d="m15 15 4.5 4.5" />
          <path d="M8 10.5h5M10.5 8v5" opacity=".55" />
        </g>
      )}
      {id === "quarry" && (
        <g {...p}>
          <ellipse cx="12" cy="6" rx="6.5" ry="2.5" />
          <path d="M5.5 6v6c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5V6" />
          <path d="M5.5 12v6c0 1.4 2.9 2.5 6.5 2.5s6.5-1.1 6.5-2.5v-6" />
        </g>
      )}
      {id === "forge" && (
        <g {...p}>
          <rect x="6.5" y="6.5" width="11" height="11" rx="2" />
          <rect x="9.5" y="9.5" width="5" height="5" rx="1" opacity=".55" />
          <path d="M9 3.5v3M15 3.5v3M9 17.5v3M15 17.5v3M3.5 9h3M3.5 15h3M17.5 9h3M17.5 15h3" />
        </g>
      )}
      {id === "babel" && (
        <g {...p}>
          <path d="M4 6.5A2.5 2.5 0 0 1 6.5 4h6A2.5 2.5 0 0 1 15 6.5v3a2.5 2.5 0 0 1-2.5 2.5H9l-3 2.5V12h0a2 2 0 0 1-2-2z" />
          <path d="M12 15.5a2.5 2.5 0 0 0 2.5 2.5H16l3 2.5V18a2 2 0 0 0 1-1.7v-3.8A2.5 2.5 0 0 0 17.5 10" opacity=".55" />
        </g>
      )}
      {id === "precis" && (
        <g {...p}>
          <path d="M5 6h14M5 10h14M5 14h9M5 18h5" />
        </g>
      )}
      {id === "sentinel" && (
        <g {...p}>
          <path d="M12 3.5 5 6.5v5c0 4.4 3 7.6 7 9 4-1.4 7-4.6 7-9v-5z" />
          <path d="m9 12 2.2 2.2L15.5 10" />
        </g>
      )}
      {id === "claude" && (
        <g {...p}>
          <path d="M12 4v16M4 12h16M6.3 6.3l11.4 11.4M17.7 6.3 6.3 17.7" />
        </g>
      )}
    </svg>
  );
}

export function Logo({ size = 30 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 32 32" aria-hidden className="logo">
      <defs>
        <linearGradient id="lg-ach" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#5B8CFF" />
          <stop offset="1" stopColor="#1F4FE0" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="9" fill="url(#lg-ach)" />
      <circle cx="16" cy="16" r="7.5" fill="none" stroke="#fff" strokeWidth="2.4" strokeDasharray="9 3.2" strokeLinecap="round" />
      <circle cx="16" cy="16" r="2.6" fill="#fff" />
    </svg>
  );
}

export function Arrow({ dir = "ne", size = 14 }: { dir?: "ne" | "e" | "s"; size?: number }) {
  const d = dir === "ne" ? "M5 11 11 5M6 5h5v5" : dir === "e" ? "M3 8h10M9 4l4 4-4 4" : "M8 3v10M4 9l4 4 4-4";
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden>
      <path d={d} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Check({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden>
      <path d="m3.5 8.5 3 3 6-7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Cross({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden>
      <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

const GLYPHS: Record<string, string> = {
  play: "M7 5.5v13l11-6.5z",
  pause: "M8 5v14M16 5v14",
  settle: "M4 12a8 8 0 0 1 14-5.3M20 12a8 8 0 0 1-14 5.3M18 3v4h-4M6 21v-4h4",
  inject: "M12 3 4 7v5c0 4.4 3.4 8 8 9 4.6-1 8-4.6 8-9V7zM12 8v5M12 16.5v.5",
  rogue: "M12 3c1 4 5 5 5 10a5 5 0 0 1-10 0c0-2 1-3.5 2-4.5 0 2 1 3 2 3 0-3-1-5 1-8.5z",
  delegate: "M6 3v12M6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM18 9c0 4-6 3-12 6",
  revoke: "M15 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0zM3 21c0-3.3 2.7-6 6-6h4M16 16l5 5M21 16l-5 5",
  kill: "M12 3v8M6.3 6.3a8 8 0 1 0 11.4 0",
  restore: "M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5",
  token: "M15 7a4 4 0 1 0-3.9 5L4 19v2h3v-2h2v-2h2l1.1-1.1A4 4 0 0 0 15 7z",
  home: "M4 11 12 4l8 7v9h-5v-6H9v6H4z",
  external: "M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5",
};

export function Glyph({ name, size = 18 }: { name: keyof typeof GLYPHS | string; size?: number }) {
  const fill = name === "play";
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden>
      <path
        d={GLYPHS[name] ?? ""}
        fill={fill ? "currentColor" : "none"}
        stroke="currentColor"
        strokeWidth={fill ? 0 : 1.8}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
