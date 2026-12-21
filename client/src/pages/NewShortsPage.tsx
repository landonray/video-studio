import { useCallback, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { DEFAULT_BRAND, DEFAULT_FRAMING, DEFAULT_SHORTS_GUIDANCE, FRAMINGS, type Framing } from '../../../shared/constants';
import { brandLabel, BrandSelect, useBrandChoices } from '../components/BrandPicker';
import type { CreateShortsInput } from '../../../shared/types';
import { validateShortsInput } from '../../../shared/validation';
import { api, ApiError } from '../api';
import { Field } from '../components/Field';
import { FormPage, FormSection, SummaryCard } from '../components/FormLayout';
import { Uploader, type UploadItem } from '../components/Uploader';

export function NewShortsPage() {
  const navigate = useNavigate();
  const [title, setTitle] = useState('');
  const [guidance, setGuidance] = useState('');
  const [framing, setFraming] = useState<Framing>(DEFAULT_FRAMING);
  const [brand, setBrand] = useState(DEFAULT_BRAND);
  const brandChoices = useBrandChoices();
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [attempted, setAttempted] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const onUploads = useCallback((items: UploadItem[]) => setUploads(items), []);
  const busy = uploads.some((u) => u.state === 'uploading');
  const failed = uploads.some((u) => u.state === 'error');

  const input: CreateShortsInput = {
    title,
    guidance,
    brand,
    framing,
    uploadIds: uploads.map((u) => u.uploadId!).filter(Boolean),
  };
  // After the first submit, errors track the fields live, so fixing a field clears its message.
  const errors = attempted ? { ...serverErrors, ...validateShortsInput(input, brandChoices) } : serverErrors;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSubmitError(null);
    setServerErrors({});
    setAttempted(true);
    if (busy || failed) {
      setSubmitError(failed ? 'Remove the failed upload first.' : 'Wait for the upload to finish.');
      return;
    }
    if (Object.keys(validateShortsInput(input, brandChoices)).length) return;
    setSubmitting(true);
    try {
      const { id } = await api.createShorts(input);
      navigate(`/requests/${id}`);
    } catch (err) {
      if (err instanceof ApiError && err.fields) setServerErrors(err.fields);
      setSubmitError(err instanceof Error ? err.message : 'Something went wrong.');
      setSubmitting(false);
    }
  }

  const source = uploads[0];
  return (
    <FormPage
      title="New shorts"
      intro="Turn one long recording into a batch of captioned 9:16 shorts. You'll approve the clip list before they're rendered. Usually 30–45 minutes for a one-hour recording."
    >
      <form id="shorts-form" className="form" onSubmit={submit} noValidate>
        <FormSection title="The recording">
          <Field label="Title" error={errors.title}>
            <input value={title} onChange={(e) => setTitle(e.target.value)} name="title" />
          </Field>
          <Uploader
            purpose="shorts_source"
            label="Source video"
            hint="One MP4 or MOV, up to 10 GB. Big files are fine: it uploads in pieces and resumes if interrupted."
            accept="video/mp4,video/quicktime,.mp4,.mov"
            onChange={onUploads}
            error={errors.uploads}
          />
        </FormSection>
        <FormSection title="What's in the recording?" hint="This decides how each clip is framed vertically.">
          <div className="choice-cards" role="radiogroup" aria-label="What's in the recording?">
            {FRAMINGS.map((f) => (
              <label key={f.value} className="choice-card">
                <input type="radio" name="framing" value={f.value} checked={framing === f.value} onChange={() => setFraming(f.value)} />
                <span>
                  <strong>{f.label}</strong> <span className="hint">{f.hint}</span>
                </span>
              </label>
            ))}
          </div>
          {errors.framing && <p className="error">{errors.framing}</p>}
        </FormSection>
        <FormSection title="Details">
          <Field label="Guidance" hint={`Optional. What to look for, what to avoid, how many shorts (default "${DEFAULT_SHORTS_GUIDANCE}").`}>
            <textarea value={guidance} onChange={(e) => setGuidance(e.target.value)} name="guidance" rows={3} />
          </Field>
          <BrandSelect kind="shorts" value={brand} onChange={setBrand} choices={brandChoices} error={errors.brand} />
        </FormSection>
      </form>

      <SummaryCard
        kind="shorts"
        rows={[
          ['Recording', source ? (source.state === 'done' ? 'Uploaded' : source.state === 'error' ? 'Upload failed' : `Uploading ${Math.floor(source.progress * 100)}%`) : 'Not yet'],
          ['Framing', FRAMINGS.find((f) => f.value === framing)?.label ?? framing],
          ['Brand', brandLabel(brandChoices, brand)],
          ['Format', '9:16 vertical, captioned'],
        ]}
        steps={['The studio transcribes the recording and picks the best moments.', 'You approve the clip list, unticking any you don\'t want.', 'It cuts the shorts; you review and download them.']}
      >
        {submitError && <p className="error">{submitError}</p>}
        <button type="submit" form="shorts-form" className="button primary block" disabled={submitting || busy}>
          {busy ? 'Uploading…' : submitting ? 'Sending…' : 'Request shorts'}
        </button>
      </SummaryCard>
    </FormPage>
  );
}
