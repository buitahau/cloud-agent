// Hand-written mirrors of the admin API shapes. Source of truth: JSDoc in src/jobStore.js, src/repoRegistry.js and
// src/repoStore.js (audit), and the handlers in src/admin.js. Keep in sync when those change.

export const JOB_STATUSES = ['queued', 'pulling', 'running', 'succeeded', 'failed', 'timeout', 'cancelled'] as const;
export type JobStatus = (typeof JOB_STATUSES)[number];
export const TERMINAL: readonly JobStatus[] = ['succeeded', 'failed', 'timeout', 'cancelled'];
export type StatusCounts = Record<JobStatus, number>;

export type RepoHealth = 'ok' | 'syncing' | 'sync_error' | 'never_synced';

export type RepoKind = 'https' | 'ssh' | 'local';
export type ProjectType = 'dev' | 'deploy';
/** Editable project metadata; an empty description / statusFile clears it. */
export interface ProjectMeta {
  projectType?: ProjectType; description?: string; statusFile?: string;
  /** Per-project run limits; null = use the global value. */
  jobTimeoutSeconds?: number | null; idleTimeoutSeconds?: number | null; maxTurns?: number | null;
}
export interface TokenInfo { set: true; hint: string; updated_at: string }
export interface RepoAuth { kind: RepoKind; token: TokenInfo | null; ssh_key_path: string | null }

/** POST /admin/api/repos */
export interface RepoCreate extends ProjectMeta { id: string; url?: string; defaultBranch?: string; sshKeyPath?: string; token?: string; sourcePath?: string; workspacePath?: string }
/** PATCH /admin/api/repos/:id */
export interface RepoPatch extends ProjectMeta { url?: string; defaultBranch?: string; sshKeyPath?: string; enabled?: boolean; token?: string; sourcePath?: string; workspacePath?: string }

export type AuditAction = 'repo.create' | 'repo.update' | 'repo.enable' | 'repo.disable' | 'repo.delete' | 'token.set' | 'key.rotate' | 'import';
export interface AuditEntry {
  id: number;
  at: string;
  actor: string;
  ip: string | null;
  action: AuditAction | (string & {});
  repo_id: string | null;
  details: Record<string, unknown>; // field: {from,to} | token: "set …a1b2" | "dropped" | workspace: "wiped" | ...
}
export interface AuditPage { entries: AuditEntry[]; next: number | null }

export interface Summary {
  uptime_s: number;
  max_concurrent: number;
  long_slots: number;
  queued: number;
  running: { job_id: string; repo_id: string; long: boolean }[];
  counts: StatusCounts;
  last_24h: StatusCounts;
  repos: number;
  persistence: boolean;
  existing_source_roots: string[];
  workspace_root: string;
  claude_permission_mode: string | null;
  /** LIVE_INPUT_MODE: how a message reaches a running job (task 027). */
  live_input_mode?: 'interrupt' | 'stream';
  /** The global run limits, shown as placeholders of the per-project fields. */
  run_limits: { job_timeout_seconds: number; idle_timeout_seconds: number; max_turns: number } | null;
}

export interface LastSync {
  at: string;
  ok: boolean;
  branch: string;
  commit: string | null;
  duration_ms: number | null;
  error: string | null;
  job_id: string;
}

/** In-place projects only: cached git info of the folder. */
export interface RepoGit { branch: string; head: string; dirty: number }

export interface RepoStatus {
  id: string;
  url_display: string;
  default_branch: string;
  project_type: ProjectType;
  description: string | null;
  status_file: string | null;
  job_timeout_seconds: number | null;
  idle_timeout_seconds: number | null;
  max_turns: number | null;
  source_path: string | null;
  /** Custom clone folder of a clone project; null = default workspace or in-place. */
  workspace_path: string | null;
  in_place: boolean;
  git?: RepoGit | null;
  /** True until the first background git read of an in-place project has finished. */
  git_pending?: boolean;
  workspace_dir: string;
  cloned: boolean;
  health: RepoHealth;
  last_sync: LastSync | null;
  counts: StatusCounts;
  running_job_id: string | null;
  running_job_status?: JobStatus | null;
  queued: number;
  last_job: { id: string; status: JobStatus; created_at: string; finished_at: string | null } | null;
  enabled: boolean;
  auth: RepoAuth;
}

