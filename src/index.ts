import { Env, ParticipantRow, PassageRow } from './types';
import { computeArenaRatings, getParticipantTier, VoteRecordForRating } from './rating';
import { sampleBlindMatch } from './sampling';
import { handleAgentRoutes, randomToken, sha256Hex } from './agent_api';
import { handleAdminContributeRoutes, handlePublicContributeRoutes } from './contributions';
import { syncArenaToHuggingFace } from './hf_sync';

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers':
        'Content-Type, Authorization, X-Annotator-Code, X-Voter-Token, X-Admin-Token, X-Submission-Token',
    },
  });
}

async function recomputeAndPersistRatings(db: D1Database) {
  const [{ results: participants }, { results: votes }] = await Promise.all([
    db.prepare(`SELECT * FROM participants WHERE active = 1`).all<ParticipantRow>(),
    db.prepare(`SELECT left_participant_id, right_participant_id, outcome FROM votes`).all<VoteRecordForRating>(),
  ]);

  const computed = computeArenaRatings(participants, votes);
  const stmts: D1PreparedStatement[] = [];

  for (const p of computed.participants) {
    stmts.push(
      db
        .prepare(
          `UPDATE participants
           SET elo_rating = ?, elo_ci_low = ?, elo_ci_high = ?,
               matches_count = ?, wins_count = ?, losses_count = ?, ties_count = ?,
               dynamic_weight = ?
           WHERE id = ?`
        )
        .bind(
          p.elo_rating,
          p.elo_ci_low,
          p.elo_ci_high,
          p.matches_count,
          p.wins_count,
          p.losses_count,
          p.ties_count,
          p.dynamic_weight,
          p.id
        )
    );
  }

  const now = new Date().toISOString();
  stmts.push(
    db
      .prepare(
        `INSERT INTO system_kv (key, value_json, updated_at)
         VALUES ('leaderboard_meta', ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`
      )
      .bind(
        JSON.stringify({
          tieNu: computed.tieNu,
          categorySummaries: computed.categorySummaries,
          headToHead: computed.headToHead,
          totalVotes: computed.totalVotes,
          updatedAt: now,
        }),
        now
      )
  );

  for (let i = 0; i < stmts.length; i += 50) {
    await db.batch(stmts.slice(i, i + 50));
  }

  return computed;
}

async function getAuthenticatedAnnotator(req: Request, db: D1Database) {
  const code = (req.headers.get('X-Annotator-Code') || '').trim();
  if (!code) return null;
  const hash = await sha256Hex(code);
  return db
    .prepare(`SELECT id, nickname, votes_count, created_at FROM annotators WHERE recovery_code_hash = ?`)
    .bind(hash)
    .first<{ id: string; nickname: string; votes_count: number; created_at: string }>();
}

async function getVoterIdentity(
  req: Request,
  db: D1Database
): Promise<{ voterKey: string; annotatorId: string | null; nickname: string | null } | null> {
  const ann = await getAuthenticatedAnnotator(req, db);
  if (ann) {
    return { voterKey: `ann:${ann.id}`, annotatorId: ann.id, nickname: ann.nickname };
  }
  const rawToken = (req.headers.get('X-Voter-Token') || '').trim();
  if (rawToken.length >= 12 && rawToken.length <= 96) {
    const h = await sha256Hex(rawToken);
    return { voterKey: `anon:${h.slice(0, 24)}`, annotatorId: null, nickname: null };
  }
  return null;
}

function checkAdminAuth(req: Request, env: Env): boolean {
  const token = (req.headers.get('X-Admin-Token') || '').trim();
  const expected = (env.ADMIN_TOKEN || '').trim();
  return Boolean(expected && token && token === expected);
}

