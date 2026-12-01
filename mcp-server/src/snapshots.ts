// Change snapshots: before any tool writes configuration, the previous state is saved
// here so the change can be inspected and undone with restore_change_snapshot.

import { randomBytes } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { errorMessage, log } from './log.ts';
import { atomicWrite, ensureWritableDir } from './state-store.ts';
import type { Target } from './targets.ts';
import { redactSecrets, slugify } from './util.ts';

export interface SnapshotRecord {
  id: string;
  createdAt: string;
  label: string;
  target: Target;
  /** State of the target before the change. */
  data: unknown;
}

export interface SnapshotSummary {
  id: string;
  createdAt: string;
  label: string;
  target: Target;
}

const ID_PATTERN = /^[\w.-]+$/;

export class SnapshotStore {
  readonly dir: string;
  private readonly limit: number;
  private readonly memory = new Map<string, SnapshotRecord>();
  private persistent = true;
  private lastTime = 0;

  constructor(dir: string, limit: number) {
    this.dir = dir;
    this.limit = limit;
  }

  async init(): Promise<void> {
    this.persistent = await ensureWritableDir(this.dir);
  }

  get isPersistent(): boolean {
    return this.persistent;
  }

  async save(rawLabel: string, target: Target, data: unknown): Promise<SnapshotRecord> {
    // The label is listed and is part of the id. The data stays complete, so it can be restored.
    const label = redactSecrets(rawLabel);
    // Strictly increasing times keep the ids, and so the listing and pruning order, in creation order.
    const time = Math.max(Date.now(), this.lastTime + 1);
    this.lastTime = time;
    const createdAt = new Date(time).toISOString();
    const stamp = createdAt.replace(/[-:.]/g, '');
    const id = `${stamp}-${slugify(label)}-${randomBytes(2).toString('hex')}`;
    const record: SnapshotRecord = { id, createdAt, label, target, data };
    if (this.persistent) {
      try {
        await atomicWrite(this.file(id), JSON.stringify(record, null, 2));
        await this.prune();
        return record;
      } catch (error) {
        log.warn('Could not write snapshot to disk; keeping snapshots in memory', { error: errorMessage(error) });
        this.persistent = false;
      }
    }
    this.memory.set(id, record);
    while (this.memory.size > this.limit) {
      const oldest = this.memory.keys().next().value;
      if (oldest === undefined) break;
      this.memory.delete(oldest);
    }
    return record;
  }

  async list(limit = 50): Promise<SnapshotSummary[]> {
    const summaries: SnapshotSummary[] = [];
    if (this.persistent) {
      const ids = (await this.ids()).slice(-limit).reverse();
      for (const id of ids) {
        const record = await this.get(id).catch(() => undefined);
        if (record) summaries.push({ id: record.id, createdAt: record.createdAt, label: record.label, target: record.target });
      }
    }
    const fromMemory = [...this.memory.values()].reverse().map(({ id, createdAt, label, target }) => ({ id, createdAt, label, target }));
    return [...fromMemory, ...summaries].slice(0, limit);
  }

  async get(id: string): Promise<SnapshotRecord | undefined> {
    if (!ID_PATTERN.test(id)) return undefined;
    const inMemory = this.memory.get(id);
    if (inMemory) return inMemory;
    if (!this.persistent) return undefined;
    try {
      return JSON.parse(await readFile(this.file(id), 'utf8')) as SnapshotRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async count(): Promise<number> {
    return this.memory.size + (this.persistent ? (await this.ids()).length : 0);
  }

  private async ids(): Promise<string[]> {
    try {
      const names = await readdir(this.dir);
      return names
        .filter((name) => name.endsWith('.json'))
        .map((name) => name.slice(0, -'.json'.length))
        .sort();
    } catch {
      return [];
    }
  }

  private async prune(): Promise<void> {
    const ids = await this.ids();
    const excess = ids.length - this.limit;
    for (const id of ids.slice(0, Math.max(0, excess))) await rm(this.file(id), { force: true });
  }

  private file(id: string): string {
    return path.join(this.dir, `${id}.json`);
  }
}