export interface JobSummary {
  id: string;
  repo_id: string;
  status: JobStatus;
  branch: string;
  commit: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  queue_ms: number | null;
  sync_ms: number | null;
  run_ms: number | null;
  prompt_preview: string;
  error_preview: string | null;
  cost_usd: number | null;
  num_turns: number | null;
  resume_of: string | null;
  request_id: number | null;
  cancelled_by: string | null;
  /** This job opened an input request that is still open. */
  needs_input: boolean;
  /** Position in the run chain (1 = first run). */
  run_index?: number;
  chain_id?: string;
}

export interface JobPage {
  jobs: JobSummary[];
  next: string | null;
}

export interface ClaudeInfo {
  session_id: string | null;
  total_cost_usd: number | null;
  num_turns: number | null;
  duration_ms: number | null;
  subtype: string | null;
  is_error: boolean | null;
}

export type AttentionReason = 'asked' | 'max_turns' | 'timeout' | 'failed';
export interface Attention { reason: AttentionReason; question: string | null; options: string[] }

/** src/requestStore.js InputRequest, as embedded in the job that opened it. */
export interface InputRequest {
  id: number;
  code: string;
  repo_id: string;
  job_id: string;
  reason: AttentionReason;
  blocking: boolean;
  question: string;
  options: string[];
  /** 'interrupted' for a job a service restart stopped (option 1 is then the primary Resume), 'usage_limit' for a usage-limit stop; null otherwise. */
  detail: string | null;
  /** ISO time a later task resumes the request at; null if none. */
  resume_after: string | null;
  state: 'open' | 'answered' | 'abandoned' | 'superseded';
  /** Who answered or abandoned it. */
  answered_by: string | null;
  answer_job_id: string | null;
  created_at: string;
  updated_at: string;
  /** A fresh run's prompt is this text followed by the answer. */
  fresh_run_prefix: string;
}

/** A row of GET /admin/api/requests (no fresh_run_prefix: only the job detail adds it). */
export type OpenRequest = Omit<InputRequest, 'fresh_run_prefix'>;
export interface RequestList { requests: OpenRequest[] }

/** POST /admin/api/repos/:id/run */
export interface RunRepoRequest { prompt: string; force?: boolean; long?: boolean }
export interface RunRepoResponse { job_id: string }

/** Body of the answer and fresh-run routes. */
export type AnswerBody = { text: string } | { option: number };

/** GET /admin/api/digest (src/digest.js), limited to the fields the dashboard reads. */
export type DigestRun =
  | { state: 'idle' }
  | { state: 'queued'; count: number }
  | { state: 'running'; job_id: string; elapsed_seconds: number; silent_seconds: number; queued?: number; turns?: number | null; last_tool?: string | null };
export interface DigestOpenRequest {
  code: string;
  job_id: string;
  reason: AttentionReason;
  blocking: boolean;
  question: string;
  options: string[];
}
export interface DigestProject { id: string; run: DigestRun; open_request: DigestOpenRequest | null }
export interface Digest { projects: DigestProject[] }

/** In-place jobs only: porcelain line counts around the run. */
export interface JobWorkspace { in_place: true; dirty_before: number | null; dirty_after: number | null }

/** One run of a chain (src/jobStore.js ChainEntry). */
export interface ChainEntry {
  id: string;
  status: JobStatus;
  run_index: number;
  continue_reason: string | null;
  started_at: string | null;
  finished_at: string | null;
  num_turns: number | null;
  cost_usd: number | null;
}

