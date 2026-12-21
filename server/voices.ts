// Each person's default narration voice, and checking a voice id against the account.
// Owners (OWNER_EMAILS) with no saved default get the house default voice (DEFAULT_VOICE_ID);
// everyone else with no saved default gets no voice preselected and must choose one, so nobody
// narrates in a voice they didn't pick. Used by the web routes, request-service.ts and the MCP tools.

import { eq } from 'drizzle-orm';
import { DEFAULT_VOICE_ID, DEFAULT_VOICE_NAME } from '../shared/constants.js';
import { users } from '../shared/schema.js';
import type { DefaultVoiceDto, VoiceDto } from '../shared/types.js';
import { isOwner } from './config.js';
import type { Db } from './db.js';
import type { ElevenLabs } from './elevenlabs.js';
import { HttpError } from './uploads.js';

export const UNKNOWN_VOICE = "That voice isn't in this ElevenLabs account. Pick one from the voice list.";

/** The voice this person's forms and MCP calls start on, or null when they must choose one. */
export async function defaultVoiceFor(db: Db, owners: Set<string>, user: { id: number; email: string }): Promise<DefaultVoiceDto | null> {
  const [u] = await db.select({ id: users.defaultVoiceId, name: users.defaultVoiceName }).from(users).where(eq(users.id, user.id));
  if (u?.id) return { id: u.id, name: u.name, saved: true };
  return isOwner(owners, user.email) ? { id: DEFAULT_VOICE_ID, name: DEFAULT_VOICE_NAME, saved: false } : null;
}

/**
 * The voices a voice id may be checked against: the live list when ElevenLabs is connected and
 * answered. Null when it can't be checked (not connected, or the list failed to load); then any id
 * is accepted rather than blocking a request.
 */
export async function checkableVoices(elevenLabs: ElevenLabs | null | undefined): Promise<VoiceDto[] | null> {
  if (!elevenLabs?.configured) return null;
  const r = await elevenLabs.voices();
  return r.error ? null : r.voices;
}

/** `ok: false` = the account doesn't have this voice. `name` is the account's name for it when known. */
export async function lookUpVoice(elevenLabs: ElevenLabs | null | undefined, voiceId: string): Promise<{ ok: boolean; name: string | null }> {
  const list = await checkableVoices(elevenLabs);
  if (!list) return { ok: true, name: voiceId === DEFAULT_VOICE_ID ? DEFAULT_VOICE_NAME : null };
  const v = list.find((x) => x.id === voiceId);
  return { ok: !!v, name: v?.name ?? null };
}

/** Saves (or with null clears) a person's default voice. Unknown voice → 400. */
export async function setDefaultVoice(
  db: Db,
  elevenLabs: ElevenLabs | null | undefined,
  user: { id: number },
  voiceId: unknown,
): Promise<{ id: string; name: string | null } | null> {
  if (voiceId === null) {
    await db.update(users).set({ defaultVoiceId: null, defaultVoiceName: null, updatedAt: new Date() }).where(eq(users.id, user.id));
    return null;
  }
  if (typeof voiceId !== 'string' || !voiceId.trim() || voiceId.length > 100) throw new HttpError(400, 'Say which voice to make your default.');
  const id = voiceId.trim();
  const found = await lookUpVoice(elevenLabs, id);
  if (!found.ok) throw new HttpError(400, UNKNOWN_VOICE);
  await db.update(users).set({ defaultVoiceId: id, defaultVoiceName: found.name, updatedAt: new Date() }).where(eq(users.id, user.id));
  return { id, name: found.name };
}
