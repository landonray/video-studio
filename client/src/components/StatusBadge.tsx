import { STATUS_LABELS, type RequestStatus } from '../../../shared/constants';

export function ordinal(n: number): string {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return `${n}${s[(v - 20) % 10] || s[v] || s[0]}`;
}

export function statusText(status: RequestStatus, queuePosition: number | null): string {
  if (status === 'queued' && queuePosition) return `Queued (${ordinal(queuePosition)} in line)`;
  return STATUS_LABELS[status];
}

export function StatusBadge({ status, queuePosition }: { status: RequestStatus; queuePosition: number | null }) {
  return (
    <span className={`badge badge-${status}`} data-testid="status-badge">
      <span className="badge-dot" aria-hidden="true" />
      {statusText(status, queuePosition)}
    </span>
  );
}