export interface JobDetail {
  id: string;
  status: JobStatus;
  prompt: string;
  repo_id: string;
  branch: string;
  commit: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
  result: string | null;
  error: string | null;
  logs_tail: string[];
  claude: ClaudeInfo | null;
  workspace?: JobWorkspace | null;
  history: { status: JobStatus; at: string }[];
  log: string[];
  events_buffered: number;
  attention: Attention | null;
  /** Last progress snapshot of a running job; null before the first one. */
  progress?: Progress | null;
  resume_of: string | null;
  fresh_run_of: number | null;
  request_id: number | null;
  cancelled_by: string | null;
  /** The request this job opened, whatever its state. */
  input_request: InputRequest | null;
  resumed_by: string | null;
  chain_id?: string;
  run_index?: number;
  continued_by?: string | null;
  continue_reason?: string | null;
  chain?: ChainEntry[];
  chain_truncated?: true;
}

/** Last `progress` snapshot of a running job (src/claudeRunner.js, task 013). */
export interface Progress {
  elapsed_ms: number;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  last_tool: string | null;
  silent_ms: number;
}

// ---- SSE events (src/server.js, src/jobStore.js, src/claudeRunner.js toEvents) ----
export interface EventDataMap {
  status: { status: JobStatus; from: JobStatus | null };
  log: { line: string };
  result: { status: JobStatus; result: string | null; error: string | null; claude: ClaudeInfo | null };
  init: { session_id: string | null; model: string | null; tools: string[] };
  assistant_text: { text: string; truncated?: boolean };
  thinking: { text: string; truncated?: boolean; redacted?: boolean };
  tool_use: { id: string; name: string; input: unknown };
  tool_result: { tool_use_id: string; is_error: boolean; text: string; truncated?: boolean };
  gap: { dropped: number };
  user_message: { actor: string; text: string; truncated?: boolean };
  warning: { message: string; kind?: string; from?: string; to?: string; commits?: number };
  progress: Progress;
  compact: { trigger?: string; pre_tokens?: number; post_tokens?: number };
}
export type EventType = keyof EventDataMap;
export const EVENT_TYPES: EventType[] = ['status', 'init', 'assistant_text', 'thinking', 'tool_use', 'tool_result', 'log', 'gap', 'result', 'user_message', 'warning', 'progress', 'compact'];

export type JobEvent = {
  [K in EventType]: { key: string; seq: number | null; type: K; data: EventDataMap[K]; /** ISO time, when known */ at?: string };
}[EventType];

/** GET /admin/api/jobs/:id/events/page (src/eventPaging.js): events ascending by seq, `next_before` is the cursor for older ones. */
export interface EventsPage {
  events: { seq: number; type: JobEvent['type']; at: string; data: unknown }[];
  next_before: number | null;
}

// ---- chat (src/chatStore.js, src/admin.js /chat/messages) ----
export type ChatRole = 'user' | 'assistant' | 'system';
/** `meta.action` of a chat message that asks for a confirmation (src/chat/actions.js). */
export interface ChatAction {
  type: 'run' | 'answer' | 'abandon' | 'cancel' | 'message';
  project: string;
  /** The exact text that will be sent (run prompt, answer text, or `abandon #<code>`). */
  text: string;
  request_id?: number;
  /** The job a `cancel` card stops or a `message` card sends its text to. */
  job_id?: string;
  /** The project is a deploy project. */
  deploy?: boolean;
}
export type ActionState = 'pending' | 'confirmed' | 'cancelled' | 'expired' | 'failed';
export interface ChatMessage {
  id: number;
  conversation_id: string;
  at: string;
  role: ChatRole;
  author: string | null;
  text: string;
  /** Small JSON, never secrets. `pending: true` on a user message means its reply is still being produced. */
  meta: Record<string, unknown>;
  action_state: ActionState | null;
}
