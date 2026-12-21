// Messages relayed to a job session (runner/CLAUDE.md "Messages from the app"). Every approval,
// change request and answer carries a unique id so a duplicate delivery
// is recognised by the session and ignored.

export type MessageKind = 'APPROVAL' | 'CHANGES' | 'ANSWER';

const PREFIX: Record<MessageKind, string> = { APPROVAL: 'apr', CHANGES: 'chg', ANSWER: 'ans' };

/** e.g. apr-k3x9…-4. `seq` is the request's own counter, so ids never repeat within a request. */
export function approvalId(kind: MessageKind, requestId: string, seq: number): string {
  return `${PREFIX[kind]}-${requestId}-${seq}`;
}

function msg(kind: MessageKind, id: string, body: string): string {
  return `[Video Studio] ${kind} ${id} — ${body}`;
}

const note = (comment?: string | null) => (comment?.trim() ? `\nNote from the team: ${comment.trim()}` : '');

export const messages = {
  approvePlan: (id: string, who: string, comment?: string | null) =>
    msg('APPROVAL', id, `Plan approved by ${who}. Build and render.${note(comment)}`),

  changePlan: (id: string, who: string, comment: string) =>
    msg('CHANGES', id, `Feedback from ${who} on the plan:\n${comment.trim()}\nRevise the plan and wait for approval again.`),

  approveClips: (id: string, who: string, drop: string[], keepCount: number, comment?: string | null) =>
    msg(
      'APPROVAL',
      id,
      `Clip list approved by ${who}. Drop: ${drop.length ? drop.join(', ') : 'none'}. Cut the remaining ${keepCount} short${
        keepCount === 1 ? '' : 's'
      }.${note(comment)}`,
    ),

  changeClips: (id: string, who: string, comment: string) =>
    msg('CHANGES', id, `Feedback from ${who} on the clip list:\n${comment.trim()}\nRevise moments.json and wait for approval again.`),

  approveFinal: (id: string, who: string, kind: 'explainer' | 'shorts' | 'narrated_slides', version: number) =>
    msg(
      'APPROVAL',
      id,
      kind === 'shorts'
        ? `Final shorts (v${version}) approved by ${who}. Mark the job done.`
        : `v${version} approved by ${who}. Mark the job done.`,
    ),

  /** `next`: the version to render (an edit of an approved video may skip numbers a cancelled edit used). */
  changeExplainer: (id: string, who: string, version: number, comment: string, next = version + 1) =>
    msg(
      'CHANGES',
      id,
      `Feedback from ${who} on v${version}:\n${comment.trim()}\nKeep everything else. Render as v${next} without touching v${version}.`,
    ),

  /** `perClip` maps a short's name to its "redo this one" comment. */
  changeShorts: (id: string, who: string, version: number, comment: string | null, perClip: Record<string, string>) => {
    const lines = Object.entries(perClip)
      .filter(([, c]) => c.trim())
      .map(([name, c]) => `- ${name}: ${c.trim()}`);
    const general = comment?.trim() ? `\n${comment.trim()}` : '';
    const scope = lines.length ? '\nRedo only the shorts named above; keep the others as they are.' : '';
    return msg('CHANGES', id, `Feedback from ${who} on the shorts (v${version}):${general}${lines.length ? `\n${lines.join('\n')}` : ''}${scope}`);
  },

  /**
   * Narrated slides (spec §4.3b step 3): `slides` maps a slide number to its new narration.
   * The session updates talk-track.json, re-voices only those slides and re-times the rest.
   */
  changeSlides: (id: string, who: string, version: number, comment: string | null, slides: Record<string, string>, next = version + 1) => {
    const entries = Object.entries(slides)
      .filter(([, t]) => t.trim())
      .sort((a, b) => Number(a[0]) - Number(b[0]));
    const lines = entries.map(([n, t]) => `- Slide ${n}, new narration: ${JSON.stringify(t.trim())}`);
    const general = comment?.trim() ? `\n${comment.trim()}` : '';
    const scope = entries.length
      ? `\nUpdate talk-track.json for ${entries.length === 1 ? 'that slide' : 'those slides'}, regenerate only ${
          entries.length === 1 ? 'its' : 'their'
        } narration, keep every other slide's audio, re-time and render as v${next} without touching v${version}.`
      : `\nKeep everything else. Render as v${next} without touching v${version}.`;
    return msg('CHANGES', id, `Feedback from ${who} on v${version}:${lines.length ? `\n${lines.join('\n')}` : ''}${general}${scope}`);
  },

  /** Brand jobs (runner/CLAUDE.md "Brands"): the samples are approved and the app saved the brand. */
  approveBrand: (id: string, who: string, round: number) =>
    msg('APPROVAL', id, `Sample frames (round ${round}) approved by ${who}. The app has saved the brand. Mark the job done.`),

  changeBrand: (id: string, who: string, round: number, comment: string) =>
    msg(
      'CHANGES',
      id,
      `Feedback from ${who} on the sample frames (round ${round}):\n${comment.trim()}\nRevise the brand files, render new samples into samples/v${round + 1}/ without touching round ${round}, and wait for approval again.`,
    ),

  answer: (id: string, who: string, text: string) => msg('ANSWER', id, `${who} says: ${text.trim()}`),

  /** Retry's first line: "you were interrupted, pick up where you left off". The whole message is buildContinueMessage. */
  continue: () => '[Video Studio] CONTINUE',
};
