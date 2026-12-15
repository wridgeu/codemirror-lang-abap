// Minimal Buffer shim for @abaplint/core inside a browser Web Worker.
if (typeof globalThis.Buffer === 'undefined') {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  class MiniBuffer extends Uint8Array {
    override toString(encoding = 'utf8'): string {
      if (encoding === 'hex') return [...this].map((b) => b.toString(16).padStart(2, '0')).join('');
      return dec.decode(this);
    }
  }
  const BufferShim = Object.assign((size: number) => new MiniBuffer(size), {
    from(input: string | ArrayLike<number>): MiniBuffer {
      if (typeof input === 'string') return new MiniBuffer(enc.encode(input));
      return new MiniBuffer(input);
    },
    alloc(size: number): MiniBuffer {
      return new MiniBuffer(size);
    },
    isBuffer(v: unknown): v is MiniBuffer {
      return v instanceof Uint8Array;
    },
  });
  (globalThis as { Buffer?: unknown }).Buffer = BufferShim;
}

const abaplint = await import('@abaplint/core');
const { serveAbapLinter } = await import('codemirror-lang-abap/lint-worker');

serveAbapLinter(abaplint, self);
