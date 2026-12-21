import { useState } from 'react';
import type { RequestDetail } from '../../../shared/types';
import { api } from '../api';
import { formatDateTime } from '../format';

// The request page's comment thread (spec §3.5). Anyone on the team can comment; comments are
// stored as events and are for the team only (they are not sent to the job).

export function Comments({ req, onChanged }: { req: RequestDetail; onChanged: () => void }) {
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send() {
    if (!text.trim()) return;
    setBusy(true);
    setError(null);
    try {
      await api.comment(req.id, text);
      setText('');
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Something went wrong.');
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card" data-testid="comments">
      <h2>Comments</h2>
      {req.comments.length === 0 ? (
        <p className="muted">No comments yet. Notes here are for the team; the job doesn't see them.</p>
      ) : (
        <ol className="comments">
          {req.comments.map((c) => (
            <li key={c.id} data-testid="comment">
              <div className="comment-head">
                <strong>{c.author?.name ?? c.author?.email ?? 'Someone'}</strong>
                <span className="muted small">{formatDateTime(c.createdAt)}</span>
              </div>
              <p className="pre">{c.message}</p>
            </li>
          ))}
        </ol>
      )}
      <textarea
        name="comment"
        aria-label="Add a comment"
        rows={2}
        placeholder="Add a comment for the team"
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) void send();
        }}
      />
      {error && <p className="error">{error}</p>}
      <div className="row-actions">
        <button type="button" className="button" disabled={busy || !text.trim()} onClick={() => void send()}>
          Post comment
        </button>
      </div>
    </div>
  );
}
