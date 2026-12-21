import { useEffect, useRef } from 'react';
import { IconClose } from './icons';
import { KindCards } from './kinds';

// The "New video" chooser: the three kinds as cards, in a native modal dialog (focus trap,
// Escape to close and the backdrop come from the browser).

export function NewVideoDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);

  return (
    <dialog
      ref={ref}
      className="new-video-dialog"
      aria-labelledby="new-video-title"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose(); // a click on the backdrop
      }}
    >
      {open && (
        <div className="dialog-body">
          <div className="dialog-head">
            <div>
              <h2 id="new-video-title">Start a new video</h2>
              <p className="muted">Pick the kind you need. Nothing is final until you approve it.</p>
            </div>
            <button type="button" className="icon-button" aria-label="Close" onClick={onClose}>
              <IconClose size={18} />
            </button>
          </div>
          <KindCards onPick={onClose} />
        </div>
      )}
    </dialog>
  );
}
