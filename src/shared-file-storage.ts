// keeps installed package files in shared memory.
//
// A project's node_modules can hold a gigabyte. Kept in ordinary ArrayBuffers on
// the page's thread, those bytes count towards the browser's external-memory
// limit, and near that limit it collects garbage back to back without freeing
// anything: a preview that shares the page's thread freezes for seconds at a
// time. SharedArrayBuffer memory is not counted, so it does not.

/** Size of one shared block. Small files are packed into it one after another. */
const BLOCK_BYTES = 8 * 1024 * 1024;

/** A file this big gets a block of its own, so it never wastes the rest of a shared one. */
const OWN_BLOCK_BYTES = BLOCK_BYTES / 8;

/** Whether these bytes live in shared memory. Many browser APIs refuse such a view. */
export function isSharedMemory(bytes: Uint8Array): boolean {
  return typeof SharedArrayBuffer !== 'undefined' && bytes.buffer instanceof SharedArrayBuffer;
}

/** Copies file contents into shared memory. A block is freed once no file in it is left. */
export class SharedFileStorage {
  private block: Uint8Array | null = null;
  private used = 0;

  /** The storage, or null where the page cannot use SharedArrayBuffer. */
  static createIfSupported(): SharedFileStorage | null {
    return typeof SharedArrayBuffer === 'undefined' ? null : new SharedFileStorage();
  }

  /** Whether a file belongs here: only installed packages do, a project's own files stay ordinary. */
  accepts(path: string): boolean {
    return path.includes('/node_modules/');
  }

  /** Copies the bytes into shared memory and returns the copy. */
  store(bytes: Uint8Array): Uint8Array {
    const size = bytes.byteLength;
    if (size === 0) return new Uint8Array(0);

    if (size >= OWN_BLOCK_BYTES) {
      const own = new Uint8Array(new SharedArrayBuffer(size));
      own.set(bytes);
      return own;
    }

    if (!this.block || this.used + size > BLOCK_BYTES) {
      this.block = new Uint8Array(new SharedArrayBuffer(BLOCK_BYTES));
      this.used = 0;
    }
    const stored = this.block.subarray(this.used, this.used + size);
    stored.set(bytes);
    this.used += size;
    return stored;
  }
}
