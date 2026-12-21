import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildExplainerBrief, buildNarratedSlidesBrief, buildShortsBrief, buildStartMessage, sessionName, voModeFor } from '../server/jobs/brief';

const fixtures = path.join(import.meta.dirname, 'fixtures', 'phase0');
const frontMatter = (doc: string) => /^---\n[\s\S]*?\n---\n/.exec(doc)![0];

const phase0Input = {
  jobId: 'test-explainer-001',
  title: 'Lead alerts teaser',
  message: 'Example now texts you the moment a new lead arrives, so you can call while they are still interested',
  audience: null,
  lengthSeconds: 15,
  aspect: '16:9',
  brand: 'example',
  voiceId: 'nPczCjzI2devNBz1zQrb',
  voiceName: 'Brian',
  captureUrl: null,
  script: "New leads don't wait, and now you don't have to either…",
  scriptMode: 'word_for_word',
  skipStoryboard: false,
  requester: { name: 'Alex', email: 'alex@example.com' },
  assetPaths: [],
};

describe('explainer BRIEF.md', () => {
  it('has exactly the front matter of the Phase 0 brief that ran successfully, plus the voice lines runner/scripts/voice.mjs reads', () => {
    const fixture = readFileSync(path.join(fixtures, 'explainer', 'BRIEF.md'), 'utf8');
    const voiceLines =
      'voice_id: nPczCjzI2devNBz1zQrb\nvoice_model: eleven_v4\n' +
      'voice_settings: {"stability":0.5,"similarity_boost":0.8,"style":0,"use_speaker_boost":true}\n' +
      'voice_direction: "[calm, relaxed, conversational]"\n';
    expect(frontMatter(buildExplainerBrief(phase0Input))).toBe(frontMatter(fixture).replace(/---\n$/, `${voiceLines}---\n`));
  });

  it('maps each format to the destination and size the skill expects', () => {
    const fm = (aspect: string) => frontMatter(buildExplainerBrief({ ...phase0Input, aspect }));
    expect(fm('16:9')).toContain('destination: youtube\naspect: 1920x1080\n');
    expect(fm('9:16')).toContain('destination: reels\naspect: 1080x1920\n');
    expect(fm('4:5')).toContain('destination: facebook\naspect: 1080x1350\n');
  });

  it('turns "skip the storyboard stop" into storyboard: no', () => {
    expect(buildExplainerBrief({ ...phase0Input, skipStoryboard: true })).toContain('\nstoryboard: no\n');
    expect(buildExplainerBrief(phase0Input)).toContain('\nstoryboard: yes\n');
  });

  it('sets vo_mode from the script choice', () => {
    expect(voModeFor('words', 'word_for_word')).toBe('verbatim');
    expect(voModeFor('words', 'tighten')).toBe('restructured');
    expect(voModeFor(null, null)).toBe('none');
    expect(voModeFor('   ', 'tighten')).toBe('none');
  });

  it('lists capture URL, assets, requester and a 2-minute length', () => {
    const doc = buildExplainerBrief({
      ...phase0Input,
      lengthSeconds: 120,
      captureUrl: 'https://example.com/nova',
      assetPaths: ['assets/01-shot.png', 'assets/02-logo.svg'],
      audience: 'Agency owners',
    });
    expect(doc).toContain('\nlength: 120s\n');
    expect(doc).toContain('\ncapture: https://example.com/nova\n');
    expect(doc).toContain('## Assets\n\n- assets/01-shot.png\n- assets/02-logo.svg\n');
    expect(doc).toContain('- Requested by: Alex (alex@example.com)');
    expect(doc).toContain('Audience: Agency owners.');
  });

  it('keeps the message one safe YAML line even with quotes and line breaks', () => {
    const doc = buildExplainerBrief({ ...phase0Input, message: 'Say "hi"\nto: everyone' });
    expect(doc).toContain('message: "Say \\"hi\\" to: everyone"\n');
  });
});

