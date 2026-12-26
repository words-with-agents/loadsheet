export const T3_SCHEMA = `
CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT);
CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT,
  default_provider TEXT, created_at TEXT, payload_json TEXT, title TEXT, updated_at TEXT);
CREATE TABLE orchestration_v2_projection_provider_threads (provider_thread_id TEXT PRIMARY KEY,
  thread_id TEXT, provider TEXT, payload_json TEXT);
CREATE TABLE orchestration_v2_projection_provider_turns (provider_turn_id TEXT PRIMARY KEY,
  thread_id TEXT, provider_thread_id TEXT, started_at TEXT, completed_at TEXT, status TEXT,
  payload_json TEXT, run_attempt_id TEXT);
CREATE TABLE orchestration_v2_projection_turn_items (item_id TEXT PRIMARY KEY, thread_id TEXT,
  provider_thread_id TEXT, type TEXT, payload_json TEXT, provider_turn_id TEXT);
CREATE INDEX provider_turns_thread_idx ON orchestration_v2_projection_provider_turns(thread_id);
CREATE INDEX turn_items_thread_type_idx ON orchestration_v2_projection_turn_items(thread_id, type);
CREATE UNIQUE INDEX provider_turns_provider_thread_idx
  ON orchestration_v2_projection_provider_turns(provider_thread_id, provider_turn_id);
CREATE INDEX threads_provider_idx ON orchestration_v2_projection_threads(default_provider);
CREATE TABLE provider_session_runtime (thread_id TEXT PRIMARY KEY, provider_name TEXT,
  resume_cursor_json TEXT, runtime_payload_json TEXT);
CREATE TABLE orchestration_v2_projection_runs (run_id TEXT PRIMARY KEY, thread_id TEXT,
  ordinal INTEGER, provider TEXT, requested_at TEXT, payload_json TEXT);
CREATE TABLE orchestration_v2_projection_run_attempts (attempt_id TEXT PRIMARY KEY,
  thread_id TEXT, run_id TEXT);
CREATE UNIQUE INDEX runs_thread_ordinal_idx ON orchestration_v2_projection_runs(thread_id, ordinal);
CREATE TABLE orchestration_events (sequence INTEGER PRIMARY KEY AUTOINCREMENT, aggregate_kind TEXT,
  stream_id TEXT, event_type TEXT, payload_json TEXT);
CREATE INDEX events_stream_idx ON orchestration_events(aggregate_kind, stream_id, sequence);`;
