// What every MCP tool answers with: JSON text, plus (for brands) inline images, and the app's errors
// turned into tool errors an agent can read and act on.

import { InvalidInputError } from '../request-service.js';
import { HttpError } from '../uploads.js';

/** Same words for a private request and a missing one: nothing reveals that it exists. */
export const NOT_FOUND = 'This request does not exist.';

export type ToolContent = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export type ToolResult = { content: ToolContent[]; isError?: boolean };

export const ok = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] });
export const fail = (message: string): ToolResult => ({ content: [{ type: 'text', text: message }], isError: true });

export interface GuardOptions {
  /** Field names in validation errors → the tool's argument names. */
  rename?: Record<string, string>;
  /** Video tools answer every 404 with NOT_FOUND (privacy); brand tools, which are shared, keep the message. */
  keep404Message?: boolean;
}

/** Runs a tool body that builds its own result, turning the app's errors into tool errors. */
export async function guardedResult(fn: () => Promise<ToolResult>, o: GuardOptions = {}): Promise<ToolResult> {
  const rename = o.rename ?? {};
  try {
    return await fn();
  } catch (err) {
    if (err instanceof InvalidInputError) {
      return fail(`Some answers need fixing:\n${Object.entries(err.fields).map(([k, v]) => `- ${rename[k] ?? k}: ${v}`).join('\n')}`);
    }
    if (err instanceof HttpError) return fail(err.status === 404 && !o.keep404Message ? NOT_FOUND : err.message);
    console.error('[mcp] tool failed', err);
    return fail('Something went wrong on the server. Try again in a minute.');
  }
}

/** Runs a tool body whose value is answered as JSON. */
export function guarded(fn: () => Promise<unknown>, o?: GuardOptions): Promise<ToolResult> {
  return guardedResult(async () => ok(await fn()), o);
}
