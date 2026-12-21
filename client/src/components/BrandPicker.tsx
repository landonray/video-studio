import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { CUSTOM_BRAND, CUSTOM_BRAND_LABEL, type VideoKind } from '../../../shared/constants';
import type { BrandChoice } from '../../../shared/types';
import { api } from '../api';
import { Field } from './Field';

/** The saved brands the forms can pick (active, with an approved version). Undefined while loading. */
export function useBrandChoices(): BrandChoice[] | undefined {
  const [choices, setChoices] = useState<BrandChoice[] | undefined>(undefined);
  useEffect(() => {
    let live = true;
    api
      .brandChoices()
      .then((r) => live && setChoices(r.items))
      .catch(() => live && setChoices(undefined));
    return () => {
      live = false;
    };
  }, []);
  return choices;
}

export function brandLabel(choices: BrandChoice[] | undefined, slug: string): string {
  if (slug === CUSTOM_BRAND) return CUSTOM_BRAND_LABEL;
  return choices?.find((b) => b.slug === slug)?.name ?? slug;
}

/** A brand dropdown for one kind of video. Only brands that work for it are listed (shorts need a captions style). */
export function BrandSelect({
  kind,
  value,
  onChange,
  choices,
  error,
}: {
  kind: VideoKind;
  value: string;
  onChange: (slug: string) => void;
  choices: BrandChoice[] | undefined;
  error?: string;
}) {
  const usable = (choices ?? []).filter((b) => b.kinds.includes(kind));
  // If the current pick isn't usable here (e.g. retired since), fall back to the first one that is.
  useEffect(() => {
    if (!choices || value === CUSTOM_BRAND || usable.some((b) => b.slug === value)) return;
    if (usable[0]) onChange(usable[0].slug);
  }, [choices, value, usable, onChange]);
  const hint =
    kind === 'shorts' ? (
      <>Only brands with a captions style are listed. <Link to="/brands">Manage brands</Link></>
    ) : (
      <Link to="/brands">Manage brands</Link>
    );
  return (
    <Field label="Brand" error={error} hint={hint}>
      <select value={value} onChange={(e) => onChange(e.target.value)} name="brand" disabled={!choices}>
        {!choices && <option value={value}>Loading…</option>}
        {usable.map((b) => (
          <option key={b.slug} value={b.slug}>
            {b.name}
            {b.official ? '' : ' (team brand)'}
            {b.private ? ' (private)' : ''}
          </option>
        ))}
        {kind === 'explainer' && choices && <option value={CUSTOM_BRAND}>{CUSTOM_BRAND_LABEL}</option>}
      </select>
    </Field>
  );
}
