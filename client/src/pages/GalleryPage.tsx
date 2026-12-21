import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { KIND_LABELS } from '../../../shared/constants';
import type { GalleryItemDto } from '../../../shared/types';
import { api } from '../api';
import { formatLength, timeAgo } from '../format';
import { IconDownload, IconGallery, IconSearch } from '../components/icons';
import { Avatar } from '../components/kinds';
import { PrivateBadge } from '../components/Privacy';

// Every approved video, with a player and download (spec §3.6). Search by title or requester.

export function GalleryPage() {
  const [q, setQ] = useState('');
  const [items, setItems] = useState<GalleryItemDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const t = setTimeout(() => {
      api
        .gallery(q)
        .then((r) => {
          if (!live) return;
          setItems(r.items);
          setError(null);
        })
        .catch((e: Error) => live && setError(e.message));
    }, 250); // wait for typing to pause
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [q]);

  return (
    <section className="gallery-page">
      <div className="page-head">
        <div>
          <h1>Gallery</h1>
          <p className="page-sub">Every approved video, ready to watch and download.</p>
        </div>
        <div className="search-box">
          <IconSearch size={18} />
          <input
            type="search"
            className="search"
            name="q"
            aria-label="Search by title or requester"
            placeholder="Search by title or requester"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
        </div>
      </div>
      {error && <p className="error">{error}</p>}
      {!items && !error && <p className="muted">Loading…</p>}
      {items && items.length === 0 && (
        <div className="empty-panel compact">
          <span className="empty-icon">
            <IconGallery size={22} />
          </span>
          <p>{q.trim() ? `Nothing approved matches “${q.trim()}”.` : 'No approved videos yet.'}</p>
        </div>
      )}
      {items && items.length > 0 && (
        <ul className="gallery-grid">
          {items.map((it) => (
            <li key={it.deliverableId} className="gallery-item" data-testid="gallery-item">
              <div className={`gallery-media${it.kind === 'shorts' ? ' vertical' : ''}`}>
                <video controls preload="none" src={it.url} poster={it.thumbnailUrl ?? undefined} />
              </div>
              <div className="gallery-body">
                <div className="gallery-title">
                  <Link to={`/requests/${it.requestId}`}>{it.title}</Link>
                  {it.kind === 'shorts' && <span className="muted"> · {it.label}</span>} <PrivateBadge show={it.private} />
                </div>
                <div className="gallery-meta">
                  <Avatar person={it.requester} size={20} />
                  <span>
                    {KIND_LABELS[it.kind]} · {it.requester.name ?? it.requester.email}
                    {it.durationSeconds ? ` · ${formatLength(it.durationSeconds)}` : ''}
                    {it.approvedAt ? ` · approved ${timeAgo(it.approvedAt)}` : ''}
                  </span>
                </div>
                <a className="button small-button" href={it.downloadUrl}>
                  <IconDownload size={16} />
                  Download
                </a>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
