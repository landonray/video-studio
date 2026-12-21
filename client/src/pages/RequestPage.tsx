import { useCallback, useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ASPECTS, CUSTOM_BRAND, CUSTOM_BRAND_LABEL, FRAMINGS, SCRIPT_MODES, SLIDE_LOOKS } from '../../../shared/constants';
import { formatLength, isVerbatimMode } from '../../../shared/narration';
import type { RequestDetail } from '../../../shared/types';
import { api, ApiError } from '../api';
import { Comments } from '../components/Comments';
import { IconAlert, IconBell, IconCheck, IconClock } from '../components/icons';
import { PrivacySwitch, PrivateBadge } from '../components/Privacy';
import { hasJobPanel, JobControls, JobPanels, useJobActions } from '../components/JobPanels';
import { Avatar, KindPlaceholder } from '../components/kinds';
import { StatusBadge } from '../components/StatusBadge';
import { formatBytes, formatDateTime } from '../format';
import { RetryImg } from '../components/RetryImg';

const labelOf = <T extends { value: string; label: string }>(list: readonly T[], v: string | null) =>
  list.find((x) => x.value === v)?.label ?? v;

/** "Example (version 2)": the saved brand and the exact version this video uses. */
function brandText(req: RequestDetail): string {
  if (req.brand === CUSTOM_BRAND) return CUSTOM_BRAND_LABEL;
  const name = req.brandName ?? req.brand;
  return req.brandVersion ? `${name} (version ${req.brandVersion})` : name;
}

const KIND_LINE: Record<RequestDetail['kind'], string> = {
  explainer: 'Explainer',
  shorts: 'Webinar → shorts',
  narrated_slides: 'Narrated slides',
  brand: 'Brand job',
};

