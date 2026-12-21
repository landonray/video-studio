import { describe, expect, it } from 'vitest';
import { approvalId, messages } from '../server/jobs/messages';

// The runner rules (runner/CLAUDE.md) recognise `[Video Studio] APPROVAL|CHANGES|ANSWER <id> — …`
// and `[Video Studio] CONTINUE`. The session's duplicate check keys on <id>.
const FORMAT = /^\[Video Studio\] (APPROVAL|CHANGES|ANSWER) (\S+) — /;

describe('relayed messages', () => {
  it('every message type matches the format the runner rules expect, carrying its id', () => {
    const all = [
      messages.approvePlan('apr-r1-1', 'Jordan'),
      messages.changePlan('chg-r1-2', 'Jordan', 'Shorter intro'),
      messages.approveClips('apr-r1-3', 'Casey', ['m2'], 4),
      messages.changeClips('chg-r1-4', 'Casey', 'Find a pricing clip'),
      messages.approveFinal('apr-r1-5', 'Taylor', 'explainer', 2),
      messages.changeExplainer('chg-r1-6', 'Taylor', 1, 'Bigger logo'),
      messages.changeShorts('chg-r1-7', 'Casey', 1, null, { 'm1-intro': 'Start later' }),
      messages.answer('ans-r1-8', 'Alex', 'Yes, mention pricing'),
    ];
    all.forEach((m, i) => {
      const match = FORMAT.exec(m);
      expect(match, m).not.toBeNull();
      expect(match![2]).toMatch(new RegExp(`-r1-${i + 1}$`));
    });
    expect(messages.continue()).toBe('[Video Studio] CONTINUE');
  });

  it('matches the exact wording the Phase 0 sessions acted on', () => {
    expect(messages.approveClips('apr-shorts-001', 'Alex', [], 2)).toBe(
      '[Video Studio] APPROVAL apr-shorts-001 — Clip list approved by Alex. Drop: none. Cut the remaining 2 shorts.',
    );
    expect(messages.approveClips('apr-x-1', 'Casey', ['m2', 'm5'], 3)).toContain('Drop: m2, m5. Cut the remaining 3 shorts.');
    expect(messages.approveFinal('apr-explainer-002', 'Alex', 'explainer', 2)).toBe(
      '[Video Studio] APPROVAL apr-explainer-002 — v2 approved by Alex. Mark the job done.',
    );
  });

  it('change requests name the version and keep earlier renders', () => {
    expect(messages.changeExplainer('chg-x-1', 'Jordan', 1, 'Bigger UI')).toContain('Render as v2 without touching v1.');
    const shorts = messages.changeShorts('chg-x-2', 'Casey', 1, 'All a bit faster', { 'm1-a': 'Cut the first sentence', 'm2-b': '  ' });
    expect(shorts).toContain('- m1-a: Cut the first sentence');
    expect(shorts).not.toContain('m2-b');
    expect(shorts).toContain('Redo only the shorts named above');
  });

  it('approval ids are unique per request and per sequence number', () => {
    const ids = new Set<string>();
    for (const req of ['abc', 'abd']) for (let n = 1; n <= 50; n++) ids.add(approvalId(n % 2 ? 'APPROVAL' : 'CHANGES', req, n));
    expect(ids.size).toBe(100);
    expect(approvalId('APPROVAL', 'k3x9', 4)).toBe('apr-k3x9-4');
    expect(approvalId('CHANGES', 'k3x9', 5)).toBe('chg-k3x9-5');
    expect(approvalId('ANSWER', 'k3x9', 6)).toBe('ans-k3x9-6');
  });
});
