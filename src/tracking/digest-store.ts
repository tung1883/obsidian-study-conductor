import type { DataAdapter } from 'obsidian';
import type { NoteDigest } from '../methods/digest';

// Digests live in their own file inside the plugin folder so data.json stays small.
export class DigestStore {
  private digests: Record<string, NoteDigest> = {};

  constructor(private adapter: DataAdapter, private path: string) {}

  async load() {
    try {
      if (await this.adapter.exists(this.path)) {
        const raw = JSON.parse(await this.adapter.read(this.path)) as Record<string, NoteDigest>;
        if (raw && typeof raw === 'object') this.digests = raw;
      }
    } catch {
      this.digests = {};
    }
  }

  get(path: string, hash: string): NoteDigest | undefined {
    const d = this.digests[path];
    return d && d.hash === hash ? d : undefined;
  }

  // Cheap check for the picker: same file modification time as when the digest was built.
  isFresh(path: string, mtime: number): boolean {
    return this.digests[path]?.mtime === mtime;
  }

  async set(path: string, digest: NoteDigest) {
    this.digests[path] = digest;
    await this.adapter.write(this.path, JSON.stringify(this.digests));
  }

  async rename(oldPath: string, newPath: string) {
    if (!this.digests[oldPath]) return;
    this.digests[newPath] = this.digests[oldPath];
    delete this.digests[oldPath];
    await this.adapter.write(this.path, JSON.stringify(this.digests));
  }
}
