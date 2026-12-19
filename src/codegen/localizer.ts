import type { Endpoint } from './swagger.js';

export interface Locale {
  modules: Record<string, { slug: string; name: string }>;
  words: Record<string, string>;
  fields: Record<string, string>;
  descriptions: Record<string, string>;
}

function tokens(text: string): string[] {
  return text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z0-9]+/g) ?? [];
}

export function moduleFor(tag: string, locale: Locale) {
  return locale.modules[tag] ?? { slug: tokens(tag).join('_') || 'other', name: '其他接口' };
}

export function fieldDescription(field: string, locale: Locale): string {
  const translation = tokens(field).map(w => locale.words[w] ?? '').join('');
  return locale.fields[field] ?? (translation || `参数 ${field}`);
}

const synonyms = [
  'list get query search page load find read inspect', 'delete del remove destroy',
  'create new add', 'update modify edit change', 'start stop restart operate op lifecycle',
  'backup snapshot', 'restore recover rollback', 'sync synchronize', 'install deploy',
  'logs log tail', 'stats statistics metrics monitor', 'check verify test', 'exec execute run',
  'download export', 'upload import', 'ssl https certificate cert', 'host server machine',
  'website site web', 'app application', 'cronjob cron schedule', 'vm virtual machine',
];

export function localize(op: Endpoint, locale: Locale, actions: string[]) {
  const { slug, name } = moduleFor(op.tag, locale);
  const summary = tokens(op.summary ?? '');
  const route = tokens(op.path);
  const action = locale.words[summary[0] ?? ''] ?? locale.words[route.at(-1) ?? ''] ?? (op.method === 'GET' ? '查看' : '操作');
  const text = locale.descriptions[op.key] ?? `${action}${name}`;
  const description = `${text.replace(/[.。]/g, '·').slice(0, 60)}. [${slug}]`;
  const words = new Set(tokens([slug, op.tag, op.path, op.summary, ...actions].join(' ')));
  for (const group of synonyms) {
    const list = group.split(' ');
    if (list.some(w => words.has(w))) for (const w of list) words.add(w);
  }
  for (const w of ['a', 'an', 'the', 'of', 'to', 'by', 'for', 'with', 'and', 'or', 'from', 'in', 's']) words.delete(w);
  return { module: slug, description, searchHint: [...words].join(' ') };
}
