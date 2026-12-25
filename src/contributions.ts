import { Env } from './types';
import { randomToken, sha256Hex } from './agent_api';

type JsonRespFn = (data: unknown, status?: number) => Response;

const MIN_ZH_CHARS = 1500;
const MIN_VI_CHARS = 3000;
const MAX_SIDE_CHARS = 600000;
const CHUNK_CHAR_SIZE = 100000;

function normalizeNovelText(raw: string): string {
  return raw
    .normalize('NFC')
    .replace(/^\uFEFF/, '')
    .replace(/\0/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
}

function countRegex(str: string, re: RegExp): number {
  const m = str.match(re);
  return m ? m.length : 0;
}

export function validateContributionTexts(
  rawZh: string,
  rawVi: string
):
  | {
      ok: true;
      zhClean: string;
      viClean: string;
      zhCharCount: number;
      viCharCount: number;
      zhLineCount: number;
      viLineCount: number;
    }
  | { ok: false; error: string } {
  const zhClean = normalizeNovelText(rawZh);
  const viClean = normalizeNovelText(rawVi);

  const zhNoWs = zhClean.replace(/\s+/g, '');
  const viNoWs = viClean.replace(/\s+/g, '');
  const zhCharCount = zhNoWs.length;
  const viCharCount = viClean.length;

  if (zhCharCount < MIN_ZH_CHARS || viCharCount < MIN_VI_CHARS) {
    return {
      ok: false,
      error: `Nội dung quá ngắn (nguyên tác tối thiểu ${MIN_ZH_CHARS.toLocaleString()} chữ Hán, bản dịch tối thiểu ${MIN_VI_CHARS.toLocaleString()} ký tự).`,
    };
  }

  if (zhCharCount > MAX_SIDE_CHARS || viCharCount > MAX_SIDE_CHARS * 4) {
    return {
      ok: false,
      error: 'Dung lượng văn bản vượt giới hạn cho một lần tải lên (vui lòng tách theo tập).',
    };
  }

  const zhCjk = countRegex(zhNoWs, /[\u4e00-\u9fff]/g);
  if (zhCjk / zhCharCount < 0.45) {
    return {
      ok: false,
      error: 'Tệp nguyên tác không chứa đủ tỷ lệ chữ Hán hợp lệ, vui lòng kiểm tra mã hóa hoặc thứ tự tệp.',
    };
  }

  const viLatin = countRegex(viNoWs, /[A-Za-zÀ-ỹ]/g);
  const viCjk = countRegex(viNoWs, /[\u4e00-\u9fff]/g);
  if (viLatin / Math.max(1, viNoWs.length) < 0.6) {
    return {
      ok: false,
      error: 'Tệp bản dịch tiếng Việt có tỷ lệ chữ cái quá thấp, vui lòng kiểm tra tệp.',
    };
  }
  if (viCjk / Math.max(1, viNoWs.length) > 0.03) {
    return {
      ok: false,
      error: 'Tệp bản dịch tiếng Việt còn sót quá nhiều chữ Hán, vui lòng kiểm tra xem có chọn nhầm tệp không.',
    };
  }

  const ratio = viNoWs.length / zhCharCount;
  if (ratio < 0.8 || ratio > 7.5) {
    return {
      ok: false,
      error: `Tỷ lệ độ dài giữa nguyên tác (${zhCharCount.toLocaleString()} chữ) và bản dịch (${viCharCount.toLocaleString()} ký tự) không khớp cùng phạm vi chương/tập.`,
    };
  }

  const zhLineCount = zhClean.split('\n').filter((l) => l.trim().length > 0).length;
  const viLineCount = viClean.split('\n').filter((l) => l.trim().length > 0).length;

  return {
    ok: true,
    zhClean,
    viClean,
    zhCharCount,
    viCharCount,
    zhLineCount,
    viLineCount,
  };
}

function normalizeOptionalUrl(raw: string): { url: string | null } | { error: string } {
  let s = (raw || '').trim();
  if (!s) return { url: null };
  if (!/^https?:\/\//i.test(s)) {
    s = `https://${s}`;
  }
  let u: URL;
  try {
    u = new URL(s);
  } catch {
    return { error: 'Liên kết nguồn không hợp lệ' };
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    return { error: 'Giao thức liên kết không hợp lệ' };
  }
  const full = u.toString();
  if (full.length > 300) {
    return { error: 'Liên kết quá dài (tối đa 300 ký tự)' };
  }
  return { url: full };
}

function splitIntoChunks(text: string, chunkSize = CHUNK_CHAR_SIZE): string[] {
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}

export async function handlePublicContributeRoutes(
  req: Request,
  env: Env,
  path: string,
  url: URL,
  jsonResp: JsonRespFn
): Promise<Response | null> {
  if (path === '/api/contribute/submit' && req.method === 'POST') {
    const contentLen = Number(req.headers.get('content-length') || '0');
    if (contentLen > 8 * 1024 * 1024) {
      return jsonResp({ error: 'Dữ liệu tải lên quá lớn, mỗi lần chỉ tải lên 1 tập văn bản thuần' }, 413);
    }

    const body = (await req.json()) as Record<string, unknown>;
    const nickname = String(body.translator_nickname ?? '').trim().slice(0, 40);
    const seriesZh = String(body.series_zh ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[《『「【«]+|[》』」】»]+$/g, '')
      .trim();
    const titleVi = String(body.title_vi ?? '')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^[《『「【«]+|[》』」】»]+$/g, '')
      .trim()
      .slice(0, 140);
    const zhFilename = String(body.zh_filename ?? 'zh.txt').trim().slice(0, 160) || 'zh.txt';
    const viFilename = String(body.vi_filename ?? 'vi.txt').trim().slice(0, 160) || 'vi.txt';

    if (!nickname) {
      return jsonResp({ error: 'Vui lòng nhập bút danh dịch giả' }, 400);
    }
    if (seriesZh.length < 2 || seriesZh.length > 120) {
      return jsonResp({ error: 'Vui lòng nhập tên truyện tiếng Trung hợp lệ (2–120 ký tự)' }, 400);
    }

    const parsedUrl = normalizeOptionalUrl(String(body.source_url ?? ''));
    if ('error' in parsedUrl) {
      return jsonResp({ error: parsedUrl.error }, 400);
    }

    const rawZh = typeof body.zh_text === 'string' ? body.zh_text : '';
    const rawVi = typeof body.vi_text === 'string' ? body.vi_text : '';
    const checked = validateContributionTexts(rawZh, rawVi);
    if (!checked.ok) {
      return jsonResp({ error: checked.error }, 400);
    }

    const pendingRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM book_contributions WHERE status = 'pending_review' AND text_purged = 0`
    ).first<{ cnt: number }>();
    if ((pendingRow?.cnt ?? 0) >= 60) {
      return jsonResp({ error: 'Hàng đợi duyệt truyện mới đang đầy, vui lòng thử lại sau' }, 429);
    }

    const id = crypto.randomUUID();
    const receiptToken = randomToken('vna_contrib', 16);
    const tokenHash = await sha256Hex(receiptToken);
    const tokenPreview = `${receiptToken.slice(0, 18)}...`;
    const now = new Date().toISOString();

    const zhChunks = splitIntoChunks(checked.zhClean);
    const viChunks = splitIntoChunks(checked.viClean);

    const stmts: D1PreparedStatement[] = [
      env.DB.prepare(
        `INSERT INTO book_contributions
         (id, token_hash, token_preview, translator_nickname, series_zh, title_vi, source_url,
          zh_filename, vi_filename, zh_char_count, vi_char_count, zh_line_count, vi_line_count,
          preview_zh, preview_vi, text_purged, status, admin_note, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending_review', NULL, ?, ?)`
      ).bind(
        id,
        tokenHash,
        tokenPreview,
        nickname,
        seriesZh,
        titleVi,
        parsedUrl.url,
        zhFilename,
        viFilename,
        checked.zhCharCount,
        checked.viCharCount,
        checked.zhLineCount,
        checked.viLineCount,
        checked.zhClean.slice(0, 1500),
        checked.viClean.slice(0, 2500),
        now,
        now
      ),
    ];

    zhChunks.forEach((chunk, idx) => {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO book_contribution_chunks (contribution_id, side, seq, content) VALUES (?, 'zh', ?, ?)`
        ).bind(id, idx, chunk)
      );
    });
    viChunks.forEach((chunk, idx) => {
      stmts.push(
        env.DB.prepare(
          `INSERT INTO book_contribution_chunks (contribution_id, side, seq, content) VALUES (?, 'vi', ?, ?)`
        ).bind(id, idx, chunk)
      );
    });

    await env.DB.batch(stmts);

    return jsonResp({
      ok: true,
      contribution_id: id,
      receipt_token: receiptToken,
      zh_char_count: checked.zhCharCount,
      vi_char_count: checked.viCharCount,
      zh_line_count: checked.zhLineCount,
      vi_line_count: checked.viLineCount,
    });
  }

  if (path === '/api/contribute/status' && req.method === 'GET') {
    const token = (url.searchParams.get('token') || '').trim();
    if (!token) {
      return jsonResp({ error: 'Vui lòng nhập mã biên nhận bắt đầu bằng vna_contrib_' }, 400);
    }
    const tokenHash = await sha256Hex(token);
    const row = await env.DB.prepare(
      `SELECT id, translator_nickname, series_zh, title_vi, source_url,
              zh_char_count, vi_char_count, zh_line_count, vi_line_count,
              status, admin_note, created_at, updated_at
       FROM book_contributions
       WHERE token_hash = ?`
    )
      .bind(tokenHash)
      .first();

    if (!row) {
      return jsonResp({ error: 'Không tìm thấy hồ sơ ứng cử tương ứng với mã này' }, 404);
    }

    return jsonResp(row);
  }

  return null;
}

function sliceWindowAround(text: string, ratio: number, maxLen = 1400): string {
  if (text.length <= maxLen) return text;
  const rawStart = Math.max(0, Math.min(text.length - maxLen, Math.floor(text.length * ratio)));
  const nl = text.indexOf('\n', rawStart);
  const start = nl >= 0 && nl - rawStart < 200 ? nl + 1 : rawStart;
  return text.slice(start, start + maxLen).trim();
}

export async function handleAdminContributeRoutes(
  req: Request,
  env: Env,
  path: string,
  url: URL,
  jsonResp: JsonRespFn
): Promise<Response | null> {
  if (path.startsWith('/api/admin/contribution/') && req.method === 'GET') {
    const rest = path.replace('/api/admin/contribution/', '').trim();
    if (rest.endsWith('/text')) {
      const id = rest.slice(0, -'/text'.length).trim();
      const side = (url.searchParams.get('side') || '').trim();
      if (!id || (side !== 'zh' && side !== 'vi')) {
        return jsonResp({ error: 'Tham số không hợp lệ' }, 400);
      }
      const meta = await env.DB.prepare(
        `SELECT id, series_zh, title_vi, translator_nickname, text_purged
         FROM book_contributions WHERE id = ?`
      )
        .bind(id)
        .first<{
          id: string;
          series_zh: string;
          title_vi: string;
          translator_nickname: string;
          text_purged: number;
        }>();
      if (!meta) return jsonResp({ error: 'Không tìm thấy bản ghi' }, 404);
      if (meta.text_purged === 1) return jsonResp({ error: 'Nội dung gốc đã được dọn dẹp' }, 410);

      const { results: chunks } = await env.DB.prepare(
        `SELECT content FROM book_contribution_chunks WHERE contribution_id = ? AND side = ? ORDER BY seq ASC`
      )
        .bind(id, side)
        .all<{ content: string }>();
      const fullText = chunks.map((c) => c.content).join('');
      const safeTitle = (meta.title_vi || meta.series_zh).replace(/[\\/:*?"<>|]+/g, '_').slice(0, 50);
      return jsonResp({
        ok: true,
        id,
        side,
        filename: `${safeTitle}_${meta.translator_nickname}_${side}.txt`,
        text: fullText,
      });
    }

    const id = rest;
    const meta = await env.DB.prepare(`SELECT * FROM book_contributions WHERE id = ?`).bind(id).first<{
      id: string;
      translator_nickname: string;
      series_zh: string;
      title_vi: string;
      source_url: string | null;
      zh_filename: string;
      vi_filename: string;
      zh_char_count: number;
      vi_char_count: number;
      zh_line_count: number;
      vi_line_count: number;
      preview_zh: string;
      preview_vi: string;
      text_purged: number;
      status: string;
      admin_note: string | null;
      created_at: string;
      updated_at: string;
    }>();
    if (!meta) return jsonResp({ error: 'Không tìm thấy bản ghi' }, 404);

    let samples: Array<{ label: string; zh: string; vi: string }> = [
      { label: 'Đoạn mở đầu', zh: meta.preview_zh, vi: meta.preview_vi },
    ];

    if (meta.text_purged === 0) {
      const [{ results: zhChunks }, { results: viChunks }] = await Promise.all([
        env.DB.prepare(
          `SELECT content FROM book_contribution_chunks WHERE contribution_id = ? AND side = 'zh' ORDER BY seq ASC`
        )
          .bind(id)
          .all<{ content: string }>(),
        env.DB.prepare(
          `SELECT content FROM book_contribution_chunks WHERE contribution_id = ? AND side = 'vi' ORDER BY seq ASC`
        )
          .bind(id)
          .all<{ content: string }>(),
      ]);
      const zhFull = zhChunks.map((c) => c.content).join('');
      const viFull = viChunks.map((c) => c.content).join('');
      if (zhFull.length > 2600 && viFull.length > 4000) {
        samples = [
          { label: 'Đoạn đầu (0%)', zh: sliceWindowAround(zhFull, 0, 1000), vi: sliceWindowAround(viFull, 0, 2200) },
          { label: 'Đoạn giữa (50%)', zh: sliceWindowAround(zhFull, 0.48, 1000), vi: sliceWindowAround(viFull, 0, 2200).length ? sliceWindowAround(viFull, 0.48, 2200) : '' },
          { label: 'Đoạn cuối (85%)', zh: sliceWindowAround(zhFull, 0.82, 1000), vi: sliceWindowAround(viFull, 0.82, 2200) },
        ];
      }
    }

    return jsonResp({ contribution: meta, samples });
  }

  if (path === '/api/admin/contribution/update' && req.method === 'POST') {
    const body = (await req.json()) as Record<string, unknown>;
    const id = String(body.id ?? '').trim();
    const action = String(body.action ?? '').trim();
    const hasNote = Object.prototype.hasOwnProperty.call(body, 'admin_note');
    const adminNote = body.admin_note ? String(body.admin_note).trim().slice(0, 400) : null;

    if (!id) return jsonResp({ error: 'Thiếu ID bản ghi' }, 400);
    const existing = await env.DB.prepare(`SELECT id, admin_note FROM book_contributions WHERE id = ?`)
      .bind(id)
      .first<{ id: string; admin_note: string | null }>();
    if (!existing) return jsonResp({ error: 'Không tìm thấy bản ghi' }, 404);

    const now = new Date().toISOString();
    const nextNote = hasNote ? adminNote : existing.admin_note;

    if (action === 'delete') {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM book_contribution_chunks WHERE contribution_id = ?`).bind(id),
        env.DB.prepare(`DELETE FROM book_contributions WHERE id = ?`).bind(id),
      ]);
      return jsonResp({ ok: true, id, deleted: true });
    }

    if (action === 'purge_text') {
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM book_contribution_chunks WHERE contribution_id = ?`).bind(id),
        env.DB.prepare(`UPDATE book_contributions SET text_purged = 1, admin_note = ?, updated_at = ? WHERE id = ?`).bind(
          nextNote,
          now,
          id
        ),
      ]);
      return jsonResp({ ok: true, id, text_purged: true });
    }

    const statusMap: Record<string, string> = {
      accept: 'accepted',
      reject: 'rejected',
      pending: 'pending_review',
    };
    const nextStatus = statusMap[action];
    if (!nextStatus) return jsonResp({ error: 'Thao tác không hợp lệ' }, 400);

    await env.DB.prepare(`UPDATE book_contributions SET status = ?, admin_note = ?, updated_at = ? WHERE id = ?`)
      .bind(nextStatus, nextNote, now, id)
      .run();

    return jsonResp({ ok: true, id, status: nextStatus });
  }

  return null;
}
