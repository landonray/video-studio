// archiver 8 ships no type declarations; this covers the small part Video Studio uses.
declare module 'archiver' {
  import type { Writable } from 'node:stream';
  export class ZipArchive {
    constructor(options?: { store?: boolean; zlib?: { level?: number } });
    pipe<T extends Writable>(dest: T): T;
    file(path: string, data: { name: string }): this;
    finalize(): Promise<void>;
    abort(): this;
    on(event: 'error' | 'warning', listener: (err: Error) => void): this;
  }
}
