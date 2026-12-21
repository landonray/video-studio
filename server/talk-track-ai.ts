// Model-assisted talk-track split for the narrated-slides form (spec §3.4b). Used only when the
// deterministic split (splitTalkTrackDetailed) finds no slide markers in a multi-slide script.
// The model sees every slide (a small thumbnail plus its speaker notes) and the script, and must
// return exactly one passage per slide through a forced tool call.
//
// It may only COPY from the script, never write narration: every passage is checked against the
// script word by word (case, punctuation and Markdown ignored; words may be skipped, none added,
// order kept). One bad passage, or the wrong number of them, rejects the whole answer; the call is
// retried once (within the same 90 s budget), then the user gets a plain error. Neither the key nor the script is ever logged.

import { randomUUID } from 'node:crypto';
import { cleanNarration } from '../shared/validation.js';

export const SPLIT_MODEL = 'claude-sonnet-5-5';
export const MAX_SCRIPT_CHARS = 60_000;
/** For the whole split, retry included: Cloudflare drops a request after 100 s. */
const TIMEOUT_MS = 90_000;
const TOOL = 'assign_passages';

export class SplitError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface SplitSlide {
  /** A small JPEG of the slide. */
  image: Buffer;
  notes: string;
}

export interface TalkTrackSplitter {
  configured: boolean;
  /** One passage per slide, each copied from the script. Throws SplitError. */
  split(o: { script: string; slides: SplitSlide[] }): Promise<string[]>;
}

export interface SplitterOptions {
  apiKey: string;
  /** The gateway's base address, e.g. https://llm-gateway.example.com (tests point it at a local stand-in). */
  baseUrl: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  log?: (line: string) => void;
}

