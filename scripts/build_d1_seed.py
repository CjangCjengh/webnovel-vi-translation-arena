# -*- coding: utf-8 -*-
"""
Generates `data/seed.sql` for Cloudflare D1 from:
  - `data/models_manifest.json` (model participants metadata)
  - `data/corpus_catalog.json` (corpus book catalog)
  - `data/passages_ready.json` (source Chinese passages)
  - `data/model_outputs/<slug>/<pid>.json` (Vietnamese model translations)
"""
import json
from datetime import datetime, timezone
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent.parent
DATA_DIR = ROOT_DIR / "data"
PASSAGES_PATH = DATA_DIR / "passages_ready.json"
MANIFEST_PATH = DATA_DIR / "models_manifest.json"
CATALOG_PATH = DATA_DIR / "corpus_catalog.json"
MODEL_OUT_DIR = DATA_DIR / "model_outputs"
OUT_SQL_PATH = DATA_DIR / "seed.sql"


def sql_esc(val) -> str:
    if val is None:
        return "NULL"
    s = str(val).replace("'", "''")
    return f"'{s}'"


def main():
    now = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    passages = json.loads(PASSAGES_PATH.read_text(encoding="utf-8"))
    models = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    catalog = json.loads(CATALOG_PATH.read_text(encoding="utf-8")) if CATALOG_PATH.exists() else []

    lines = [
        "-- Auto-generated D1 seed SQL for Chinese -> Vietnamese Webnovel Translation Arena",
        "",
    ]

    # 1. Corpus series catalog
    seen_series = set()
    for b in catalog:
        szh = b["series_zh"]
        seen_series.add(szh)
        lines.append(
            "INSERT INTO corpus_series (series_zh, title_vi, author, genre, search_aliases, source, source_url, created_at) "
            f"VALUES ({sql_esc(szh)}, {sql_esc(b.get('title_vi') or szh)}, {sql_esc(b.get('author') or '')}, "
            f"{sql_esc(b.get('genre') or '')}, {sql_esc(b.get('search_aliases') or '')}, 'corpus', NULL, {sql_esc(now)}) "
            "ON CONFLICT(series_zh) DO UPDATE SET "
            "title_vi=excluded.title_vi, author=excluded.author, genre=excluded.genre;"
        )

    for p in passages:
        szh = p["series_zh"]
        if szh not in seen_series:
            seen_series.add(szh)
            lines.append(
                "INSERT INTO corpus_series (series_zh, title_vi, author, genre, search_aliases, source, source_url, created_at) "
                f"VALUES ({sql_esc(szh)}, {sql_esc(p.get('series_vi') or szh)}, {sql_esc(p.get('author') or '')}, "
                f"{sql_esc(p.get('genre', '').replace('(R18)', ''))}, '', 'corpus', NULL, {sql_esc(now)}) "
                "ON CONFLICT(series_zh) DO NOTHING;"
            )

    lines.append("")

    # 2. Model participants (only mark active=1 once the model has >=1 seeded translation)
    for m in models:
        tier = m.get("model_tier", "flagship")
        in_pool = int(m.get("in_default_pool", 1))
        mdir = MODEL_OUT_DIR / m["slug"]
        has_trans = 1 if (mdir.exists() and any(mdir.glob("P*.json"))) else 0
        lines.append(
            "INSERT INTO participants (id, display_name, kind, model_name, reasoning_effort, translator_name, source, model_tier, in_default_pool, active, created_at) "
            f"VALUES ({sql_esc(m['id'])}, {sql_esc(m['display_name'])}, 'model', {sql_esc(m['model_name'])}, "
            f"{sql_esc(m['reasoning_effort'])}, NULL, 'official', {sql_esc(tier)}, {in_pool}, {has_trans}, {sql_esc(now)}) "
            "ON CONFLICT(id) DO UPDATE SET "
            "display_name=excluded.display_name, model_name=excluded.model_name, reasoning_effort=excluded.reasoning_effort, "
            "model_tier=excluded.model_tier, in_default_pool=excluded.in_default_pool, active=excluded.active;"
        )

    lines.append("")

    # 3. Passages
    for idx, p in enumerate(passages, start=1):
        pid = p["passage_id"]
        gl_json = json.dumps(p.get("glossary") or [], ensure_ascii=False)
        zh_json = json.dumps(p["zh_paragraphs"], ensure_ascii=False)
        clean_genre = p.get("genre", "").replace("(R18)", "")
        author = "牛肉饭" if p["series_zh"] == "飞升从养个仙子开始" else p.get("author", "")
        lines.append(
            "INSERT INTO passages (id, sort_order, series_zh, series_vi, author, genre, content_tier, context_note, glossary_json, zh_paragraphs_json, char_count_zh, line_count, created_at) "
            f"VALUES ({sql_esc(pid)}, {idx}, {sql_esc(p['series_zh'])}, {sql_esc(p.get('series_vi') or p['series_zh'])}, "
            f"{sql_esc(author)}, {sql_esc(clean_genre)}, {sql_esc(p.get('content_tier') or 'normal')}, "
            f"{sql_esc(p.get('context_note') or '')}, {sql_esc(gl_json)}, {sql_esc(zh_json)}, "
            f"{int(p['char_count_zh'])}, {int(p['line_count'])}, {sql_esc(now)}) "
            "ON CONFLICT(id) DO UPDATE SET "
            "sort_order=excluded.sort_order, series_zh=excluded.series_zh, series_vi=excluded.series_vi, "
            "author=excluded.author, genre=excluded.genre, content_tier=excluded.content_tier, "
            "context_note=excluded.context_note, glossary_json=excluded.glossary_json, "
            "zh_paragraphs_json=excluded.zh_paragraphs_json, char_count_zh=excluded.char_count_zh, line_count=excluded.line_count;"
        )

    lines.append("")

    # 4. Model translations
    total_trans = 0
    for m in models:
        slug = m["slug"]
        part_id = m["id"]
        mdir = MODEL_OUT_DIR / slug
        cnt = 0
        for p in passages:
            pid = p["passage_id"]
            fp = mdir / f"{pid}.json"
            if not fp.exists():
                continue
            obj = json.loads(fp.read_text(encoding="utf-8"))
            vi_list = obj.get("vi_paragraphs") or []
            if len(vi_list) != p["line_count"]:
                print(f"WARN: Skipping {slug}/{pid}: paragraph count {len(vi_list)} != {p['line_count']}")
                continue
            tid = f"{pid}::{part_id}"
            vi_json = json.dumps(vi_list, ensure_ascii=False)
            lines.append(
                "INSERT INTO translations (id, passage_id, participant_id, vi_paragraphs_json, created_at) "
                f"VALUES ({sql_esc(tid)}, {sql_esc(pid)}, {sql_esc(part_id)}, {sql_esc(vi_json)}, {sql_esc(now)}) "
                "ON CONFLICT(passage_id, participant_id) DO UPDATE SET vi_paragraphs_json=excluded.vi_paragraphs_json;"
            )
            cnt += 1
            total_trans += 1
        print(f"Model {m['display_name']:34s}: {cnt:3d} / {len(passages)} passages seeded")

    OUT_SQL_PATH.write_text("\n".join(lines) + "\n", encoding="utf-8")
    print(f"\nWrote {OUT_SQL_PATH} ({OUT_SQL_PATH.stat().st_size / 1024:.1f} KB) with {len(passages)} passages and {total_trans} translations.")


if __name__ == "__main__":
    main()
