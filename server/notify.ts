// Slack notifications to #video-studio through one incoming webhook (spec §2, §4.2, test 8).
// Posting never blocks or breaks anything: it runs in the background, gives up after 10 s, and
// failures are only logged. With no SLACK_WEBHOOK_URL yet, the would-be post is logged instead.

export interface Notifier {
  /** Queue a post. Returns immediately; never throws. */
  post(text: string): void;
  /** Wait for queued posts to finish (tests, shutdown). */
  flush(): Promise<void>;
}

export function createSlackNotifier(o: {
  webhookUrl: string | null;
  fetchImpl?: typeof fetch;
  log?: (msg: string) => void;
}): Notifier {
  const doFetch = o.fetchImpl ?? fetch;
  const log = o.log ?? ((m: string) => console.log(m));
  const pending = new Set<Promise<void>>();

  async function send(text: string): Promise<void> {
    if (!o.webhookUrl) {
      log(`[slack] SLACK_WEBHOOK_URL not set; would post: ${text}`);
      return;
    }
    try {
      const res = await doFetch(o.webhookUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) log(`[slack] post failed with ${res.status}: ${text}`);
    } catch (err) {
      log(`[slack] post failed (${(err as Error).message}): ${text}`);
    }
  }

  return {
    post(text) {
      const p = send(text).finally(() => pending.delete(p));
      pending.add(p);
    },
    async flush() {
      await Promise.all([...pending]);
    },
  };
}

/** Slack's own escaping for text and link labels. */
export function slackEscape(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function requestLink(publicUrl: string, id: string, title: string): string {
  return `<${publicUrl}/requests/${encodeURIComponent(id)}|${slackEscape(title)}>`;
}

export function personName(p: { name: string | null; email: string }): string {
  return p.name?.trim() || p.email;
}
