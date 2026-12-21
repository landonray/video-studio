import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ASPECTS,
  DEFAULT_BRAND,
  DEFAULT_SLIDE_LOOK,
  EMPTY_SLIDE_SECONDS,
  SLIDE_LOOKS,
  WORDS_PER_SECOND,
  type Aspect,
  type SlideLook,
} from '../../../shared/constants';
import type { CreateNarratedSlidesInput, DeckDto } from '../../../shared/types';
import { splitTalkTrackDetailed, validateNarratedSlidesInput } from '../../../shared/validation';
import { api, ApiError } from '../api';
import { Field } from '../components/Field';
import { FormPage, FormSection, SummaryCard } from '../components/FormLayout';
import { Uploader, type UploadItem } from '../components/Uploader';
import { VoicePicker } from '../components/VoicePicker';
import { formatLength } from '../format';
import { RetryImg } from '../components/RetryImg';
import { brandLabel, BrandSelect, useBrandChoices } from '../components/BrandPicker';

// Narrated slides: upload a deck, the server turns it into one image per slide, and
// the form shows every slide with a narration box under it.

type DeckState =
  | { state: 'none' }
  | { state: 'reading'; uploadId: string }
  | { state: 'ready'; deck: DeckDto }
  | { state: 'error'; uploadId: string; message: string };

const words = (t: string) => (t.trim() ? t.trim().split(/\s+/).length : 0);

