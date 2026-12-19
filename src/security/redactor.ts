import type { RedactionResult } from '../types/security.js';

const mask = '[REDACTED]';
const sensitive = /password|passwd|privatekey|passphrase|apikey|secret|token|authorization|accesskey|cookie|entrancecode/;
const pem = /-----BEGIN (?:[A-Z0-9 -]+ )?PRIVATE KEY-----[\s\S]*?(?:-----END (?:[A-Z0-9 -]+ )?PRIVATE KEY-----|$)/gi;
const bearer = /\bBearer\s+[^\s,;"'<>]+/gi;

export class Redactor {
  #secrets = new Set<string>();
  #ordered: string[] = [];

  constructor(secrets: Iterable<string> = []) {
    this.registerSecrets(secrets);
  }

  registerSecrets(secrets: Iterable<string>): void {
    for (const value of secrets) if (value) this.#secrets.add(value);
    this.#ordered = [...this.#secrets].sort((a, b) => b.length - a.length);
  }

  redactText(text: string, onMatch: () => void = () => {}): string {
    const replace = () => { onMatch(); return mask; };
    let result = text.replace(pem, replace).replace(bearer, replace);
    for (const value of this.#ordered) result = result.replaceAll(value, replace);
    return result;
  }

  redact(input: unknown): RedactionResult {
    const ancestors = new WeakSet<object>();
    let redactedCount = 0;
    const count = () => { redactedCount++; };
    const visit = (value: unknown, depth: number): unknown => {
      if (typeof value === 'function') return undefined;
      if (typeof value === 'string') return this.redactText(value, count);
      if (typeof value === 'bigint') return this.redactText(String(value), count);
      if (value === null || typeof value !== 'object') return value;
      if (ancestors.has(value)) return '[Circular]';
      if (depth > 100 || ArrayBuffer.isView(value)) { count(); return mask; }
      if (value instanceof Error) return { name: this.redactText(value.name, count), message: this.redactText(value.message, count) };
      ancestors.add(value);
      const result = Array.isArray(value)
        ? value.map(item => visit(item, depth + 1))
        : Object.fromEntries(Object.entries(value).map(([key, item]) => {
            const cleanKey = this.redactText(key, count);
            if (sensitive.test(key.toLowerCase().replace(/[^a-z0-9]/g, ''))) {
              count();
              return [cleanKey, mask];
            }
            return [cleanKey, visit(item, depth + 1)];
          }));
      ancestors.delete(value);
      return result;
    };
    return { value: visit(input, 0), redactedCount };
  }
}

export const defaultRedactor = new Redactor();
export const redactText = (value: string) => defaultRedactor.redactText(value);
