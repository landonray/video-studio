import { useEffect, useRef, useState } from 'react';
import * as tus from 'tus-js-client';
import { UPLOAD_CHUNK_BYTES, UPLOAD_RULES, type UploadPurpose } from '../../../shared/constants';
import { validateUploadFile } from '../../../shared/validation';
import { formatBytes } from '../format';
import { IconCheck, IconFile, IconUpload } from './icons';

export interface UploadItem {
  key: string;
  file: File;
  progress: number; // 0..1
  state: 'uploading' | 'done' | 'error';
  uploadId: string | null;
  error: string | null;
  previewUrl: string | null;
}

interface Props {
  purpose: UploadPurpose;
  label: string;
  hint: string;
  accept: string;
  onChange: (items: UploadItem[]) => void;
  error?: string;
}

function idFromUrl(url: string | null): string | null {
  return url ? (url.split('/').pop() ?? null) : null;
}

/**
 * Resumable, chunked upload (tus). Each file goes up in 50 MB pieces. If the connection drops,
 * it retries; if the page is reloaded and the same file is picked again, it resumes.
 */
export function Uploader({ purpose, label, hint, accept, onChange, error }: Props) {
  const rules = UPLOAD_RULES[purpose];
  const [items, setItems] = useState<UploadItem[]>([]);
  const [pickError, setPickError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const uploads = useRef(new Map<string, tus.Upload>());
  const inputRef = useRef<HTMLInputElement>(null);

  const update = (key: string, patch: Partial<UploadItem>) =>
    setItems((prev) => prev.map((it) => (it.key === key ? { ...it, ...patch } : it)));

  useEffect(() => onChange(items), [items, onChange]);
  useEffect(() => {
    const map = uploads.current;
    return () => map.forEach((u) => void u.abort());
  }, []);

  function start(item: UploadItem) {
    const upload = new tus.Upload(item.file, {
      endpoint: '/api/uploads',
      chunkSize: UPLOAD_CHUNK_BYTES,
      retryDelays: [0, 1000, 3000, 5000, 10000, 20000],
      removeFingerprintOnSuccess: true,
      metadata: { filename: item.file.name, filetype: item.file.type, purpose },
      onProgress: (sent, total) => update(item.key, { progress: total ? sent / total : 0 }),
      onSuccess: () => update(item.key, { state: 'done', progress: 1, uploadId: idFromUrl(upload.url) }),
      onError: (err) => {
        const body = (err as tus.DetailedError).originalResponse?.getBody();
        update(item.key, { state: 'error', error: body || 'Upload failed. Remove it and try again.' });
      },
    });
    uploads.current.set(item.key, upload);
    upload.findPreviousUploads().then((previous) => {
      if (previous.length) upload.resumeFromPreviousUpload(previous[0]);
      upload.start();
    });
  }

  function pick(files: FileList | null) {
    setPickError(null);
    if (!files?.length) return;
    const chosen = Array.from(files);
    if (items.length + chosen.length > rules.maxFiles) {
      setPickError(rules.maxFiles === 1 ? 'Just one file here.' : `Up to ${rules.maxFiles} files.`);
      return;
    }
    const added: UploadItem[] = [];
    for (const file of chosen) {
      const problem = validateUploadFile(purpose, file.name, file.size);
      if (problem) {
        setPickError(problem);
        continue;
      }
      added.push({
        key: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2)}`,
        file,
        progress: 0,
        state: 'uploading',
        uploadId: null,
        error: null,
        previewUrl: file.type.startsWith('image/') ? URL.createObjectURL(file) : null,
      });
    }
    setItems((prev) => [...prev, ...added]);
    added.forEach(start);
    if (inputRef.current) inputRef.current.value = '';
  }

  function remove(key: string) {
    void uploads.current.get(key)?.abort();
    uploads.current.delete(key);
    setItems((prev) => {
      const it = prev.find((p) => p.key === key);
      if (it?.previewUrl) URL.revokeObjectURL(it.previewUrl);
      return prev.filter((p) => p.key !== key);
    });
  }

  const full = items.length >= rules.maxFiles;
  return (
    <div className="field">
      <span className="label">{label}</span>
      <span className="hint">{hint}</span>
      {!full && (
        <label
          className={`dropzone${dragging ? ' dragging' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            pick(e.dataTransfer.files);
          }}
        >
          <input
            ref={inputRef}
            type="file"
            accept={accept}
            multiple={rules.maxFiles > 1}
            onChange={(e) => pick(e.target.files)}
            data-testid={`file-input-${purpose}`}
          />
          <span className="dropzone-icon">
            <IconUpload size={22} />
          </span>
          <span className="dropzone-text">
            <span className="dropzone-cta">Choose {rules.maxFiles > 1 ? 'files' : 'a file'}</span> or drag {rules.maxFiles > 1 ? 'them' : 'it'} here
          </span>
        </label>
      )}
      {(pickError || error) && <p className="error">{pickError || error}</p>}
      {items.length > 0 && (
        <ul className="upload-list">
          {items.map((it) => (
            <li key={it.key} data-testid="upload-item" data-state={it.state}>
              {it.previewUrl ? (
                <img src={it.previewUrl} alt="" />
              ) : (
                <span className="file-icon">
                  <IconFile size={20} />
                </span>
              )}
              <div className="upload-info">
                <div className="name">{it.file.name}</div>
                <div className="meta">
                  {formatBytes(it.file.size)} ·{' '}
                  {it.state === 'done' ? 'Uploaded' : it.state === 'error' ? it.error : `${Math.floor(it.progress * 100)}%`}
                </div>
                {it.state !== 'done' && <progress value={it.progress} max={1} />}
              </div>
              {it.state === 'done' && (
                <span className="upload-done" aria-hidden="true">
                  <IconCheck size={16} strokeWidth={2.4} />
                </span>
              )}
              <button type="button" className="link" onClick={() => remove(it.key)}>
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