describe('voice delivery profile in the brief', () => {
  const slides = {
    jobId: 'r1',
    title: 'Deck',
    brand: 'example',
    aspect: '16:9',
    voiceId: 'nPczCjzI2devNBz1zQrb',
    voiceName: 'Brian',
    captions: true,
    music: true,
    slideCount: 2,
    requester: { name: null, email: 'a@b.c' },
  };

  it("gives Brian's explainers and narrated slides the calm settings and the direction tag", () => {
    for (const fm of [frontMatter(buildExplainerBrief(phase0Input)), frontMatter(buildNarratedSlidesBrief(slides))]) {
      const line = /^voice_settings: (.*)$/m.exec(fm)![1];
      expect(JSON.parse(line)).toEqual({ stability: 0.5, similarity_boost: 0.8, style: 0, use_speaker_boost: true });
      expect(fm).toContain('\nvoice_direction: "[calm, relaxed, conversational]"\n');
    }
  });

  it('adds nothing for other voices, so they keep their saved ElevenLabs defaults', () => {
    const other = { voiceId: 'EXAVITQu4vr4xnSDxMaL', voiceName: 'Sarah' };
    for (const fm of [frontMatter(buildExplainerBrief({ ...phase0Input, ...other })), frontMatter(buildNarratedSlidesBrief({ ...slides, ...other }))]) {
      expect(fm).toContain('\nvoice_id: EXAVITQu4vr4xnSDxMaL\nvoice_model: eleven_v4\n');
      expect(fm).not.toMatch(/voice_settings|voice_direction/);
    }
  });
});

describe('shorts BRIEF.md', () => {
  const input = {
    jobId: 'r9',
    title: 'WordPress webinar',
    brand: 'example',
    framing: 'slides' as const,
    sourcePath: 'source/webinar wordpress.mp4',
    guidance: 'Pick 3 about pricing',
    requester: { name: 'Casey', email: 'casey@example.com' },
  };

  it('carries what the shorts script reads: workflow, framing, brand and the source path', () => {
    const doc = buildShortsBrief(input);
    expect(frontMatter(doc)).toBe(
      ['---', 'workflow: shorts', 'framing: slides', 'brand: example', 'source: "source/webinar wordpress.mp4"', 'aspect: 1080x1920', 'captions: yes', '---', ''].join('\n'),
    );
    expect(doc).toContain('## Guidance\n\nPick 3 about pricing\n');
    expect(doc).toContain('- Requested by: Casey (casey@example.com)');
    expect(doc).toContain('no slide text is cut off');
    expect(doc).not.toMatch(/video.?os|repurpose/i);
  });

  it('falls back to the default guidance and describes speaker framing', () => {
    const doc = buildShortsBrief({ ...input, framing: 'speaker', guidance: '  ' });
    expect(doc).toContain('framing: speaker\n');
    expect(doc).toContain('## Guidance\n\nbest 5–10\n');
    expect(doc).toContain('Crop to 9:16 around the person speaking.');
  });
});

describe('start message', () => {
  it('matches the message format the Phase 0 sessions followed', () => {
    expect(
      buildStartMessage({
        kind: 'shorts',
        jobId: 'test-shorts-001',
        jobDir: '/Users/example/VideoStudio/jobs/test-shorts-001',
        framing: 'slides',
        notes: 'This is a pipeline test on a 6-minute slice. Pick the best 2 moments only.',
      }),
    ).toBe(
      "[Video Studio] NEW JOB\nKIND: shorts\nJOB_ID: test-shorts-001\nJOB_DIR: /Users/example/VideoStudio/jobs/test-shorts-001\nFRAMING: slides\n\nFollow this project's CLAUDE.md (the runner rules) exactly. Start by writing status.json.\n\nRequester notes: This is a pipeline test on a 6-minute slice. Pick the best 2 moments only.",
    );
  });

  it('has no FRAMING line for explainers', () => {
    const m = buildStartMessage({ kind: 'explainer', jobId: 'x', jobDir: '/j', notes: 'n' });
    expect(m).not.toContain('FRAMING');
    expect(m.startsWith('[Video Studio] NEW JOB\nKIND: explainer\nJOB_ID: x\nJOB_DIR: /j\n\n')).toBe(true);
  });

  it('adds MEDIA_HOST after the job lines when sessions run on another Mac, and only then', () => {
    const remote = buildStartMessage({ kind: 'shorts', jobId: 'x', jobDir: '/j', framing: 'speaker', mediaHost: 'media-mac', notes: 'n' });
    expect(remote.startsWith('[Video Studio] NEW JOB\nKIND: shorts\nJOB_ID: x\nJOB_DIR: /j\nFRAMING: speaker\nMEDIA_HOST: media-mac\n\n')).toBe(true);
    expect(buildStartMessage({ kind: 'explainer', jobId: 'x', jobDir: '/j', mediaHost: null, notes: 'n' })).not.toContain('MEDIA_HOST');
  });

  it('names sessions "Video: <title> (<job-id>)" within Mission Control\'s 120 characters', () => {
    expect(sessionName('Nova launch', 'abc123')).toBe('Video: Nova launch (abc123)');
    const long = sessionName('x'.repeat(300), 'abc123');
    expect(long.length).toBeLessThanOrEqual(120);
    expect(long.endsWith('… (abc123)')).toBe(true);
  });
});
