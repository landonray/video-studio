import type { ReactNode } from 'react';
import type { RequestKind } from '../../../shared/constants';
import { kindInfo } from './kinds';

// The shared frame of the three new-video forms: the form in titled sections on the left, and a
// sticky summary card on the right (what was chosen, what happens next, and the submit button).

export function FormPage({ title, intro, children }: { title: string; intro: ReactNode; children: ReactNode }) {
  return (
    <section className="form-page">
      <div className="page-head">
        <div>
          <h1>{title}</h1>
          <p className="page-sub">{intro}</p>
        </div>
      </div>
      <div className="form-layout">{children}</div>
    </section>
  );
}

export function FormSection({ title, hint, children, testId }: { title: string; hint?: ReactNode; children: ReactNode; testId?: string }) {
  return (
    <section className="form-section" data-testid={testId}>
      <div className="form-section-head">
        <h2>{title}</h2>
        {hint && <p className="hint">{hint}</p>}
      </div>
      <div className="form-section-body">{children}</div>
    </section>
  );
}

export function SummaryCard({
  kind,
  rows,
  steps,
  children,
}: {
  kind: RequestKind;
  rows: [string, ReactNode][];
  steps: string[];
  /** The submit button and any form-level error. */
  children: ReactNode;
}) {
  const { Icon, name, description } = kindInfo(kind);
  return (
    <aside className="summary-card" aria-label="Summary">
      <div className="summary-kind" data-kind={kind}>
        <span className="kind-icon">
          <Icon size={20} />
        </span>
        <div>
          <div className="summary-kind-name">{name}</div>
          <div className="summary-kind-desc">{description}</div>
        </div>
      </div>
      {rows.length > 0 && (
        <dl className="summary-rows">
          {rows.map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      )}
      <div className="summary-next">
        <div className="summary-next-title">What happens next</div>
        <ol>
          {steps.map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
      </div>
      <div className="summary-actions">{children}</div>
    </aside>
  );
}
