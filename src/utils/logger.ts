import { defaultRedactor } from '../security/redactor.js';
import type { LogLevel } from '../types/config.js';

const levels = { debug: 0, info: 1, warn: 2, error: 3 };

export class Logger {
  constructor(private readonly level: LogLevel = 'info', private readonly redactor = defaultRedactor) {}

  private log(level: LogLevel, message: string, context?: unknown): void {
    if (levels[level] < levels[this.level]) return;
    const entry = {
      timestamp: new Date().toISOString(), level,
      message: this.redactor.redactText(message),
      context: this.redactor.redact(context).value,
    };
    process.stderr.write(JSON.stringify(entry) + '\n');
  }

  debug(message: string, context?: unknown) { this.log('debug', message, context); }
  info(message: string, context?: unknown) { this.log('info', message, context); }
  warn(message: string, context?: unknown) { this.log('warn', message, context); }
  error(message: string, context?: unknown) { this.log('error', message, context); }
}

export const logger = new Logger();
