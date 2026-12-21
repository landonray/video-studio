import { describe, expect, it, vi } from 'vitest';
import { createHttpMcClient, McError } from '../server/jobs/mc';

type Call = { url: string; auth: string | null; body: { method: string; params: { name: string; arguments: Record<string, unknown> } } };

/** A stand-in for Mission Control's /mcp endpoint: answers each tool from `replies`. */
function fakeFetch(replies: Record<string, (args: Record<string, unknown>) => unknown>, opts: { sse?: boolean } = {}) {
  const calls: Call[] = [];
  const impl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init!.body));
    calls.push({ url: String(url), auth: new Headers(init!.headers).get('authorization'), body });
    const reply = replies[body.params.name];
    const payload = reply
      ? { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: JSON.stringify(reply(body.params.arguments)) }] } }
      : { jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'Session x not found' }], isError: true } };
    const text = opts.sse ? `event: message\ndata: ${JSON.stringify(payload)}\n\n` : JSON.stringify(payload);
    return new Response(text, { status: 200 });
  });
  return { calls, impl: impl as unknown as typeof fetch };
}

const base = { endpoint: 'http://mc.test/mcp', token: 'secret-token', runnerProjectId: 'runner-1' };

describe('Mission Control client', () => {
  it('starts an implementation session in the runner project with the bearer token', async () => {
    const f = fakeFetch({ mc_start_session: () => ({ session_id: 'sess-1', status: 'starting' }) });
    const mc = createHttpMcClient({ ...base, fetchImpl: f.impl });
    expect(await mc.startSession({ name: 'Video: X (r1)', task: 'NEW JOB' })).toEqual({ sessionId: 'sess-1' });
    expect(f.calls[0].url).toBe('http://mc.test/mcp');
    expect(f.calls[0].auth).toBe('Bearer secret-token');
    expect(f.calls[0].body.method).toBe('tools/call');
    // The model is always named (the top Opus), so Mission Control's own default never picks it.
    expect(f.calls[0].body.params.arguments).toEqual({ project_id: 'runner-1', session_type: 'implementation', model: 'claude-opus-5-5', name: 'Video: X (r1)', task: 'NEW JOB' });
  });

  it('starts sessions on the configured model when one is set', async () => {
    const f = fakeFetch({ mc_start_session: () => ({ session_id: 'sess-1' }) });
    await createHttpMcClient({ ...base, model: 'claude-opus-6', fetchImpl: f.impl }).startSession({ name: 'n', task: 't' });
    expect(f.calls[0].body.params.arguments.model).toBe('claude-opus-6');
  });

  it('reads server-sent-event replies too', async () => {
    const f = fakeFetch({ mc_start_session: () => ({ session_id: 'sess-2' }) }, { sse: true });
    expect(await createHttpMcClient({ ...base, fetchImpl: f.impl }).startSession({ name: 'n', task: 't' })).toEqual({ sessionId: 'sess-2' });
  });

  it('tells "idle" from "ended": both are "completed" in mc_get_session_status, so it checks the search', async () => {
    const status = (s: string) => () => ({ session_id: 'sess-1', status: s });
    const search = (raw: string) => (args: Record<string, unknown>) => {
      expect(args).toEqual({ project_id: 'runner-1', query: '(r1)', limit: 10 });
      return { sessions: [{ session_id: 'other', status: 'ended' }, { session_id: 'sess-1', status: raw }] };
    };
    const state = (s: string, raw: string) =>
      createHttpMcClient({ ...base, fetchImpl: fakeFetch({ mc_get_session_status: status(s), mc_search_sessions: search(raw) }).impl }).getSessionState('sess-1', 'r1');
    expect(await state('completed', 'idle')).toBe('idle');
    expect(await state('completed', 'ended')).toBe('ended');
    expect(await state('running', 'working')).toBe('running');
    expect(await state('error', 'error')).toBe('error');
  });

  it('a killed session ("failed" in Mission Control) counts as stopped, not unknown', async () => {
    // Exactly what Mission Control answered for the session killed in acceptance test 7.
    const f = fakeFetch({
      mc_get_session_status: () => ({ session_id: 'sess-1', status: 'failed', duration_seconds: 20.57, last_response: '' }),
      mc_search_sessions: () => ({ sessions: [{ session_id: 'sess-1', status: 'failed' }] }),
    });
    expect(await createHttpMcClient({ ...base, fetchImpl: f.impl }).getSessionState('sess-1', 'r1')).toBe('ended');
    const viaSearch = fakeFetch({
      mc_get_session_status: () => ({ session_id: 'sess-1', status: 'completed' }),
      mc_search_sessions: () => ({ sessions: [{ session_id: 'sess-1', status: 'failed' }] }),
    });
    expect(await createHttpMcClient({ ...base, fetchImpl: viaSearch.impl }).getSessionState('sess-1', 'r1')).toBe('ended');
  });

  it('never reports a failure just because Mission Control could not be asked', async () => {
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    }) as unknown as typeof fetch;
    expect(await createHttpMcClient({ ...base, fetchImpl: down }).getSessionState('s', 'r')).toBe('unknown');
    await expect(createHttpMcClient({ ...base, fetchImpl: down }).startSession({ name: 'n', task: 't' })).rejects.toMatchObject({ unreachable: true });
  });

  it('surfaces tool errors', async () => {
    const f = fakeFetch({});
    await expect(createHttpMcClient({ ...base, fetchImpl: f.impl }).sendMessage('x', 'hi')).rejects.toBeInstanceOf(McError);
  });
});
