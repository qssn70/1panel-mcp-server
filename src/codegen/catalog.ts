import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { ToolDefinition } from '../types/tool.js';
import { classify } from './classifier.js';
import { fieldDescription, localize, moduleFor, type Locale } from './localizer.js';
import { addPanelFields, normalizeInput, toolName } from './normalizer.js';
import { operations, type Overlay, type Swagger } from './swagger.js';

export function loadConfig(): { overlay: Overlay; locale: Locale } {
  return {
    overlay: parse(readFileSync('specs/overlay.yaml', 'utf8')),
    locale: parse(readFileSync('specs/i18n-zh.yaml', 'utf8')),
  };
}

export interface CoverageEntry {
  key: string;
  module: string;
  label: string;
  status: 'generated' | 'excluded_session_only' | 'delegated_to_specialized_tool' | 'unsupported_ws';
  reason?: string;
}

export function generateCatalog(spec: Swagger, { overlay, locale } = loadConfig()) {
  const tools: ToolDefinition[] = [];
  const entries: CoverageEntry[] = [];
  const names = new Set<string>();
  for (const op of operations(spec)) {
    const { slug, name: label } = moduleFor(op.tag, locale);
    const base = { key: op.key, module: slug, label };
    const reason = overlay.exclude_session_only[op.key];
    const ws = overlay.specialized_ws_endpoints[op.key];
    if (reason) {
      entries.push({ ...base, status: 'excluded_session_only', reason });
      continue;
    }
    if (ws || op.path.endsWith('/ws')) {
      entries.push({ ...base, status: ws ?? 'unsupported_ws' });
      continue;
    }
    const { inputSchema, httpSpec } = normalizeInput(spec, op, overlay.endpoint_overrides[op.key] ?? {},
      key => fieldDescription(key, locale));
    const actions = ['operate', 'operation', 'action'].flatMap(k => inputSchema.properties[k]?.enum?.map(String) ?? []);
    const policy = classify(op, actions, inputSchema);
    addPanelFields(inputSchema, policy.isWrite);
    tools.push({
      name: toolName(op, slug, names),
      ...localize(op, locale, actions),
      ...policy, requiresPanel: true, inputSchema, httpSpec,
    });
    entries.push({ ...base, status: 'generated' });
  }
  return { tools, entries };
}

export type Catalog = ReturnType<typeof generateCatalog>;
