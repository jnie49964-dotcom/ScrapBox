export type DossierIconName =
  | 'account'
  | 'rustplus'
  | 'combat'
  | 'gather'
  | 'build'
  | 'survival'
  | 'hunt'
  | 'explore'
  | 'social'
  | 'servers'
  | 'other';

export type DossierIconTone = 'warm' | 'ok' | 'cool' | 'neutral';

export function DossierIcon({
  name,
  tone = 'warm',
  size = 18,
}: {
  name: DossierIconName;
  tone?: DossierIconTone;
  size?: number;
}) {
  return (
    <span class={`dossier-icon-badge is-${tone}`} aria-hidden="true">
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        stroke-width="1.75"
        stroke-linecap="round"
        stroke-linejoin="round"
      >
        {renderGlyph(name)}
      </svg>
    </span>
  );
}

function renderGlyph(name: DossierIconName) {
  switch (name) {
    case 'account':
      return (
        <>
          <rect x="3.5" y="5" width="17" height="14" rx="3" />
          <circle cx="9" cy="11" r="2.1" />
          <path d="M5.8 16.2c.6-1.8 1.9-2.6 3.2-2.6s2.6.8 3.2 2.6" />
          <path d="M14.5 9.5h3.5M14.5 13h2.5" stroke="var(--accent)" />
        </>
      );
    case 'rustplus':
      return (
        <>
          <path d="M5 17a7 7 0 0 1 14 0" />
          <path d="M8.5 17a3.5 3.5 0 0 1 7 0" opacity="0.7" />
          <circle cx="12" cy="17" r="1.4" fill="var(--accent)" stroke="var(--accent)" />
          <path d="M12 10V4.5M9 5.5l3-2 3 2" stroke="var(--accent)" />
          <path d="M3.5 19.5h17" opacity="0.55" />
        </>
      );
    case 'combat':
      return (
        <>
          <circle cx="12" cy="12" r="7.5" />
          <path d="M12 2.5v3.2M12 18.3v3.2M2.5 12h3.2M18.3 12h3.2" />
          <circle cx="12" cy="12" r="2.2" fill="var(--accent)" stroke="var(--accent)" />
        </>
      );
    case 'gather':
      return (
        <>
          <path d="M5 19 14.5 9.5" />
          <path d="M10.5 5.5c3.2.4 5.9 2.4 7.5 5.5l-1.9 1.6-4.7-4.7-1.5-2.4Z" stroke="var(--accent)" />
          <path d="m14.5 15.5 3-1.5 2.5 2.5-1.5 3-3 1-1.5-2 .5-3Z" fill="var(--accent)" fill-opacity="0.22" stroke="var(--accent)" />
        </>
      );
    case 'build':
      return (
        <>
          <path d="M12 3.2 4.5 7.4v9.2L12 20.8l7.5-4.2V7.4L12 3.2Z" />
          <path d="M12 12 4.5 7.4M12 12l7.5-4.6M12 12v8.8" opacity="0.72" />
          <circle cx="12" cy="12" r="2" fill="var(--accent)" stroke="var(--accent)" />
        </>
      );
    case 'survival':
      return (
        <>
          <path d="M12 20.4s-7.2-4.4-8.8-8.9C2.2 8.7 4 5.4 7.2 5.4c1.9 0 3.6 1 4.8 2.6 1.2-1.6 2.9-2.6 4.8-2.6 3.2 0 5 3.3 4 6.1-1.6 4.5-8.8 8.9-8.8 8.9Z" />
          <path d="M6.5 12h2.4l1.5-2.8 2.2 5.4 1.6-2.6h2.8" stroke="var(--accent)" />
        </>
      );
    case 'hunt':
      return (
        <>
          <circle cx="11" cy="13.5" r="2.2" fill="var(--accent)" fill-opacity="0.24" stroke="var(--accent)" />
          <circle cx="7" cy="9" r="1.2" />
          <circle cx="10.2" cy="7" r="1.2" />
          <circle cx="13.8" cy="7.5" r="1.2" />
          <circle cx="16.3" cy="10.2" r="1.2" />
          <path d="M16 18.5 19.5 15M16 15l3.5 3.5" stroke="var(--accent)" />
        </>
      );
    case 'explore':
      return (
        <>
          <circle cx="12" cy="12" r="7.2" />
          <circle cx="12" cy="12" r="2" stroke="var(--accent)" />
          <path d="M12 2.8v2.2M12 19v2.2M2.8 12H5M19 12h2.2M5.5 5.5 7 7M17 17l1.5 1.5M18.5 5.5 17 7M7 17l-1.5 1.5" />
          <path d="m10.8 10.8 4.4-2-2 4.4-2.4-2.4Z" fill="var(--accent)" stroke="var(--accent)" />
        </>
      );
    case 'social':
      return (
        <>
          <path d="M5 13v-1.5a7 7 0 0 1 14 0V13" />
          <rect x="3.5" y="12.5" width="3.2" height="5.5" rx="1.4" />
          <rect x="17.3" y="12.5" width="3.2" height="5.5" rx="1.4" />
          <path d="M9.5 14v-3.5m2.5 5v-6.5m2.5 4.5v-2.5" stroke="var(--accent)" />
        </>
      );
    case 'servers':
      return (
        <>
          <rect x="4" y="4.5" width="16" height="6" rx="1.6" />
          <rect x="4" y="13.5" width="16" height="6" rx="1.6" />
          <circle cx="7.5" cy="7.5" r="1" fill="var(--accent)" stroke="var(--accent)" />
          <circle cx="7.5" cy="16.5" r="1" fill="var(--accent)" stroke="var(--accent)" />
          <path d="M12.5 7.5h4.5M12.5 16.5h4.5" opacity="0.7" />
        </>
      );
    case 'other':
    default:
      return (
        <>
          <rect x="4" y="6" width="16" height="13" rx="2.5" />
          <path d="M4 10.5h16M12 6v13" opacity="0.65" />
          <circle cx="16.5" cy="15" r="1.4" fill="var(--accent)" stroke="var(--accent)" />
        </>
      );
  }
}