export function RequestPage() {
  const { id = '' } = useParams();
  const [req, setReq] = useState<RequestDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    () =>
      api
        .getRequest(id)
        .then((r) => {
          setReq(r);
          setError(null);
        })
        .catch((e) => setError(e instanceof ApiError && e.status === 404 ? "This request doesn't exist." : e.message)),
    [id],
  );

  useEffect(() => {
    void load();
    const t = setInterval(load, 5_000); // keep the status line and panels fresh
    return () => clearInterval(t);
  }, [load]);

  const actions = useJobActions(id, load);

  if (error && !req) return <p className="error">{error}</p>;
  if (!req) return <p className="muted">Loading…</p>;

  const images = req.assets.filter((a) => a.mimeType.startsWith('image/') && a.purpose !== 'slide_image');
  const deckFile = req.assets.find((a) => a.purpose === 'slides_deck');
  const videos = req.assets.filter((a) => a.mimeType.startsWith('video/'));
  const tone = statusTone(req.status);
  const showStage = !hasJobPanel(req) && videos.length === 0 && !['cancelled', 'needs_attention', 'approved'].includes(req.status);

  return (
    <section className="request-page">
      {req.kind === 'brand' ? (
        <Link to={`/brands/${encodeURIComponent(req.brand)}`} className="back-link">
          ← {req.brandName ?? 'Brands'}
        </Link>
      ) : (
        <Link to="/" className="back-link">
          ← Videos
        </Link>
      )}
      <div className="request-head">
        <div className="request-title">
          <h1>
            {req.title} <PrivateBadge show={req.private} />
          </h1>
          <p className="request-meta">
            <Avatar person={req.requester} size={22} />
            <span>
              {KIND_LINE[req.kind]} · asked by {req.requester.name ?? req.requester.email}
              {req.createdVia ? ` via ${req.createdVia}` : ''} ·{' '}
              {formatDateTime(req.createdAt)}
            </span>
          </p>
        </div>
        <StatusBadge status={req.status} queuePosition={req.queuePosition} />
      </div>
      <PrivacySwitch req={req} onChanged={() => void load()} />

      <div className={`status-bar tone-${tone}`}>
        <span className="status-icon" aria-hidden="true">
          {tone === 'done' ? <IconCheck size={18} /> : tone === 'problem' ? <IconAlert size={18} /> : tone === 'you' ? <IconBell size={18} /> : <IconClock size={18} />}
        </span>
        <div className="status-line" data-testid="status-line">
          {req.status === 'needs_attention' && req.error ? (
            <span className="error">{req.error}</span>
          ) : (
            (req.status === 'queued' || req.status === 'approved' || req.status === 'cancelled' ? null : req.activity) ??
            statusSentence(req)
          )}
        </div>
        <JobControls req={req} act={actions.act} busy={actions.busy} />
      </div>

      <div className="request-layout">
        <div className="request-main">
          <JobPanels req={req} actions={actions} />

          {showStage && (
            <div className="stage" data-kind={req.kind}>
              <KindPlaceholder kind={req.kind} />
              <p>{req.kind === 'brand' ? 'The sample frames will appear here.' : 'The finished video will appear here.'}</p>
            </div>
          )}

          {videos.length > 0 && (
            <div className="card">
              <h2>Source video</h2>
              {videos.map((v) => (
                <figure key={v.id} className="source-video">
                  <video controls preload="metadata" src={v.url} data-testid="source-video" />
                  <figcaption>
                    {v.originalName} · {formatBytes(v.sizeBytes)} · <a href={`${v.url}?download=1`}>Download</a>
                  </figcaption>
                </figure>
              ))}
            </div>
          )}

          {req.talkTrack && (
            <div className="card">
              <h2>Talk track</h2>
              <ol className="slide-list readonly" data-testid="talk-track-view">
                {req.talkTrack.map((t) => (
                  <li key={t.slide}>
                    {t.imageUrl ? <RetryImg src={t.imageUrl} alt={`Slide ${t.slide}`} loading="lazy" /> : <span />}
                    <div>
                      <div className="label">Slide {t.slide}</div>
                      <p className={t.text ? 'pre' : 'muted'}>{t.text || 'Music only'}</p>
                    </div>
                  </li>
                ))}
              </ol>
            </div>
          )}

          {images.length > 0 && (
            <div className="card">
              <h2>{req.kind === 'brand' ? 'Uploaded logos and images' : 'Assets'}</h2>
              <div className="asset-grid">
                {images.map((a) => (
                  <a key={a.id} href={a.url} target="_blank" rel="noreferrer" className="asset" data-testid="asset-thumb">
                    <RetryImg src={a.url} alt={a.originalName} loading="lazy" />
                    <span>{a.originalName}</span>
                  </a>
                ))}
              </div>
            </div>
          )}
        </div>

        <aside className="request-side">
          <div className="card">
            <h2>Brief</h2>
            <dl className="brief">
              {req.kind === 'brand' ? (
                <>
                  <Item k="Brand" v={req.brandName ?? req.brand} />
                  <Item k="Starting from" v={req.brandVersion ? `Version ${req.brandVersion}` : req.sourceRequestId ? 'A finished video' : 'Scratch'} />
                  <Item k="Changes" v={req.message} pre />
                  <Item k="Website" v={req.captureUrl} link />
                  <LongItem k="Art direction" v={req.artDirection} testId="art-direction" />
                  {req.sourceRequestId && (
                    <>
                      <dt>Finished video</dt>
                      <dd>
                        <Link to={`/requests/${req.sourceRequestId}`}>Open it</Link>
                      </dd>
                    </>
                  )}
                  {req.assets.filter((a) => !a.mimeType.startsWith('image/')).map((a) => (
                    <Item key={a.id} k="Font" v={a.originalName} />
                  ))}
                </>
              ) : req.kind === 'explainer' ? (
                <>
                  <Item k="Key message" v={req.message} pre />
                  <Item k="Audience" v={req.audience} />
                  <Item
                    k="Length"
                    v={req.lengthSeconds ? (isVerbatimMode(req.scriptMode) && req.script ? `About ${formatLength(req.lengthSeconds)} (from the script)` : formatLength(req.lengthSeconds)) : null}
                  />
                  <Item k="Format" v={labelOf(ASPECTS, req.aspect)} />
                  <Item k="Brand" v={brandText(req)} />
                  <Item k="Voice" v={req.voiceName ? `${req.voiceName} (${req.voiceId})` : req.voiceId} />
                  <Item k="URL to capture" v={req.captureUrl} link />
                  <LongItem k="Script" v={req.script} />
                  {req.script && <Item k="Script use" v={labelOf(SCRIPT_MODES, req.scriptMode)} />}
                  <LongItem k="Art direction" v={req.artDirection} testId="art-direction" />
                  <Item k="Storyboard stop" v={req.skipStoryboard ? 'Skipped — straight to final review' : 'Yes, approve the plan first'} />
                </>
              ) : req.kind === 'narrated_slides' ? (
                <>
                  <Item k="Look" v={labelOf(SLIDE_LOOKS, req.look)} />
                  <Item k="Brand" v={brandText(req)} />
                  <Item k="Voice" v={req.voiceName ? `${req.voiceName} (${req.voiceId})` : req.voiceId} />
                  <Item k="Format" v={labelOf(ASPECTS, req.aspect)} />
                  <Item k="Captions" v={req.captions ? 'On' : 'Off'} />
                  <Item k="Music" v={req.music === false ? 'Off' : 'House music bed'} />
                  <Item k="Slides" v={req.talkTrack ? String(req.talkTrack.length) : null} />
                  {deckFile && (
                    <>
                      <dt>Deck</dt>
                      <dd>
                        <a href={`${deckFile.url}?download=1`}>{deckFile.originalName}</a> · {formatBytes(deckFile.sizeBytes)}
                      </dd>
                    </>
                  )}
                </>
              ) : (
                <>
                  <Item k="Guidance" v={req.guidance} pre />
                  <Item k="What's in the recording" v={labelOf(FRAMINGS, req.framing)} />
                  <Item k="Brand" v={brandText(req)} />
                </>
              )}
            </dl>
          </div>

          <div className="card">
            <h2>Activity</h2>
            <ol className="timeline" data-testid="timeline">
              {req.events.map((e) => (
                <li key={e.id}>
                  <span className="when">{formatDateTime(e.createdAt)}</span>
                  <span>{e.message}</span>
                </li>
              ))}
            </ol>
          </div>

          <Comments req={req} onChanged={() => void load()} />
        </aside>
      </div>
    </section>
  );
}

