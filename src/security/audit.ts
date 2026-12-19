import { appendFile, mkdir, open } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { AppConfig } from '../types/config.js';
import type { AuditEntry } from '../types/security.js';
import type { Redactor } from './redactor.js';
import type { Logger } from '../utils/logger.js';

interface Filter {
  toolName?: string;
  panelId?: string;
  outcome?: AuditEntry['outcome'];
  limit?: number;
}

// 按换行字节反向分块，不在 UTF-8 字符中间解码，也无需把整个日志读入内存。
async function* recentLines(path: string) {
  const file = await open(path, 'r');
  try {
    let offset = (await file.stat()).size;
    let tail = Buffer.alloc(0);
    while (offset > 0) {
      const size = Math.min(offset, 65536);
      offset -= size;
      const block = Buffer.alloc(size);
      const { bytesRead } = await file.read(block, 0, size, offset);
      const data = Buffer.concat([block.subarray(0, bytesRead), tail]);
      let end = data.length;
      for (let i = end - 1; i >= 0; i--) {
        if (data[i] !== 10) continue;
        if (i + 1 < end) yield data.toString('utf8', i + 1, end);
        end = i;
      }
      tail = data.subarray(0, end);
    }
    if (tail.length) yield tail.toString();
  } finally { await file.close(); }
}

export class AuditLog {
  private writes = Promise.resolve();

  constructor(private readonly config: AppConfig['security']['audit'],
    private readonly redactor: Redactor, private readonly logger: Logger) {}

  async append(entry: AuditEntry) {
    if (!this.config.enabled) return;
    const { file_path, max_payload_chars: limit } = this.config;
    this.writes = this.writes.then(async () => {
      const clean = this.redactor.redact(entry).value as AuditEntry;
      const payload = JSON.stringify(clean.payload);
      if (payload && payload.length > limit) clean.payload = payload.slice(0, limit - 1) + '…';
      if (clean.error) clean.error = clean.error.slice(0, limit);
      await mkdir(dirname(file_path), { recursive: true });
      await appendFile(file_path, JSON.stringify(clean) + '\n', { mode: 0o600 });
    }).catch(() => this.logger.warn('审计日志写入失败，请检查目录权限和磁盘空间'));
    return this.writes;
  }

  async query(filter: Filter = {}) {
    const results: AuditEntry[] = [];
    if (!this.config.enabled) return results;
    await this.writes;
    try {
      for await (const line of recentLines(this.config.file_path)) {
        let entry: AuditEntry;
        try { entry = JSON.parse(line); } catch { continue; }
        if (!Array.isArray(entry?.panelIds) || (filter.toolName && entry.toolName !== filter.toolName) ||
          (filter.panelId && !entry.panelIds.includes(filter.panelId)) ||
          (filter.outcome && entry.outcome !== filter.outcome)) continue;
        results.push(this.redactor.redact(entry).value as AuditEntry);
        if (results.length >= (filter.limit ?? 20)) break;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('审计日志读取失败', { cause: error });
    }
    return results;
  }
}
