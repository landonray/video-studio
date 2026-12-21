import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import type { BrandDetailDto, BrandVersionDto } from '../../../shared/types';
import { validateEditBrandInput } from '../../../shared/validation';
import { api, ApiError } from '../api';
import { Field } from '../components/Field';
import { BrandPrivacySwitch, PrivateBadge } from '../components/Privacy';
import { RetryImg } from '../components/RetryImg';
import { StatusBadge } from '../components/StatusBadge';
import { Uploader, type UploadItem } from '../components/Uploader';
import { formatDateTime } from '../format';
import { OfficialBadge } from './BrandsPage';

// One saved brand: its current look (sample frames, captions style, files), every earlier version,
// the job making a new version if one is running, and — for people allowed — edit, official, retire.

export function BrandPage() {
  const { slug = '' } = useParams();
  const [b, setB] = useState<BrandDetailDto | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  const load = useCallback(
    () =>
      api
        .brand(slug)
        .then((d) => {
          setB(d);
          setError(null);
        })
        .catch((e) => setError(e instanceof ApiError && e.status === 404 ? "This brand doesn't exist." : e.message)),
    [slug],
  );
  useEffect(() => {
    void load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setActionError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setActionError(e instanceof Error ? e.message : 'Something went wrong.');
    }
  }

  if (error && !b) return <p className="error">{error}</p>;
  if (!b) return <p className="muted">Loading…</p>;
  const [current, ...older] = b.versions;

  return (
    <section className="brand-page">
      <Link to="/brands" className="back-link">
        ← Brands
      </Link>
      <div className="request-head">
        <div className="request-title">
          <h1>
            {b.name} {b.official && <OfficialBadge />} <PrivateBadge show={b.private} /> {b.retired && <span className="retired-badge">Retired</span>}
          </h1>
          <p className="request-meta">
            {current ? `Version ${current.version}` : 'No version yet'}
            {b.createdBy ? ` · made by ${b.createdBy.name ?? b.createdBy.email}` : ''} · id <code>{b.slug}</code>
          </p>
        </div>
        <div className="brand-actions">
          {b.canEdit && !b.retired && current && !b.job && (
            <button type="button" className="button primary" onClick={() => setEditing(true)}>
              Edit brand
            </button>
          )}
          {b.canSetOfficial && (
            <button type="button" className="button" onClick={() => run(() => api.setBrandOfficial(b.slug, !b.official))}>
              {b.official ? 'Remove official badge' : 'Make official'}
            </button>
          )}
          {b.canEdit && (
            <button type="button" className="button" onClick={() => run(() => api.setBrandRetired(b.slug, !b.retired))}>
              {b.retired ? 'Bring back' : 'Retire'}
            </button>
          )}
        </div>
      </div>
      {actionError && (
        <div className="card error-card" role="alert">
          {actionError}
        </div>
      )}
      <BrandPrivacySwitch brand={b} onChanged={() => void load()} />
      {!b.canEdit && (
        <p className="muted small">{b.official ? 'This is an official brand: only an owner can change it.' : 'Only the person who made this brand (or an owner) can change it.'}</p>
      )}

      {b.job && (
        <div className="card brand-job-card" data-testid="brand-job">
          <div>
            <strong>{current ? 'A new version is being made' : 'This brand is being made'}</strong>
            <div className="muted">{b.job.activity ?? 'Waiting to start.'}</div>
          </div>
          <StatusBadge status={b.job.status} queuePosition={null} />
          <Link to={`/requests/${b.job.requestId}`} className="button">
            {b.job.waitingFor ? 'Review the samples' : 'Open the job'}
          </Link>
        </div>
      )}

      {editing && current && <EditBrand slug={b.slug} onClose={() => setEditing(false)} />}

      {current ? <VersionCard v={current} current /> : !b.job && <p className="muted">This brand was never finished. Its creator can retire it.</p>}
      {older.length > 0 && (
        <div className="card">
          <h2>Earlier versions</h2>
          {older.map((v) => (
            <details key={v.version} className="older-version">
              <summary>
                Version {v.version} · {formatDateTime(v.createdAt)}
                {v.createdBy ? ` · approved by ${v.createdBy.name ?? v.createdBy.email}` : ''}
              </summary>
              <VersionCard v={v} />
            </details>
          ))}
        </div>
      )}
    </section>
  );
}

