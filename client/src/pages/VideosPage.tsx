import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { KIND_LABELS } from '../../../shared/constants';
import type { RequestSummary } from '../../../shared/types';
import { api } from '../api';
import { AlertBanner } from '../components/AlertBanner';
import { IconCheck, IconVideos } from '../components/icons';
import { Avatar, KindCards, KindPlaceholder, shortName } from '../components/kinds';
import { PrivateBadge } from '../components/Privacy';
import { StatusBadge } from '../components/StatusBadge';
import { timeAgo } from '../format';
import { RetryImg } from '../components/RetryImg';

export function VideosPage() {
  const [params, setParams] = useSearchParams();
  // Local state so the controls respond instantly; the URL follows (so filters survive a reload).
  const [scope, setScope] = useState<'mine' | 'everyone'>(params.get('scope') === 'mine' ? 'mine' : 'everyone');
  const [needsAction, setNeedsAction] = useState(params.get('needsAction') === '1');
  const [items, setItems] = useState<RequestSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setError(null);
    api
      .listRequests({ scope, needsAction })
      .then((r) => live && setItems(r.items))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [scope, needsAction]);

  useEffect(() => {
    const next = new URLSearchParams();
    if (scope === 'mine') next.set('scope', 'mine');
    if (needsAction) next.set('needsAction', '1');
    setParams(next, { replace: true });
  }, [scope, needsAction, setParams]);

  // The server already lists requests that need a person first; show them as their own section.
  const pinned = items?.filter((r) => r.needsAction) ?? [];
  const rest = items?.filter((r) => !r.needsAction) ?? [];
  const firstEver = items?.length === 0 && !needsAction && scope === 'everyone';

  return (
    <section className="videos-page">
      <div className="page-head">
        <div>
          <h1>Videos</h1>
          <p className="page-sub">Everything the team has asked for, newest first.</p>
        </div>
        <div className="filters" role="toolbar" aria-label="Filters">
          <div className="segmented" role="group" aria-label="Whose videos">
            <button aria-pressed={scope === 'mine'} onClick={() => setScope('mine')}>
              Mine
            </button>
            <button aria-pressed={scope === 'everyone'} onClick={() => setScope('everyone')}>
              Everyone
            </button>
          </div>
          <label className={`chip${needsAction ? ' on' : ''}`}>
            <input type="checkbox" checked={needsAction} onChange={(e) => setNeedsAction(e.target.checked)} />
            Needs action
          </label>
        </div>
      </div>

      <AlertBanner />

      {error && <p className="error">{error}</p>}
      {!items && !error && <SkeletonGrid />}

      {items && items.length === 0 && firstEver && (
        <div className="empty-panel">
          <span className="empty-hero" aria-hidden="true">
            <IconVideos size={26} />
          </span>
          <h2>Start your first video</h2>
          <p className="muted">Pick a kind below. You'll fill in a short form, and the studio does the rest.</p>
          <KindCards layout="grid" />
        </div>
      )}
      {items && items.length === 0 && !firstEver && (
        <div className="empty-panel compact">
          {needsAction ? (
            <>
              <span className="empty-icon">
                <IconCheck size={22} />
              </span>
              <p>Nothing needs anyone right now.</p>
            </>
          ) : (
            <>
              <p>You haven't asked for a video yet.</p>
              <KindCards layout="grid" />
            </>
          )}
        </div>
      )}

      {pinned.length > 0 && (
        <div className="video-section needs-section">
          {!needsAction && (
            <h2 className="section-title">
              Needs your action <span className="count">{pinned.length}</span>
            </h2>
          )}
          <VideoGrid items={pinned} />
        </div>
      )}
      {rest.length > 0 && (
        <div className="video-section">
          {pinned.length > 0 && <h2 className="section-title">Everything else</h2>}
          <VideoGrid items={rest} />
        </div>
      )}
    </section>
  );
}

function VideoGrid({ items }: { items: RequestSummary[] }) {
  return (
    <ul className="video-grid">
      {items.map((r) => (
        <li key={r.id}>
          <Link to={`/requests/${r.id}`} className={`video-card${r.needsAction ? ' needs-action' : ''}`} data-testid="video-row">
            <div className="video-thumb">
              {r.thumbnailUrl ? <RetryImg src={r.thumbnailUrl} alt="" loading="lazy" /> : <KindPlaceholder kind={r.kind} />}
              <span className="kind-chip" data-kind={r.kind}>
                {KIND_LABELS[r.kind]}
              </span>
            </div>
            <div className="video-body">
              <div className="video-title">{r.title}</div>
              <div className="video-meta">
                <Avatar person={r.requester} size={22} />
                <span className="video-meta-text">
                  <span title={r.requester.email}>{shortName(r.requester)}</span> · {timeAgo(r.updatedAt)}
                </span>
              </div>
              <div className="video-badges">
                <StatusBadge status={r.status} queuePosition={r.queuePosition} />
                {r.revision && (
                  <span className="edit-badge" data-testid="edit-badge" title={`Version ${r.revision.fromVersion} stays approved while the changes are made.`}>
                    Editing v{r.revision.fromVersion}
                  </span>
                )}
                <PrivateBadge show={r.private} />
              </div>
            </div>
          </Link>
        </li>
      ))}
    </ul>
  );
}

function SkeletonGrid() {
  return (
    <ul className="video-grid" aria-label="Loading">
      {[0, 1, 2].map((i) => (
        <li key={i}>
          <div className="video-card skeleton">
            <div className="video-thumb" />
            <div className="video-body">
              <span className="sk-line" />
              <span className="sk-line short" />
            </div>
          </div>
        </li>
      ))}
    </ul>
  );
}
