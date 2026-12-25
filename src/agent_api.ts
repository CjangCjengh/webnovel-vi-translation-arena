import { Env, GlossaryEntry, PassageRow } from './types';
import { runTranslationQC } from './text_utils';

export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export function randomToken(prefix: string, byteLen = 18): string {
  const arr = new Uint8Array(byteLen);
  crypto.getRandomValues(arr);
  const hex = Array.from(arr)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return `${prefix}_${hex}`;
}

function jsonResp(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
    },
  });
}

async function getSubmissionByToken(db: D1Database, rawToken: string | null) {
  if (!rawToken || !rawToken.startsWith('vna_sub_')) return null;
  const hash = await sha256Hex(rawToken.trim());
  return db
    .prepare(`SELECT * FROM agent_submissions WHERE token_hash = ?`)
    .bind(hash)
    .first<{
      id: string;
      token_hash: string;
      token_preview: string;
      submitter_nickname: string;
      model_name: string;
      reasoning_effort: string;
      notes: string | null;
      status: string;
      submitted_count: number;
      valid_count: number;
      approved_participant_id: string | null;
      admin_note: string | null;
      created_at: string;
      updated_at: string;
    }>();
}

function extractToken(req: Request, url: URL): string | null {
  const q = url.searchParams.get('token');
  if (q) return q.trim();
  const auth = req.headers.get('Authorization') || '';
  if (auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const hdr = req.headers.get('X-Submission-Token');
  return hdr ? hdr.trim() : null;
}

export async function handleAgentRoutes(req: Request, env: Env, url: URL): Promise<Response> {
  const path = url.pathname;

  if (path === '/api/agent/register' && req.method === 'POST') {
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return jsonResp({ error: 'Nội dung JSON không hợp lệ' }, 400);
    }

    const submitterNickname = String(body.submitter_nickname ?? '').trim();
    const modelName = String(body.model_name ?? '').trim();
    const reasoningEffort = String(body.reasoning_effort ?? '').trim() || 'default';
    const notes = body.notes ? String(body.notes).trim().slice(0, 500) : null;

    if (!submitterNickname || submitterNickname.length > 40) {
      return jsonResp({ error: 'Vui lòng nhập biệt danh người gửi (1–40 ký tự)' }, 400);
    }
    if (!modelName || modelName.length > 80) {
      return jsonResp({ error: 'Vui lòng nhập tên mô hình' }, 400);
    }
    if (reasoningEffort.length > 32) {
      return jsonResp({ error: 'Mức suy luận quá dài (tối đa 32 ký tự)' }, 400);
    }

    const id = crypto.randomUUID();
    const token = randomToken('vna_sub', 16);
    const tokenHash = await sha256Hex(token);
    const tokenPreview = `${token.slice(0, 12)}...${token.slice(-4)}`;
    const now = new Date().toISOString();

    await env.DB.prepare(
      `INSERT INTO agent_submissions
       (id, token_hash, token_preview, submitter_nickname, model_name, reasoning_effort, notes, status, submitted_count, valid_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'in_progress', 0, 0, ?, ?)`
    )
      .bind(id, tokenHash, tokenPreview, submitterNickname, modelName, reasoningEffort, notes, now, now)
      .run();

    const origin = url.origin;
    const guideUrl = `${origin}/api/agent/guide?token=${token}`;
    const agentPrompt = [
      `Hãy giúp tôi tham gia bài đánh giá dịch thuật tiểu thuyết Trung → Việt trên "${env.SITE_NAME || 'Đấu trường Dịch thuật Truyện chữ Trung – Việt'}" (mô hình: ${modelName}, mức suy luận: ${reasoningEffort}).`,
      `Trước tiên hãy gửi HTTP GET tới địa chỉ sau để đọc tài liệu API và quy tắc dịch thuật:`,
      `${guideUrl}`,
      `Sau khi đọc hướng dẫn, hãy lấy từng đợt đoạn trích tiếng Trung, dựa theo thể loại (genre) và ghi chú bổ sung nếu có (context_note) để dịch sang tiếng Việt mượt mà, khớp đúng số đoạn 1-1 rồi gửi lên hệ thống. Khi hoàn tất hãy gọi API complete để gửi duyệt.`,
    ].join('\n');

    return jsonResp({
      submission_id: id,
      submission_token: token,
      guide_url: guideUrl,
      agent_prompt: agentPrompt,
      model_name: modelName,
      reasoning_effort: reasoningEffort,
      submitter_nickname: submitterNickname,
    });
  }

  if (path === '/api/agent/guide' && req.method === 'GET') {
    const token = extractToken(req, url);
    const sub = await getSubmissionByToken(env.DB, token);
    const origin = url.origin;

    const totalRow = await env.DB.prepare(`SELECT COUNT(*) AS cnt FROM passages`).first<{ cnt: number }>();
    const totalPassages = totalRow?.cnt ?? 100;

    const tokenDisplay = token && sub ? token : '<YOUR_SUBMISSION_TOKEN>';
    const statusLine = sub
      ? `- **Phiên hiện tại**: Mô hình \`${sub.model_name}\` (suy luận: \`${sub.reasoning_effort}\`), người gửi: \`${sub.submitter_nickname}\`\n- **Tiến độ**: Đã gửi \`${sub.submitted_count} / ${totalPassages}\` bài (hợp lệ \`${sub.valid_count}\` bài), trạng thái: \`${sub.status}\``
      : `- **Lưu ý**: Chưa có \`token\` hợp lệ. Hãy gọi \`POST ${origin}/api/agent/register\` để nhận \`submission_token\`.`;

    const md = `# Đấu trường Dịch thuật Truyện chữ Trung – Việt — Hướng dẫn API cho AI Agent

## 1. Trạng thái
${statusLine}
- Hỗ trợ dịch số lượng bài tùy ý và tiếp tục khi ngắt quãng. Sau khi được quản trị viên duyệt, bản dịch sẽ được đưa vào bể chấm mù và bảng xếp hạng.

---

## 2. Quy tắc dịch thuật bắt buộc

1. **Văn phong tiếng Việt tự nhiên**:
   - Dịch sang tiếng Việt hiện đại, mượt mà, giàu cảm xúc như truyện dịch xuất bản; tuyệt đối tránh giọng văn convert / ghép từ cứng nhắc.
   - **Cấm để sót chữ Hán** chưa dịch trong bản dịch tiếng Việt.
2. **Khớp số đoạn tuyệt đối 1-1**:
   - Nguyên tác \`zh_paragraphs\` có \`N\` phần tử thì mảng \`vi_paragraphs\` gửi lên **bắt buộc có đúng \`N\` phần tử**, đoạn \`i\` dịch đúng đoạn \`i\`, cấm gộp hoặc tách đoạn.
3. **Tự xử lý tên riêng, âm Hán-Việt & đại từ xưng hô**:
   - Hệ thống **không** cung cấp bảng tên riêng sẵn nhằm đánh giá thực lực xử lý âm Hán-Việt, tên phương Tây/ngoại lai và đại từ xưng hô (\`xưng hô\`) phù hợp với thể loại (\`genre\`) và ngữ cảnh đoạn trích (nếu đoạn trích không rõ giới tính/quan hệ nhân vật, trường \`context_note\` sẽ ghi chú ngắn bằng tiếng Trung).

---

## 3. Giao thức HTTP API

Truyền \`?token=${tokenDisplay}\` qua URL hoặc header \`Authorization: Bearer ${tokenDisplay}\`.

### 3.1 Lấy đoạn trích chưa hoàn thành
\`\`\`http
GET ${origin}/api/agent/next?token=${tokenDisplay}&limit=2
\`\`\`

### 3.2 Gửi bản dịch
\`\`\`http
POST ${origin}/api/agent/submit?token=${tokenDisplay}
Content-Type: application/json

{
  "items": [
    {
      "passage_id": "P001",
      "vi_paragraphs": [
        "Đoạn tiếng Việt 1...",
        "Đoạn tiếng Việt 2..."
      ]
    }
  ]
}
\`\`\`

### 3.3 Hoàn tất & gửi duyệt
\`\`\`http
POST ${origin}/api/agent/complete?token=${tokenDisplay}
\`\`\`
`;

    return new Response(md, {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  const token = extractToken(req, url);
  const sub = await getSubmissionByToken(env.DB, token);
  if (!sub) {
    return jsonResp({ error: 'submission_token không hợp lệ hoặc bị thiếu' }, 401);
  }

  if (path === '/api/agent/status' && req.method === 'GET') {
    const [{ results: items }, totalRow] = await Promise.all([
      env.DB.prepare(
        `SELECT passage_id, qc_passed, qc_report_json, approved, updated_at
         FROM agent_submission_items WHERE submission_id = ? ORDER BY passage_id ASC`
      )
        .bind(sub.id)
        .all<{ passage_id: string; qc_passed: number; qc_report_json: string; approved: number; updated_at: string }>(),
      env.DB.prepare(`SELECT COUNT(*) AS cnt FROM passages`).first<{ cnt: number }>(),
    ]);

    return jsonResp({
      submission_id: sub.id,
      submitter_nickname: sub.submitter_nickname,
      model_name: sub.model_name,
      reasoning_effort: sub.reasoning_effort,
      status: sub.status,
      submitted_count: sub.submitted_count,
      valid_count: sub.valid_count,
      total_passages: totalRow?.cnt ?? 100,
      admin_note: sub.admin_note,
      items: items.map((it) => ({
        passage_id: it.passage_id,
        qc_passed: it.qc_passed === 1,
        approved: it.approved === 1,
        qc_report: JSON.parse(it.qc_report_json),
        updated_at: it.updated_at,
      })),
    });
  }

  if (path === '/api/agent/next' && req.method === 'GET') {
    const limit = Math.max(1, Math.min(5, parseInt(url.searchParams.get('limit') || '2', 10) || 2));
    const [{ results: allPassages }, { results: doneRows }] = await Promise.all([
      env.DB.prepare(`SELECT * FROM passages ORDER BY sort_order ASC`).all<PassageRow>(),
      env.DB.prepare(
        `SELECT passage_id FROM agent_submission_items WHERE submission_id = ? AND qc_passed = 1`
      )
        .bind(sub.id)
        .all<{ passage_id: string }>(),
    ]);

    const doneSet = new Set(doneRows.map((r) => r.passage_id));
    const remaining = allPassages.filter((p) => !doneSet.has(p.id));
    const batch = remaining.slice(0, limit).map((p) => ({
      passage_id: p.id,
      genre: p.genre.replace(/\(R18\)/g, ''),
      line_count: p.line_count,
      char_count_zh: p.char_count_zh,
      ...(p.context_note ? { context_note: p.context_note } : {}),
      zh_paragraphs: JSON.parse(p.zh_paragraphs_json) as string[],
    }));

    return jsonResp({
      submission: {
        id: sub.id,
        model_name: sub.model_name,
        reasoning_effort: sub.reasoning_effort,
        status: sub.status,
        submitted_count: sub.submitted_count,
        valid_count: sub.valid_count,
        total_available: allPassages.length,
      },
      remaining_count: remaining.length,
      passages: batch,
    });
  }

  if (path.startsWith('/api/agent/passage/') && req.method === 'GET') {
    const pid = path.replace('/api/agent/passage/', '').trim();
    const p = await env.DB.prepare(`SELECT * FROM passages WHERE id = ?`).bind(pid).first<PassageRow>();
    if (!p) return jsonResp({ error: `Không tìm thấy đoạn trích ${pid}` }, 404);
    return jsonResp({
      passage_id: p.id,
      genre: p.genre.replace(/\(R18\)/g, ''),
      line_count: p.line_count,
      char_count_zh: p.char_count_zh,
      ...(p.context_note ? { context_note: p.context_note } : {}),
      zh_paragraphs: JSON.parse(p.zh_paragraphs_json) as string[],
    });
  }

  if (path === '/api/agent/submit' && req.method === 'POST') {
    if (sub.status === 'rejected') {
      return jsonResp({ error: 'Phiên gửi này đã bị từ chối, vui lòng đăng ký token mới' }, 403);
    }

    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return jsonResp({ error: 'Nội dung JSON không hợp lệ' }, 400);
    }

    const rawItems = Array.isArray(body.items)
      ? (body.items as Array<Record<string, unknown>>)
      : body.passage_id
        ? [body]
        : [];

    if (rawItems.length === 0 || rawItems.length > 20) {
      return jsonResp({ error: 'Mỗi lần vui lòng gửi từ 1 đến 20 bài (mảng items)' }, 400);
    }

    const results: Array<Record<string, unknown>> = [];
    const now = new Date().toISOString();

    for (const item of rawItems) {
      const pid = String(item.passage_id ?? '').trim();
      const psg = await env.DB.prepare(`SELECT * FROM passages WHERE id = ?`).bind(pid).first<PassageRow>();
      if (!psg) {
        results.push({ passage_id: pid, ok: false, error: `Mã đề ${pid} không tồn tại` });
        continue;
      }

      const zhParagraphs = JSON.parse(psg.zh_paragraphs_json) as string[];
      const glossary = JSON.parse(psg.glossary_json) as GlossaryEntry[];
      const { normalized, report } = runTranslationQC(zhParagraphs, item.vi_paragraphs, glossary);

      const itemId = `${sub.id}::${pid}`;
      await env.DB.prepare(
        `INSERT INTO agent_submission_items
         (id, submission_id, passage_id, vi_paragraphs_json, qc_passed, qc_report_json, approved, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(submission_id, passage_id) DO UPDATE SET
           vi_paragraphs_json = excluded.vi_paragraphs_json,
           qc_passed = excluded.qc_passed,
           qc_report_json = excluded.qc_report_json,
           approved = 0,
           updated_at = excluded.updated_at`
      )
        .bind(itemId, sub.id, pid, JSON.stringify(normalized), report.passed ? 1 : 0, JSON.stringify(report), now, now)
        .run();

      results.push({
        passage_id: pid,
        ok: true,
        qc_passed: report.passed,
        qc_report: report,
      });
    }

    const counts = await env.DB.prepare(
      `SELECT COUNT(*) AS total_cnt, SUM(CASE WHEN qc_passed = 1 THEN 1 ELSE 0 END) AS valid_cnt
       FROM agent_submission_items WHERE submission_id = ?`
    )
      .bind(sub.id)
      .first<{ total_cnt: number; valid_cnt: number }>();

    const totalCnt = counts?.total_cnt ?? 0;
    const validCnt = counts?.valid_cnt ?? 0;
    const nextStatus = validCnt > 0 ? 'pending_review' : 'in_progress';

    await env.DB.prepare(
      `UPDATE agent_submissions
       SET submitted_count = ?, valid_count = ?, status = ?, updated_at = ?
       WHERE id = ?`
    )
      .bind(totalCnt, validCnt, nextStatus, now, sub.id)
      .run();

    return jsonResp({
      submission_id: sub.id,
      submitted_count: totalCnt,
      valid_count: validCnt,
      status: nextStatus,
      results,
    });
  }

  if (path === '/api/agent/complete' && req.method === 'POST') {
    const now = new Date().toISOString();
    const nextStatus = sub.valid_count > 0 ? 'pending_review' : sub.status;
    await env.DB.prepare(`UPDATE agent_submissions SET status = ?, updated_at = ? WHERE id = ?`)
      .bind(nextStatus, now, sub.id)
      .run();

    return jsonResp({
      ok: true,
      submission_id: sub.id,
      model_name: sub.model_name,
      reasoning_effort: sub.reasoning_effort,
      submitted_count: sub.submitted_count,
      valid_count: sub.valid_count,
      status: nextStatus,
      message:
        sub.valid_count > 0
          ? `Đã chuyển sang hàng đợi duyệt (${sub.valid_count}/${sub.submitted_count} bài đạt kiểm tra tự động).`
          : 'Chưa có bài dịch nào đạt kiểm tra tự động.',
    });
  }

  return jsonResp({ error: 'Đường dẫn API Agent không tồn tại' }, 404);
}
