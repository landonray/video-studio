import { useEffect, useMemo, useState, type ReactNode } from 'react';
import Markdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import type { ActionInput, DeliverableDto, MomentDto, RequestDetail } from '../../../shared/types';
import { api } from '../api';
import { formatBytes, formatClock, formatLength } from '../format';
import { IconDownload } from './icons';
import { RetryImg } from './RetryImg';

// The approval and review panels of the request page. Each button sends one action;
// the server relays it to the job session with a unique approval id.

type Act = (action: ActionInput) => Promise<boolean>;
/** Changes at final review, or to an approved video (makes a new version). */
type ChangeType = 'change_final' | 'change_approved';

export interface JobActions {
  act: Act;
  busy: boolean;
  error: string | null;
}

/** One shared busy/error state for every action button on a request page (panels and job controls). */
export function useJobActions(requestId: string, onChanged: () => void): JobActions {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const act: Act = async (action) => {
    setBusy(true);
    setError(null);
    try {
      await api.act(requestId, action);
      onChanged();
      return true;
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { act, busy, error };
}

/** Whether JobPanels shows anything to look at (a panel waiting on someone, or a finished version). */
export function hasJobPanel(req: RequestDetail): boolean {
  const { review } = req;
  return (
    review.deliverables.length > 0 ||
    (review.waitingFor === 'question' && !!review.question) ||
    (review.waitingFor === 'plan_approval' && !!review.plan) ||
    (review.waitingFor === 'clip_approval' && !!review.moments)
  );
}

export function JobPanels({ req, actions }: { req: RequestDetail; actions: JobActions }) {
  const { act, busy, error } = actions;
  const { review } = req;
  const versions = groupByVersion(review.deliverables);
  const finalReview = review.waitingFor === 'final_review';
  // An approved video can be reopened: the same change form, sent as change_approved.
  const approvedVersion = Math.max(0, ...review.deliverables.filter((d) => d.approved).map((d) => d.version));
  const changeType: ChangeType | null = finalReview ? 'change_final' : req.canRequestChanges ? 'change_approved' : null;
  const editHint =
    changeType === 'change_approved' ? `This makes a new version; version ${approvedVersion} stays approved until you approve the new one.` : undefined;

  return (
    <>
      {error && (
        <div className="card error-card" role="alert">
          {error}
        </div>
      )}
      {req.revision && req.kind !== 'brand' && (
        <div className="card edit-note" data-testid="edit-in-progress">
          <strong>Making a new version with the requested changes.</strong> Version {req.revision.fromVersion} stays approved and downloadable until
          the new one is approved.
          <span className="muted"> Changes: {req.revision.summary}</span>
        </div>
      )}
      {review.waitingFor === 'question' && review.question && <QuestionPanel question={review.question} act={act} busy={busy} />}
      {review.waitingFor === 'plan_approval' && review.plan && <PlanPanel plan={review.plan} act={act} busy={busy} />}
      {review.waitingFor === 'clip_approval' && review.moments && <ClipPanel moments={review.moments} act={act} busy={busy} />}
      {versions.length > 0 && req.kind === 'brand' && <BrandSamplesReview versions={versions} canReview={finalReview} act={act} busy={busy} />}
      {versions.length > 0 &&
        req.kind !== 'brand' &&
        (req.kind !== 'shorts' ? (
          <ExplainerReview
            versions={versions}
            canReview={finalReview}
            changeType={changeType}
            editHint={editHint}
            act={act}
            busy={busy}
            talkTrack={req.kind === 'narrated_slides' && req.look !== 'redesign' ? req.talkTrack : null}
          />
        ) : (
          <ShortsReview versions={versions} zipUrl={review.zipUrl} canReview={finalReview} changeType={changeType} editHint={editHint} act={act} busy={busy} />
        ))}
    </>
  );
}

function groupByVersion(list: DeliverableDto[]): { version: number; items: DeliverableDto[] }[] {
  const map = new Map<number, DeliverableDto[]>();
  for (const d of list) map.set(d.version, [...(map.get(d.version) ?? []), d]);
  return [...map.entries()].sort((a, b) => b[0] - a[0]).map(([version, items]) => ({ version, items }));
}

/** "Request changes" opens a box; sending requires a comment. */
function ChangesBox({
  label,
  placeholder,
  onSend,
  busy,
  allowEmpty,
  hint,
}: {
  label: string;
  placeholder: string;
  onSend: (comment: string) => Promise<boolean>;
  busy: boolean;
  allowEmpty?: boolean;
  /** One line above the box, e.g. what reopening an approved video means. */
  hint?: string;
}) {
  const [open, setOpen] = useState(false);
  const [comment, setComment] = useState('');
  const [missing, setMissing] = useState(false);
  if (!open) {
    return (
      <button type="button" className="button" onClick={() => setOpen(true)} disabled={busy}>
        {label}
      </button>
    );
  }
  return (
    <div className="changes-box">
      {hint && <p className="hint">{hint}</p>}
      <textarea
        aria-label="What should change?"
        name="changes"
        rows={3}
        placeholder={placeholder}
        value={comment}
        onChange={(e) => {
          setComment(e.target.value);
          setMissing(false);
        }}
        autoFocus
      />
      {missing && <p className="error">Say what should change.</p>}
      <div className="row-actions">
        <button
          type="button"
          className="button primary"
          disabled={busy}
          onClick={async () => {
            if (!comment.trim() && !allowEmpty) return setMissing(true);
            if (await onSend(comment.trim())) {
              setComment('');
              setOpen(false);
            }
          }}
        >
          Send changes
        </button>
        <button type="button" className="link" onClick={() => setOpen(false)}>
          Never mind
        </button>
      </div>
    </div>
  );
}

function PanelHead({ title, intro, yourTurn }: { title: string; intro?: string; yourTurn?: boolean }) {
  return (
    <div className="panel-head">
      {yourTurn && <span className="your-turn">Your turn</span>}
      <h2>{title}</h2>
      {intro && <p className="muted">{intro}</p>}
    </div>
  );
}

function Panel({ title, intro, children, testId }: { title: string; intro?: string; children: ReactNode; testId: string }) {
  return (
    <div className="card panel panel-attention" data-testid={testId}>
      <PanelHead title={title} intro={intro} yourTurn />
      {children}
    </div>
  );
}

function QuestionPanel({ question, act, busy }: { question: string; act: Act; busy: boolean }) {
  const [text, setText] = useState('');
  return (
    <Panel title="The job has a question" testId="question-panel">
      <p className="question">{question}</p>
      <textarea name="answer" aria-label="Your answer" rows={3} value={text} onChange={(e) => setText(e.target.value)} />
      <div className="row-actions">
        <button
          type="button"
          className="button primary"
          disabled={busy || !text.trim()}
          onClick={async () => {
            if (await act({ type: 'answer', text })) setText('');
          }}
        >
          Send answer
        </button>
      </div>
    </Panel>
  );
}

/** Splits YAML front matter (--- … ---) from a Markdown document so it can be shown as a list. */
function splitFrontMatter(doc: string): { meta: [string, string][]; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(doc);
  if (!m) return { meta: [], body: doc };
  const meta = m[1]
    .split('\n')
    .map((l) => /^([\w-]+):\s*(.*)$/.exec(l))
    .filter((x): x is RegExpExecArray => !!x)
    .map((x) => [x[1].replace(/[_-]/g, ' '), x[2].replace(/^"|"$/g, '')] as [string, string]);
  return { meta, body: doc.slice(m[0].length) };
}

function MarkdownDoc({ doc }: { doc: string }) {
  const { meta, body } = splitFrontMatter(doc);
  return (
    <div className="doc">
      {meta.length > 0 && (
        <dl className="brief doc-meta">
          {meta.map(([k, v]) => (
            <div key={k} className="contents">
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      {/* react-markdown never renders raw HTML, so session-written files can't inject markup. */}
      <Markdown remarkPlugins={[remarkGfm]}>{body}</Markdown>
    </div>
  );
}

function PlanPanel({ plan, act, busy }: { plan: { script: string | null; storyboard: string | null }; act: Act; busy: boolean }) {
  const tabs = [
    { key: 'script', label: 'Script', doc: plan.script },
    { key: 'storyboard', label: 'Storyboard', doc: plan.storyboard },
  ].filter((t) => t.doc);
  const [tab, setTab] = useState(tabs[0]?.key ?? 'script');
  const current = tabs.find((t) => t.key === tab) ?? tabs[0];
  return (
    <Panel
      title="Approve the plan"
      intro="Read the script and storyboard. Approving starts the build; changes go back to the job."
      testId="plan-panel"
    >
      <div className="tabs" role="tablist" aria-label="Plan files">
        {tabs.map((t) => (
          <button key={t.key} type="button" role="tab" aria-selected={t.key === current?.key} onClick={() => setTab(t.key)}>
            {t.label}
          </button>
        ))}
      </div>
      {current?.doc ? <MarkdownDoc doc={current.doc} /> : <p className="muted">The plan files aren't readable yet.</p>}
      <div className="row-actions">
        <button type="button" className="button primary" disabled={busy} onClick={() => act({ type: 'approve_plan' })}>
          Approve plan
        </button>
        <ChangesBox
          label="Request changes"
          placeholder="What should change in the script or storyboard?"
          busy={busy}
          onSend={(comment) => act({ type: 'change_plan', comment })}
        />
      </div>
    </Panel>
  );
}

function ClipPanel({ moments, act, busy }: { moments: MomentDto[]; act: Act; busy: boolean }) {
  const key = moments.map((m) => m.id).join(',');
  const [dropped, setDropped] = useState<Set<string>>(new Set());
  const [comment, setComment] = useState('');
  useEffect(() => setDropped(new Set()), [key]); // a revised list starts fully ticked
  const keep = moments.length - dropped.size;
  const toggle = (id: string) =>
    setDropped((d) => {
      const n = new Set(d);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  return (
    <Panel
      title="Approve the clip list"
      intro="Untick any clip you don't want. Approving cuts the ticked clips into shorts."
      testId="clip-panel"
    >
      <ul className="clip-list">
        {moments.map((m) => (
          <li key={m.id} data-testid="clip" data-clip-id={m.id} className={dropped.has(m.id) ? 'dropped' : undefined}>
            <label className="clip-head">
              <input type="checkbox" checked={!dropped.has(m.id)} onChange={() => toggle(m.id)} aria-label={`Keep ${m.title}`} />
              <span className="clip-title">{humanTitle(m.title)}</span>
              <span className="muted">
                {formatClock(m.start)}–{formatClock(m.end)} · {formatLength(m.end - m.start)}
              </span>
            </label>
            {m.hook && <p className="clip-hook">{m.hook}</p>}
            {m.excerpt && <blockquote className="excerpt">“{m.excerpt}”</blockquote>}
          </li>
        ))}
      </ul>
      <label className="field">
        <span className="label">Note for the job (optional)</span>
        <textarea name="clipNote" rows={2} value={comment} onChange={(e) => setComment(e.target.value)} />
      </label>
      <div className="row-actions">
        <button
          type="button"
          className="button primary"
          disabled={busy || keep < 1}
          onClick={() => act({ type: 'approve_clips', drop: [...dropped], comment: comment || undefined })}
        >
          {dropped.size ? `Approve ${keep} clip${keep === 1 ? '' : 's'}` : 'Approve all'}
        </button>
        <ChangesBox
          label="Request changes"
          placeholder="What should change? E.g. find a clip about pricing, make them shorter."
          busy={busy}
          onSend={(c) => act({ type: 'change_clips', comment: c })}
        />
      </div>
      {keep < 1 && <p className="error">Keep at least one clip, or request changes instead.</p>}
    </Panel>
  );
}

/** Titles are plain English ("WordPress is not free"); an older slug title ("m2-wordpress-is-not-free") reads "Wordpress is not free". */
function humanTitle(t: string): string {
  const s = t.replace(/^m\d+-/, '').replace(/[-_]+/g, ' ').trim();
  return s ? s[0].toUpperCase() + s.slice(1) : t;
}

function VideoMeta({ d }: { d: DeliverableDto }) {
  return (
    <span className="muted">
      {d.durationSeconds ? formatLength(d.durationSeconds) : ''}
      {d.sizeBytes ? ` · ${formatBytes(d.sizeBytes)}` : ''}
      {d.approved ? ' · Approved' : ''}
    </span>
  );
}

function ExplainerReview({
  versions,
  canReview,
  changeType,
  editHint,
  act,
  busy,
  talkTrack,
}: {
  versions: { version: number; items: DeliverableDto[] }[];
  canReview: boolean;
  changeType: ChangeType | null;
  editHint?: string;
  act: Act;
  busy: boolean;
  /** Narrated slides: each slide's current narration, so a reviewer can change one. */
  talkTrack?: RequestDetail['talkTrack'];
}) {
  const [latest, ...older] = versions;
  const d = latest.items[0];
  return (
    <div className={`card panel review-card${canReview ? ' panel-attention' : ''}`} data-testid="review-panel">
      <PanelHead title={canReview ? `Review version ${latest.version}` : `Version ${latest.version}`} yourTurn={canReview} />
      <figure className="player">
        <video controls preload="metadata" src={d.url} poster={d.thumbnailUrl ?? undefined} data-testid="final-video" />
        <figcaption>
          <VideoMeta d={d} />
        </figcaption>
      </figure>
      <div className="row-actions">
        {canReview && (
          <button type="button" className="button primary" disabled={busy} onClick={() => act({ type: 'approve_final' })}>
            Approve
          </button>
        )}
        {changeType && !talkTrack && (
          <ChangesBox
            label="Request changes"
            placeholder="What should change in this version?"
            busy={busy}
            hint={editHint}
            onSend={(comment) => act({ type: changeType, comment })}
          />
        )}
        {changeType && talkTrack && <SlideChanges talkTrack={talkTrack} type={changeType} hint={editHint} act={act} busy={busy} />}
        <a className="button" href={d.downloadUrl} data-testid="download">
          <IconDownload size={17} />
          Download
        </a>
      </div>
      {older.length > 0 && (
        <div className="older" data-testid="older-versions">
          <h3>Earlier versions</h3>
          <ul className="version-list">
            {older.map((v) => (
              <li key={v.version} data-testid="older-version">
                <video controls preload="none" src={v.items[0].url} poster={v.items[0].thumbnailUrl ?? undefined} />
                <div>
                  <strong>Version {v.version}</strong> <VideoMeta d={v.items[0]} />
                  <div>
                    <a href={v.items[0].downloadUrl}>Download</a>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/**
 * Narrated slides at review (spec §4.3b step 3): edit any slide's narration and/or add a note.
 * Only the slides whose text changed are sent, so the job re-voices just those.
 */
function SlideChanges({
  talkTrack,
  type,
  hint,
  act,
  busy,
}: {
  talkTrack: NonNullable<RequestDetail['talkTrack']>;
  type: ChangeType;
  hint?: string;
  act: Act;
  busy: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [texts, setTexts] = useState<Record<number, string>>({});
  const [note, setNote] = useState('');
  const [missing, setMissing] = useState(false);
  const key = talkTrack.map((t) => t.text).join('\u0000');
  useEffect(() => {
    setTexts(Object.fromEntries(talkTrack.map((t) => [t.slide, t.text])));
  }, [key]); // re-fill when a new version arrives with updated narration
  const changed = Object.fromEntries(
    talkTrack.filter((t) => (texts[t.slide] ?? t.text).trim() !== t.text.trim() && (texts[t.slide] ?? '').trim()).map((t) => [String(t.slide), texts[t.slide].trim()]),
  );
  const count = Object.keys(changed).length;
  if (!open) {
    return (
      <button type="button" className="button" onClick={() => setOpen(true)} disabled={busy}>
        Request changes
      </button>
    );
  }
  return (
    <div className="changes-box slide-changes" data-testid="slide-changes">
      {hint && <p className="hint">{hint}</p>}
      <p className="hint">Edit what any slide says. Only the slides you change are re-recorded; everything else stays as it is.</p>
      <ol className="slide-list">
        {talkTrack.map((t) => (
          <li key={t.slide} className={changed[String(t.slide)] ? 'changed' : undefined}>
            {t.imageUrl ? <RetryImg src={t.imageUrl} alt={`Slide ${t.slide}`} /> : <span />}
            <label className="field">
              <span className="label">
                Slide {t.slide}
                {changed[String(t.slide)] ? ' · changed' : ''}
              </span>
              <textarea
                aria-label={`New narration for slide ${t.slide}`}
                rows={3}
                value={texts[t.slide] ?? t.text}
                onChange={(e) => {
                  setTexts((x) => ({ ...x, [t.slide]: e.target.value }));
                  setMissing(false);
                }}
              />
            </label>
          </li>
        ))}
      </ol>
      <label className="field">
        <span className="label">Anything else? (optional)</span>
        <textarea
          aria-label="Other changes"
          rows={2}
          value={note}
          onChange={(e) => {
            setNote(e.target.value);
            setMissing(false);
          }}
        />
      </label>
      {missing && <p className="error">Change a slide's narration or say what should change.</p>}
      <div className="row-actions">
        <button
          type="button"
          className="button primary"
          disabled={busy}
          onClick={async () => {
            if (!count && !note.trim()) return setMissing(true);
            if (await act({ type, slides: changed, comment: note.trim() || undefined })) {
              setNote('');
              setOpen(false);
            }
          }}
        >
          {count ? `Send changes (${count} slide${count === 1 ? '' : 's'})` : 'Send changes'}
        </button>
        <button type="button" className="link" onClick={() => setOpen(false)}>
          Never mind
        </button>
      </div>
    </div>
  );
}

function ShortsReview({
  versions,
  zipUrl,
  canReview,
  changeType,
  editHint,
  act,
  busy,
}: {
  versions: { version: number; items: DeliverableDto[] }[];
  zipUrl: string | null;
  canReview: boolean;
  changeType: ChangeType | null;
  editHint?: string;
  act: Act;
  busy: boolean;
}) {
  const [latest, ...older] = versions;
  const [redo, setRedo] = useState<Record<string, string>>({});
  // An approved video opens its redo boxes only after "Request changes" (at review they're always there).
  const [reopening, setReopening] = useState(false);
  const reopen = changeType === 'change_approved';
  const changing = changeType !== null && (!reopen || reopening);
  const anyRedo = useMemo(() => Object.values(redo).some((v) => v.trim()), [redo]);
  useEffect(() => setRedo({}), [latest.version]);
  const send = async (action: ActionInput) => {
    const ok = await act(action);
    if (ok) {
      setRedo({});
      setReopening(false);
    }
    return ok;
  };
  return (
    <div className={`card panel review-card${canReview ? ' panel-attention' : ''}`} data-testid="review-panel">
      <PanelHead title={canReview ? `Review the shorts (version ${latest.version})` : `Shorts (version ${latest.version})`} yourTurn={canReview} />
      <ul className="shorts-grid">
        {latest.items.map((d) => (
          <li key={d.id} data-testid="short">
            <video controls preload="metadata" src={d.url} poster={d.thumbnailUrl ?? undefined} />
            <div className="short-title">{humanTitle(d.label)}</div>
            <VideoMeta d={d} />
            <a href={d.downloadUrl} className="short-download">
              <IconDownload size={15} />
              Download
            </a>
            {changing && (
              <input
                type="text"
                aria-label={`Redo ${d.label}`}
                placeholder="Redo this one: what should change?"
                value={redo[d.label] ?? ''}
                onChange={(e) => setRedo((r) => ({ ...r, [d.label]: e.target.value }))}
              />
            )}
          </li>
        ))}
      </ul>
      {reopen && reopening && editHint && <p className="hint">{editHint} Note what to redo under any short, or add a note for all of them.</p>}
      <div className="row-actions">
        {canReview && (
          <button type="button" className="button primary" disabled={busy} onClick={() => act({ type: 'approve_final' })}>
            Approve all
          </button>
        )}
        {reopen && !reopening && (
          <button type="button" className="button" disabled={busy} onClick={() => setReopening(true)}>
            Request changes
          </button>
        )}
        {changing && anyRedo && (
          <button type="button" className="button" disabled={busy} onClick={() => void send({ type: changeType!, perClip: redo })}>
            Send redo notes
          </button>
        )}
        {changing && (
          <ChangesBox
            label={reopen ? 'Add a note for all the shorts' : 'Request changes'}
            placeholder="What should change across the shorts?"
            busy={busy}
            hint={editHint}
            onSend={(comment) => send({ type: changeType!, comment, perClip: redo })}
          />
        )}
        {reopen && reopening && (
          <button type="button" className="link" onClick={() => setReopening(false)}>
            Never mind
          </button>
        )}
        {zipUrl && (
          <a className="button" href={zipUrl} data-testid="download-zip">
            <IconDownload size={17} />
            Download all (zip)
          </a>
        )}
      </div>
      {older.length > 0 && (
        <p className="muted older">
          Earlier versions:{' '}
          {older.map((v) => (
            <span key={v.version}>
              v{v.version} ({v.items.length} shorts){' '}
            </span>
          ))}
        </p>
      )}
    </div>
  );
}

/**
 * A brand job's sample stills (saved brands). Approving makes them a new version of the brand, live for
 * every new video; changes send the studio back for another round.
 */
function BrandSamplesReview({
  versions,
  canReview,
  act,
  busy,
}: {
  versions: { version: number; items: DeliverableDto[] }[];
  canReview: boolean;
  act: Act;
  busy: boolean;
}) {
  const [latest, ...older] = versions;
  const approved = latest.items.some((d) => d.approved);
  return (
    <div className={`card panel review-card${canReview ? ' panel-attention' : ''}`} data-testid="brand-samples">
      <PanelHead
        title={canReview ? `Review the sample frames (round ${latest.version})` : approved ? 'Approved sample frames' : `Sample frames (round ${latest.version})`}
        intro={canReview ? 'Approve them and this look becomes the brand for every new video. Videos already asked for keep the version they started with.' : undefined}
        yourTurn={canReview}
      />
      <div className="sample-grid">
        {latest.items.map((d) => (
          <figure key={d.id} className="sample">
            <a href={d.url} target="_blank" rel="noreferrer">
              <RetryImg src={d.url} alt={d.label} loading="lazy" />
            </a>
            <figcaption>{d.label}</figcaption>
          </figure>
        ))}
      </div>
      {canReview && (
        <div className="row-actions">
          <button type="button" className="button primary" disabled={busy} onClick={() => act({ type: 'approve_final' })}>
            Approve and make it live
          </button>
          <ChangesBox
            label="Request changes"
            placeholder="What should change? e.g. use the darker blue, bigger logo on the cover"
            busy={busy}
            onSend={(comment) => act({ type: 'change_final', comment })}
          />
        </div>
      )}
      {older.length > 0 && (
        <details className="older">
          <summary>Earlier rounds ({older.length})</summary>
          {older.map((v) => (
            <div key={v.version}>
              <h3>Round {v.version}</h3>
              <div className="sample-grid small">
                {v.items.map((d) => (
                  <RetryImg key={d.id} src={d.url} alt={`${d.label}, round ${v.version}`} loading="lazy" />
                ))}
              </div>
            </div>
          ))}
        </details>
      )}
    </div>
  );
}

export function JobControls({ req, act, busy }: { req: RequestDetail; act: Act; busy: boolean }) {
  const [confirming, setConfirming] = useState(false);
  const canCancel = req.status !== 'approved' && req.status !== 'cancelled';
  const canRetry = req.status === 'needs_attention';
  // Cancelling an edit of an approved video only stops the edit.
  const edit = req.revision;
  if (!canCancel && !canRetry) return null;
  return (
    <div className="job-controls">
      {canRetry && (
        <button type="button" className="button primary" disabled={busy} onClick={() => act({ type: 'retry' })}>
          Retry
        </button>
      )}
      {canCancel &&
        (confirming ? (
          <span className="confirm">
            {edit ? `Stop the edit? Version ${edit.fromVersion} stays approved.` : 'Stop this job for good?'}{' '}
            <button type="button" className="button danger" disabled={busy} onClick={() => act({ type: 'cancel' })}>
              {edit ? 'Yes, cancel the edit' : 'Yes, cancel it'}
            </button>{' '}
            <button type="button" className="link" onClick={() => setConfirming(false)}>
              Keep going
            </button>
          </span>
        ) : (
          <button type="button" className="button" disabled={busy} onClick={() => setConfirming(true)}>
            {edit ? 'Cancel the edit' : 'Cancel request'}
          </button>
        ))}
    </div>
  );
}
