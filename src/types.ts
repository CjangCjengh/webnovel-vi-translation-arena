export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  HF_DATASET_REPO: string;
  SITE_NAME: string;
  HF_TOKEN?: string;
  ADMIN_TOKEN?: string;
}

export interface GlossaryEntry {
  zh: string;
  vi: string;
  type?: 'PER' | 'LOC' | 'ORG' | 'TERM' | string;
  note?: string;
}

export interface ParticipantRow {
  id: string;
  display_name: string;
  kind: 'model' | 'human_translator';
  model_name: string | null;
  reasoning_effort: string | null;
  translator_name: string | null;
  source: 'official' | 'community';
  submitter_name: string | null;
  model_tier?: 'flagship' | 'local' | 'community' | 'fan';
  in_default_pool?: number;
  active: number;
  elo_rating: number;
  elo_ci_low: number;
  elo_ci_high: number;
  matches_count: number;
  wins_count: number;
  losses_count: number;
  ties_count: number;
  dynamic_weight: number;
  created_at: string;
}

export interface PassageRow {
  id: string;
  sort_order: number;
  series_zh: string;
  series_vi: string;
  author: string;
  genre: string;
  content_tier: string;
  context_note: string;
  glossary_json: string;
  zh_paragraphs_json: string;
  char_count_zh: number;
  line_count: number;
  created_at: string;
}

export interface QCReport {
  passed: boolean;
  errors: string[];
  warnings: string[];
  lineCountExpected: number;
  lineCountActual: number;
  cjkResidueCount: number;
  glossaryChecked: number;
  glossaryMatched: number;
  glossaryMissed: string[];
}