/** Words for comparison: lower case, curly quotes and apostrophes folded, everything but letters and digits a separator. */
export function comparableWords(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/['’‘`]/g, '')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** True when every word of `passage` appears in `script` in the same order (words may be skipped, none added). */
export function passageFromScript(passage: string, script: string | string[]): boolean {
  const have = typeof script === 'string' ? comparableWords(script) : script;
  let i = 0;
  for (const w of comparableWords(passage)) {
    while (i < have.length && have[i] !== w) i++;
    if (i === have.length) return false;
    i++;
  }
  return true;
}

/** Longest run of script words a passage may skip in the middle: a stage direction, not a paragraph. */
export const MAX_SKIP_WORDS = 15;

/**
 * Why an answer is unusable, or null if it's fine. Never includes the text itself.
 * The passages, read slide by slide, must follow the script in order (each word found after the
 * previous one), and inside a passage no more than MAX_SKIP_WORDS script words may be skipped at
 * once. Checking each passage against the whole script on its own is not enough: in a long script
 * almost any short sentence can be assembled from scattered words.
 */
export function checkPassages(passages: unknown, script: string, slideCount: number): string | null {
  if (!Array.isArray(passages)) return 'no passage list';
  if (passages.length !== slideCount) return `${passages.length} passages for ${slideCount} slides`;
  const have = comparableWords(script);
  let i = 0;
  for (const [n, p] of passages.entries()) {
    if (typeof p !== 'string') return `slide ${n + 1} is not text`;
    let first = true;
    for (const w of comparableWords(p)) {
      const from = i;
      while (i < have.length && have[i] !== w) i++;
      if (i === have.length) return `slide ${n + 1} has words that are not in the script, or out of order`;
      if (!first && i - from > MAX_SKIP_WORDS) return `slide ${n + 1} skips a long stretch of the script mid-passage`;
      first = false;
      i++;
    }
  }
  return null;
}

function prompt(script: string, slideCount: number): string {
  return [
    `A presenter has a slide deck of ${slideCount} slides and one talk-track script for the whole deck, with no marks showing where each slide starts.`,
    `Your job: decide which part of the script is said while each slide is on screen, using the slide images and speaker notes below.`,
    '',
    'Rules:',
    `- Call ${TOOL} with exactly ${slideCount} passages, one per slide, in slide order.`,
    '- Each passage must be COPIED VERBATIM from the script: the exact words, in the script\'s order. Never add, reword, summarise or translate.',
    '- Leave out anything that is not meant to be spoken: stage directions (e.g. "*Pause.*", "*If asked:* …", "[click]"), the script\'s title, dates, notes to the presenter, and section headings.',
    '- A slide with nothing to say gets "".',
    '- Every spoken sentence of the script should land on exactly one slide.',
    '',
    `<script>\n${script}\n</script>`,
  ].join('\n');
}

function requestBody(script: string, slides: SplitSlide[], runId: string) {
  const content: unknown[] = [{ type: 'text', text: prompt(script, slides.length) }];
  slides.forEach((s, i) => {
    const notes = s.notes.trim();
    content.push({ type: 'text', text: `Slide ${i + 1}${notes ? ` (speaker notes: ${notes})` : ''}:` });
    content.push({ type: 'image_url', image_url: { url: `data:image/jpeg;base64,${s.image.toString('base64')}` } });
  });
  return {
    model: SPLIT_MODEL,
    temperature: 0,
    // Above ~20k the gateway refuses non-streaming calls ("Streaming is strongly recommended…").
    max_tokens: Math.min(16_000, 2_000 + Math.ceil(script.length / 2)),
    run_id: runId,
    messages: [{ role: 'user', content }],
    tools: [
      {
        type: 'function',
        function: {
          name: TOOL,
          description: 'The narration for each slide, copied verbatim from the script.',
          parameters: {
            type: 'object',
            properties: {
              passages: {
                type: 'array',
                minItems: slides.length,
                maxItems: slides.length,
                description: `Exactly ${slides.length} strings, one per slide in order. "" for a slide with nothing to say.`,
                items: { type: 'string' },
              },
            },
            required: ['passages'],
          },
        },
      },
    ],
    // Claude Sonnet 5.5 refuses a forced tool_choice on the gateway ("does not support forced
    // tool_choice", measured 2026-10-22); the prompt asks for the call and an answer without it is retried.
    tool_choice: 'auto',
  };
}

interface ToolCall {
  function?: { name?: string; arguments?: unknown };
}

function passagesFrom(body: unknown): unknown {
  const b = body as { tool_calls?: ToolCall[]; choices?: { message?: { tool_calls?: ToolCall[] } }[] };
  const calls = b?.tool_calls ?? b?.choices?.[0]?.message?.tool_calls ?? [];
  const args = calls.find((c) => c.function?.name === TOOL)?.function?.arguments;
  try {
    const parsed = typeof args === 'string' ? JSON.parse(args) : args;
    return (parsed as { passages?: unknown })?.passages;
  } catch {
    return undefined;
  }
}

const FAILED = "The AI couldn't match your script to the slides.";

export function createTalkTrackSplitter(o: SplitterOptions): TalkTrackSplitter {
  const doFetch = o.fetchImpl ?? fetch;
  const log = o.log ?? ((line: string) => console.warn(line));
  const url = `${o.baseUrl.replace(/\/+$/, '')}/api/v1/chat/completions`;

  /** One call. Returns the passages, or a reason to retry. Throws SplitError for failures a retry won't fix. */
  async function attempt(script: string, slides: SplitSlide[], runId: string, ms: number): Promise<{ texts: string[] } | { retry: string }> {
    let res: Response;
    try {
      res = await doFetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${o.apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody(script, slides, runId)),
        signal: AbortSignal.timeout(ms),
      });
    } catch (err) {
      const name = (err as Error)?.name;
      if (name === 'TimeoutError' || name === 'AbortError') throw new SplitError(504, 'The AI took too long to match your script to the slides.');
      return { retry: 'could not reach the LLM gateway' };
    }
    if (res.status === 401 || res.status === 403) throw new SplitError(502, 'The LLM gateway refused this server\'s key (LLM_GATEWAY_API_KEY).');
    if (!res.ok) return { retry: `the LLM gateway answered ${res.status}` };
    const passages = passagesFrom(await res.json().catch(() => null));
    const problem = checkPassages(passages, script, slides.length);
    if (problem) return { retry: problem };
    return { texts: (passages as string[]).map(cleanNarration) };
  }

  return {
    configured: !!o.apiKey && !!o.baseUrl,
    async split({ script, slides }) {
      if (!o.apiKey) throw new SplitError(503, 'AI matching isn\'t set up on this server (LLM_GATEWAY_API_KEY).');
      if (!script.trim()) throw new SplitError(400, 'Paste the script first.');
      if (script.length > MAX_SCRIPT_CHARS) {
        throw new SplitError(413, `That script is too long to match automatically (over ${MAX_SCRIPT_CHARS.toLocaleString('en-US')} characters).`);
      }
      if (!slides.length) throw new SplitError(400, 'This deck has no slides.');
      const runId = `vs-split-${randomUUID()}`;
      const deadline = Date.now() + (o.timeoutMs ?? TIMEOUT_MS);
      for (let n = 1; n <= 2; n++) {
        const left = deadline - Date.now();
        if (left < 1_000) throw new SplitError(504, 'The AI took too long to match your script to the slides.');
        const r = await attempt(script, slides, runId, left);
        if ('texts' in r) return r.texts;
        log(`Talk-track split (${runId}) attempt ${n} rejected: ${r.retry}.`);
      }
      throw new SplitError(502, FAILED);
    },
  };
}
