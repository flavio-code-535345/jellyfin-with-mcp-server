// Small persistent key/value store backed by files in the state directory (/state in
// the container). Falls back to memory when the directory is not writable.

import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { errorMessage, log } from './log.ts';

export async function atomicWrite(file: string, content: string): Promise<void> {
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, content, { mode: 0o600 });
  await rename(temp, file);
}

export async function ensureWritableDir(dir: string): Promise<boolean> {
  try {
    await mkdir(dir, { recursive: true });
    await access(dir, constants.W_OK);
    return true;
  } catch (error) {
    log.warn(`Directory ${dir} is not writable; keeping its data in memory only`, { error: errorMessage(error) });
    return false;
  }
}

export class StateStore {
  readonly dir: string;
  private readonly memory = new Map<string, string>();
  private persistent = true;

  constructor(dir: string) {
    this.dir = dir;
  }

  async init(): Promise<void> {
    this.persistent = await ensureWritableDir(this.dir);
  }

  get isPersistent(): boolean {
    return this.persistent;
  }

  async read(name: string): Promise<string | undefined> {
    if (!this.persistent) return this.memory.get(name);
    try {
      return (await readFile(this.file(name), 'utf8')).trim() || undefined;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async write(name: string, content: string): Promise<void> {
    if (!this.persistent) {
      this.memory.set(name, content);
      return;
    }
    try {
      await atomicWrite(this.file(name), content);
    } catch (error) {
      log.warn(`Could not save ${name} to ${this.dir}; keeping it in memory`, { error: errorMessage(error) });
      this.persistent = false;
      this.memory.set(name, content);
    }
  }

  async remove(name: string): Promise<void> {
    this.memory.delete(name);
    if (this.persistent) await rm(this.file(name), { force: true });
  }

  /** Stable device id, so Jellyfin shows one device for this server instead of one per restart. */
  async deviceId(): Promise<string> {
    const existing = await this.read('device-id');
    if (existing) return existing;
    const id = randomUUID();
    await this.write('device-id', id);
    return id;
  }

  private file(name: string): string {
    return path.join(this.dir, name);
  }
}