type Tone = 'waiting' | 'working' | 'you' | 'problem' | 'done';

function statusTone(status: RequestDetail['status']): Tone {
  switch (status) {
    case 'waiting_for_approval':
    case 'ready_for_review':
      return 'you';
    case 'needs_attention':
      return 'problem';
    case 'approved':
      return 'done';
    case 'planning':
    case 'building':
    case 'rendering':
      return 'working';
    default:
      return 'waiting';
  }
}

function statusSentence(r: RequestDetail): string {
  switch (r.status) {
    case 'queued': {
      const what = r.revision ? `The changes to version ${r.revision.fromVersion} are waiting to start` : 'Waiting to start';
      return r.queuePosition ? `${what}. It's ${r.queuePosition === 1 ? 'next' : `number ${r.queuePosition}`} in line.` : `${what}.`;
    }
    case 'cancelled':
      return 'This request was cancelled.';
    case 'approved':
      return 'Approved and done.';
    case 'needs_attention':
      return 'Something went wrong. The team has been told.';
    default:
      return 'Working on it.';
  }
}

/** Text that can run to pages (a production script, art direction): long ones start folded. */
function LongItem({ k, v, testId }: { k: string; v: string | null; testId?: string }) {
  if (!v) return null;
  const words = v.trim().split(/\s+/).length;
  return (
    <>
      <dt>{k}</dt>
      {v.length > 600 ? (
        <dd>
          <details className="long-text">
            <summary>{`${v.trim().split('\n')[0].slice(0, 80)}… (${words.toLocaleString('en-US')} words, show all)`}</summary>
            <div className="pre" data-testid={testId}>
              {v}
            </div>
          </details>
        </dd>
      ) : (
        <dd className="pre" data-testid={testId}>
          {v}
        </dd>
      )}
    </>
  );
}

function Item({ k, v, pre, link }: { k: string; v: string | null; pre?: boolean; link?: boolean }) {
  if (!v) return null;
  return (
    <>
      <dt>{k}</dt>
      <dd className={pre ? 'pre' : undefined}>
        {link ? (
          <a href={v} target="_blank" rel="noreferrer">
            {v}
          </a>
        ) : (
          v
        )}
      </dd>
    </>
  );
}
