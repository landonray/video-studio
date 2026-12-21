import { useEffect, useState, type ImgHTMLAttributes } from 'react';

/**
 * An <img> that retries a failed load twice (after 1 s, then 3 s) before showing it as broken.
 * On 2026-10-22 three of nineteen slide thumbnails stayed broken on the live site while the files
 * were fine and the app logged no refusal; the same deck loaded cleanly without Cloudflare in the
 * path, so the failure was in transit. A retry turns a passing hiccup into a slower image instead
 * of a broken one.
 */
const RETRY_DELAYS_MS = [1000, 3000];

export function RetryImg({ src, onError, ...rest }: ImgHTMLAttributes<HTMLImageElement>) {
  const [attempt, setAttempt] = useState(0);
  useEffect(() => setAttempt(0), [src]);
  const shown = src && attempt > 0 ? `${src}${src.includes('?') ? '&' : '?'}retry=${attempt}` : src;
  return (
    <img
      {...rest}
      src={shown}
      onError={(e) => {
        if (attempt < RETRY_DELAYS_MS.length) {
          const next = attempt + 1;
          window.setTimeout(() => setAttempt((a) => (a === next - 1 ? next : a)), RETRY_DELAYS_MS[attempt]);
        } else onError?.(e);
      }}
    />
  );
}
