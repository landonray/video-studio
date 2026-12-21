// The model-assisted talk-track split (server/talk-track-ai.ts) with the LLM Gateway stubbed:
// the word-by-word "copied from the script" check, retry-then-error, not configured, and what the
// request carries. No real gateway calls.
import { describe, expect, it, vi } from 'vitest';
import { checkPassages, createTalkTrackSplitter, passageFromScript, SPLIT_MODEL, SplitError } from '../server/talk-track-ai';

const SCRIPT = `# Example tour — October 2026

**Welcome** to Example. *Pause.* This is a short tour.

First, capture every lead with forms. [click]

*If asked:* forms work on any site.

Next, follow up automatically. Finally, see what works.`;

const slides = (n: number) => Array.from({ length: n }, (_, i) => ({ image: Buffer.from(`jpeg-${i + 1}`), notes: i === 1 ? 'Forms slide' : '' }));

function gateway(...answers: unknown[]) {
  const bodies: Record<string, unknown>[] = [];
  const headers: Record<string, string>[] = [];
  const fetchImpl = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));
    headers.push(init?.headers as Record<string, string>);
    const a = answers[Math.min(bodies.length - 1, answers.length - 1)];
    if (a instanceof Response) return a;
    return new Response(
      JSON.stringify({ content: null, finish_reason: 'tool_calls', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'assign_passages', arguments: JSON.stringify({ passages: a }) } }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  });
  const splitter = createTalkTrackSplitter({ apiKey: 'test-key', baseUrl: 'http://gateway.test/', fetchImpl: fetchImpl as unknown as typeof fetch, log: () => {} });
  return { splitter, fetchImpl, bodies, headers };
}

describe('passageFromScript', () => {
  it('accepts text copied from the script, trimmed, with words or directions left out', () => {
    expect(passageFromScript('Welcome to Example. This is a short tour.', SCRIPT)).toBe(true);
    expect(passageFromScript('welcome to example this is a short tour', SCRIPT)).toBe(true);
    expect(passageFromScript('First, capture every lead', SCRIPT)).toBe(true);
    expect(passageFromScript('Next, follow up automatically.  Finally, see what works.', SCRIPT)).toBe(true);
    expect(passageFromScript('**Welcome** to Example. *Pause.*', SCRIPT)).toBe(true);
    expect(passageFromScript('', SCRIPT)).toBe(true);
    expect(passageFromScript('It’s here', "It's here")).toBe(true);
  });

  it('rejects added, altered or reordered words', () => {
    expect(passageFromScript('Welcome to Example, the best tour.', SCRIPT)).toBe(false);
    expect(passageFromScript('First, capture every customer with forms.', SCRIPT)).toBe(false);
    expect(passageFromScript('Finally, see what works. Next, follow up automatically.', SCRIPT)).toBe(false);
    expect(passageFromScript('Welcome to Example. Welcome to Example.', SCRIPT)).toBe(false);
  });
});

describe('checkPassages', () => {
  it('needs exactly one string per slide, each from the script', () => {
    expect(checkPassages(['Welcome to Example.', '', 'Next, follow up automatically.'], SCRIPT, 3)).toBeNull();
    expect(checkPassages(['Welcome to Example.'], SCRIPT, 3)).toMatch(/1 passages for 3 slides/);
    expect(checkPassages(undefined, SCRIPT, 3)).toBe('no passage list');
    expect(checkPassages(['Welcome', 'Buy now!', ''], SCRIPT, 3)).toMatch(/slide 2/);
  });
});

describe('checkPassages: order across slides and no assembled sentences', () => {
  const LONG = [
    'More and more of our buyers start with an AI answer, not a search page.',
    'They ask for a recommendation and they get one, so the question was simple: does AI name us?',
    'I built a tool to find out, and today I will show you what it does for the team.',
    'Every morning it asks five engines the questions our buyers ask and saves every answer.',
  ].join(' ');

  it('rejects a sentence assembled from words scattered across the script', () => {
    // Every word is in LONG, in order, but spread over the whole script.
    expect(checkPassages(['our tool answers every question', '', ''], LONG, 3)).toMatch(/skips a long stretch/);
  });

  it('rejects passages that run backwards through the script, and accepts the real split', () => {
    const s1 = 'More and more of our buyers start with an AI answer, not a search page.';
    const s3 = 'Every morning it asks five engines the questions our buyers ask and saves every answer.';
    expect(checkPassages([s3, s1, ''], LONG, 3)).toMatch(/slide 2/);
    expect(checkPassages([`${s1} They ask for a recommendation and they get one.`, 'I built a tool to find out, and today I will show you what it does for the team.', s3], LONG, 3)).toBeNull();
  });
});