function normalizeWebnovelUrl(rawInput: string): { url: string; canonicalKey: string } | { error: string } {
  let s = (rawInput || '').trim();
  if (!s) {
    return { error: 'Vui lòng nhập liên kết nguồn truyện tiếng Trung' };
  }
  if (!/^https?:\/\//i.test(s)) {
    s = `https://${s}`;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { error: 'Định dạng liên kết không hợp lệ' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { error: 'Giao thức liên kết không hợp lệ' };
  }
  u.protocol = 'https:';
  const host = u.hostname.toLowerCase();
  if (!host.includes('.')) {
    return { error: 'Tên miền liên kết không hợp lệ' };
  }
  const cleanPath = u.pathname.replace(/\/+$/, '');
  if ((!cleanPath || cleanPath.length < 2) && !u.search) {
    return { error: 'Vui lòng dẫn tới trang thông tin cụ thể của truyện' };
  }
  const fullUrl = u.toString();
  if (fullUrl.length > 300) {
    return { error: 'Liên kết vượt quá giới hạn độ dài (tối đa 300 ký tự)' };
  }
  const canonicalKey = `${host}${cleanPath.toLowerCase()}${u.search}`;
  return { url: fullUrl, canonicalKey };
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const path = url.pathname;

    if (req.method === 'OPTIONS') {
      return jsonResp({ ok: true });
    }

    try {
      if (path.startsWith('/api/agent/')) {
        return await handleAgentRoutes(req, env, url);
      }

      if (path.startsWith('/api/contribute/')) {
        const contribResp = await handlePublicContributeRoutes(req, env, path, url, jsonResp);
        if (contribResp) return contribResp;
      }

      // --- Annotator Identity Endpoints ---
      if (path === '/api/annotator/register' && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        const nickname = String(body.nickname ?? '').trim();
        if (!nickname || nickname.length > 32) {
          return jsonResp({ error: 'Vui lòng nhập biệt danh từ 1–32 ký tự' }, 400);
        }
        const id = crypto.randomUUID();
        const recoveryCode = randomToken('vna_id', 10);
        const hash = await sha256Hex(recoveryCode);
        const now = new Date().toISOString();

        await env.DB.prepare(
          `INSERT INTO annotators (id, nickname, recovery_code_hash, votes_count, created_at, last_seen_at)
           VALUES (?, ?, ?, 0, ?, ?)`
        )
          .bind(id, nickname, hash, now, now)
          .run();

        return jsonResp({
          annotator_id: id,
          nickname,
          recovery_code: recoveryCode,
          votes_count: 0,
        });
      }

      if (path === '/api/annotator/recover' && req.method === 'POST') {
        const body = (await req.json()) as Record<string, unknown>;
        const recoveryCode = String(body.recovery_code ?? '').trim();
        if (!recoveryCode) {
          return jsonResp({ error: 'Vui lòng nhập mã khôi phục' }, 400);
        }
        const hash = await sha256Hex(recoveryCode);
        const row = await env.DB.prepare(
          `SELECT id, nickname, votes_count, created_at FROM annotators WHERE recovery_code_hash = ?`
        )
          .bind(hash)
          .first<{ id: string; nickname: string; votes_count: number; created_at: string }>();

        if (!row) {
          return jsonResp({ error: 'Không tìm thấy mã khôi phục tương ứng, vui lòng kiểm tra lại' }, 404);
        }

        const newNickname = body.nickname ? String(body.nickname).trim() : '';
        if (newNickname && newNickname.length <= 32 && newNickname !== row.nickname) {
          await env.DB.prepare(`UPDATE annotators SET nickname = ?, last_seen_at = ? WHERE id = ?`)
            .bind(newNickname, new Date().toISOString(), row.id)
            .run();
          row.nickname = newNickname;
        }

        return jsonResp({
          annotator_id: row.id,
          nickname: row.nickname,
          recovery_code: recoveryCode,
          votes_count: row.votes_count,
        });
      }

      if (path === '/api/annotator/me' && req.method === 'GET') {
        const ann = await getAuthenticatedAnnotator(req, env.DB);
        if (!ann) return jsonResp({ error: 'Chưa đăng nhập hoặc mã khôi phục không hợp lệ' }, 401);
        return jsonResp(ann);
      }

      // --- Public Metadata, Arena Books & Participants List ---
      if (path === '/api/participants' && req.method === 'GET') {
        const [{ results: participants }, { results: covRows }, arenaBooksRes] = await Promise.all([
          env.DB.prepare(`SELECT * FROM participants WHERE active = 1 ORDER BY elo_rating DESC, display_name ASC`).all<ParticipantRow>(),
          env.DB.prepare(
            `SELECT participant_id, COUNT(*) AS passage_count FROM translations GROUP BY participant_id`
          ).all<{ participant_id: string; passage_count: number }>(),
          env.DB.prepare(
            `SELECT p.series_zh,
                    COALESCE(cs.title_vi, MIN(p.series_vi)) AS title_vi,
                    COALESCE(cs.author, MIN(p.author)) AS author,
                    COALESCE(cs.genre, MIN(p.genre)) AS genre,
                    COALESCE(cs.search_aliases, '') AS search_aliases,
                    COUNT(*) AS passage_count,
                    MIN(p.sort_order) AS first_sort_order
             FROM passages p
             LEFT JOIN corpus_series cs ON cs.series_zh = p.series_zh
             GROUP BY p.series_zh
             ORDER BY passage_count DESC, first_sort_order ASC`
          ).all<{
            series_zh: string;
            title_vi: string;
            author: string;
            genre: string;
            search_aliases: string;
            passage_count: number;
            first_sort_order: number;
          }>(),
        ]);
        const covMap = new Map<string, number>();
        for (const r of covRows) covMap.set(r.participant_id, r.passage_count);

        return jsonResp({
          participants: participants.map((p) => ({
            id: p.id,
            display_name: p.display_name,
            kind: p.kind,
            model_tier: getParticipantTier(p),
            in_default_pool: (p.in_default_pool ?? 1) !== 0,
            model_name: p.model_name,
            reasoning_effort: p.reasoning_effort,
            translator_name: p.translator_name,
            source: p.source,
            submitter_name: p.submitter_name,
            elo_rating: p.elo_rating,
            passage_count: covMap.get(p.id) ?? 0,
          })),
          arena_books: (arenaBooksRes.results || []).map((b) => ({
            series_zh: b.series_zh,
            title_vi: b.title_vi,
            author: b.author,
            genre: b.genre,
            search_aliases: b.search_aliases,
            passage_count: b.passage_count,
          })),
        });
      }

      // --- Corpus Book Catalog & Reader Nominations ---
      if (path === '/api/books/catalog' && req.method === 'GET') {
        const voter = await getVoterIdentity(req, env.DB);
        const [{ results: catalogRows }, { results: noteRows }, myVoteRes] = await Promise.all([
          env.DB.prepare(
            `SELECT cs.series_zh,
                    cs.title_vi,
                    cs.author,
                    cs.genre,
                    cs.search_aliases,
                    cs.source,
                    cs.source_url,
                    COALESCE(ap.arena_count, 0) AS arena_count,
                    COALESCE(bv.votes_count, 0) AS votes_count,
                    bv.last_voted_at
             FROM corpus_series cs
             LEFT JOIN (
               SELECT series_zh, COUNT(*) AS arena_count FROM passages GROUP BY series_zh
             ) ap ON ap.series_zh = cs.series_zh
             LEFT JOIN (
               SELECT series_zh, COUNT(*) AS votes_count, MAX(updated_at) AS last_voted_at
               FROM book_suggestion_votes
               GROUP BY series_zh
             ) bv ON bv.series_zh = cs.series_zh
             ORDER BY COALESCE(bv.votes_count, 0) DESC, COALESCE(ap.arena_count, 0) DESC, cs.series_zh ASC`
          ).all<{
            series_zh: string;
            title_vi: string;
            author: string;
            genre: string;
            search_aliases: string;
            source: string | null;
            source_url: string | null;
            arena_count: number;
            votes_count: number;
            last_voted_at: string | null;
          }>(),
          env.DB.prepare(
            `SELECT series_zh, voter_nickname, note, updated_at
             FROM book_suggestion_votes
             WHERE note IS NOT NULL AND TRIM(note) != ''
             ORDER BY updated_at DESC
             LIMIT 300`
          ).all<{ series_zh: string; voter_nickname: string | null; note: string; updated_at: string }>(),
          voter
            ? env.DB.prepare(`SELECT series_zh, note FROM book_suggestion_votes WHERE voter_key = ?`)
                .bind(voter.voterKey)
                .all<{ series_zh: string; note: string | null }>()
            : Promise.resolve({ results: [] as { series_zh: string; note: string | null }[] }),
        ]);

        const notesBySeries = new Map<string, Array<{ nickname: string | null; note: string; updated_at: string }>>();
        for (const nr of noteRows) {
          let arr = notesBySeries.get(nr.series_zh);
          if (!arr) {
            arr = [];
            notesBySeries.set(nr.series_zh, arr);
          }
          if (arr.length < 4) {
            arr.push({ nickname: nr.voter_nickname, note: nr.note, updated_at: nr.updated_at });
          }
        }

        const myMap = new Map<string, string | null>();
        for (const mv of myVoteRes.results || []) {
          myMap.set(mv.series_zh, mv.note ?? null);
        }

        const books = catalogRows.map((r) => ({
          series_zh: r.series_zh,
          title_vi: r.title_vi,
          author: r.author,
          genre: r.genre,
          search_aliases: r.search_aliases,
          source: r.source || 'corpus',
          source_url: r.source_url || null,
          arena_count: r.arena_count,
          votes_count: r.votes_count,
          my_voted: myMap.has(r.series_zh),
          my_note: myMap.get(r.series_zh) ?? '',
          notes: notesBySeries.get(r.series_zh) ?? [],
        }));

        return jsonResp({
          total_corpus_books: books.filter((b) => b.source !== 'custom').length,
          custom_books_count: books.filter((b) => b.source === 'custom').length,
          in_arena_books: books.filter((b) => b.arena_count > 0).length,
          books,
        });
      }

      if (path === '/api/books/suggest' && req.method === 'POST') {
        const voter = await getVoterIdentity(req, env.DB);
        if (!voter) {
          return jsonResp({ error: 'Thiếu mã phiên bình chọn, vui lòng tải lại trang' }, 400);
        }

        const body = (await req.json()) as Record<string, unknown>;
        const seriesZh = String(body.series_zh ?? '').trim();
        const action = String(body.action ?? 'toggle').trim();
        const hasNoteField = Object.prototype.hasOwnProperty.call(body, 'note');
        const cleanNote = body.note ? String(body.note).trim().slice(0, 200) : null;

        if (!seriesZh) {
          return jsonResp({ error: 'Vui lòng chọn truyện muốn đề cử' }, 400);
        }

        const existsRow = await env.DB.prepare(`SELECT series_zh, source FROM corpus_series WHERE series_zh = ?`)
          .bind(seriesZh)
          .first<{ series_zh: string; source: string | null }>();
        if (!existsRow) {
          return jsonResp({ error: 'Không tìm thấy truyện đã chọn' }, 404);
        }

        const existingVote = await env.DB.prepare(
          `SELECT id, note FROM book_suggestion_votes WHERE series_zh = ? AND voter_key = ?`
        )
          .bind(seriesZh, voter.voterKey)
          .first<{ id: string; note: string | null }>();

        const now = new Date().toISOString();
        let voted = false;
        let savedNote: string | null = existingVote?.note ?? null;

        if (action === 'unvote' || (action === 'toggle' && existingVote)) {
          if (existingVote) {
            await env.DB.prepare(`DELETE FROM book_suggestion_votes WHERE id = ?`).bind(existingVote.id).run();
          }
          voted = false;
          savedNote = null;
        } else {
          voted = true;
          savedNote = hasNoteField ? cleanNote : existingVote?.note ?? null;
          if (existingVote) {
            await env.DB.prepare(
              `UPDATE book_suggestion_votes
               SET annotator_id = COALESCE(?, annotator_id),
                   voter_nickname = COALESCE(?, voter_nickname),
                   note = ?,
                   updated_at = ?
               WHERE id = ?`
            )
              .bind(voter.annotatorId, voter.nickname, savedNote, now, existingVote.id)
              .run();
          } else {
            await env.DB.prepare(
              `INSERT INTO book_suggestion_votes
               (id, series_zh, voter_key, annotator_id, voter_nickname, note, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
              .bind(crypto.randomUUID(), seriesZh, voter.voterKey, voter.annotatorId, voter.nickname, savedNote, now, now)
              .run();
          }
        }

        const cntRow = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM book_suggestion_votes WHERE series_zh = ?`)
          .bind(seriesZh)
          .first<{ cnt: number }>();

        const votesCount = cntRow?.cnt ?? 0;
        let removedCustom = false;
        if (!voted && votesCount === 0 && existsRow.source === 'custom') {
          await env.DB.prepare(
            `DELETE FROM corpus_series
             WHERE series_zh = ? AND source = 'custom'
               AND NOT EXISTS (SELECT 1 FROM book_suggestion_votes WHERE series_zh = ?)`
          )
            .bind(seriesZh, seriesZh)
            .run();
          removedCustom = true;
        }

        return jsonResp({
          ok: true,
          series_zh: seriesZh,
          voted,
          note: savedNote ?? '',
          votes_count: votesCount,
          removed_custom: removedCustom,
        });
      }

      if (path === '/api/books/custom' && req.method === 'POST') {
        const voter = await getVoterIdentity(req, env.DB);
        if (!voter) {
          return jsonResp({ error: 'Thiếu mã phiên bình chọn, vui lòng tải lại trang' }, 400);
        }

        const body = (await req.json()) as Record<string, unknown>;
        let rawTitle = String(body.title ?? body.title_vi ?? body.series_zh ?? '')
          .replace(/[\r\n\t]+/g, ' ')
          .replace(/\s+/g, ' ')
          .trim();
        let rawUrl = String(body.source_url ?? '').trim();
        const cleanNote = body.note ? String(body.note).trim().slice(0, 200) || null : null;

        // If user pasted a URL straight into the title box and left source_url empty, treat it as URL
        if (
          !rawUrl &&
          rawTitle &&
          (/^https?:\/\//i.test(rawTitle) || /^(www\.|[a-z0-9-]+\.(com|cn|net|org|vn|io|me|cc|tw)\/\S+)/i.test(rawTitle))
        ) {
          rawUrl = rawTitle;
          rawTitle = '';
        }

        let cleanedTitle = rawTitle.replace(/^[《『「【«"']+|[》』」】»"']+$/g, '').trim();
        if (cleanedTitle.length > 140) {
          cleanedTitle = cleanedTitle.slice(0, 140).trim();
        }

        let parsedSrc: { url: string; canonicalKey: string } | null = null;
        if (rawUrl) {
          const p = normalizeWebnovelUrl(rawUrl);
          if ('error' in p) {
            return jsonResp({ error: p.error }, 400);
          }
          parsedSrc = p;
        }

        if (!cleanedTitle && !parsedSrc) {
          return jsonResp({ error: 'Vui lòng nhập tên truyện hoặc dán liên kết truyện' }, 400);
        }

        let derivedLabelFromUrl = '';
        if (!cleanedTitle && parsedSrc) {
          try {
            const u = new URL(parsedSrc.url);
            const hostClean = u.hostname.replace(/^www\./i, '');
            let pathClean = u.pathname.replace(/\/+$/, '');
            try {
              pathClean = decodeURIComponent(pathClean);
            } catch {
              // keep raw pathname
            }
            derivedLabelFromUrl = `${hostClean}${pathClean}${u.search}`.slice(0, 120);
          } catch {
            derivedLabelFromUrl = parsedSrc.url.slice(0, 120);
          }
        }

        const nfcTitle = (cleanedTitle || derivedLabelFromUrl).normalize('NFC').trim();
        let matchedRow: { series_zh: string; title_vi: string; source: string | null; source_url: string | null } | null =
          null;

        if (cleanedTitle) {
          matchedRow = await env.DB.prepare(
            `SELECT series_zh, title_vi, source, source_url
             FROM corpus_series
             WHERE LOWER(series_zh) IN (LOWER(?), LOWER(?))
                OR LOWER(title_vi) IN (LOWER(?), LOWER(?))
             LIMIT 1`
          )
            .bind(cleanedTitle, nfcTitle, cleanedTitle, nfcTitle)
            .first<{ series_zh: string; title_vi: string; source: string | null; source_url: string | null }>();
        }

        if (!matchedRow && parsedSrc) {
          const { results: urlRows } = await env.DB.prepare(
            `SELECT series_zh, title_vi, source, source_url
             FROM corpus_series
             WHERE source_url IS NOT NULL`
          ).all<{ series_zh: string; title_vi: string; source: string | null; source_url: string | null }>();
          for (const cr of urlRows) {
            if (!cr.source_url) continue;
            const p = normalizeWebnovelUrl(cr.source_url);
            if (!('error' in p) && p.canonicalKey === parsedSrc.canonicalKey) {
              matchedRow = cr;
              break;
            }
          }
        }

        const now = new Date().toISOString();

        if (matchedRow) {
          if (!matchedRow.source_url && parsedSrc) {
            await env.DB.prepare(`UPDATE corpus_series SET source_url = ? WHERE series_zh = ?`)
              .bind(parsedSrc.url, matchedRow.series_zh)
              .run();
          }

          const existingVote = await env.DB.prepare(
            `SELECT id, note FROM book_suggestion_votes WHERE series_zh = ? AND voter_key = ?`
          )
            .bind(matchedRow.series_zh, voter.voterKey)
            .first<{ id: string; note: string | null }>();

          if (!existingVote) {
            await env.DB.prepare(
              `INSERT INTO book_suggestion_votes
               (id, series_zh, voter_key, annotator_id, voter_nickname, note, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            )
              .bind(
                crypto.randomUUID(),
                matchedRow.series_zh,
                voter.voterKey,
                voter.annotatorId,
                voter.nickname,
                cleanNote,
                now,
                now
              )
              .run();
          } else if (cleanNote && cleanNote !== existingVote.note) {
            await env.DB.prepare(
              `UPDATE book_suggestion_votes
               SET note = ?, annotator_id = COALESCE(?, annotator_id), voter_nickname = COALESCE(?, voter_nickname), updated_at = ?
               WHERE id = ?`
            )
              .bind(cleanNote, voter.annotatorId, voter.nickname, now, existingVote.id)
              .run();
          }

          const cntRow = await env.DB.prepare(
            `SELECT COUNT(*) AS cnt FROM book_suggestion_votes WHERE series_zh = ?`
          )
            .bind(matchedRow.series_zh)
            .first<{ cnt: number }>();

          return jsonResp({
            ok: true,
            created: false,
            existed: true,
            series_zh: matchedRow.series_zh,
            title_vi: matchedRow.title_vi,
            source: matchedRow.source || 'custom',
            source_url: matchedRow.source_url || (parsedSrc ? parsedSrc.url : null),
            voted: true,
            note: cleanNote ?? existingVote?.note ?? '',
            votes_count: cntRow?.cnt ?? 1,
          });
        }

        const since24h = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
        const quotaRow = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt
           FROM book_suggestion_votes bv
           JOIN corpus_series cs ON cs.series_zh = bv.series_zh
           WHERE bv.voter_key = ? AND cs.source = 'custom' AND bv.created_at > ?`
        )
          .bind(voter.voterKey, since24h)
          .first<{ cnt: number }>();

        if ((quotaRow?.cnt ?? 0) >= 30) {
          return jsonResp({ error: 'Đã đạt giới hạn đề cử truyện mới trong 24 giờ qua' }, 429);
        }

        const finalKey = nfcTitle.slice(0, 140);
        const finalVi = (cleanedTitle || derivedLabelFromUrl).slice(0, 140);
        const finalUrl = parsedSrc ? parsedSrc.url : null;

        await env.DB.batch([
          env.DB.prepare(
            `INSERT INTO corpus_series
             (series_zh, title_vi, author, genre, search_aliases, source, source_url, created_at)
             VALUES (?, ?, '', '', '', 'custom', ?, ?)`
          ).bind(finalKey, finalVi, finalUrl, now),
          env.DB.prepare(
            `INSERT INTO book_suggestion_votes
             (id, series_zh, voter_key, annotator_id, voter_nickname, note, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(crypto.randomUUID(), finalKey, voter.voterKey, voter.annotatorId, voter.nickname, cleanNote, now, now),
        ]);

        return jsonResp({
          ok: true,
          created: true,
          existed: false,
          series_zh: finalKey,
          title_vi: finalVi,
          source: 'custom',
          source_url: finalUrl,
          voted: true,
          note: cleanNote ?? '',
          votes_count: 1,
        });
      }

      if (path === '/api/leaderboard' && req.method === 'GET') {
        const [{ results: participants }, { results: covRows }, metaRow, countRow] = await Promise.all([
          env.DB.prepare(
            `SELECT * FROM participants WHERE active = 1
             ORDER BY (CASE WHEN matches_count > 0 THEN 0 ELSE 1 END) ASC, elo_rating DESC, matches_count DESC, display_name ASC`
          ).all<ParticipantRow>(),
          env.DB.prepare(`SELECT participant_id, COUNT(*) AS passage_count FROM translations GROUP BY participant_id`).all<{
            participant_id: string;
            passage_count: number;
          }>(),
          env.DB.prepare(`SELECT value_json, updated_at FROM system_kv WHERE key = 'leaderboard_meta'`).first<{
            value_json: string;
            updated_at: string;
          }>(),
          env.DB.prepare(
            `SELECT
               (SELECT COUNT(*) FROM passages) AS total_passages,
               (SELECT COUNT(*) FROM votes) AS total_votes,
               (SELECT COUNT(DISTINCT annotator_id) FROM votes) AS total_annotators`
          ).first<{ total_passages: number; total_votes: number; total_annotators: number }>(),
        ]);

        const covMap = new Map<string, number>();
        for (const r of covRows) covMap.set(r.participant_id, r.passage_count);

        let meta = metaRow ? JSON.parse(metaRow.value_json) : null;
        if (!meta) {
          const computed = await recomputeAndPersistRatings(env.DB);
          meta = {
            tieNu: computed.tieNu,
            categorySummaries: computed.categorySummaries,
            headToHead: computed.headToHead,
            totalVotes: computed.totalVotes,
            updatedAt: new Date().toISOString(),
          };
        }

        return jsonResp({
          stats: {
            total_passages: countRow?.total_passages ?? 0,
            total_votes: countRow?.total_votes ?? 0,
            total_annotators: countRow?.total_annotators ?? 0,
            hf_dataset_repo: env.HF_DATASET_REPO,
            updated_at: meta.updatedAt,
          },
          tie_nu: meta.tieNu,
          category_summaries: meta.categorySummaries,
          head_to_head: meta.headToHead,
          participants: participants.map((p, idx) => ({
            rank: idx + 1,
            id: p.id,
            display_name: p.display_name,
            kind: p.kind,
            model_tier: getParticipantTier(p),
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
            dynamic_weight: p.dynamic_weight,
            passage_count: covMap.get(p.id) ?? 0,
            provisional: p.matches_count < 8,
          })),
        });
      }

      // --- Blind Match Sampling & Voting ---
      if (path === '/api/match/next' && req.method === 'POST') {
        const ann = await getAuthenticatedAnnotator(req, env.DB);
        if (!ann) {
          return jsonResp({ error: 'Vui lòng đặt hoặc khôi phục ID người chấm trước khi bắt đầu' }, 401);
        }

        const body = (await req.json()) as Record<string, unknown>;
        const sessionId = String(body.session_id || crypto.randomUUID()).trim();
        const selectedIds = Array.isArray(body.selected_participant_ids)
          ? (body.selected_participant_ids as unknown[]).map((x) => String(x))
          : null;
        const selectedSeries = Array.isArray(body.selected_series)
          ? (body.selected_series as unknown[]).map((x) => String(x))
          : null;

        const sampled = await sampleBlindMatch(env.DB, ann.id, sessionId, selectedIds, selectedSeries);
        if (sampled.error || !sampled.match) {
          return jsonResp({ error: sampled.error || 'Không thể bốc đề lúc này' }, 400);
        }

        const m = sampled.match;
        const assignmentId = crypto.randomUUID();
        const now = new Date().toISOString();

        await env.DB.prepare(
          `INSERT INTO match_assignments
           (id, session_id, annotator_id, passage_id, left_participant_id, right_participant_id, filter_mode, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'assigned', ?)`
        )
          .bind(
            assignmentId,
            sessionId,
            ann.id,
            m.passage.id,
            m.leftParticipant.id,
            m.rightParticipant.id,
            m.filterMode,
            now
          )
          .run();

        return jsonResp({
          assignment_id: assignmentId,
          session_id: sessionId,
          filter_mode: m.filterMode,
          passage: {
            id: m.passage.id,
            series_zh: m.passage.series_zh,
            series_vi: m.passage.series_vi,
            author: m.passage.author,
            genre: m.passage.genre.replace(/\(R18\)/g, ''),
            content_tier: m.passage.content_tier,
            context_note: m.passage.context_note,
            zh_paragraphs: JSON.parse(m.passage.zh_paragraphs_json),
            line_count: m.passage.line_count,
            char_count_zh: m.passage.char_count_zh,
          },
          left_paragraphs: m.leftParagraphs,
          right_paragraphs: m.rightParagraphs,
        });
      }

      if (path === '/api/match/vote' && req.method === 'POST') {
        const ann = await getAuthenticatedAnnotator(req, env.DB);
        if (!ann) {
          return jsonResp({ error: 'Xác thực danh tính thất bại, vui lòng tải lại trang' }, 401);
        }

        const body = (await req.json()) as Record<string, unknown>;
        const assignmentId = String(body.assignment_id ?? '').trim();
        const outcome = String(body.outcome ?? '').trim() as 'left' | 'right' | 'tie' | 'none';
        const finalize = Boolean(body.finalize);
        const includeReveal = body.include_reveal === undefined ? true : Boolean(body.include_reveal);
        const reason = body.reason ? String(body.reason).trim().slice(0, 1000) : null;
        const readDurationMs =
          typeof body.read_duration_ms === 'number' && body.read_duration_ms >= 0
            ? Math.round(body.read_duration_ms)
            : null;

        let lineCommentsJson: string | null = null;
        if (Array.isArray(body.line_comments)) {
          const cleaned = (body.line_comments as Array<Record<string, unknown>>)
            .slice(0, 80)
            .map((item) => {
              const lineIndex = typeof item.line_index === 'number' ? Math.floor(item.line_index) : -1;
              const prefRaw = item.preference ? String(item.preference).trim() : '';
              const preference = ['left', 'right', 'tie', 'both_bad'].includes(prefRaw) ? prefRaw : null;
              const comment = item.comment ? String(item.comment).trim().slice(0, 300) : '';
              return { line_index: lineIndex, preference, comment };
            })
            .filter((item) => item.line_index >= 0 && (item.preference !== null || item.comment.length > 0));
          if (cleaned.length > 0) {
            lineCommentsJson = JSON.stringify(cleaned);
          }
        }

        if (!assignmentId || !['left', 'right', 'tie', 'none'].includes(outcome)) {
          return jsonResp({ error: 'Tham số bỏ phiếu không hợp lệ' }, 400);
        }

        const asg = await env.DB.prepare(`SELECT * FROM match_assignments WHERE id = ? AND annotator_id = ?`)
          .bind(assignmentId, ann.id)
          .first<{
            id: string;
            session_id: string;
            annotator_id: string;
            passage_id: string;
            left_participant_id: string;
            right_participant_id: string;
            filter_mode: string;
            status: string;
          }>();

        if (!asg) {
          return jsonResp({ error: 'Không tìm thấy lượt chấm mù này' }, 404);
        }

        if (asg.status === 'skipped') {
          return jsonResp({ error: 'Phiếu bầu của câu này đã bị hủy, không thể tính lại' }, 400);
        }

        const existingVote = await env.DB.prepare(
          `SELECT id FROM votes WHERE assignment_id = ? AND annotator_id = ?`
        )
          .bind(asg.id, ann.id)
          .first<{ id: string }>();

        const now = new Date().toISOString();

        if (outcome === 'none') {
          if (existingVote) {
            await env.DB.batch([
              env.DB.prepare(`DELETE FROM votes WHERE id = ?`).bind(existingVote.id),
              env.DB.prepare(`UPDATE match_assignments SET status = 'assigned' WHERE id = ?`).bind(asg.id),
              env.DB.prepare(
                `UPDATE annotators SET votes_count = MAX(0, votes_count - 1), last_seen_at = ? WHERE id = ?`
              ).bind(now, ann.id),
            ]);
            if (finalize) {
              await recomputeAndPersistRatings(env.DB);
            } else {
              ctx.waitUntil(recomputeAndPersistRatings(env.DB));
            }
          }
          return jsonResp({
            ok: true,
            outcome: 'none',
            cleared: true,
            had_vote: Boolean(existingVote),
            reveal: null,
          });
        }

        if (!existingVote) {
          const voteId = crypto.randomUUID();
          await env.DB.batch([
            env.DB.prepare(
              `INSERT INTO votes
               (id, assignment_id, session_id, annotator_id, annotator_nickname, passage_id,
                left_participant_id, right_participant_id, outcome, reason, line_comments_json, read_duration_ms, filter_mode, synced_to_hf, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
            ).bind(
              voteId,
              asg.id,
              asg.session_id,
              ann.id,
              ann.nickname,
              asg.passage_id,
              asg.left_participant_id,
              asg.right_participant_id,
              outcome,
              reason,
              lineCommentsJson,
              readDurationMs,
              asg.filter_mode,
              now
            ),
            env.DB.prepare(`UPDATE match_assignments SET status = 'voted' WHERE id = ?`).bind(asg.id),
            env.DB.prepare(`UPDATE annotators SET votes_count = votes_count + 1, last_seen_at = ? WHERE id = ?`).bind(
              now,
              ann.id
            ),
          ]);
        } else {
          await env.DB.batch([
            env.DB.prepare(
              `UPDATE votes
               SET outcome = ?, reason = ?, line_comments_json = ?, read_duration_ms = ?, synced_to_hf = 0
               WHERE id = ?`
            ).bind(outcome, reason, lineCommentsJson, readDurationMs, existingVote.id),
            env.DB.prepare(`UPDATE match_assignments SET status = 'voted' WHERE id = ?`).bind(asg.id),
            env.DB.prepare(`UPDATE annotators SET last_seen_at = ? WHERE id = ?`).bind(now, ann.id),
          ]);
        }

        if (finalize) {
          await recomputeAndPersistRatings(env.DB);
        } else {
          ctx.waitUntil(recomputeAndPersistRatings(env.DB));
        }

        let reveal: { left: unknown; right: unknown } | null = null;
        if (includeReveal) {
          const { results: partRows } = await env.DB.prepare(`SELECT * FROM participants WHERE id IN (?, ?)`)
            .bind(asg.left_participant_id, asg.right_participant_id)
            .all<ParticipantRow>();
          const pMap = new Map<string, ParticipantRow>();
          for (const r of partRows) pMap.set(r.id, r);

          const formatParticipant = (p?: ParticipantRow) =>
            p
              ? {
                  id: p.id,
                  display_name: p.display_name,
                  kind: p.kind,
                  model_tier: getParticipantTier(p),
                  in_default_pool: (p.in_default_pool ?? 1) !== 0,
                  model_name: p.model_name,
                  reasoning_effort: p.reasoning_effort,
                  translator_name: p.translator_name,
                  source: p.source,
                  submitter_name: p.submitter_name,
                  elo_rating: p.elo_rating,
                  matches_count: p.matches_count,
                }
              : null;

          reveal = {
            left: formatParticipant(pMap.get(asg.left_participant_id)),
            right: formatParticipant(pMap.get(asg.right_participant_id)),
          };
        }

        return jsonResp({
          ok: true,
          outcome,
          created: !existingVote,
          updated: Boolean(existingVote),
          reveal,
        });
      }

      if (path === '/api/match/revoke' && req.method === 'POST') {
        const ann = await getAuthenticatedAnnotator(req, env.DB);
        if (!ann) {
          return jsonResp({ error: 'Xác thực danh tính thất bại, vui lòng tải lại trang' }, 401);
        }

        const body = (await req.json()) as Record<string, unknown>;
        const assignmentId = String(body.assignment_id ?? '').trim();
        if (!assignmentId) {
          return jsonResp({ error: 'Thiếu mã lượt chấm' }, 400);
        }

        const asg = await env.DB.prepare(
          `SELECT id, annotator_id, status FROM match_assignments WHERE id = ? AND annotator_id = ?`
        )
          .bind(assignmentId, ann.id)
          .first<{ id: string; annotator_id: string; status: string }>();

        if (!asg) {
          return jsonResp({ error: 'Không tìm thấy lượt chấm mù này' }, 404);
        }
        if (asg.status === 'skipped') {
          return jsonResp({ ok: true, already_revoked: true });
        }
        if (asg.status !== 'voted') {
          return jsonResp({ error: 'Câu này chưa được bỏ phiếu' }, 400);
        }

        const existingVote = await env.DB.prepare(
          `SELECT id FROM votes WHERE assignment_id = ? AND annotator_id = ?`
        )
          .bind(asg.id, ann.id)
          .first<{ id: string }>();

        const now = new Date().toISOString();
        const stmts: D1PreparedStatement[] = [
          env.DB.prepare(`DELETE FROM votes WHERE assignment_id = ? AND annotator_id = ?`).bind(asg.id, ann.id),
          env.DB.prepare(`UPDATE match_assignments SET status = 'skipped' WHERE id = ? AND annotator_id = ?`).bind(
            asg.id,
            ann.id
          ),
        ];
        if (existingVote) {
          stmts.push(
            env.DB.prepare(
              `UPDATE annotators SET votes_count = MAX(0, votes_count - 1), last_seen_at = ? WHERE id = ?`
            ).bind(now, ann.id)
          );
        }

        await env.DB.batch(stmts);
        await recomputeAndPersistRatings(env.DB);

        return jsonResp({
          ok: true,
          assignment_id: asg.id,
          deleted_vote: Boolean(existingVote),
        });
      }

      // --- Session Summary Statistics ---
      if (path === '/api/session/summary' && req.method === 'GET') {
        const ann = await getAuthenticatedAnnotator(req, env.DB);
        if (!ann) return jsonResp({ error: 'Chưa đăng nhập' }, 401);

        const sessionId = (url.searchParams.get('session_id') || '').trim();
        if (!sessionId) return jsonResp({ error: 'Thiếu session_id' }, 400);

        const [{ results: votes }, { results: participants }, { results: passages }] = await Promise.all([
          env.DB.prepare(`SELECT * FROM votes WHERE session_id = ? AND annotator_id = ? ORDER BY created_at ASC`)
            .bind(sessionId, ann.id)
            .all<{
              id: string;
              passage_id: string;
              left_participant_id: string;
              right_participant_id: string;
              outcome: 'left' | 'right' | 'tie';
              reason: string | null;
              line_comments_json: string | null;
              created_at: string;
            }>(),
          env.DB.prepare(`SELECT * FROM participants`).all<ParticipantRow>(),
          env.DB.prepare(`SELECT id, series_zh, series_vi FROM passages`).all<{
            id: string;
            series_zh: string;
            series_vi: string;
          }>(),
        ]);

        const pMap = new Map<string, ParticipantRow>();
        for (const p of participants) pMap.set(p.id, p);
        const psgMap = new Map<string, { series_zh: string; series_vi: string }>();
        for (const psg of passages) psgMap.set(psg.id, psg);

        const tallies = new Map<
          string,
          {
            id: string;
            display_name: string;
            kind: string;
            model_tier: string;
            matches: number;
            wins: number;
            losses: number;
            ties: number;
            score: number;
          }
        >();

        const history = votes.map((v, idx) => {
          const left = pMap.get(v.left_participant_id);
          const right = pMap.get(v.right_participant_id);
          const psg = psgMap.get(v.passage_id);

          for (const [side, part] of [
            ['left', left],
            ['right', right],
          ] as const) {
            if (!part) continue;
            let rec = tallies.get(part.id);
            if (!rec) {
              rec = {
                id: part.id,
                display_name: part.display_name,
                kind: part.kind,
                model_tier: getParticipantTier(part),
                matches: 0,
                wins: 0,
                losses: 0,
                ties: 0,
                score: 0,
              };
              tallies.set(part.id, rec);
            }
            rec.matches++;
            if (v.outcome === 'tie') {
              rec.ties++;
              rec.score += 0.5;
            } else if (v.outcome === side) {
              rec.wins++;
              rec.score += 1.0;
            } else {
              rec.losses++;
            }
          }

          return {
            index: idx + 1,
            passage_id: v.passage_id,
            book_label: psg ? `${psg.series_vi} (${psg.series_zh})` : v.passage_id,
            left_name: left?.display_name ?? v.left_participant_id,
            left_kind: left?.kind ?? 'model',
            right_name: right?.display_name ?? v.right_participant_id,
            right_kind: right?.kind ?? 'model',
            outcome: v.outcome,
            reason: v.reason || '',
            line_comments: v.line_comments_json ? JSON.parse(v.line_comments_json) : [],
            created_at: v.created_at,
          };
        });

        const breakdown = Array.from(tallies.values())
          .map((r) => ({
            ...r,
            win_rate: r.matches > 0 ? Math.round((r.score / r.matches) * 1000) / 10 : 0,
          }))
          .sort((a, b) => b.win_rate - a.win_rate || b.wins - a.wins || b.matches - a.matches);

        return jsonResp({
          session_id: sessionId,
          annotator_nickname: ann.nickname,
          total_questions: votes.length,
          participant_breakdown: breakdown,
          history,
        });
      }

      // --- Admin Review & HF Sync Endpoints ---
      if (path.startsWith('/api/admin/')) {
        if (!checkAdminAuth(req, env)) {
          return jsonResp({ error: 'Mã quản trị không hợp lệ hoặc chưa cung cấp' }, 401);
        }

        const adminContribResp = await handleAdminContributeRoutes(req, env, path, url, jsonResp);
        if (adminContribResp) return adminContribResp;

        if (path === '/api/admin/overview' && req.method === 'GET') {
          const [{ results: submissions }, { results: syncLogs }, bookSugRes, contribRes] = await Promise.all([
            env.DB.prepare(
              `SELECT id, token_preview, submitter_nickname, model_name, reasoning_effort, notes,
                      status, submitted_count, valid_count, approved_participant_id, admin_note, created_at, updated_at
               FROM agent_submissions
               ORDER BY updated_at DESC`
            ).all(),
            env.DB.prepare(`SELECT * FROM hf_sync_logs ORDER BY id DESC LIMIT 15`).all(),
            env.DB.prepare(
              `SELECT cs.series_zh,
                      cs.title_vi,
                      cs.author,
                      cs.genre,
                      cs.source,
                      cs.source_url,
                      COALESCE(ap.arena_count, 0) AS arena_count,
                      COUNT(bv.id) AS votes_count,
                      MAX(bv.updated_at) AS last_voted_at,
                      GROUP_CONCAT(
                        CASE WHEN bv.note IS NOT NULL AND TRIM(bv.note) != ''
                             THEN COALESCE(bv.voter_nickname, 'Ẩn danh') || ': ' || bv.note
                             ELSE NULL END,
                        ' | '
                      ) AS notes_summary
               FROM book_suggestion_votes bv
               JOIN corpus_series cs ON cs.series_zh = bv.series_zh
               LEFT JOIN (SELECT series_zh, COUNT(*) AS arena_count FROM passages GROUP BY series_zh) ap
                 ON ap.series_zh = cs.series_zh
               GROUP BY cs.series_zh
               ORDER BY votes_count DESC, last_voted_at DESC`
            )
              .all()
              .catch(() => ({ results: [] })),
            env.DB.prepare(
              `SELECT id, token_preview, translator_nickname, series_zh, title_vi, source_url,
                      zh_filename, vi_filename, zh_char_count, vi_char_count, zh_line_count, vi_line_count,
                      text_purged, status, admin_note, created_at, updated_at
               FROM book_contributions
               ORDER BY updated_at DESC`
            )
              .all()
              .catch(() => ({ results: [] })),
          ]);
          return jsonResp({
            submissions,
            sync_logs: syncLogs,
            book_suggestions: bookSugRes.results || [],
            book_contributions: contribRes.results || [],
          });
        }

        if (path === '/api/admin/custom-book/delete' && req.method === 'POST') {
          const body = (await req.json()) as Record<string, unknown>;
          const seriesZh = String(body.series_zh ?? '').trim();
          if (!seriesZh) {
            return jsonResp({ error: 'Thiếu tham số tên truyện' }, 400);
          }
          const row = await env.DB.prepare(
            `SELECT series_zh FROM corpus_series WHERE series_zh = ? AND source = 'custom'`
          )
            .bind(seriesZh)
            .first<{ series_zh: string }>();
          if (!row) {
            return jsonResp({ error: 'Không tìm thấy đề cử ngoài danh sách này' }, 404);
          }
          await env.DB.batch([
            env.DB.prepare(`DELETE FROM book_suggestion_votes WHERE series_zh = ?`).bind(seriesZh),
            env.DB.prepare(`DELETE FROM corpus_series WHERE series_zh = ? AND source = 'custom'`).bind(seriesZh),
          ]);
          return jsonResp({ ok: true, series_zh: seriesZh });
        }

        if (path.startsWith('/api/admin/submission/') && req.method === 'GET') {
          const subId = path.replace('/api/admin/submission/', '').trim();
          const [sub, { results: items }] = await Promise.all([
            env.DB.prepare(`SELECT * FROM agent_submissions WHERE id = ?`).bind(subId).first(),
            env.DB.prepare(
              `SELECT i.*, p.series_zh, p.series_vi, p.zh_paragraphs_json,
                      (SELECT t.vi_paragraphs_json FROM translations t WHERE t.passage_id = i.passage_id LIMIT 1) AS ref_vi_paragraphs_json
               FROM agent_submission_items i
               JOIN passages p ON p.id = i.passage_id
               WHERE i.submission_id = ?
               ORDER BY i.passage_id ASC`
            )
              .bind(subId)
              .all<{
                id: string;
                passage_id: string;
                vi_paragraphs_json: string;
                qc_passed: number;
                qc_report_json: string;
                approved: number;
                series_zh: string;
                series_vi: string;
                zh_paragraphs_json: string;
                ref_vi_paragraphs_json: string | null;
              }>(),
          ]);
          if (!sub) return jsonResp({ error: 'Không tìm thấy hồ sơ gửi này' }, 404);
          return jsonResp({
            submission: sub,
            items: items.map((it) => ({
              passage_id: it.passage_id,
              book_label: `${it.series_vi} (${it.series_zh})`,
              qc_passed: it.qc_passed === 1,
              approved: it.approved === 1,
              qc_report: JSON.parse(it.qc_report_json),
              zh_paragraphs: JSON.parse(it.zh_paragraphs_json),
              ref_paragraphs: it.ref_vi_paragraphs_json ? JSON.parse(it.ref_vi_paragraphs_json) : [],
              submitted_paragraphs: JSON.parse(it.vi_paragraphs_json),
            })),
          });
        }

        if (path === '/api/admin/review' && req.method === 'POST') {
          const body = (await req.json()) as Record<string, unknown>;
          const subId = String(body.submission_id ?? '').trim();
          const action = String(body.action ?? '').trim();
          const adminNote = body.admin_note ? String(body.admin_note).trim() : null;
          const selectedPassageIds = Array.isArray(body.passage_ids)
            ? new Set((body.passage_ids as unknown[]).map((x) => String(x)))
            : null;

          const sub = await env.DB.prepare(`SELECT * FROM agent_submissions WHERE id = ?`)
            .bind(subId)
            .first<{
              id: string;
              submitter_nickname: string;
              model_name: string;
              reasoning_effort: string;
              approved_participant_id: string | null;
            }>();
          if (!sub) return jsonResp({ error: 'Không tìm thấy hồ sơ gửi' }, 404);

          const now = new Date().toISOString();

          if (action === 'reject') {
            await env.DB.prepare(
              `UPDATE agent_submissions SET status = 'rejected', admin_note = ?, updated_at = ? WHERE id = ?`
            )
              .bind(adminNote, now, subId)
              .run();
            return jsonResp({ ok: true, status: 'rejected' });
          }

          if (action === 'approve') {
            const { results: items } = await env.DB.prepare(
              `SELECT passage_id, vi_paragraphs_json, qc_passed FROM agent_submission_items WHERE submission_id = ?`
            )
              .bind(subId)
              .all<{ passage_id: string; vi_paragraphs_json: string; qc_passed: number }>();

            const toApprove = items.filter((it) =>
              selectedPassageIds ? selectedPassageIds.has(it.passage_id) : it.qc_passed === 1
            );
            if (toApprove.length === 0) {
              return jsonResp({ error: 'Không có bản dịch hợp lệ để duyệt' }, 400);
            }

            const slug = `${sub.model_name}-${sub.reasoning_effort}-${sub.submitter_nickname}`
              .toLowerCase()
              .replace(/[^a-z0-9_-]+/g, '-')
              .slice(0, 48);
            const participantId = sub.approved_participant_id || `community:${slug}:${sub.id.slice(0, 6)}`;
            const displayName = `${sub.model_name} (${sub.reasoning_effort}) · @${sub.submitter_nickname}`;

            const stmts: D1PreparedStatement[] = [
              env.DB.prepare(
                `INSERT INTO participants
                 (id, display_name, kind, model_name, reasoning_effort, source, submitter_name, model_tier, in_default_pool, active, created_at)
                 VALUES (?, ?, 'model', ?, ?, 'community', ?, 'community', 1, 1, ?)
                 ON CONFLICT(id) DO UPDATE SET active = 1, display_name = excluded.display_name`
              ).bind(participantId, displayName, sub.model_name, sub.reasoning_effort, sub.submitter_nickname, now),
              env.DB.prepare(
                `UPDATE agent_submissions
                 SET status = 'approved', approved_participant_id = ?, admin_note = ?, updated_at = ?
                 WHERE id = ?`
              ).bind(participantId, adminNote, now, subId),
            ];

            for (const it of toApprove) {
              stmts.push(
                env.DB.prepare(
                  `INSERT INTO translations (id, passage_id, participant_id, vi_paragraphs_json, created_at)
                   VALUES (?, ?, ?, ?, ?)
                   ON CONFLICT(passage_id, participant_id) DO UPDATE SET vi_paragraphs_json = excluded.vi_paragraphs_json`
                ).bind(`${it.passage_id}::${participantId}`, it.passage_id, participantId, it.vi_paragraphs_json, now),
                env.DB.prepare(
                  `UPDATE agent_submission_items SET approved = 1, updated_at = ? WHERE submission_id = ? AND passage_id = ?`
                ).bind(now, subId, it.passage_id)
              );
            }

            for (let i = 0; i < stmts.length; i += 40) {
              await env.DB.batch(stmts.slice(i, i + 40));
            }
            await recomputeAndPersistRatings(env.DB);

            return jsonResp({
              ok: true,
              status: 'approved',
              participant_id: participantId,
              approved_passages: toApprove.length,
            });
          }

          return jsonResp({ error: 'Thao tác duyệt không hợp lệ' }, 400);
        }

        if (path === '/api/admin/sync-hf' && req.method === 'POST') {
          await recomputeAndPersistRatings(env.DB);
          const syncRes = await syncArenaToHuggingFace(env, 'manual');
          return jsonResp(syncRes, syncRes.ok ? 200 : 500);
        }

        if (path === '/api/admin/recompute' && req.method === 'POST') {
          const computed = await recomputeAndPersistRatings(env.DB);
          return jsonResp({ ok: true, total_votes: computed.totalVotes, tie_nu: computed.tieNu });
        }
      }

      if (!path.startsWith('/api/')) {
        return await env.ASSETS.fetch(req);
      }

      return jsonResp({ error: 'Không tìm thấy đường dẫn' }, 404);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      return jsonResp({ error: `Lỗi máy chủ: ${message}` }, 500);
    }
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      (async () => {
        await recomputeAndPersistRatings(env.DB);
        await syncArenaToHuggingFace(env, 'cron');
      })()
    );
  },
};
