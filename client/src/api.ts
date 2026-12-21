import type {
  ActionInput,
  AlertDto,
  BrandChoice,
  BrandDetailDto,
  BrandSourceDto,
  BrandSummaryDto,
  DeckDto,
  GalleryItemDto,
  MeResponse,
  DefaultVoiceDto,
  RequestDetail,
  RequestSummary,
  VoiceListResponse,
} from '../../shared/types';

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public fields?: Record<string, string>,
  ) {
    super(message);
  }
}

async function call<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) window.dispatchEvent(new Event('vs:auth-changed'));
    throw new ApiError(res.status, body.message ?? `Request failed (${res.status})`, body.fields);
  }
  return body as T;
}

export const api = {
  me: () => call<MeResponse>('/api/me'),
  logout: () => call<{ ok: true }>('/auth/logout', { method: 'POST' }),
  listRequests: (opts: { scope: 'mine' | 'everyone'; needsAction: boolean }) =>
    call<{ items: RequestSummary[] }>(
      `/api/requests?scope=${opts.scope}${opts.needsAction ? '&needsAction=1' : ''}`,
    ),
  getRequest: (id: string) => call<RequestDetail>(`/api/requests/${encodeURIComponent(id)}`),
  createExplainer: (body: unknown) =>
    call<{ id: string }>('/api/requests/explainer', { method: 'POST', body: JSON.stringify(body) }),
  createShorts: (body: unknown) =>
    call<{ id: string }>('/api/requests/shorts', { method: 'POST', body: JSON.stringify(body) }),
  createNarratedSlides: (body: unknown) =>
    call<{ id: string }>('/api/requests/narrated-slides', { method: 'POST', body: JSON.stringify(body) }),
  readDeck: (uploadId: string) => call<DeckDto>(`/api/decks/${encodeURIComponent(uploadId)}`, { method: 'POST' }),
  splitTalkTrack: (uploadId: string, script: string) =>
    call<{ texts: string[] }>(`/api/decks/${encodeURIComponent(uploadId)}/split`, { method: 'POST', body: JSON.stringify({ script }) }),
  voices: () => call<VoiceListResponse>('/api/voices'),
  setDefaultVoice: (voiceId: string | null) =>
    call<{ ok: true; defaultVoice: DefaultVoiceDto | null }>('/api/voices/default', { method: 'PUT', body: JSON.stringify({ voiceId }) }),
  comment: (id: string, text: string) =>
    call<{ id: number }>(`/api/requests/${encodeURIComponent(id)}/comments`, { method: 'POST', body: JSON.stringify({ text }) }),
  gallery: (q: string) => call<{ items: GalleryItemDto[] }>(`/api/gallery${q.trim() ? `?q=${encodeURIComponent(q.trim())}` : ''}`),
  alerts: () => call<{ alerts: AlertDto[] }>('/api/alerts'),
  dismissAlert: (id: number) => call<{ ok: true }>(`/api/alerts/${id}/dismiss`, { method: 'POST' }),
  setPrivate: (id: string, makePrivate: boolean) =>
    call<{ ok: true; private: boolean }>(`/api/requests/${encodeURIComponent(id)}/visibility`, {
      method: 'POST',
      body: JSON.stringify({ private: makePrivate }),
    }),
  brandChoices: () => call<{ items: BrandChoice[] }>('/api/brands/choices'),
  brands: () => call<{ items: BrandSummaryDto[] }>('/api/brands'),
  brand: (slug: string) => call<BrandDetailDto>(`/api/brands/${encodeURIComponent(slug)}`),
  brandSources: () => call<{ items: BrandSourceDto[] }>('/api/brands/sources'),
  createBrand: (body: unknown) => call<{ slug: string; requestId: string }>('/api/brands', { method: 'POST', body: JSON.stringify(body) }),
  editBrand: (slug: string, body: unknown) =>
    call<{ slug: string; requestId: string }>(`/api/brands/${encodeURIComponent(slug)}/edit`, { method: 'POST', body: JSON.stringify(body) }),
  setBrandOfficial: (slug: string, official: boolean) =>
    call<{ ok: true }>(`/api/brands/${encodeURIComponent(slug)}/official`, { method: 'POST', body: JSON.stringify({ official }) }),
  setBrandPrivate: (slug: string, makePrivate: boolean) =>
    call<{ ok: true; private: boolean }>(`/api/brands/${encodeURIComponent(slug)}/visibility`, {
      method: 'POST',
      body: JSON.stringify({ private: makePrivate }),
    }),
  setBrandRetired: (slug: string, retired: boolean) =>
    call<{ ok: true }>(`/api/brands/${encodeURIComponent(slug)}/retire`, { method: 'POST', body: JSON.stringify({ retired }) }),
  act: (id: string, action: ActionInput) =>
    call<{ ok: true; approvalId?: string }>(`/api/requests/${encodeURIComponent(id)}/actions`, {
      method: 'POST',
      body: JSON.stringify(action),
    }),
};
