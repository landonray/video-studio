import type { ComponentType } from 'react';
import { Link } from 'react-router-dom';
import type { RequestKind } from '../../../shared/constants';
import { IconBrand, IconChevronRight, IconExplainer, IconShorts, IconSlides } from './icons';

// The three kinds of video, as cards: in the "New video" chooser and on the empty Videos page.

export const KINDS: {
  kind: RequestKind;
  to: string;
  name: string;
  /** Accessible name of the card link ("New explainer"), matching the page it opens. */
  action: string;
  description: string;
  Icon: ComponentType<{ size?: number }>;
}[] = [
  {
    kind: 'explainer',
    to: '/new/explainer',
    name: 'Explainer',
    action: 'New explainer',
    description: 'A narrated, captioned product video.',
    Icon: IconExplainer,
  },
  {
    kind: 'shorts',
    to: '/new/shorts',
    name: 'Shorts from a webinar',
    action: 'New shorts',
    description: 'Captioned vertical clips cut from one recording.',
    Icon: IconShorts,
  },
  {
    kind: 'narrated_slides',
    to: '/new/narrated-slides',
    name: 'Narrated slides',
    action: 'New narrated slides',
    description: 'Your deck plus a talk track, voiced slide by slide.',
    Icon: IconSlides,
  },
];

/** A brand job: not one of the video kinds (never in the chooser), but shown with the same frame. */
const BRAND_KIND: (typeof KINDS)[number] = {
  kind: 'brand',
  to: '/brands/new',
  name: 'Brand',
  action: 'New brand',
  description: 'A saved look for every new video.',
  Icon: IconBrand,
};

export const kindInfo = (k: RequestKind) => (k === 'brand' ? BRAND_KIND : (KINDS.find((x) => x.kind === k) ?? KINDS[0]));

export function KindCards({ onPick, layout = 'list' }: { onPick?: () => void; layout?: 'list' | 'grid' }) {
  return (
    <ul className={`kind-cards kind-cards-${layout}`}>
      {KINDS.map((k) => (
        <li key={k.kind}>
          <Link to={k.to} className="kind-card" data-kind={k.kind} aria-label={k.action} aria-describedby={`kind-desc-${layout}-${k.kind}`} onClick={onPick}>
            <span className="kind-icon">
              <k.Icon size={22} />
            </span>
            <span className="kind-text">
              <span className="kind-name">{k.name}</span>
              <span className="kind-desc" id={`kind-desc-${layout}-${k.kind}`}>
                {k.description}
              </span>
            </span>
            <IconChevronRight className="kind-go" size={18} />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** A tinted 16:9 stand-in for a video that has no thumbnail yet. */
export function KindPlaceholder({ kind }: { kind: RequestKind }) {
  const { Icon } = kindInfo(kind);
  return (
    <span className="kind-placeholder" data-kind={kind}>
      <span className="kind-placeholder-icon">
        <Icon size={26} />
      </span>
    </span>
  );
}

/** "Sam Rivera" → "SR"; "e2e-member@example.com" → "EM". */
export function initials(person: { name: string | null; email: string }): string {
  const source = person.name?.trim() || person.email.split('@')[0];
  const parts = source.split(/[\s._-]+/).filter(Boolean);
  const letters = parts.length > 1 ? parts[0][0] + parts[parts.length - 1][0] : source.slice(0, 2);
  return letters.toUpperCase();
}

/** The short name shown next to an avatar: the person's name, or the part of the email before the @. */
export const shortName = (person: { name: string | null; email: string }) => person.name?.trim() || person.email.split('@')[0];

const AVATAR_HUES = [221, 262, 173, 32, 340, 199];

export function Avatar({ person, size = 24 }: { person: { name: string | null; email: string }; size?: number }) {
  let h = 0;
  for (const c of person.email) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const hue = AVATAR_HUES[h % AVATAR_HUES.length];
  return (
    <span
      className="avatar"
      aria-hidden="true"
      style={{ width: size, height: size, fontSize: size * 0.42, background: `hsl(${hue} 70% 94%)`, color: `hsl(${hue} 55% 34%)` }}
    >
      {initials(person)}
    </span>
  );
}
