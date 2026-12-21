// Long, fully directed explainers: narration extraction, the length a script works out to (the same
// number in the browser and on the server), validation, BRIEF.md for every script mode, and the job
// folder. Route and engine checks run the real routers against an in-memory Postgres (PGlite) and the
// fake Mission Control; nothing leaves the machine.
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it } from 'vitest';
import { DEFAULT_VOICE_ID, EXPLAINER_LENGTHS, MAX_ART_DIRECTION_CHARS } from '../shared/constants';
import { countWords, extractNarration, formatLength, readScript } from '../shared/narration';
import * as schema from '../shared/schema';
import { requests, users } from '../shared/schema';
import type { CreateExplainerInput } from '../shared/types';
import { NO_NARRATION_FOUND, validateExplainerInput } from '../shared/validation';
import { onError } from '../server/app';
import type { Db } from '../server/db';
import { buildExplainerBrief } from '../server/jobs/brief';
import { JobEngine } from '../server/jobs/engine';
import { createFakeMcClient } from '../server/jobs/fake-mc';
import { toAuthedUser } from '../server/repo';
import { requestsRouter } from '../server/routes/requests';
import { createUploads } from '../server/uploads';

const ROOT = path.join(import.meta.dirname, '..');
const LEDGERLINE = readFileSync(path.join(import.meta.dirname, 'fixtures', 'scripts', 'ledgerline-production-script.txt'), 'utf8');
/** A plain 800-word script in 8 paragraphs, no labels. */
const PLAIN_800 = Array.from({ length: 8 }, (_, p) => Array.from({ length: 100 }, (_, w) => `word${p}x${w}`).join(' ')).join('\n\n');

describe('narration extraction', () => {
  it("reads the Ledgerline script's 15 scenes of VO, and none of the direction", () => {
    const scenes = extractNarration(LEDGERLINE);
    expect(scenes).toHaveLength(15);
    expect(scenes[0]).toBe('Somewhere in this shoebox is the receipt that saves you at tax time. And it looks exactly like the four hundred around it.');
    expect(scenes[14]).toBe(
      'Ledgerline. Keep the books in minutes a week instead of a weekend a month. Try it free for your first quarter. Love it, or leave it. After that, buy it once, and own it forever.',
    );
    const all = scenes.join('\n');
    for (const direction of ['On screen', 'Rail:', 'Newsreader', 'vermilion', 'Look and motion', 'Footnote', 'Running order', 'ADR-']) {
      expect(all).not.toContain(direction);
    }
    // The script's own count: "The narration is 825 words".
    expect(scenes.reduce((n, s) => n + countWords(s), 0)).toBe(825);
  });

  it('continues a passage onto following lines until a blank line, another label or a heading', () => {
    const script = [
      '## Scene 1',
      'VO: First line of narration',
      'carries on here.',
      'On screen: a big logo.',
      'VO: Second passage',
      '## Scene 2',
      'not narration',
      'VO: Third passage',
      '',
      'Also not narration.',
    ].join('\n');
    expect(extractNarration(script)).toEqual(['First line of narration carries on here.', 'Second passage', 'Third passage']);
  });

  it('recognises VO, Voiceover and Narrator labels in any case, with Markdown, notes or text on the next line', () => {
    const script = [
      '**VO:** One.',
      '',
      'voiceover (warm, slow): Two.',
      '',
      '- Narrator: "Three."',
      '',
      'V.O.:',
      '',
      'Four,',
      '(beat)',
      'and more.',
      '',
      'Voice-over: Five.',
    ].join('\n');
    expect(extractNarration(script)).toEqual(['One.', 'Two.', 'Three.', 'Four, and more.', 'Five.']);
  });

  it('finds nothing in a script with no narration labels', () => {
    expect(extractNarration('Scene 1\nA pile of blocks drifts.\n\nOn screen: the logo.\nThe voiceover mentions the price.')).toEqual([]);
    expect(readScript('Just some direction.', 'production')).toEqual({ passages: [], words: 0, seconds: 15 });
  });
});

