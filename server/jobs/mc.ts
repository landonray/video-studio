// Mission Control client. Video Studio talks to Mission Control's MCP endpoint over
// JSON-RPC with a bearer token, server-side only: the token never reaches the browser.
// Everything the job engine needs goes through the McClient interface so tests can use a fake.

/**
 * The model every job session runs on: the top Opus. Always sent with mc_start_session, because
 * Mission Control otherwise uses its own default model, which is a personal setting there and has
 * changed under us (an edit session once ran on a different model).
 */
export const DEFAULT_JOB_SESSION_MODEL = 'claude-opus-5-5';

export interface StartSessionInput {
  name: string;
  task: string;
}

/**
 * What Mission Control says about a session, in the terms the failure rules need:
 * - running: working on a turn
 * - idle: between turns. NORMAL for a job session (its helper agents may still be building).
 * - ended: the session was ended or its process is gone
 * - error: Mission Control reports the session errored
 * - unknown: Mission Control could not be asked, or said something unexpected. Never a failure.
 */
export type McSessionState = 'running' | 'idle' | 'ended' | 'error' | 'unknown';

export interface McClient {
  startSession(input: StartSessionInput): Promise<{ sessionId: string }>;
  sendMessage(sessionId: string, message: string): Promise<void>;
  /** `jobId` appears in the session name; it is used to find the session in Mission Control's search. */
  getSessionState(sessionId: string, jobId: string): Promise<McSessionState>;
  endSession(sessionId: string): Promise<void>;
}

export class McError extends Error {
  constructor(
    message: string,
    /** True when Mission Control could not be reached at all (worth retrying later). */
    public unreachable = false,
  ) {
    super(message);
  }
}

interface ToolResult {
  content?: { type: string; text?: string }[];
  isError?: boolean;
}

export interface HttpMcOptions {
  endpoint: string;
  token: string;
  runnerProjectId: string;
  /** The model job sessions run on (JOB_SESSION_MODEL). Default: DEFAULT_JOB_SESSION_MODEL. */
  model?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function createHttpMcClient(opts: HttpMcOptions): McClient {
  const doFetch = opts.fetchImpl ?? fetch;
  let nextId = 1;

  async function callTool(name: string, args: Record<string, unknown>): Promise<string> {
    let res: Response;
    try {
      res = await doFetch(opts.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json, text/event-stream',
          Authorization: `Bearer ${opts.token}`,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }),
        signal: AbortSignal.timeout(opts.timeoutMs ?? 30_000),
      });
    } catch (err) {
      throw new McError(`Mission Control is not reachable (${(err as Error).message}).`, true);
    }
    if (!res.ok) {
      throw new McError(`Mission Control answered ${res.status} to ${name}.`, res.status >= 500);
    }
    const body = await readJsonRpc(res);
    if (body.error) throw new McError(`Mission Control error from ${name}: ${body.error.message ?? 'unknown'}`);
    const result = body.result as ToolResult | undefined;
    const text = result?.content?.map((c) => c.text ?? '').join('') ?? '';
    if (result?.isError) throw new McError(`${name} failed: ${text}`);
    return text;
  }

  function parseJson(text: string, what: string): Record<string, unknown> {
    try {
      return JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new McError(`Unexpected reply from ${what}: ${text.slice(0, 200)}`);
    }
  }

  return {
    async startSession({ name, task }) {
      const text = await callTool('mc_start_session', {
        project_id: opts.runnerProjectId,
        session_type: 'implementation',
        model: opts.model || DEFAULT_JOB_SESSION_MODEL,
        name,
        task,
      });
      const out = parseJson(text, 'mc_start_session');
      if (typeof out.session_id !== 'string') throw new McError('mc_start_session did not return a session id.');
      return { sessionId: out.session_id };
    },

    async sendMessage(sessionId, message) {
      await callTool('mc_send_message', { session_id: sessionId, message });
    },

    async getSessionState(sessionId, jobId) {
      let status: unknown;
      try {
        status = parseJson(await callTool('mc_get_session_status', { session_id: sessionId }), 'mc_get_session_status').status;
      } catch {
        return 'unknown';
      }
      if (status === 'running' || status === 'idle') return status;
      if (status === 'error') return 'error';
      // A session whose Claude process died (killed, crashed) is "failed" in Mission Control.
      // Measured in Phase 4 (acceptance test 7): it says so within a second of the kill.
      if (status === 'failed' || status === 'ended') return 'ended';
      if (status !== 'completed') return 'unknown';
      // mc_get_session_status reports BOTH "idle between turns" and "ended" as "completed".
      // Session search returns the raw status, which tells them apart.
      try {
        const found = parseJson(
          await callTool('mc_search_sessions', { project_id: opts.runnerProjectId, query: `(${jobId})`, limit: 10 }),
          'mc_search_sessions',
        );
        const row = (found.sessions as { session_id: string; status: string }[] | undefined)?.find(
          (s) => s.session_id === sessionId,
        );
        if (!row) return 'idle';
        if (row.status === 'ended' || row.status === 'failed') return 'ended';
        if (row.status === 'error') return 'error';
        return 'idle';
      } catch {
        return 'idle';
      }
    },

    async endSession(sessionId) {
      await callTool('mc_end_session', { session_id: sessionId });
    },
  };
}

/** Mission Control may answer plain JSON or a one-event SSE stream; accept both. */
async function readJsonRpc(res: Response): Promise<{ result?: unknown; error?: { message?: string } }> {
  const raw = await res.text();
  const trimmed = raw.trim();
  if (trimmed.startsWith('{')) return JSON.parse(trimmed);
  const data = trimmed
    .split('\n')
    .filter((l) => l.startsWith('data:'))
    .map((l) => l.slice(5).trim())
    .pop();
  if (!data) throw new McError('Empty reply from Mission Control.');
  return JSON.parse(data);
}
