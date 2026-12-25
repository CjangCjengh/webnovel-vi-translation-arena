import { Env, ParticipantRow, PassageRow } from './types';

function toBase64Utf8(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

export async function syncArenaToHuggingFace(
  env: Env,
  triggerSource: 'cron' | 'manual'
): Promise<{ ok: boolean; votesCount: number; commitUrl?: string; error?: string }> {
  const now = new Date().toISOString();
  const repoId = (env.HF_DATASET_REPO || 'CjangCjengh/webnovel-vi-translation-arena').trim();
  const hfToken = (env.HF_TOKEN || '').trim();

  if (!hfToken) {
    const err = 'Chưa cấu hình HF_TOKEN, không thể đồng bộ lên Hugging Face';
    await env.DB.prepare(
      `INSERT INTO hf_sync_logs (trigger_source, votes_count, submissions_count, status, error_message, created_at)
       VALUES (?, 0, 0, 'failed', ?, ?)`
    )
      .bind(triggerSource, err, now)
      .run();
    return { ok: false, votesCount: 0, error: err };
  }

  try {
    const [namespace, repoName] = repoId.split('/');
    await fetch('https://huggingface.co/api/repos/create', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hfToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        type: 'dataset',
        name: repoName,
        organization: namespace !== 'CjangCjengh' ? namespace : undefined,
        private: false,
      }),
    }).catch(() => null);

    const [{ results: participants }, { results: passages }, { results: translations }, { results: votes }, bookSugRes] =
      await Promise.all([
        env.DB.prepare(`SELECT * FROM participants WHERE active = 1 ORDER BY elo_rating DESC`).all<ParticipantRow>(),
        env.DB.prepare(`SELECT * FROM passages ORDER BY sort_order ASC`).all<PassageRow>(),
        env.DB.prepare(
          `SELECT t.passage_id, t.participant_id, t.vi_paragraphs_json, t.created_at
           FROM translations t
           JOIN participants p ON p.id = t.participant_id
           WHERE p.active = 1
           ORDER BY t.passage_id ASC, t.participant_id ASC`
        ).all<{
          passage_id: string;
          participant_id: string;
          vi_paragraphs_json: string;
          created_at: string;
        }>(),
        env.DB.prepare(
          `SELECT v.id, v.session_id, v.annotator_id, v.annotator_nickname,
                  v.passage_id, v.left_participant_id, v.right_participant_id,
                  v.outcome, v.reason, v.line_comments_json, v.read_duration_ms, v.filter_mode, v.created_at
           FROM votes v
           ORDER BY v.created_at ASC`
        ).all<{
          id: string;
          session_id: string;
          annotator_id: string;
          annotator_nickname: string;
          passage_id: string;
          left_participant_id: string;
          right_participant_id: string;
          outcome: string;
          reason: string | null;
          line_comments_json: string | null;
          read_duration_ms: number | null;
          filter_mode: string;
          created_at: string;
        }>(),
        env.DB.prepare(
          `SELECT cs.series_zh, cs.title_vi, cs.author, cs.genre, cs.source, cs.source_url,
                  COUNT(bv.id) AS votes_count, MAX(bv.updated_at) AS last_voted_at
           FROM book_suggestion_votes bv
           JOIN corpus_series cs ON cs.series_zh = bv.series_zh
           GROUP BY cs.series_zh
           ORDER BY votes_count DESC, last_voted_at DESC`
        )
          .all()
          .catch(() => ({ results: [] })),
      ]);

    const pById = new Map<string, ParticipantRow>();
    for (const p of participants) pById.set(p.id, p);

    const passagesJsonl = passages
      .map((p) =>
        JSON.stringify({
          passage_id: p.id,
          series_zh: p.series_zh,
          series_vi: p.series_vi,
          author: p.author,
          genre: p.genre,
          content_tier: p.content_tier,
          context_note: p.context_note,
          glossary: JSON.parse(p.glossary_json),
          zh_paragraphs: JSON.parse(p.zh_paragraphs_json),
          char_count_zh: p.char_count_zh,
          line_count: p.line_count,
        })
      )
      .join('\n');

    const translationsJsonl = translations
      .map((t) => {
        const part = pById.get(t.participant_id);
        return JSON.stringify({
          passage_id: t.passage_id,
          participant_id: t.participant_id,
          participant_name: part?.display_name ?? t.participant_id,
          kind: part?.kind ?? 'model',
          model_tier: part?.model_tier ?? 'flagship',
          in_default_pool: (part?.in_default_pool ?? 1) !== 0,
          model_name: part?.model_name ?? null,
          reasoning_effort: part?.reasoning_effort ?? null,
          translator_name: part?.translator_name ?? null,
          source: part?.source ?? 'official',
          vi_paragraphs: JSON.parse(t.vi_paragraphs_json),
          created_at: t.created_at,
        });
      })
      .join('\n');

    const votesJsonl = votes
      .map((v) =>
        JSON.stringify({
          vote_id: v.id,
          session_id: v.session_id,
          annotator_id: v.annotator_id.slice(0, 12),
          annotator_nickname: v.annotator_nickname,
          passage_id: v.passage_id,
          left_participant_id: v.left_participant_id,
          left_name: pById.get(v.left_participant_id)?.display_name ?? v.left_participant_id,
          right_participant_id: v.right_participant_id,
          right_name: pById.get(v.right_participant_id)?.display_name ?? v.right_participant_id,
          outcome: v.outcome,
          reason: v.reason || '',
          line_comments: v.line_comments_json ? JSON.parse(v.line_comments_json) : [],
          read_duration_ms: v.read_duration_ms,
          filter_mode: v.filter_mode,
          created_at: v.created_at,
        })
      )
      .join('\n');

    const leaderboardJson = JSON.stringify(
      {
        updated_at: now,
        total_votes: votes.length,
        participants: participants.map((p, idx) => ({
          rank: idx + 1,
          id: p.id,
          display_name: p.display_name,
          kind: p.kind,
          model_tier: p.model_tier ?? 'flagship',
          in_default_pool: (p.in_default_pool ?? 1) !== 0,
          model_name: p.model_name,
          reasoning_effort: p.reasoning_effort,
          translator_name: p.translator_name,
          source: p.source,
          submitter_name: p.submitter_name,
          elo_rating: p.elo_rating,
          elo_ci_low: p.elo_ci_low,
          elo_ci_high: p.elo_ci_high,
          matches_count: p.matches_count,
          wins_count: p.wins_count,
          losses_count: p.losses_count,
          ties_count: p.ties_count,
        })),
      },
      null,
      2
    );

    const readmeMd = `---
license: cc-by-nc-4.0
task_categories:
  - translation
language:
  - zh
  - vi
tags:
  - webnovel
  - chinese-to-vietnamese
  - translation
  - arena
  - preference
  - human-evaluation
configs:
  - config_name: votes
    data_files: data/votes.jsonl
  - config_name: passages
    data_files: data/passages.jsonl
  - config_name: translations
    data_files: data/translations.jsonl
---

# Bộ dữ liệu Đấu trường Dịch thuật Truyện chữ Trung – Việt (Chinese–Vietnamese Webnovel Translation Blind AB Arena)

Bộ dữ liệu được đồng bộ tự động từ nền tảng **Đấu trường Dịch thuật Truyện chữ Trung – Việt**, lưu trữ các đoạn trích nguyên tác tiểu thuyết mạng tiếng Trung đã hiệu đính, bản dịch tiếng Việt của các mô hình AI lớn (ghi rõ phiên bản và mức suy luận), cùng phiếu chấm mù A/B của độc giả. Hệ thống không áp đặt bảng tên riêng có sẵn nhằm đánh giá toàn diện khả năng xử lý âm Hán-Việt, tên nước ngoài, thuật ngữ và đại từ xưng hô của từng mô hình.

> Dự án chị em (Nhật → Trung): [CjangCjengh/lightnovel-translation-arena](https://huggingface.co/datasets/CjangCjengh/lightnovel-translation-arena)

## Thống kê mới nhất

- **Lần đồng bộ gần nhất**: \`${now}\`
- **Số đoạn trích trong bộ đề**: \`${passages.length}\`
- **Tổng số bản dịch**: \`${translations.length}\`
- **Tổng số phiếu chấm mù**: \`${votes.length}\`

## Cấu trúc tệp

- \`data/passages.jsonl\`: Nguyên tác tiếng Trung theo từng đoạn (\`zh_paragraphs\`), thể loại (\`genre\`), và ghi chú ngắn làm rõ giới tính/quan hệ khi đoạn trích không tự thể hiện (\`context_note\`).
- \`data/translations.jsonl\`: Bản dịch tiếng Việt khớp 1-1 theo đoạn (\`vi_paragraphs\`) của từng mô hình / dịch giả.
- \`data/votes.jsonl\`: Lịch sử phiếu bầu chấm mù A/B, nhận xét chi tiết và thời gian đọc.
- \`data/leaderboard.json\`: Bảng xếp hạng Davidson-Bradley-Terry mới nhất.
`;

    const ndjsonLines = [
      JSON.stringify({
        key: 'header',
        value: {
          summary: `Auto-sync ZH-VI arena (${votes.length} votes, ${translations.length} translations) [${triggerSource}]`,
        },
      }),
      JSON.stringify({
        key: 'file',
        value: { content: toBase64Utf8(readmeMd), path: 'README.md', encoding: 'base64' },
      }),
      JSON.stringify({
        key: 'file',
        value: { content: toBase64Utf8(passagesJsonl ? passagesJsonl + '\n' : ''), path: 'data/passages.jsonl', encoding: 'base64' },
      }),
      JSON.stringify({
        key: 'file',
        value: { content: toBase64Utf8(translationsJsonl ? translationsJsonl + '\n' : ''), path: 'data/translations.jsonl', encoding: 'base64' },
      }),
      JSON.stringify({
        key: 'file',
        value: {
          content: toBase64Utf8(
            votesJsonl
              ? votesJsonl + '\n'
              : JSON.stringify({
                  vote_id: '__placeholder__',
                  session_id: '',
                  annotator_id: '',
                  annotator_nickname: '',
                  passage_id: '',
                  left_participant_id: '',
                  left_name: '',
                  right_participant_id: '',
                  right_name: '',
                  outcome: 'tie',
                  reason: 'initial_empty_placeholder',
                  read_duration_ms: 0,
                  filter_mode: 'default',
                  created_at: now,
                }) + '\n'
          ),
          path: 'data/votes.jsonl',
          encoding: 'base64',
        },
      }),
      JSON.stringify({
        key: 'file',
        value: { content: toBase64Utf8(leaderboardJson), path: 'data/leaderboard.json', encoding: 'base64' },
      }),
      JSON.stringify({
        key: 'file',
        value: {
          content: toBase64Utf8(JSON.stringify({ updated_at: now, suggestions: bookSugRes.results || [] }, null, 2)),
          path: 'data/book_suggestions.json',
          encoding: 'base64',
        },
      }),
    ].join('\n');

    const commitResp = await fetch(`https://huggingface.co/api/datasets/${repoId}/commit/main`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${hfToken}`,
        'Content-Type': 'application/x-ndjson',
      },
      body: ndjsonLines,
    });

    if (!commitResp.ok) {
      const errText = await commitResp.text();
      throw new Error(`HF Commit HTTP ${commitResp.status}: ${errText.slice(0, 300)}`);
    }

    const commitData = (await commitResp.json()) as { commitUrl?: string; commitOid?: string };
    const commitUrl = commitData.commitUrl || `https://huggingface.co/datasets/${repoId}`;

    await env.DB.batch([
      env.DB.prepare(`UPDATE votes SET synced_to_hf = 1 WHERE synced_to_hf = 0`),
      env.DB.prepare(
        `INSERT INTO hf_sync_logs (trigger_source, votes_count, submissions_count, status, commit_url, created_at)
         VALUES (?, ?, ?, 'success', ?, ?)`
      ).bind(triggerSource, votes.length, translations.length, commitUrl, now),
    ]);

    return { ok: true, votesCount: votes.length, commitUrl };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    await env.DB.prepare(
      `INSERT INTO hf_sync_logs (trigger_source, votes_count, submissions_count, status, error_message, created_at)
       VALUES (?, 0, 0, 'failed', ?, ?)`
    )
      .bind(triggerSource, msg.slice(0, 500), now)
      .run();
    return { ok: false, votesCount: 0, error: msg };
  }
}