describe('length from the script', () => {
  it('a production script: speaking time plus a beat per scene (Ledgerline ≈ 5:45)', () => {
    const r = readScript(LEDGERLINE, 'production')!;
    expect(r.seconds).toBe(345); // 825 / 2.5 + 15 scenes
    expect(r.seconds).toBeGreaterThanOrEqual(330);
    expect(r.seconds).toBeLessThanOrEqual(360);
    expect(formatLength(r.seconds)).toBe('5:45');
  });

  it('read word for word: 800 words is about 5:20; tightened scripts use the picker', () => {
    expect(readScript(PLAIN_800, 'word_for_word')).toMatchObject({ words: 800, seconds: 320 });
    expect(formatLength(320)).toBe('5:20');
    expect(readScript(PLAIN_800, 'tighten')).toBeNull();
    expect(readScript('', 'word_for_word')).toBeNull();
    expect(readScript('Hi there.', 'word_for_word')!.seconds).toBe(15); // never under the shortest length
  });

  it('formats lengths for people', () => {
    expect([15, 60, 90, 120, 300, 345, 900].map(formatLength)).toEqual(['15 s', '1 min', '1:30', '2 min', '5 min', '5:45', '15 min']);
  });
});

const base: Partial<CreateExplainerInput> = {
  title: 'Ledgerline overview',
  message: 'What Ledgerline is and how it works',
  lengthSeconds: 60,
  aspect: '16:9',
  brand: 'example',
  voiceId: DEFAULT_VOICE_ID,
  skipStoryboard: false,
  uploadIds: [],
};

describe('validation', () => {
  it('a script read word for word needs no length pick, and accepts the stored computed length', () => {
    expect(validateExplainerInput({ ...base, script: LEDGERLINE, scriptMode: 'production', lengthSeconds: 345 })).toEqual({});
    expect(validateExplainerInput({ ...base, script: PLAIN_800, scriptMode: 'word_for_word', lengthSeconds: 320 })).toEqual({});
    expect(validateExplainerInput({ ...base, script: PLAIN_800, scriptMode: 'word_for_word', lengthSeconds: undefined })).toEqual({});
  });

  it('"Tighten it up" and no script use the picker, now with 3 and 5 minutes', () => {
    expect(EXPLAINER_LENGTHS.map((l) => l.seconds)).toEqual([15, 30, 60, 90, 120, 180, 300]);
    for (const lengthSeconds of [180, 300]) {
      expect(validateExplainerInput({ ...base, script: PLAIN_800, scriptMode: 'tighten', lengthSeconds })).toEqual({});
      expect(validateExplainerInput({ ...base, captureUrl: 'https://ledgerline.example.com', lengthSeconds })).toEqual({});
    }
    expect(validateExplainerInput({ ...base, script: PLAIN_800, scriptMode: 'tighten', lengthSeconds: 345 }).lengthSeconds).toBe('Pick a length.');
  });

  it('a production script with no narration lines gets an error explaining the format', () => {
    const errors = validateExplainerInput({ ...base, script: 'Scene 1\nOn screen: the logo.', scriptMode: 'production' });
    expect(errors.script).toBe(NO_NARRATION_FOUND);
    expect(errors.script).toMatch(/"VO:"/);
  });

  it('refuses scripts over 15 minutes', () => {
    const long = Array.from({ length: 2300 }, () => 'word').join(' '); // 920 s
    expect(validateExplainerInput({ ...base, script: long, scriptMode: 'word_for_word' }).script).toMatch(/about 15:20\. Explainers can be up to 15 minutes/);
    expect(validateExplainerInput({ ...base, script: `VO: ${long}`, scriptMode: 'production' }).script).toMatch(/up to 15 minutes/);
    expect(validateExplainerInput({ ...base, script: long, scriptMode: 'tighten' }).script).toBeUndefined();
  });

  it('"Use my art direction" needs art direction or a production script; art direction has a size limit', () => {
    expect(validateExplainerInput({ ...base, brand: 'custom', script: PLAIN_800, scriptMode: 'tighten' }).artDirection).toMatch(/Describe the look/);
    expect(validateExplainerInput({ ...base, brand: 'custom', script: PLAIN_800, scriptMode: 'tighten', artDirection: 'Navy and paper.' })).toEqual({});
    expect(validateExplainerInput({ ...base, brand: 'custom', script: LEDGERLINE, scriptMode: 'production' })).toEqual({});
    expect(validateExplainerInput({ ...base, captureUrl: 'https://x.test', artDirection: 'x'.repeat(MAX_ART_DIRECTION_CHARS + 1) }).artDirection).toMatch(/under 20,000/);
  });
});

