import type { BrandChoice } from '../shared/types';
import { describe, expect, it } from 'vitest';
import { GB, MB } from '../shared/constants';
import {
  validateExplainerInput,
  validateShortsInput,
  validateUploadCount,
  validateUploadFile,
} from '../shared/validation';

// What the database offers after the seed migration (saved brands).
const BRAND_CHOICES: BrandChoice[] = [
  { slug: 'example', name: 'Example', official: true, kinds: ['explainer', 'narrated_slides', 'shorts'] },
  { slug: 'night', name: 'Night', official: true, kinds: ['explainer', 'narrated_slides'] },
];

describe('validateUploadFile', () => {
  it('accepts images for explainer assets and rejects other types', () => {
    expect(validateUploadFile('explainer_asset', 'Logo.PNG', 1000)).toBeNull();
    expect(validateUploadFile('explainer_asset', 'shot.jpeg', 1000)).toBeNull();
    expect(validateUploadFile('explainer_asset', 'clip.mp4', 1000)).toMatch(/isn't allowed/);
    expect(validateUploadFile('explainer_asset', 'noext', 1000)).toMatch(/isn't allowed/);
  });

  it('caps images at 50 MB', () => {
    expect(validateUploadFile('explainer_asset', 'big.png', 50 * MB)).toBeNull();
    expect(validateUploadFile('explainer_asset', 'big.png', 50 * MB + 1)).toMatch(/too big/);
  });

  it('accepts mp4/mov up to 10 GB for shorts and nothing else', () => {
    expect(validateUploadFile('shorts_source', 'webinar.MOV', 3 * GB)).toBeNull();
    expect(validateUploadFile('shorts_source', 'webinar.mp4', 10 * GB)).toBeNull();
    expect(validateUploadFile('shorts_source', 'webinar.mp4', 10 * GB + 1)).toMatch(/too big/);
    expect(validateUploadFile('shorts_source', 'webinar.mkv', 1000)).toMatch(/isn't allowed/);
    expect(validateUploadFile('shorts_source', 'still.png', 1000)).toMatch(/isn't allowed/);
  });

  it('rejects empty files, missing names and unknown purposes', () => {
    expect(validateUploadFile('shorts_source', 'a.mp4', 0)).toMatch(/empty/);
    expect(validateUploadFile('shorts_source', 'a.mp4', null)).toMatch(/empty/);
    expect(validateUploadFile('shorts_source', '', 10)).toMatch(/no name/);
    expect(validateUploadFile('avatar', 'a.mp4', 10)).toMatch(/Unknown/);
    expect(validateUploadFile(undefined, 'a.mp4', 10)).toMatch(/Unknown/);
  });
});

describe('validateUploadCount', () => {
  it('allows 0–20 explainer assets', () => {
    expect(validateUploadCount('explainer_asset', 0)).toBeNull();
    expect(validateUploadCount('explainer_asset', 20)).toBeNull();
    expect(validateUploadCount('explainer_asset', 21)).toMatch(/20/);
  });
  it('requires exactly one shorts source', () => {
    expect(validateUploadCount('shorts_source', 0)).toMatch(/Upload the source video/);
    expect(validateUploadCount('shorts_source', 1)).toBeNull();
    expect(validateUploadCount('shorts_source', 2)).toMatch(/just one/);
  });
});

describe('request forms', () => {
  const explainer = {
    title: 'Nova launch',
    message: 'Show what Nova does',
    lengthSeconds: 60,
    aspect: '16:9' as const,
    brand: 'example' as const,
    voiceId: 'nPczCjzI2devNBz1zQrb',
    captureUrl: 'https://example.com',
    skipStoryboard: false,
    uploadIds: [],
  };

  it('accepts a complete explainer', () => {
    expect(validateExplainerInput(explainer)).toEqual({});
  });

  it('requires title, message, and a URL or script', () => {
    const errors = validateExplainerInput({ ...explainer, title: ' ', message: '', captureUrl: '' });
    expect(Object.keys(errors).sort()).toEqual(['message', 'source', 'title']);
  });

  it('rejects odd lengths, formats, brands and non-http URLs', () => {
    const errors = validateExplainerInput({
      ...explainer,
      lengthSeconds: 45,
      aspect: '1:1' as never,
      brand: 'acme' as never,
      captureUrl: 'javascript:alert(1)',
    }, BRAND_CHOICES);
    expect(Object.keys(errors).sort()).toEqual(['aspect', 'brand', 'captureUrl', 'lengthSeconds']);
  });

  it('needs a script mode when a script is given', () => {
    expect(validateExplainerInput({ ...explainer, script: 'Hello', scriptMode: undefined })).toHaveProperty('scriptMode');
    expect(validateExplainerInput({ ...explainer, script: 'Hello', scriptMode: 'word_for_word' })).toEqual({});
  });

  it('shorts need a title, a brand with a captions style, a framing choice and one video', () => {
    expect(validateShortsInput({ title: 'Webinar', brand: 'example', framing: 'speaker', uploadIds: ['a'] }, BRAND_CHOICES)).toEqual({});
    expect(validateShortsInput({ title: 'Webinar', brand: 'example', framing: 'slides', uploadIds: ['a'] }, BRAND_CHOICES)).toEqual({});
    expect(validateShortsInput({ title: 'Webinar', brand: 'night', framing: 'slides', uploadIds: ['a'] }, BRAND_CHOICES).brand).toMatch(/no captions style/);
    expect(Object.keys(validateShortsInput({ title: '', brand: 'night', framing: 'wide' as never, uploadIds: [] }, BRAND_CHOICES)).sort()).toEqual([
      'brand',
      'framing',
      'title',
      'uploads',
    ]);
  });
});
