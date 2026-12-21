import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import type { BrandSourceDto, CreateBrandInput } from '../../../shared/types';
import { validateCreateBrandInput } from '../../../shared/validation';
import { api, ApiError } from '../api';
import { Field } from '../components/Field';
import { FormPage, FormSection, SummaryCard } from '../components/FormLayout';
import { Uploader, type UploadItem } from '../components/Uploader';

// A new saved brand. Any mix of sources: a website to capture, written art direction, uploaded logos
// and fonts, or a finished video's look. The studio shows sample frames before anything is saved.

export function NewBrandPage() {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [websiteUrl, setWebsiteUrl] = useState('');
  const [artDirection, setArtDirection] = useState('');
  const [sourceRequestId, setSource] = useState('');
  const [sources, setSources] = useState<BrandSourceDto[]>([]);
  const [uploads, setUploads] = useState<UploadItem[]>([]);
  const [attempted, setAttempted] = useState(false);
  const [serverErrors, setServerErrors] = useState<Record<string, string>>({});
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const onUploads = useCallback((items: UploadItem[]) => setUploads(items), []);
  const busy = uploads.some((u) => u.state === 'uploading');
  const failed = uploads.some((u) => u.state === 'error');

  useEffect(() => {
    api.brandSources().then((r) => setSources(r.items), () => setSources([]));
  }, []);

  const input: CreateBrandInput = {
    name,
    websiteUrl,
    artDirection,
    uploadIds: uploads.map((u) => u.uploadId!).filter(Boolean),
    sourceRequestId: sourceRequestId || undefined,
  };
  const errors = attempted ? { ...serverErrors, ...validateCreateBrandInput(input) } : serverErrors;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setSubmitError(null);
    setServerErrors({});
    setAttempted(true);
    if (busy || failed) {
      setSubmitError(failed ? 'Remove the failed upload first.' : 'Wait for the uploads to finish.');
      return;
    }
    if (Object.keys(validateCreateBrandInput(input)).length) return;
    setSubmitting(true);
    try {
      const { requestId } = await api.createBrand(input);
      navigate(`/requests/${requestId}`);
    } catch (err) {
      if (err instanceof ApiError && err.fields) setServerErrors(err.fields);
      setSubmitError(err instanceof Error ? err.message : 'Something went wrong.');
      setSubmitting(false);
    }
  }

  const used = [websiteUrl.trim() && 'Website', artDirection.trim() && 'Art direction', uploads.length && `${uploads.length} file${uploads.length === 1 ? '' : 's'}`, sourceRequestId && 'A finished video']
    .filter(Boolean)
    .join(', ');
  return (
    <FormPage
      title="New brand"
      intro="Give the studio something to work from. It works out the colours, type and logo, shows you sample frames, and saves the brand only when you approve them. Usually 10–20 minutes."
    >
      <form id="brand-form" className="form" onSubmit={submit} noValidate>
        <FormSection title="The brand">
          <Field label="Name" error={errors.name} hint="How it shows in the brand pickers, e.g. “Acme Events”.">
            <input value={name} onChange={(e) => setName(e.target.value)} name="name" />
          </Field>
        </FormSection>
        <FormSection title="Sources" hint="Any mix of these. The more you give, the closer the first samples will be.">
          {errors.source && <p className="error">{errors.source}</p>}
          <Field label="Website" error={errors.websiteUrl} hint="The studio captures it for colours, type and the logo.">
            <input value={websiteUrl} onChange={(e) => setWebsiteUrl(e.target.value)} name="websiteUrl" placeholder="https://" />
          </Field>
          <Field label="Art direction" error={errors.artDirection} hint="Optional. Palette, type, mood, logo rules, things to avoid.">
            <textarea value={artDirection} onChange={(e) => setArtDirection(e.target.value)} name="artDirection" rows={5} />
          </Field>
          <Uploader
            purpose="brand_asset"
            label="Logos, fonts and reference images"
            hint="Optional. SVG or PNG logos, WOFF2/WOFF/TTF/OTF fonts, screenshots of the look you want."
            accept=".png,.jpg,.jpeg,.gif,.webp,.svg,.woff,.woff2,.ttf,.otf"
            onChange={onUploads}
            error={errors.uploads}
          />
          <Field label="Start from a finished video" error={errors.sourceRequestId} hint="Optional. Use the look of a video the studio already made.">
            <select value={sourceRequestId} onChange={(e) => setSource(e.target.value)} name="sourceRequestId">
              <option value="">None</option>
              {sources.map((s) => (
                <option key={s.requestId} value={s.requestId}>
                  {s.title}
                </option>
              ))}
            </select>
          </Field>
        </FormSection>
      </form>
      <SummaryCard
        kind="brand"
        rows={[
          ['Name', name.trim() || 'Not yet'],
          ['Sources', used || 'Not yet'],
        ]}
        steps={['The studio builds the brand and renders four sample frames.', 'You approve them or ask for changes.', 'Once approved, anyone can pick it for new videos.']}
      >
        {submitError && <p className="error">{submitError}</p>}
        <button type="submit" form="brand-form" className="button primary block" disabled={submitting || busy}>
          {busy ? 'Uploading…' : submitting ? 'Sending…' : 'Make this brand'}
        </button>
      </SummaryCard>
    </FormPage>
  );
}
