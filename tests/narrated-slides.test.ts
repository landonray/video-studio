// Narrated slides, app side (spec §3.4b, §4.3b): splitting a pasted script, form validation,
// reading decks (real pdftoppm / LibreOffice, local only), the voice list, and the brief.
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { splitTalkTrack, splitTalkTrackDetailed, validateNarratedSlidesInput } from '../shared/validation';
import { convertDeck, notesFromXml } from '../server/decks';
import { createElevenLabs, sortVoices } from '../server/elevenlabs';
import { buildNarratedSlidesBrief, estimateSeconds, joinTalkTrack, talkTrackJson } from '../server/jobs/brief';

const FIXTURES = path.join(import.meta.dirname, '..', 'e2e', 'fixtures');
const tools = { soffice: process.env.SOFFICE_BIN || 'soffice', pdftoppm: process.env.PDFTOPPM_BIN || 'pdftoppm' };

describe('splitting a pasted talk track', () => {
  it('splits on "Slide N:" lines, keeping text after the colon and following lines', () => {
    const script = 'Slide 1: Welcome to Example.\nSlide 2:\nFirst, capture every lead.\nWith forms.\n\nslide 4 - Finally, see what works.';
    expect(splitTalkTrack(script, 4)).toEqual(['Welcome to Example.', 'First, capture every lead.\nWith forms.', '', 'Finally, see what works.']);
  });

  it('splits on --- lines', () => {
    expect(splitTalkTrack('One.\n---\nTwo.\n---\n---\nFour.', 4)).toEqual(['One.', 'Two.', '', 'Four.']);
  });

  it('treats "Slide 3 shows…" as narration, not a marker, and ignores slides past the end', () => {
    expect(splitTalkTrack('Slide 1: Look at this.\nSlide 3 shows the pricing.\nSlide 9: Extra.', 2)).toEqual(['Look at this.\nSlide 3 shows the pricing.', '']);
  });

  it('numbered headings mark slides; title, notes and Part headings are not narration (Alex\'s AEO script, 2026-10-22)', () => {
    const script = [
      '# Example AEO — Talk Script', '', 'Oct 21, 2026 · @Someone', '',
      'Each heading below matches a slide; the **LLM Gateway** is a tool I use.', '',
      '## Part 1 · What it is', '',
      '### 1 · Cover — Example AEO', '', 'More buyers start with ChatGPT.', '', 'I built a tool.', '',
      '### 2 · Why it matters', '', 'HubSpot appears in half of all answers. *Pause.* That\'s the part AI decides.', '',
      '## Part 2 · How we use it', '', 'Section intro nobody narrates.', '',
      '### 3. Setup', '', 'Restart after a change. *If asked:* most searches show no Overview. Then **paste** your *own* site.',
    ].join('\n');
    expect(splitTalkTrackDetailed(script, 3)).toEqual({
      found: true,
      texts: [
        'More buyers start with ChatGPT.\n\nI built a tool.',
        'HubSpot appears in half of all answers. That\'s the part AI decides.',
        'Restart after a change. Then paste your own site.',
      ],
    });
  });

  it('one unnumbered heading per slide works in order; otherwise nothing is recognised', () => {
    expect(splitTalkTrack('# Deck\n## Hello\nHi there.\n## Pricing\nIt costs less.', 2)).toEqual(['Hi there.', 'It costs less.']);
    expect(splitTalkTrackDetailed('Just one passage.\n\nAnd another.', 3)).toEqual({ found: false, texts: ['Just one passage.\n\nAnd another.', '', ''] });
  });

  it('with no markers, everything goes to slide 1; Markdown headings work as markers', () => {
    expect(splitTalkTrack('Just one passage.', 3)).toEqual(['Just one passage.', '', '']);
    expect(splitTalkTrack('## Slide 2\nHello\n**Slide 1:** Hi', 2)).toEqual(['Hi', 'Hello']);
  });
});

describe('narrated slides form validation', () => {
  const ok = { title: 'Deck', look: 'exact' as const, voiceId: 'v', aspect: '16:9' as const, captions: false, music: true, talkTrack: ['Hi', ''], uploadIds: ['abc'] };
  it('accepts a complete request', () => expect(validateNarratedSlidesInput(ok, 2)).toEqual({}));
  it('needs one box per slide and at least one narration', () => {
    expect(validateNarratedSlidesInput({ ...ok, talkTrack: ['Hi'] }, 2).talkTrack).toMatch(/Every slide/);
    expect(validateNarratedSlidesInput({ ...ok, talkTrack: ['', ' '] }, 2).talkTrack).toMatch(/at least one slide/);
  });
  it('needs the deck, a title, a look and a format', () => {
    const e = validateNarratedSlidesInput({ ...ok, title: ' ', look: 'other' as never, aspect: '1:1' as never, uploadIds: [] });
    expect(Object.keys(e).sort()).toEqual(['aspect', 'look', 'title', 'uploads']);
    expect(e.uploads).toBe('Upload the deck.');
  });
});

