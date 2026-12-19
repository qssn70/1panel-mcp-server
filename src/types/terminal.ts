export type TerminalMode = 'local' | 'ssh' | 'container';
export type TerminalTarget =
  | { mode: 'local' }
  | { mode: 'ssh'; hostId: number }
  | { mode: 'container'; containerId: string; command: string; source?: string };

export type TerminalWsMessage =
  | { type: 'cmd'; data: string; line?: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'heartbeat'; timestamp?: number }
  | { type: 'session'; id: string }
  | { type: 'ai_notice'; level: string; message: string };

export interface TerminalSessionInfo {
  id: string;
  panelId: string;
  target: TerminalTarget;
  transport: 'ws' | 'ssh';
  remoteSessionId?: string;
  status: 'connecting' | 'active' | 'revalidating' | 'reconnecting' | 'closed' | 'failed';
  cols: number;
  rows: number;
  createdAt: number;
  lastActiveAt: number;
  cursor: number;
}

export interface TerminalTaskInfo {
  id: string;
  panelId: string;
  target: TerminalTarget;
  sessionId?: string;
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out';
  createdAt: number;
  finishedAt?: number;
  exitCode?: number;
  cursor: number;
}

export interface TerminalExecResult {
  output: string;
  exitCode: number | null;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}
