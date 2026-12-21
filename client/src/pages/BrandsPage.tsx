import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { BrandSummaryDto } from '../../../shared/types';
import { api } from '../api';
import { IconBrand, IconPlus } from '../components/icons';
import { RetryImg } from '../components/RetryImg';
import { PrivateBadge } from '../components/Privacy';
import { StatusBadge } from '../components/StatusBadge';

// Saved brands: every brand the team can pick on the forms, with its latest
// sample frames. Anyone can make a new one; official brands are the owners' to change.

export function BrandsPage() {
  const [items, setItems] = useState<BrandSummaryDto[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const load = () =>
      api
        .brands()
        .then((r) => {
          setItems(r.items);
          setError(null);
        })
        .catch((e: Error) => setError(e.message));
    void load();
    const t = setInterval(load, 10_000); // a brand being made updates its status
    return () => clearInterval(t);
  }, []);

  const active = items?.filter((b) => !b.retired) ?? [];
  const retired = items?.filter((b) => b.retired) ?? [];
  return (
    <section className="brands-page">
      <div className="page-head">
        <div>
          <h1>Brands</h1>
          <p className="page-sub">The looks videos are made in. Pick one on any form; every video keeps the version it started with.</p>
        </div>
        <Link to="/brands/new" className="button primary">
          <IconPlus size={18} />
          New brand
        </Link>
      </div>
      {error && <p className="error">{error}</p>}
      {!items && !error && <p className="muted">Loading…</p>}
      {items && (
        <ul className="brand-grid">
          {active.map((b) => (
            <BrandCard key={b.slug} b={b} />
          ))}
        </ul>
      )}
      {retired.length > 0 && (
        <details className="retired-brands">
          <summary>Retired brands ({retired.length})</summary>
          <ul className="brand-grid">
            {retired.map((b) => (
              <BrandCard key={b.slug} b={b} />
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}

function BrandCard({ b }: { b: BrandSummaryDto }) {
  return (
    <li className="brand-card" data-testid="brand-card">
      <Link to={`/brands/${encodeURIComponent(b.slug)}`} className="brand-cover">
        {b.coverUrl ? (
          <RetryImg src={b.coverUrl} alt={`${b.name} sample`} loading="lazy" />
        ) : (
          <span className="brand-cover-empty">
            <IconBrand size={28} />
            <span>{b.currentVersion ? 'No sample frames yet' : b.job ? 'Being made' : 'Not finished'}</span>
          </span>
        )}
      </Link>
      <div className="brand-body">
        <div className="brand-title">
          <Link to={`/brands/${encodeURIComponent(b.slug)}`}>{b.name}</Link> {b.official && <OfficialBadge />} <PrivateBadge show={b.private} />
        </div>
        <div className="muted small">
          {b.currentVersion ? `Version ${b.currentVersion}` : 'No version yet'}
          {b.kinds.length > 0 && ` · ${b.kinds.includes('shorts') ? 'All videos' : 'Explainers and slides (no shorts captions)'}`}
        </div>
        {b.job && (
          <Link to={`/requests/${b.job.requestId}`} className="brand-job">
            <StatusBadge status={b.job.status} queuePosition={null} />
          </Link>
        )}
      </div>
    </li>
  );
}

export function OfficialBadge() {
  return (
    <span className="official-badge" title="An official brand: only an owner can change it">
      Official
    </span>
  );
}