describe('reading decks', () => {
  it('turns a PDF into one 1920-wide PNG per page', async () => {
    const work = path.join(mkdtempSync(path.join(os.tmpdir(), 'vs-deck-')), 'd');
    const m = await convertDeck({ src: path.join(FIXTURES, 'test-deck.pdf'), ext: 'pdf', workDir: work, tools });
    expect(m).toEqual({
      source: 'pdf',
      slides: [1, 2, 3, 4].map((n) => ({ slide: n, file: `0${n}.png`, notes: '' })),
    });
    // Cached: a second read returns the same without converting again.
    expect(await convertDeck({ src: '/does/not/exist', ext: 'pdf', workDir: work, tools })).toEqual(m);
  });

  it('turns a PowerPoint into slides and reads its speaker notes in order', async () => {
    const work = path.join(mkdtempSync(path.join(os.tmpdir(), 'vs-deck-')), 'd');
    const m = await convertDeck({ src: path.join(FIXTURES, 'test-deck.pptx'), ext: 'pptx', workDir: work, tools });
    expect(m.source).toBe('pptx');
    expect(m.slides.map((s) => s.notes)).toEqual([
      'Welcome to Example. This is a short tour in four slides.',
      'First, capture every lead with forms and landing pages that sync straight into your account.',
      'Next, follow up automatically. Campaigns send the right message at the right moment.',
      'Finally, see what works, with reports that tie every sale back to its source.',
    ]);
  }, 120_000);

  it('refuses a file that is not a real PDF, in plain words', async () => {
    const work = path.join(mkdtempSync(path.join(os.tmpdir(), 'vs-deck-')), 'd');
    await expect(convertDeck({ src: path.join(FIXTURES, 'screenshot-1.png'), ext: 'pdf', workDir: work, tools })).rejects.toThrow(/couldn't read this file/);
  });

  it('reads only the notes body, not the slide-number placeholder', () => {
    const xml =
      '<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldImg"/></p:nvPr></p:nvSpPr></p:sp>' +
      '<p:sp><p:nvSpPr><p:nvPr><p:ph type="body" idx="1"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>Say this &amp; that</a:t></a:r></a:p><a:p><a:r><a:t>Second line</a:t></a:r></a:p></p:txBody></p:sp>' +
      '<p:sp><p:nvSpPr><p:nvPr><p:ph type="sldNum"/></p:nvPr></p:nvSpPr><p:txBody><a:p><a:r><a:t>3</a:t></a:r></a:p></p:txBody></p:sp>';
    expect(notesFromXml(xml)).toBe('Say this & that\nSecond line');
  });
});

describe('the voice list', () => {
  const body = {
    voices: [
      { voice_id: 'b', name: 'Bill - Wise', category: 'premade', preview_url: 'https://x/b.mp3' },
      { voice_id: 'r', name: 'Rowan', category: 'professional', preview_url: 'https://x/r.mp3' },
      { voice_id: 'nPczCjzI2devNBz1zQrb', name: 'Brian', category: 'professional', preview_url: 'https://x/l.mp3' },
    ],
  };
  it('lists Brian first, then our voices, then stock voices, and caches for an hour', async () => {
    let calls = 0;
    let now = 0;
    const el = createElevenLabs({
      apiKey: 'k',
      baseUrl: 'https://el.test',
      now: () => now,
      fetchImpl: (async () => {
        calls++;
        return new Response(JSON.stringify(body), { status: 200 });
      }) as typeof fetch,
    });
    const r = await el.voices();
    expect(r.voices.map((v) => v.id)).toEqual(['nPczCjzI2devNBz1zQrb', 'r', 'b']);
    expect(r.voices[0]).toEqual({ id: 'nPczCjzI2devNBz1zQrb', name: 'Brian', category: 'professional', previewUrl: 'https://x/l.mp3' });
    now += 59 * 60_000;
    await el.voices();
    expect(calls).toBe(1);
    now += 2 * 60_000;
    await el.voices();
    expect(calls).toBe(2);
  });

  it('never breaks the form: on an error it offers the default voice and says why', async () => {
    const el = createElevenLabs({ apiKey: 'k', baseUrl: 'https://el.test', fetchImpl: (async () => new Response('no', { status: 500 })) as typeof fetch });
    const r = await el.voices();
    expect(r.voices.map((v) => v.name)).toEqual(['Brian']);
    expect(r.error).toMatch(/Couldn't load the voice list/);
  });

  it('sorts stably by name within a group', () => {
    expect(sortVoices([
      { id: '2', name: 'Zed', category: 'premade', previewUrl: null },
      { id: '1', name: 'Amy', category: 'premade', previewUrl: null },
    ]).map((v) => v.name)).toEqual(['Amy', 'Zed']);
  });
});

describe('the narrated-slides brief', () => {
  const track = [
    { slide: 1, text: 'Welcome to Example.' },
    { slide: 2, text: '' },
    { slide: 3, text: 'See what works.' },
  ];
  it('names the voice, model, format, captions and music', () => {
    const b = buildNarratedSlidesBrief({
      jobId: 'j1', title: 'Deck', brand: 'example', aspect: '9:16', voiceId: 'EXAV', voiceName: 'Sarah', captions: true, music: false, slideCount: 3,
      requester: { name: 'Casey', email: 'casey@x.com' },
    });
    expect(b).toContain('---\nworkflow: narrated-slides\nbrand: example\nformat: "9:16"\naspect: 1080x1920\nslides: 3\nvoice: "ElevenLabs Sarah (EXAV), model eleven_v4"\nvoice_id: EXAV\nvoice_model: eleven_v4\ncaptions: yes\nmusic: no\n---');
    expect(b).toContain('- slides/01.png … slides/03.png');
    expect(b).toContain('fit each slide over a blurred copy');
    expect(b).toContain('Requested by: Casey (casey@x.com)');
  });
  it('writes talk-track.json and the verbatim script for the redesign path', () => {
    expect(JSON.parse(talkTrackJson(track)).slides[1]).toEqual({ slide: 2, image: 'slides/02.png', text: '' });
    expect(joinTalkTrack(track)).toBe('Welcome to Example.\n\nSee what works.');
    expect(estimateSeconds(track)).toBe(15); // short decks still get the minimum
  });
});
