import { useCallback, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ASPECTS,
  DEFAULT_BRAND,
  EXPLAINER_LENGTHS,
  SCRIPT_MODES,
  type Aspect,
  type Brand,
  type ScriptMode,
} from '../../../shared/constants';
import { formatLength, readScript } from '../../../shared/narration';
import type { CreateExplainerInput } from '../../../shared/types';
import { validateExplainerInput } from '../../../shared/validation';
import { api, ApiError } from '../api';
import { Field } from '../components/Field';
import { FormPage, FormSection, SummaryCard } from '../components/FormLayout';
import { Uploader, type UploadItem } from '../components/Uploader';
import { VoicePicker } from '../components/VoicePicker';
import { brandLabel, BrandSelect, useBrandChoices } from '../components/BrandPicker';

const SCRIPT_MODE_HINTS: Record<ScriptMode, string> = {
  word_for_word: 'Every word is read exactly as written, so the script sets the length.',
  tighten: 'The studio rewrites it to fit the length you pick, keeping its meaning and key phrases.',
  production:
    'Scenes with "VO:" narration plus on-screen notes, look, sound and rules. Only the VO lines are read, word for word; the rest is followed as direction.',
};

export function NewExplainerPage() {
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [message, setMessage] = useState('');
  const [audience, setAudience] = useState('');
  const [lengthSeconds, setLength] = useState(60);
  const [aspect, setAspect] = useState<Aspect>('16:9');
  const [brand, setBrand] = useState<Brand>(DEFAULT_BRAND);
  const brandChoices = useBrandChoices();
  // Empty until the picker loads the person's default; teammates without one must choose.
  const [voiceId, setVoiceId] = useState('');
  const [voiceName, setVoiceName] = useState('');
  const onVoice = useCallback((id: string, name: string) => {
    setVoiceId(id);
    setVoiceName(name);
  }, []);
  const [captureUrl, setCaptureUrl] = useState('');
  const [script, setScript] = useState('');
  const [scriptMode, setScriptMode] = useState<ScriptMode>('tighten');
  const [artDirection, setArtDirection] = useState('');
  const [skipStoryboard, setSkip] = useState(false);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [attempted, setAttempted] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const onUploads = useCallback((items: UploadItem[]) => setUploads(items), []);

  const busy = uploads.some((u) => u.state === 'uploading');
  const failed = uploads.some((u) => u.state === 'error');

  // A script read word for word sets the length itself (the server works out the same number).
  const reading = readScript(script, script.trim() ? scriptMode : null);
  const input: CreateExplainerInput = {
    title,
    message,
    audience,
    lengthSeconds: reading?.seconds ?? lengthSeconds,
    aspect,
    brand,
    voiceId,
    voiceName: voiceName || undefined,
    captureUrl,
    script,
    scriptMode: script.trim() ? scriptMode : undefined,
    artDirection,
    skipStoryboard,
    uploadIds: uploads.map((u) => u.uploadId!).filter(Boolean),
  };
  // After the first submit, errors track the fields live, so fixing a field clears its message.
  const live = validateExplainerInput(input, brandChoices);
  const errors = attempted ? { ...serverErrors, ...live } : serverErrors;
  // Script problems (no narration lines found, too long) show as soon as they're known.
  const scriptError = errors.script ?? live.script;
  const lengthLabel = reading
    ? reading.passages.length
      ? `About ${formatLength(reading.seconds)}`
      : 'Set by your script'
    : formatLength(lengthSeconds);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSubmitError(null);
    setServerErrors({});
    setAttempted(true);
    if (Object.keys(validateExplainerInput(input)).length) return;
    if (busy || failed) {
      setSubmitError(failed ? 'Remove the failed upload first.' : 'Wait for the uploads to finish.');
      return;
    }
    setSubmitting(true);
    try {
      const { id } = await api.createExplainer(input);
      navigate(`/requests/${id}`);
    } catch (err) {
      if (err instanceof ApiError && err.fields) setServerErrors(err.fields);
      setSubmitError(err instanceof Error ? err.message : 'Something went wrong.');
      setSubmitting(false);
    }
  }

  const sources = [captureUrl.trim() && 'URL', script.trim() && 'script'].filter(Boolean).join(' + ');
  return (
    <FormPage title="New explainer" intro="One finished, narrated, captioned video. You'll approve the plan before it's built.">
      <form id="explainer-form" className="form" onSubmit={submit} noValidate>
        <FormSection title="The basics">
          <Field label="Title" error={errors.title}>
            <input value={title} onChange={(e) => setTitle(e.target.value)} name="title" />
          </Field>
          <Field label="What's the video for?" hint="The key message, in your own words." error={errors.message}>
            <textarea value={message} onChange={(e) => setMessage(e.target.value)} name="message" rows={4} />
          </Field>
          <Field label="Audience" hint="Optional.">
            <input value={audience} onChange={(e) => setAudience(e.target.value)} name="audience" />
          </Field>
        </FormSection>

        <FormSection title="Look and sound">
          <div className="row">
            {reading ? (
              <div className="field" data-testid="computed-length">
                <span className="label">Length</span>
                <span className="computed-length">
                  {reading.passages.length ? `About ${formatLength(reading.seconds)} from your script` : 'Set by your script'}
                </span>
              </div>
            ) : (
              <Field label="Length" error={errors.lengthSeconds}>
                <select value={lengthSeconds} onChange={(e) => setLength(Number(e.target.value))} name="length">
                  {EXPLAINER_LENGTHS.map((l) => (
                    <option key={l.seconds} value={l.seconds}>
                      {l.label}
                    </option>
                  ))}
                </select>
              </Field>
            )}
            <Field label="Format" error={errors.aspect}>
              <select value={aspect} onChange={(e) => setAspect(e.target.value as Aspect)} name="aspect">
                {ASPECTS.map((a) => (
                  <option key={a.value} value={a.value}>
                    {a.label}
                  </option>
                ))}
              </select>
            </Field>
            <BrandSelect kind="explainer" value={brand} onChange={setBrand} choices={brandChoices} error={errors.brand} />
          </div>
          <VoicePicker voiceId={voiceId} onChange={onVoice} error={errors.voiceId} />
        </FormSection>

        <FormSection title="Source" hint="A URL to capture, a script, or both.">
          <Field label="URL to capture" error={errors.captureUrl}>
            <input value={captureUrl} onChange={(e) => setCaptureUrl(e.target.value)} name="captureUrl" placeholder="https://" />
          </Field>
          <Field label="Script" hint="Optional." error={scriptError}>
            <textarea value={script} onChange={(e) => setScript(e.target.value)} name="script" rows={script.length > 600 ? 14 : 5} />
          </Field>
          {script.trim() && (
            <div className="radios" role="radiogroup" aria-label="How to use the script">
              {SCRIPT_MODES.map((m) => (
                <label key={m.value} className="radio-pill">
                  <input
                    type="radio"
                    name="scriptMode"
                    checked={scriptMode === m.value}
                    onChange={() => setScriptMode(m.value)}
                  />
                  {m.label}
                </label>
              ))}
            </div>
          )}
          {script.trim() && <p className="hint">{SCRIPT_MODE_HINTS[scriptMode]}</p>}
          {reading && reading.passages.length > 0 && (
            <p className="hint" data-testid="narration-summary">
              {scriptMode === 'production'
                ? `Narration found: ${reading.words.toLocaleString('en-US')} words in ${reading.passages.length} ${reading.passages.length === 1 ? 'scene' : 'scenes'}, about ${formatLength(reading.seconds)}. Everything else is direction.`
                : `${reading.words.toLocaleString('en-US')} words, about ${formatLength(reading.seconds)}.`}
            </p>
          )}
          {errors.source && <p className="error">{errors.source}</p>}
        </FormSection>

        <FormSection
          title="Art direction"
          hint="Optional. The look and feel: palette, type, motion, sound, rules to follow. Leave it empty to use the brand's own look."
        >
          <Field label="Art direction" error={errors.artDirection}>
            <textarea value={artDirection} onChange={(e) => setArtDirection(e.target.value)} name="artDirection" rows={artDirection.length > 600 ? 12 : 5} />
          </Field>
        </FormSection>

        <FormSection title="Assets">
          <Uploader
            purpose="explainer_asset"
            label="Images"
            hint="Screenshots, logos, key art. Images, up to 20 files."
            accept="image/png,image/jpeg,image/gif,image/webp,image/svg+xml"
            onChange={onUploads}
            error={errors.uploads}
          />
        </FormSection>

        <FormSection title="Review stops">
          <label className="toggle">
            <input type="checkbox" checked={skipStoryboard} onChange={(e) => setSkip(e.target.checked)} name="skipStoryboard" />
            Skip the storyboard stop (go straight to the final review)
          </label>
        </FormSection>
      </form>

      <SummaryCard
        kind="explainer"
        rows={[
          ['Length', lengthLabel],
          ['Format', ASPECTS.find((a) => a.value === aspect)?.label ?? aspect],
          ['Brand', brandLabel(brandChoices, brand)],
          ['Voice', voiceName ? voiceName.split(/\s+[-–—]\s+/)[0] : 'Default'],
          ['Source', sources || 'Not yet'],
          ['Images', uploads.length ? String(uploads.length) : 'None'],
        ]}
        steps={
          skipStoryboard
            ? ['The studio writes and builds the video.', 'You review it, ask for changes or approve.', 'Download it, or find it in the Gallery.']
            : ['The studio drafts a script and storyboard.', 'You approve the plan or ask for changes.', 'It builds the video; you review and approve.']
        }
      >
        {submitError && <p className="error">{submitError}</p>}
        <button type="submit" form="explainer-form" className="button primary block" disabled={submitting || busy}>
          {busy ? 'Uploading…' : submitting ? 'Sending…' : 'Request video'}
        </button>
      </SummaryCard>
    </FormPage>
  );
}
