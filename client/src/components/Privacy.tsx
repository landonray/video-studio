import { useState } from 'react';
import type { BrandDetailDto, RequestDetail } from '../../../shared/types';
import { api } from '../api';
import { IconLock } from './icons';

// Private videos: only the owners (OWNER_EMAILS) ever receive the `private` field, so its presence
// is what shows the badge and the switch. Teammates never see either. Private brands work the same way
// (the brand page's switch; a brand a teammate made has no switch, since it always stays shared).

export function PrivateBadge({ show }: { show: boolean | undefined }) {
  if (!show) return null;
  return (
    <span className="private-badge" data-testid="private-badge" title="Only you can see this. The team can't until you make it public.">
      <IconLock size={13} />
      Private
    </span>
  );
}

export function PrivacySwitch({ req, onChanged }: { req: RequestDetail; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (req.private === undefined) return null;

  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.setPrivate(req.id, !req.private);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`privacy-bar${req.private ? ' is-private' : ''}`} data-testid="privacy-switch">
      <span className="privacy-text">
        {req.private ? (
          <>
            <IconLock size={16} /> <strong>Private.</strong> Only you can see this request. The team can't see it, and nothing about it goes to Slack.
          </>
        ) : (
          <>Shared with the team.</>
        )}
      </span>
      <button type="button" className="button small-button" onClick={() => void toggle()} disabled={busy}>
        {req.private ? 'Make public' : 'Make private'}
      </button>
      {error && <span className="error">{error}</span>}
    </div>
  );
}

export function BrandPrivacySwitch({ brand, onChanged }: { brand: BrandDetailDto; onChanged: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Making a brand public stays possible even if it somehow can't be made private again.
  if (brand.private === undefined || (!brand.private && !brand.canSetPrivate)) return null;

  const toggle = async () => {
    setBusy(true);
    setError(null);
    try {
      await api.setBrandPrivate(brand.slug, !brand.private);
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className={`privacy-bar${brand.private ? ' is-private' : ''}`} data-testid="brand-privacy-switch">
      <span className="privacy-text">
        {brand.private ? (
          <>
            <IconLock size={16} /> <strong>Private.</strong> Only you can see or use this brand. For the team it doesn't exist, and its brand jobs are hidden and never go to Slack.
          </>
        ) : (
          <>Shared with the team: anyone can pick it.</>
        )}
      </span>
      <button type="button" className="button small-button" onClick={() => void toggle()} disabled={busy}>
        {brand.private ? 'Make public' : 'Make private'}
      </button>
      {error && <span className="error">{error}</span>}
    </div>
  );
}
