// ElevenLabs, server-side only (the key never reaches the browser). Two read-only calls, neither of
// which spends credits: the account's voices for the voice dropdown (spec §4.5, cached for an
// hour) and the subscription's monthly character usage for the spending alerts (spec §4.6).

import { DEFAULT_VOICE_ID, DEFAULT_VOICE_NAME } from '../shared/constants.js';
import type { VoiceDto, VoicesResponse } from '../shared/types.js';

export interface Usage {
  /** Credits (characters) used this billing period. */
  count: number;
  /** The plan's monthly credits. */
  limit: number;
  /** When the count resets (unix seconds); identifies the billing period. */
  resetUnix: number | null;
  tier: string | null;
}

export interface ElevenLabs {
  configured: boolean;
  voices(): Promise<VoicesResponse>;
  usage(): Promise<Usage>;
}

export interface ElevenLabsOptions {
  apiKey: string;
  baseUrl: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  cacheMs?: number;
}

const HOUR = 60 * 60_000;

const DEFAULT_VOICE: VoiceDto = { id: DEFAULT_VOICE_ID, name: DEFAULT_VOICE_NAME, category: 'professional', previewUrl: null };

/** Cloned and professional voices (the team's own) first, with the house default voice at the very top, then the stock ones, each A–Z. */
export function sortVoices(list: VoiceDto[]): VoiceDto[] {
  const rank = (v: VoiceDto) => (v.id === DEFAULT_VOICE_ID ? 0 : v.category === 'premade' ? 2 : 1);
  return [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

export function createElevenLabs(o: ElevenLabsOptions): ElevenLabs {
  const doFetch = o.fetchImpl ?? fetch;
  const now = o.now ?? Date.now;
  const cacheMs = o.cacheMs ?? HOUR;
  let cached: { at: number; voices: VoiceDto[] } | null = null;

  async function get(pathname: string): Promise<unknown> {
    if (!o.apiKey) throw new Error('ELEVENLABS_API_KEY is not set.');
    const res = await doFetch(`${o.baseUrl}${pathname}`, {
      headers: { 'xi-api-key': o.apiKey, Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`ElevenLabs answered ${res.status} to ${pathname}.`);
    return res.json();
  }

  return {
    configured: !!o.apiKey,

    async voices() {
      if (cached && now() - cached.at < cacheMs) return { voices: cached.voices, error: null };
      try {
        const body = (await get('/v1/voices')) as { voices?: Record<string, unknown>[] };
        const list = (body.voices ?? [])
          .filter((v) => typeof v.voice_id === 'string' && typeof v.name === 'string')
          .map((v) => ({
            id: v.voice_id as string,
            name: (v.name as string).trim(),
            category: typeof v.category === 'string' ? v.category : null,
            previewUrl: typeof v.preview_url === 'string' && /^https:\/\//.test(v.preview_url) ? v.preview_url : null,
          }));
        if (!list.some((v) => v.id === DEFAULT_VOICE_ID)) list.push(DEFAULT_VOICE);
        cached = { at: now(), voices: sortVoices(list) };
        return { voices: cached.voices, error: null };
      } catch (err) {
        // Never block the form: offer the last good list, or at least the default voice.
        return {
          voices: cached?.voices ?? [DEFAULT_VOICE],
          error: `Couldn't load the voice list from ElevenLabs (${(err as Error).message}).`,
        };
      }
    },

    async usage() {
      const s = (await get('/v1/user/subscription')) as Record<string, unknown>;
      const count = Number(s.character_count);
      const limit = Number(s.character_limit);
      if (!Number.isFinite(count) || !Number.isFinite(limit) || limit <= 0) {
        throw new Error('ElevenLabs returned no usable credit numbers.');
      }
      const reset = Number(s.next_character_count_reset_unix);
      return { count, limit, resetUnix: Number.isFinite(reset) && reset > 0 ? reset : null, tier: typeof s.tier === 'string' ? s.tier : null };
    },
  };
}
