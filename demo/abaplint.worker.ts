// Minimal Buffer shim for @abaplint/core inside a browser Web Worker.
if (typeof globalThis.Buffer === 'undefined') {
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  class MiniBuffer extends Uint8Array {
    static from(input: string | ArrayLike<number>): MiniBuffer {
      if (typeof input === 'string') return new MiniBuffer(enc.encode(input));
      return new MiniBuffer(input);
    }
    static alloc(size: number): MiniBuffer {
      return new MiniBuffer(size);
    }
    static isBuffer(v: unknown): v is MiniBuffer {
      return v instanceof Uint8Array;
    }
    override toString(encoding = 'utf8'): string {
      if (encoding === 'hex') return [...this].map((b) => b.toString(16).padStart(2, '0')).join('');
      return dec.decode(this);
    }
  }
  (globalThis as { Buffer?: unknown }).Buffer = MiniBuffer;
}

const abaplint = await import('@abaplint/core');
const { serveAbapLinter } = await import('../packages/codemirror-lang-abap/dist/lint-worker.js');

serveAbapLinter(abaplint, self);
