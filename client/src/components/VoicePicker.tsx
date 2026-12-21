import { useEffect, useRef, useState } from 'react';
import { DEFAULT_VOICE_ID, DEFAULT_VOICE_NAME } from '../../../shared/constants';
import type { DefaultVoiceDto, VoiceDto } from '../../../shared/types';
import { api } from '../api';

// The voice dropdown (§4.5): the ElevenLabs account's voices, loaded by the server
// (cached for an hour), with a button to hear each voice's sample. It starts on the person's own
// default voice; an owner with none saved starts on the house default voice, anyone else with none
// starts on "Choose a voice…". "Make this my default" saves the chosen one.

const FALLBACK: VoiceDto[] = [{ id: DEFAULT_VOICE_ID, name: DEFAULT_VOICE_NAME, category: 'professional', previewUrl: null }];

/** "Sarah - Mature, Reassuring, Confident" → name "Sarah", description "Mature, Reassuring, Confident". */
function split(name: string): { short: string; desc: string | null } {
  const m = /^(.+?)\s+[-–]\s+(.+)$/.exec(name);
  return m ? { short: m[1], desc: m[2] } : { short: name, desc: null };
}

export function VoicePicker({
  voiceId,
  onChange,
  error,
}: {
  voiceId: string;
  onChange: (id: string, name: string) => void;
  error?: string;
}) {
  const [voices, setVoices] = useState<VoiceDto[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [mine, setMine] = useState<DefaultVoiceDto | null>(null);
  const [saving, setSaving] = useState(false);
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const picked = useRef(voiceId);
  picked.current = voiceId;
  const [playing, setPlaying] = useState(false);
  const audio = useRef<HTMLAudioElement | null>(null);

  useEffect(() => {
    let live = true;
    api
      .voices()
      .then((r) => {
        if (!live) return;
        setVoices(r.voices.length ? r.voices : FALLBACK);
        setLoadError(r.error);
        setMine(r.defaultVoice);
        // Preselect the default unless a voice was already chosen.
        if (r.defaultVoice && !picked.current) {
          const v = r.voices.find((x) => x.id === r.defaultVoice!.id);
          onChange(r.defaultVoice.id, v?.name ?? r.defaultVoice.name ?? '');
        }
      })
      .catch((e: Error) => {
        if (!live) return;
        setVoices(FALLBACK);
        setLoadError(e.message);
      });
    return () => {
      live = false;
      audio.current?.pause();
    };
    // Runs once: onChange is the form's stable setter.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function makeDefault() {
    setSaving(true);
    setSaveNote(null);
    try {
      const r = await api.setDefaultVoice(voiceId);
      setMine(r.defaultVoice);
      setSaveNote('Saved as your default voice.');
    } catch (e) {
      setSaveNote((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const list = voices ?? FALLBACK;
  const current = list.find((v) => v.id === voiceId) ?? null;

  function play() {
    if (!current?.previewUrl) return;
    audio.current?.pause();
    if (playing) {
      setPlaying(false);
      return;
    }
    const a = new Audio(current.previewUrl);
    audio.current = a;
    a.onended = () => setPlaying(false);
    a.onerror = () => setPlaying(false);
    setPlaying(true);
    void a.play().catch(() => setPlaying(false));
  }

  const own = list.filter((v) => v.category !== 'premade');
  const stock = list.filter((v) => v.category === 'premade');
  const option = (v: VoiceDto) => {
    const { short, desc } = split(v.name);
    return (
      <option key={v.id} value={v.id}>
        {desc ? `${short} — ${desc}` : short}
      </option>
    );
  };

  return (
    <div className="field">
      <label className="label" htmlFor="voice-select">
        Voice
      </label>
      <span className="hint">From your ElevenLabs account. Press play to hear a sample.</span>
      <div className="voice-row">
        <select
          id="voice-select"
          name="voice"
          value={voiceId}
          disabled={!voices}
          onChange={(e) => {
            audio.current?.pause();
            setPlaying(false);
            setSaveNote(null);
            const v = list.find((x) => x.id === e.target.value);
            onChange(e.target.value, v?.name ?? '');
          }}
        >
          {!voiceId && (
            <option value="" disabled>
              Choose a voice…
            </option>
          )}
          {voiceId && !current && <option value={voiceId}>{voiceId}</option>}
          {own.length > 0 && stock.length > 0 ? (
            <>
              <optgroup label="Our voices">{own.map(option)}</optgroup>
              <optgroup label="Stock voices">{stock.map(option)}</optgroup>
            </>
          ) : (
            list.map(option)
          )}
        </select>
        <button
          type="button"
          className="button"
          onClick={play}
          disabled={!current?.previewUrl}
          aria-label={playing ? 'Stop the sample' : 'Play a sample'}
          title={current?.previewUrl ? undefined : 'No sample for this voice'}
          data-testid="voice-sample"
        >
          {playing ? '■ Stop' : '▶ Sample'}
        </button>
      </div>
      {voices && !voiceId && !mine && (
        <span className="hint">Pick the voice that narrates your video. Play a few samples, then save your favourite as your default.</span>
      )}
      {voices && voiceId && mine?.id !== voiceId && (
        <span className="hint">
          <button type="button" className="button" onClick={makeDefault} disabled={saving} data-testid="voice-make-default">
            {saving ? 'Saving…' : 'Make this my default voice'}
          </button>
        </span>
      )}
      {voices && voiceId && mine?.saved && mine.id === voiceId && !saveNote && <span className="hint">Your default voice.</span>}
      {saveNote && <span className="hint" role="status">{saveNote}</span>}
      {!voices && <span className="hint">Loading voices…</span>}
      {loadError && <span className="hint">{loadError}</span>}
      {error && <span className="error">{error}</span>}
    </div>
  );
}
