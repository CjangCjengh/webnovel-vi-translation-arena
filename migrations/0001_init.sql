-- Schema for Chinese -> Vietnamese Webnovel Translation Blind AB Arena (Cloudflare D1)

CREATE TABLE IF NOT EXISTS participants (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('model', 'human_translator')),
  model_name TEXT,
  reasoning_effort TEXT,
  translator_name TEXT,
  source TEXT NOT NULL DEFAULT 'official' CHECK (source IN ('official', 'community')),
  submitter_name TEXT,
  model_tier TEXT NOT NULL DEFAULT 'flagship' CHECK (model_tier IN ('flagship', 'local', 'community', 'fan')),
  in_default_pool INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  elo_rating REAL NOT NULL DEFAULT 1500.0,
  elo_ci_low REAL NOT NULL DEFAULT 1500.0,
  elo_ci_high REAL NOT NULL DEFAULT 1500.0,
  matches_count INTEGER NOT NULL DEFAULT 0,
  wins_count INTEGER NOT NULL DEFAULT 0,
  losses_count INTEGER NOT NULL DEFAULT 0,
  ties_count INTEGER NOT NULL DEFAULT 0,
  dynamic_weight REAL NOT NULL DEFAULT 1.0,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS passages (
  id TEXT PRIMARY KEY,
  sort_order INTEGER NOT NULL,
  series_zh TEXT NOT NULL,
  series_vi TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  genre TEXT NOT NULL DEFAULT '',
  content_tier TEXT NOT NULL DEFAULT 'normal',
  context_note TEXT NOT NULL,
  glossary_json TEXT NOT NULL,
  zh_paragraphs_json TEXT NOT NULL,
  char_count_zh INTEGER NOT NULL,
  line_count INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_passages_sort ON passages(sort_order);
CREATE INDEX IF NOT EXISTS idx_passages_series_zh ON passages(series_zh);

CREATE TABLE IF NOT EXISTS translations (
  id TEXT PRIMARY KEY,
  passage_id TEXT NOT NULL REFERENCES passages(id),
  participant_id TEXT NOT NULL REFERENCES participants(id),
  vi_paragraphs_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(passage_id, participant_id)
);

CREATE INDEX IF NOT EXISTS idx_translations_passage ON translations(passage_id);
CREATE INDEX IF NOT EXISTS idx_translations_participant ON translations(participant_id);

CREATE TABLE IF NOT EXISTS annotators (
  id TEXT PRIMARY KEY,
  nickname TEXT NOT NULL,
  recovery_code_hash TEXT NOT NULL UNIQUE,
  votes_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_annotators_nickname ON annotators(nickname);

CREATE TABLE IF NOT EXISTS match_assignments (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  annotator_id TEXT NOT NULL REFERENCES annotators(id),
  passage_id TEXT NOT NULL REFERENCES passages(id),
  left_participant_id TEXT NOT NULL REFERENCES participants(id),
  right_participant_id TEXT NOT NULL REFERENCES participants(id),
  filter_mode TEXT NOT NULL DEFAULT 'default',
  status TEXT NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned', 'voted', 'skipped')),
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_assignments_session ON match_assignments(session_id);
CREATE INDEX IF NOT EXISTS idx_assignments_annotator ON match_assignments(annotator_id, status);

CREATE TABLE IF NOT EXISTS votes (
  id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL UNIQUE REFERENCES match_assignments(id),
  session_id TEXT NOT NULL,
  annotator_id TEXT NOT NULL REFERENCES annotators(id),
  annotator_nickname TEXT NOT NULL,
  passage_id TEXT NOT NULL REFERENCES passages(id),
  left_participant_id TEXT NOT NULL REFERENCES participants(id),
  right_participant_id TEXT NOT NULL REFERENCES participants(id),
  outcome TEXT NOT NULL CHECK (outcome IN ('left', 'right', 'tie')),
  reason TEXT,
  line_comments_json TEXT,
  read_duration_ms INTEGER,
  filter_mode TEXT NOT NULL DEFAULT 'default',
  synced_to_hf INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_votes_session ON votes(session_id);
CREATE INDEX IF NOT EXISTS idx_votes_annotator ON votes(annotator_id);
CREATE INDEX IF NOT EXISTS idx_votes_created ON votes(created_at);

CREATE TABLE IF NOT EXISTS agent_submissions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_preview TEXT NOT NULL,
  submitter_nickname TEXT NOT NULL,
  model_name TEXT NOT NULL,
  reasoning_effort TEXT NOT NULL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('in_progress', 'pending_review', 'approved', 'rejected')),
  submitted_count INTEGER NOT NULL DEFAULT 0,
  valid_count INTEGER NOT NULL DEFAULT 0,
  approved_participant_id TEXT REFERENCES participants(id),
  admin_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_submission_items (
  id TEXT PRIMARY KEY,
  submission_id TEXT NOT NULL REFERENCES agent_submissions(id),
  passage_id TEXT NOT NULL REFERENCES passages(id),
  vi_paragraphs_json TEXT NOT NULL,
  qc_passed INTEGER NOT NULL DEFAULT 0,
  qc_report_json TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(submission_id, passage_id)
);

CREATE TABLE IF NOT EXISTS system_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS hf_sync_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  trigger_source TEXT NOT NULL,
  votes_count INTEGER NOT NULL DEFAULT 0,
  submissions_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  commit_url TEXT,
  error_message TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS corpus_series (
  series_zh TEXT PRIMARY KEY,
  title_vi TEXT NOT NULL,
  author TEXT NOT NULL DEFAULT '',
  genre TEXT NOT NULL DEFAULT '',
  search_aliases TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'corpus',
  source_url TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_corpus_series_source ON corpus_series(source);

CREATE TABLE IF NOT EXISTS book_suggestion_votes (
  id TEXT PRIMARY KEY,
  series_zh TEXT NOT NULL REFERENCES corpus_series(series_zh),
  voter_key TEXT NOT NULL,
  annotator_id TEXT,
  voter_nickname TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(series_zh, voter_key)
);

CREATE INDEX IF NOT EXISTS idx_book_votes_series ON book_suggestion_votes(series_zh);
CREATE INDEX IF NOT EXISTS idx_book_votes_voter ON book_suggestion_votes(voter_key);

CREATE TABLE IF NOT EXISTS book_contributions (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  token_preview TEXT NOT NULL,
  translator_nickname TEXT NOT NULL,
  series_zh TEXT NOT NULL,
  title_vi TEXT NOT NULL DEFAULT '',
  source_url TEXT,
  zh_filename TEXT NOT NULL,
  vi_filename TEXT NOT NULL,
  zh_char_count INTEGER NOT NULL,
  vi_char_count INTEGER NOT NULL,
  zh_line_count INTEGER NOT NULL,
  vi_line_count INTEGER NOT NULL,
  preview_zh TEXT NOT NULL,
  preview_vi TEXT NOT NULL,
  text_purged INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending_review',
  admin_note TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS book_contribution_chunks (
  contribution_id TEXT NOT NULL REFERENCES book_contributions(id),
  side TEXT NOT NULL CHECK (side IN ('zh', 'vi')),
  seq INTEGER NOT NULL,
  content TEXT NOT NULL,
  PRIMARY KEY (contribution_id, side, seq)
);

CREATE INDEX IF NOT EXISTS idx_book_contrib_status ON book_contributions(status, created_at);