describe('createTalkTrackSplitter', () => {
  const good = ['**Welcome** to Example. *Pause.* This is a short tour.', 'First, capture every lead with forms.', 'Next, follow up automatically.', 'Finally, see what works.'];

  it('sends the script, every slide image and the slide count, and returns cleaned passages', async () => {
    const { splitter, bodies, headers } = gateway(good);
    const texts = await splitter.split({ script: SCRIPT, slides: slides(4) });
    expect(texts).toEqual(['Welcome to Example. This is a short tour.', 'First, capture every lead with forms.', 'Next, follow up automatically.', 'Finally, see what works.']);

    expect(bodies).toHaveLength(1);
    const body = bodies[0] as {
      model: string;
      temperature: number;
      run_id: string;
      messages: { content: { type: string; text?: string; image_url?: { url: string } }[] }[];
      tools: { function: { name: string; parameters: { properties: { passages: { minItems: number; maxItems: number } } } } }[];
      tool_choice: unknown;
    };
    expect(headers[0].Authorization).toBe('Bearer test-key');
    expect(body.model).toBe(SPLIT_MODEL);
    expect(body.temperature).toBe(0);
    expect(body.run_id).toMatch(/^vs-split-/);
    const parts = body.messages[0].content;
    const images = parts.filter((p) => p.type === 'image_url').map((p) => p.image_url!.url);
    expect(images).toEqual([1, 2, 3, 4].map((n) => `data:image/jpeg;base64,${Buffer.from(`jpeg-${n}`).toString('base64')}`));
    const text = parts.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    expect(text).toContain('deck of 4 slides');
    expect(text).toContain(SCRIPT);
    expect(text).toContain('speaker notes: Forms slide');
    expect(body.tool_choice).toBe('auto');
    expect(body.tools[0].function.parameters.properties.passages).toMatchObject({ minItems: 4, maxItems: 4 });
  });

  it('retries once after a wrong count and then succeeds', async () => {
    const { splitter, fetchImpl, bodies } = gateway(good.slice(0, 3), good);
    expect(await splitter.split({ script: SCRIPT, slides: slides(4) })).toHaveLength(4);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(bodies[0].run_id).toBe(bodies[1].run_id);
  });

  it('gives up with a clear error after two wrong counts', async () => {
    const { splitter, fetchImpl } = gateway(good.slice(0, 3), good.slice(0, 2));
    await expect(splitter.split({ script: SCRIPT, slides: slides(4) })).rejects.toMatchObject({ status: 502, message: "The AI couldn't match your script to the slides." });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('rejects the whole answer when any passage invents narration', async () => {
    const invented = [...good.slice(0, 3), 'Finally, sign up today and save 50%.'];
    const { splitter, fetchImpl } = gateway(invented, invented);
    await expect(splitter.split({ script: SCRIPT, slides: slides(4) })).rejects.toBeInstanceOf(SplitError);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('retries a gateway error, but not a refused key', async () => {
    const flaky = gateway(new Response('oops', { status: 500 }), good);
    expect(await flaky.splitter.split({ script: SCRIPT, slides: slides(4) })).toHaveLength(4);
    const refused = gateway(new Response('no', { status: 401 }));
    await expect(refused.splitter.split({ script: SCRIPT, slides: slides(4) })).rejects.toMatchObject({ status: 502 });
    expect(refused.fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('stops with a clear error when the gateway runs past the time budget', async () => {
    const fetchImpl = vi.fn(
      (_url: string | URL | Request, init?: RequestInit) =>
        new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(init.signal!.reason))),
    );
    const s = createTalkTrackSplitter({ apiKey: 'k', baseUrl: 'http://gateway.test', timeoutMs: 1_200, fetchImpl: fetchImpl as unknown as typeof fetch, log: () => {} });
    await expect(s.split({ script: SCRIPT, slides: slides(2) })).rejects.toMatchObject({ status: 504 });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('is not configured without a key, and never calls out', async () => {
    const fetchImpl = vi.fn();
    const s = createTalkTrackSplitter({ apiKey: '', baseUrl: 'http://gateway.test', fetchImpl: fetchImpl as unknown as typeof fetch });
    expect(s.configured).toBe(false);
    await expect(s.split({ script: SCRIPT, slides: slides(2) })).rejects.toMatchObject({ status: 503, message: expect.stringContaining('LLM_GATEWAY_API_KEY') });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses an over-long script without calling out', async () => {
    const { splitter, fetchImpl } = gateway(good);
    await expect(splitter.split({ script: 'word '.repeat(13_000), slides: slides(4) })).rejects.toMatchObject({ status: 413 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
