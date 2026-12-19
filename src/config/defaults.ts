export const defaults = {
  server: {
    transport: 'stdio', host: '127.0.0.1', port: 3000, path: '/mcp',
    allow_remote_http: false, stateless: true, max_output_chars: 1800,
  },
  panel: {
    api_version: 'v2', signature_version: 'hmac-sha256', timeout_ms: 15_000,
    max_concurrency: 4, tls: { reject_unauthorized: true },
    ssh_fallback: { enabled: false, default_port: 22, connect_timeout_ms: 10_000 },
  },
  tools: { max_permission: 'readonly' },
  security: {
    approval: {
      enabled: true, ttl_seconds: 300, require_for_admin_writes: true,
      require_for_protected_panels: true, require_for_batch_writes: true,
      dangerous_command_patterns: ['\\brm\\s+-[^\\s]*r', '\\b(mkfs|reboot|shutdown|poweroff|dd)\\b'],
    },
    idempotency: { ttl_seconds: 60 },
    audit: { enabled: true, file_path: './logs/audit.jsonl', max_payload_chars: 4096 },
  },
  terminal: {
    default_cols: 120, default_rows: 40, default_exec_timeout_ms: 30_000,
    max_sessions_per_panel: 4, session_idle_timeout_ms: 1_800_000,
    ring_buffer_bytes: 262_144, revalidate_grace_ms: 30_000, ssh_fallback_enabled: false,
  },
  batch: { default_max_concurrency: 4, default_continue_on_error: true },
  logging: { level: 'info' },
} as const;