function VersionCard({ v, current }: { v: BrandVersionDto; current?: boolean }) {
  return (
    <div className={current ? 'card' : 'version-body'} data-testid={current ? 'current-version' : undefined}>
      {current && <h2>Version {v.version} (current)</h2>}
      {v.samples.length > 0 ? (
        <div className="sample-grid">
          {v.samples.map((s) => (
            <figure key={s.url} className="sample">
              <a href={s.url} target="_blank" rel="noreferrer">
                <RetryImg src={s.url} alt={`${s.label}, version ${v.version}`} loading="lazy" />
              </a>
              <figcaption>{s.label}</figcaption>
            </figure>
          ))}
        </div>
      ) : (
        <p className="muted">No sample frames for this version (it was imported from the original brand files).</p>
      )}
      <dl className="brief">
        <dt>Captions style</dt>
        <dd>
          {v.captions ? (
            <span className="caption-style">
              <span className="swatch" style={{ background: v.captions.highlight }} /> {v.captions.highlight} highlight · {v.captions.font}
            </span>
          ) : (
            'None (not available for shorts)'
          )}
        </dd>
        {v.files.length > 0 && (
          <>
            <dt>Files</dt>
            <dd>{v.files.join(', ')}</dd>
          </>
        )}
        {v.sourceNotes && (
          <>
            <dt>Where the look came from</dt>
            <dd className="pre">{v.sourceNotes}</dd>
          </>
        )}
        {v.requestId && (
          <>
            <dt>Made by</dt>
            <dd>
              <Link to={`/requests/${v.requestId}`}>The brand job</Link>
            </dd>
          </>
        )}
      </dl>
      <details className="long-text">
        <summary>Frame spec (frame.md)</summary>
        <pre className="frame-md">{v.frameMd}</pre>
      </details>
    </div>
  );
}

function EditBrand({ slug, onClose }: { slug: string; onClose: () => void }) {
  const navigate = useNavigate();
  const [changes, setChanges] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [attempted, setAttempted] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const onUploads = useCallback((items: UploadItem[]) => setUploads(items), []);
  const busy = uploads.some((u) => u.state === 'uploading');
  const input = { changes, websiteUrl, uploadIds: uploads.map((u) => u.uploadId!).filter(Boolean) };
  const errors = attempted ? validateEditBrandInput(input) : {};

  async function submit(e: FormEvent) {
    e.preventDefault();
    setAttempted(true);
    setSubmitError(null);
    if (busy) return setSubmitError('Wait for the uploads to finish.');
    if (Object.keys(validateEditBrandInput(input)).length) return;
    setSubmitting(true);
    try {
      const { requestId } = await api.editBrand(slug, input);
      navigate(`/requests/${requestId}`);
    } catch (err) {
      setSubmitError(err instanceof Error ? err.message : 'Something went wrong.');
      setSubmitting(false);
    }
  }

  return (
    <form className="card form edit-brand" onSubmit={submit} noValidate data-testid="edit-brand">
      <h2>Edit the brand</h2>
      <p className="muted">The studio starts from the current version, makes your changes and shows new sample frames. Nothing changes until you approve them.</p>
      <Field label="What should change?" error={errors.changes}>
        <textarea value={changes} onChange={(e) => setChanges(e.target.value)} name="changes" rows={4} placeholder="e.g. Use the cream canvas and the green from our website; bigger logo on the cover." />
      </Field>
      <Field label="Website to capture" error={errors.websiteUrl} hint="Optional.">
        <input value={websiteUrl} onChange={(e) => setWebsiteUrl(e.target.value)} name="websiteUrl" placeholder="https://" />
      </Field>
      <Uploader
        purpose="brand_asset"
        label="New logos, fonts or reference images"
        hint="Optional."
        accept=".png,.jpg,.jpeg,.gif,.webp,.svg,.woff,.woff2,.ttf,.otf"
        onChange={onUploads}
        error={errors.uploads}
      />
      {submitError && <p className="error">{submitError}</p>}
      <div className="row-actions">
        <button type="submit" className="button primary" disabled={submitting || busy}>
          {submitting ? 'Sending…' : 'Make new samples'}
        </button>
        <button type="button" className="link" onClick={onClose}>
          Never mind
        </button>
      </div>
    </form>
  );
}
