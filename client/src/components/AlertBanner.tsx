import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import type { AlertDto } from '../../../shared/types';
import { api } from '../api';
import { timeAgo } from '../format';
import { IconAlert } from './icons';

// Spending, disk and runaway-job alerts on the alert banner (ALERT_EMAILS) (spec §4.6). The server returns
// an empty list for everyone else. Alerts never block anything; this is only a heads-up.

export function AlertBanner() {
  const [alerts, setAlerts] = useState<AlertDto[]>([]);

  useEffect(() => {
    let live = true;
    api
      .alerts()
      .then((r) => live && setAlerts(r.alerts))
      .catch(() => undefined); // the banner is optional; never break the page over it
    return () => {
      live = false;
    };
  }, []);

  if (!alerts.length) return null;
  return (
    <div className="alert-banner" role="status" aria-label="Heads-up" data-testid="alert-banner">
      <ul>
        {alerts.map((a) => (
          <li key={a.id} data-testid="alert">
            <IconAlert className="alert-icon" size={17} />
            <span className="alert-text">
              {a.message}
              {a.requestId && (
                <>
                  {' '}
                  <Link to={`/requests/${a.requestId}`}>Open the request</Link>
                </>
              )}
              <span className="alert-time"> · {timeAgo(a.createdAt)}</span>
            </span>
            <button
              type="button"
              className="link alert-close"
              aria-label="Close this alert"
              onClick={() => {
                setAlerts((list) => list.filter((x) => x.id !== a.id));
                void api.dismissAlert(a.id).catch(() => undefined);
              }}
            >
              Close
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}