const briefBase = {
  jobId: 'job1',
  title: 'Ledgerline overview',
  message: 'What Ledgerline is and how it works',
  audience: null,
  aspect: '16:9',
  brand: 'example',
  voiceId: 'v1',
  voiceName: 'Calm',
  captureUrl: null,
  skipStoryboard: false,
  requester: { name: 'Alex', email: 'alex@example.com' },
  assetPaths: [],
};
const fm = (doc: string) => /^---\n[\s\S]*?\n---\n/.exec(doc)![0];

describe('BRIEF.md for each script mode', () => {
  it('full production script: computed length, verbatim, production format, and the narration-only note', () => {
    const doc = buildExplainerBrief({ ...briefBase, lengthSeconds: 345, script: LEDGERLINE, scriptMode: 'production' });
    expect(fm(doc)).toContain('\nlength: 345s\n');
    expect(fm(doc)).toContain('\nvo_mode: verbatim\nscript_format: production\n');
    expect(doc).toContain('user_script.txt is a full production script. Read ONLY its narration lines');
    expect(doc).toContain('never trim, reword, reorder or summarise them');
    expect(doc).toContain('is art direction: follow it, never speak it.');
    expect(doc).toContain("narration.txt is the app's own reading of those narration lines (15 scenes, 825 words)");
    expect(doc).toContain('the narration wins');
  });

  it('read word for word: verbatim, no production format, narration wins', () => {
    const doc = buildExplainerBrief({ ...briefBase, lengthSeconds: 320, script: PLAIN_800, scriptMode: 'word_for_word' });
    expect(fm(doc)).toContain('\nlength: 320s\n');
    expect(fm(doc)).toContain('\nvo_mode: verbatim\n');
    expect(doc).not.toContain('script_format');
    expect(doc).toContain('Script is in user_script.txt and is read word for word.');
    expect(doc).toContain('the narration wins');
  });

  it('tighten it up: restructured to the picked length', () => {
    const doc = buildExplainerBrief({ ...briefBase, lengthSeconds: 300, script: PLAIN_800, scriptMode: 'tighten' });
    expect(fm(doc)).toContain('\nlength: 300s\n');
    expect(fm(doc)).toContain('\nvo_mode: restructured\n');
    expect(doc).not.toContain('narration wins');
  });

  it('custom brand with art direction: no saved brand, the look comes from the direction', () => {
    const doc = buildExplainerBrief({ ...briefBase, brand: 'custom', lengthSeconds: 345, script: LEDGERLINE, scriptMode: 'production', hasArtDirection: true });
    expect(fm(doc)).toContain('\nbrand: custom\n');
    expect(doc).toContain('- Art direction (look and feel) is in art_direction.md. Follow it.');
    expect(doc).toContain("Brand: custom. This video doesn't use a saved brand: no saved brand's branding, logos or colours. Take the whole look from art_direction.md and the script's own direction.");
    expect(doc).toContain('- (none uploaded — follow the art direction; no saved brand logo)');
    expect(doc).not.toContain('Use my art direction brand frame');
  });

  it('art direction with a house brand is referenced too', () => {
    const doc = buildExplainerBrief({ ...briefBase, brandName: 'Example', brandVersion: 2, lengthSeconds: 60, script: null, scriptMode: null, captureUrl: 'https://x.test', hasArtDirection: true });
    expect(doc).toContain('art_direction.md');
    expect(doc).toContain('use the Example brand frame and its logos in brand/logos/');
    expect(doc).toContain('\nbrand_dir: brand\nbrand_version: 2\n');
    expect(doc).not.toContain('Brand: custom');
  });
});