export function NewNarratedSlidesPage() {
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [look, setLook] = useState<SlideLook>(DEFAULT_SLIDE_LOOK);
  // Empty until the picker loads the person's default; teammates without one must choose.
  const [voiceId, setVoiceId] = useState('');
  const [voiceName, setVoiceName] = useState('');
  const [aspect, setAspect] = useState<Aspect>('16:9');
  const [captions, setCaptions] = useState(false);
  const [music, setMusic] = useState(true);
  const [brand, setBrand] = useState(DEFAULT_BRAND);
  const brandChoices = useBrandChoices();
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [deck, setDeck] = useState<DeckState>({ state: 'none' });
  const [texts, setTexts] = useState<string[]>([]);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [splitHint, setSplitHint] = useState(false);
  // Model-assisted split (used only when the script has no slide marks): busy, its error, and the "matched by AI" note.
  const [aiSplit, setAiSplit] = useState<{ busy: boolean; error: string | null; matched: boolean }>({ busy: false, error: null, matched: false });
  const [pasted, setPasted] = useState('');
  const [attempted, setAttempted] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const reading = useRef<string | null>(null);

  const onUploads = useCallback((items: UploadItem[]) => setUploads(items), []);
  const onVoice = useCallback((id: string, name: string) => {
    setVoiceId(id);
    setVoiceName(name);
  }, []);

  // As soon as the deck has uploaded, ask the server to read it.
  const doneId = uploads.find((u) => u.state === 'done')?.uploadId ?? null;
  useEffect(() => {
    if (!doneId) {
      reading.current = null;
      setDeck({ state: 'none' });
      setTexts([]);
      return;
    }
    if (reading.current === doneId) return;
    reading.current = doneId;
    setDeck({ state: 'reading', uploadId: doneId });
    setAiSplit({ busy: false, error: null, matched: false });
    api
      .readDeck(doneId)
      .then((d) => {
        if (reading.current !== doneId) return;
        setDeck({ state: 'ready', deck: d });
        setTexts(d.slides.map((s) => s.notes));
      })
      .catch((e: Error) => {
        if (reading.current !== doneId) return;
        setDeck({ state: 'error', uploadId: doneId, message: e.message });
      });
  }, [doneId]);

  const busy = uploads.some((u) => u.state === 'uploading') || deck.state === 'reading';
  const failed = uploads.some((u) => u.state === 'error') || deck.state === 'error';
  const slides = deck.state === 'ready' ? deck.deck.slides : [];
  const fromNotes = deck.state === 'ready' && deck.deck.slides.some((s) => s.notes.trim());

  const input: CreateNarratedSlidesInput = {
    title,
    look,
    voiceId,
    voiceName: voiceName || undefined,
    aspect,
    captions,
    music,
    talkTrack: texts,
    brand,
    uploadIds: doneId ? [doneId] : [],
  };
  const clientErrors = validateNarratedSlidesInput(input, deck.state === 'ready' ? slides.length : undefined, brandChoices);
  const errors = attempted ? { ...serverErrors, ...clientErrors } : serverErrors;
  const estimate = texts.reduce((t, x) => t + (words(x) ? words(x) / WORDS_PER_SECOND + 1 : EMPTY_SLIDE_SECONDS), 0);

  async function applyPaste() {
    const split = splitTalkTrackDetailed(pasted, slides.length);
    setSplitHint(false);
    setAiSplit({ busy: false, error: null, matched: false });
    // Never dump a multi-slide script into slide 1: with no slide marks, ask the model to match it to the slides.
    if (!split.found && slides.length > 1 && deck.state === 'ready') {
      const uploadId = deck.deck.uploadId;
      setAiSplit({ busy: true, error: null, matched: false });
      try {
        const { texts: matched } = await api.splitTalkTrack(uploadId, pasted);
        if (reading.current !== uploadId) return;
        setTexts(matched);
        setPasteOpen(false);
        setAiSplit({ busy: false, error: null, matched: true });
      } catch (e) {
        if (reading.current !== uploadId) return;
        setSplitHint(true);
        setAiSplit({ busy: false, error: e instanceof Error ? e.message : 'Something went wrong.', matched: false });
      }
      return;
    }
    setTexts(split.texts);
    setPasteOpen(false);
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSubmitError(null);
    setServerErrors({});
    setAttempted(true);
    if (busy || failed) {
      setSubmitError(failed ? 'Remove the deck that failed and upload it again.' : 'Wait for the deck to finish uploading and reading.');
      return;
    }
    if (Object.keys(clientErrors).length) return;
    setSubmitting(true);
    try {
      const { id } = await api.createNarratedSlides(input);
      navigate(`/requests/${id}`);
    } catch (err) {
      if (err instanceof ApiError && err.fields) setServerErrors(err.fields);
      setSubmitError(err instanceof Error ? err.message : 'Something went wrong.');
      setSubmitting(false);
    }
  }

  return (
    <FormPage title="New narrated slides" intro="Your slide deck, narrated in the voice you pick. Each slide stays on screen for as long as its narration.">
      <form id="slides-form" className="form" onSubmit={submit} noValidate>
        <FormSection title="Your deck">
          <Field label="Title" error={errors.title}>
            <input value={title} onChange={(e) => setTitle(e.target.value)} name="title" />
          </Field>

          <Uploader
            purpose="slides_deck"
            label="Deck"
            hint="A PDF (best) or a PowerPoint (.pptx), up to 300 MB. Keynote or Google Slides: export to PDF first. A PowerPoint's speaker notes fill in the narration for you."
            accept=".pdf,.pptx,application/pdf,application/vnd.openxmlformats-officedocument.presentationml.presentation"
            onChange={onUploads}
            error={errors.uploads}
          />

          {deck.state === 'reading' && (
            <p className="muted deck-reading" data-testid="deck-reading">
              <span className="spinner" aria-hidden="true" />
              Reading your slides…
            </p>
          )}
          {deck.state === 'error' && (
            <p className="error" role="alert">
              {deck.message}
            </p>
          )}
        </FormSection>

        {deck.state === 'ready' && (
          <FormSection
            title="Talk track"
            testId="talk-track"
            hint={
              <>
                {slides.length} slide{slides.length === 1 ? '' : 's'}.{' '}
                {fromNotes ? 'Filled in from your speaker notes; edit anything. ' : 'Write what to say on each slide. '}A slide left empty stays
                on screen for {EMPTY_SLIDE_SECONDS} seconds with music only. About {formatLength(estimate)} in all.
              </>
            }
          >
            <div>
              {pasteOpen ? (
                <div className="paste-box">
                  <textarea
                    name="pasteScript"
                    aria-label="Whole script"
                    rows={8}
                    value={pasted}
                    onChange={(e) => {
                      setPasted(e.target.value);
                      setSplitHint(false);
                    }}
                    placeholder={'### 1 · Welcome\nWelcome to …\n\n### 2 · Capture leads\nFirst, …\n\n(or "Slide 1:" lines, or a line with --- between slides)'}
                    autoFocus
                  />
                  {aiSplit.busy && (
                    <p className="muted" data-testid="split-busy">
                      Matching your script to the slides…
                    </p>
                  )}
                  {splitHint && (
                    <p className="error" role="alert">
                      {aiSplit.error && <>{aiSplit.error} </>}
                      I couldn't tell where each slide starts. Give each slide a numbered heading (like "### 3 · Pricing"),
                      start it with "Slide 3:", or put a line with --- between slides.
                    </p>
                  )}
                  <div className="row-actions">
                    <button type="button" className="button primary" onClick={applyPaste} disabled={!pasted.trim() || aiSplit.busy}>
                      Split into slides
                    </button>
                    <button type="button" className="link" onClick={() => setPasteOpen(false)}>
                      Never mind
                    </button>
                  </div>
                </div>
              ) : (
                <button type="button" className="button" onClick={() => setPasteOpen(true)}>
                  Paste the whole script
                </button>
              )}
            </div>
            {aiSplit.matched && (
              <p className="muted" data-testid="split-ai-note">
                Matched by AI — check each slide before you submit.
              </p>
            )}
            <ol className="slide-list">
              {slides.map((s, i) => (
                <li key={s.slide} data-testid="slide-row">
                  <RetryImg src={s.imageUrl} alt={`Slide ${s.slide}`} data-testid="slide-thumb" />
                  <label className="field">
                    <span className="label">Slide {s.slide}</span>
                    <textarea
                      name={`slide-${s.slide}`}
                      aria-label={`Narration for slide ${s.slide}`}
                      rows={4}
                      value={texts[i] ?? ''}
                      placeholder="What to say while this slide is showing (empty = music only)"
                      onChange={(e) => setTexts((t) => t.map((x, j) => (j === i ? e.target.value : x)))}
                    />
                    <span className="hint">{words(texts[i] ?? '') ? `${words(texts[i] ?? '')} words · about ${formatLength(words(texts[i] ?? '') / WORDS_PER_SECOND + 1)}` : 'Music only'}</span>
                  </label>
                </li>
              ))}
            </ol>
            {errors.talkTrack && <p className="error">{errors.talkTrack}</p>}
          </FormSection>
        )}

        <FormSection title="Look">
          <div className="choice-cards" role="radiogroup" aria-label="Look">
            {SLIDE_LOOKS.map((l) => (
              <label key={l.value} className="choice-card">
                <input type="radio" name="look" checked={look === l.value} onChange={() => setLook(l.value)} />
                <span>
                  <strong>{l.label}</strong> <span className="hint">{l.hint}</span>
                </span>
              </label>
            ))}
          </div>
          {errors.look && <p className="error">{errors.look}</p>}
        </FormSection>

        <FormSection title="Sound and format">
          <VoicePicker voiceId={voiceId} onChange={onVoice} error={errors.voiceId} />
          <div className="row">
            <Field label="Format" error={errors.aspect} hint={aspect === '16:9' ? 'Matches most decks.' : 'Each slide is fitted over a blurred copy of itself.'}>
              <select value={aspect} onChange={(e) => setAspect(e.target.value as Aspect)} name="aspect">
                {ASPECTS.map((a) => (
                  <option key={a.value} value={a.value}>
                    {a.label}
                  </option>
                ))}
              </select>
            </Field>
            <BrandSelect kind="narrated_slides" value={brand} onChange={setBrand} choices={brandChoices} error={errors.brand} />
          </div>
          <div className="toggles">
            <label className="toggle">
              <input type="checkbox" checked={captions} onChange={(e) => setCaptions(e.target.checked)} name="captions" />
              Captions (off by default: the slides already carry text)
            </label>
            <label className="toggle">
              <input type="checkbox" checked={music} onChange={(e) => setMusic(e.target.checked)} name="music" />
              House music bed
            </label>
          </div>
        </FormSection>
      </form>

      <SummaryCard
        kind="narrated_slides"
        rows={[
          ['Slides', slides.length ? String(slides.length) : deck.state === 'reading' ? 'Reading…' : 'Not yet'],
          ['Length', slides.length ? `About ${formatLength(estimate)}` : '—'],
          ['Look', SLIDE_LOOKS.find((l) => l.value === look)?.label ?? look],
          ['Voice', voiceName ? voiceName.split(/\s+[-–—]\s+/)[0] : 'Default'],
          ['Format', ASPECTS.find((a) => a.value === aspect)?.label ?? aspect],
          ['Brand', brandLabel(brandChoices, brand)],
        ]}
        steps={
          look === 'exact'
            ? ['The studio voices each slide and builds the video.', 'You review it and can change any slide\'s narration.', 'Only the slides you change are re-recorded.']
            : ['The studio drafts a storyboard from your deck.', 'You approve the plan or ask for changes.', 'It builds the video; you review and approve.']
        }
      >
        {submitError && <p className="error">{submitError}</p>}
        <button type="submit" form="slides-form" className="button primary block" disabled={submitting || busy}>
          {busy ? (deck.state === 'reading' ? 'Reading the deck…' : 'Uploading…') : submitting ? 'Sending…' : 'Request video'}
        </button>
      </SummaryCard>
    </FormPage>
  );
}