describe('creating a request and starting its job', () => {
  let db: Db;
  let dataDir: string;
  let app: express.Express;

  beforeEach(async () => {
    const pg = new PGlite();
    db = drizzle(pg, { schema }) as unknown as Db;
    await migrate(drizzle(pg), { migrationsFolder: path.join(ROOT, 'drizzle') });
    dataDir = mkdtempSync(path.join(os.tmpdir(), 'vs-long-'));
    const [u] = await db.insert(users).values({ email: 'jordan@example.com', name: 'Jordan' }).returning();
    app = express();
    app.use(express.json({ limit: '1mb' }));
    app.use((_req, res, next) => {
      res.locals.user = toAuthedUser(u);
      next();
    });
    app.use(requestsRouter(db, createUploads(dataDir), dataDir, new Set()));
    app.use(onError);
  });

  it('the server works out the length itself, stores the art direction, and the job folder gets every file', async () => {
    const body = { ...base, brand: 'custom', script: LEDGERLINE, scriptMode: 'production', artDirection: 'Warm paper and ink.\nOne accent: navy.', lengthSeconds: 60 };
    const res = await request(app).post('/api/requests/explainer').send(body);
    expect(res.status).toBe(201);
    const [row] = await db.select().from(requests).where(eq(requests.id, res.body.id));
    expect(row.lengthSeconds).toBe(345); // not the 60 the form sent
    expect(row.artDirection).toBe('Warm paper and ink.\nOne accent: navy.');
    const detail = await request(app).get(`/api/requests/${res.body.id}`);
    expect(detail.body.artDirection).toBe('Warm paper and ink.\nOne accent: navy.');
    expect(detail.body.lengthSeconds).toBe(345);

    const jobs = { mcEndpoint: null, mcToken: '', mcRunnerProjectId: '', mcFake: true, maxConcurrentJobs: 1, pollMs: 50, stallMs: 45 * 60_000, enabled: true };
    await new JobEngine({ db, dataDir, jobs, mc: createFakeMcClient({ stepMs: 5 }), log: () => undefined }).startQueued();
    const jobDir = path.join(dataDir, 'jobs', res.body.id);
    const brief = readFileSync(path.join(jobDir, 'BRIEF.md'), 'utf8');
    expect(brief).toContain('\nbrand: custom\n');
    expect(brief).toContain('\nlength: 345s\n');
    expect(brief).toContain('\nscript_format: production\n');
    expect(readFileSync(path.join(jobDir, 'art_direction.md'), 'utf8')).toBe('Warm paper and ink.\nOne accent: navy.\n');
    const narration = readFileSync(path.join(jobDir, 'narration.txt'), 'utf8');
    expect(narration.split('\n\n')).toHaveLength(15);
    expect(narration).toMatch(/^Scene 1: Somewhere in this shoebox/);
    expect(narration).not.toContain('On screen');
    expect(readFileSync(path.join(jobDir, 'user_script.txt'), 'utf8')).toBe(`${LEDGERLINE.trim()}\n`);
  });

  it('a production script without narration lines is refused with the format explained', async () => {
    const res = await request(app).post('/api/requests/explainer').send({ ...base, script: 'On screen: a logo.', scriptMode: 'production' });
    expect(res.status).toBe(400);
    expect(res.body.fields.script).toBe(NO_NARRATION_FOUND);
  });

  it('a plain explainer gets no art direction or narration file', async () => {
    const res = await request(app).post('/api/requests/explainer').send({ ...base, script: 'Hello there.', scriptMode: 'tighten', lengthSeconds: 180 });
    expect(res.status).toBe(201);
    const jobs = { mcEndpoint: null, mcToken: '', mcRunnerProjectId: '', mcFake: true, maxConcurrentJobs: 1, pollMs: 50, stallMs: 45 * 60_000, enabled: true };
    await new JobEngine({ db, dataDir, jobs, mc: createFakeMcClient({ stepMs: 5 }), log: () => undefined }).startQueued();
    const jobDir = path.join(dataDir, 'jobs', res.body.id);
    expect(readFileSync(path.join(jobDir, 'BRIEF.md'), 'utf8')).toContain('\nlength: 180s\nangle: feature-reveal\nvo_mode: restructured\n');
    expect(existsSync(path.join(jobDir, 'art_direction.md'))).toBe(false);
    expect(existsSync(path.join(jobDir, 'narration.txt'))).toBe(false);
  });
});
