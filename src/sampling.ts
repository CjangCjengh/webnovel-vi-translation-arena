import type { ParticipantRow, PassageRow } from './types';
import type { HeadToHeadCell } from './rating';

export interface SampledMatch {
  passage: PassageRow;
  leftParticipant: ParticipantRow;
  rightParticipant: ParticipantRow;
  leftParagraphs: string[];
  rightParagraphs: string[];
  filterMode: 'default' | 'custom';
}

function weightedChoice<T>(items: T[], weights: number[]): T {
  let total = 0;
  for (const w of weights) total += Math.max(0, w);
  if (total <= 0) {
    return items[Math.floor(Math.random() * items.length)];
  }
  let r = Math.random() * total;
  for (let i = 0; i < items.length; i++) {
    r -= Math.max(0, weights[i]);
    if (r <= 0) return items[i];
  }
  return items[items.length - 1];
}

interface PairCandidate {
  a: ParticipantRow;
  b: ParticipantRow;
  shared: PassageRow[];
  weight: number;
}

const RECENT_DRAWS = 4;

function pairKey(a: string, b: string): string {
  return JSON.stringify(a < b ? [a, b] : [b, a]);
}

function choosePair(
  candidates: PairCandidate[],
  headToHead: HeadToHeadCell[],
  recent: { left_participant_id: string; right_participant_id: string }[]
): PairCandidate {
  if (candidates.length === 1) return candidates[0];
  const totals = new Map(headToHead.map((cell) => [pairKey(cell.a, cell.b), cell.total]));
  const keys = candidates.map(({ a, b }) => pairKey(a.id, b.id));
  const counts = keys.map((key) => totals.get(key) ?? 0);
  const mean = counts.reduce((sum, n) => sum + n, 0) / counts.length;

  const appearances = new Map<string, number>();
  const recentKeys = recent.map(({ left_participant_id: a, right_participant_id: b }) => {
    for (const id of [a, b]) appearances.set(id, (appearances.get(id) ?? 0) + 1);
    return pairKey(a, b);
  });

  const exposure = (p: ParticipantRow) => appearances.get(p.id) ?? 0;
  const weights = candidates.map(({ a, b, weight }, i) => {
    const rarity = Math.max(0.5, Math.min(2, Math.sqrt((mean + 2) / (counts[i] + 2))));
    const last = recentKeys.indexOf(keys[i]);
    const cooldown = last < 0 ? 1 : (last + 1) / (RECENT_DRAWS + 1);
    const variety = 1 / Math.sqrt((1 + exposure(a)) * (1 + exposure(b)));
    return weight * rarity * cooldown * variety;
  });
  return weightedChoice(candidates, weights);
}

function pickBestPassageForPair(
  sharedPassages: PassageRow[],
  idA: string,
  idB: string,
  seenPassagesAllTime: Set<string>,
  seenPassagesSession: Set<string>,
  seenExactPairs: Set<string>
): PassageRow {
  const [p1, p2] = idA < idB ? [idA, idB] : [idB, idA];
  const unseenAll = sharedPassages.filter((psg) => !seenPassagesAllTime.has(psg.id));
  if (unseenAll.length > 0) {
    return unseenAll[Math.floor(Math.random() * unseenAll.length)];
  }
  const unseenSess = sharedPassages.filter((psg) => !seenPassagesSession.has(psg.id));
  if (unseenSess.length > 0) {
    const unseenPair = unseenSess.filter((psg) => !seenExactPairs.has(`${psg.id}::${p1}::${p2}`));
    const pool = unseenPair.length > 0 ? unseenPair : unseenSess;
    return pool[Math.floor(Math.random() * pool.length)];
  }
  const unseenPairAny = sharedPassages.filter((psg) => !seenExactPairs.has(`${psg.id}::${p1}::${p2}`));
  const pool = unseenPairAny.length > 0 ? unseenPairAny : sharedPassages;
  return pool[Math.floor(Math.random() * pool.length)];
}

export async function sampleBlindMatch(
  db: D1Database,
  annotatorId: string,
  sessionId: string,
  selectedIds: string[] | null,
  selectedSeries: string[] | null = null
): Promise<{ match?: SampledMatch; error?: string }> {
  const [
    { results: allParticipants },
    { results: allPassages },
    { results: transPairs },
    { results: seenRows },
    meta,
    { results: recent },
  ] = await Promise.all([
    db.prepare(`SELECT * FROM participants WHERE active = 1`).all<ParticipantRow>(),
    db.prepare(`SELECT * FROM passages ORDER BY sort_order ASC`).all<PassageRow>(),
    db.prepare(`SELECT passage_id, participant_id FROM translations`).all<{ passage_id: string; participant_id: string }>(),
    db
      .prepare(
        `SELECT passage_id, left_participant_id, right_participant_id, session_id
         FROM match_assignments
         WHERE annotator_id = ? AND status IN ('voted', 'skipped')`
      )
      .bind(annotatorId)
      .all<{
        passage_id: string;
        left_participant_id: string;
        right_participant_id: string;
        session_id: string;
      }>(),
    db.prepare(`SELECT value_json FROM system_kv WHERE key = 'leaderboard_meta'`).first<{ value_json: string }>(),
    db
      .prepare(
        `SELECT left_participant_id, right_participant_id FROM match_assignments
         WHERE session_id = ? AND annotator_id = ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?`
      )
      .bind(sessionId, annotatorId, RECENT_DRAWS)
      .all<{ left_participant_id: string; right_participant_id: string }>(),
  ]);

  const activeById = new Map<string, ParticipantRow>();
  for (const p of allParticipants) activeById.set(p.id, p);

  const passageAvail = new Map<string, Set<string>>();
  for (const tp of transPairs) {
    if (!activeById.has(tp.participant_id)) continue;
    let s = passageAvail.get(tp.passage_id);
    if (!s) {
      s = new Set();
      passageAvail.set(tp.passage_id, s);
    }
    s.add(tp.participant_id);
  }

  const seenPassagesSession = new Set<string>();
  const seenPassagesAllTime = new Set<string>();
  const seenExactPairs = new Set<string>();

  for (const r of seenRows) {
    seenPassagesAllTime.add(r.passage_id);
    if (r.session_id === sessionId) seenPassagesSession.add(r.passage_id);
    const [a, b] =
      r.left_participant_id < r.right_participant_id
        ? [r.left_participant_id, r.right_participant_id]
        : [r.right_participant_id, r.left_participant_id];
    seenExactPairs.add(`${r.passage_id}::${a}::${b}`);
  }

  const isCustomParticipants = Array.isArray(selectedIds) && selectedIds.length > 0;
  const cleanSeries = Array.isArray(selectedSeries)
    ? Array.from(new Set(selectedSeries.map((s) => String(s).trim()).filter(Boolean)))
    : [];
  const isCustomBooks = cleanSeries.length > 0;
  const selectedSeriesSet = new Set(cleanSeries);

  const eligiblePassages = isCustomBooks
    ? allPassages.filter((psg) => selectedSeriesSet.has(psg.series_zh))
    : allPassages;

  if (isCustomBooks && eligiblePassages.length === 0) {
    return { error: 'Các truyện đã chọn hiện chưa có đoạn trích nào trong bộ đề.' };
  }

  const isCustom = isCustomParticipants || isCustomBooks;
  const poolList = isCustomParticipants
    ? Array.from(new Set(selectedIds!.filter((id) => activeById.has(id)))).map((id) => activeById.get(id)!)
    : allParticipants.filter((p) => (p.in_default_pool ?? 1) !== 0);

  if (poolList.length < 2) {
    return {
      error: isCustomParticipants
        ? 'Vui lòng chọn ít nhất 2 mô hình hoặc dịch giả để bắt đầu chấm mù.'
        : 'Chưa có đủ mô hình trong bể mặc định để ghép cặp.',
    };
  }

  const candidates: PairCandidate[] = [];
  for (let i = 0; i < poolList.length; i++) {
    for (let j = i + 1; j < poolList.length; j++) {
      const c1 = poolList[i];
      const c2 = poolList[j];
      const shared: PassageRow[] = [];
      for (const psg of eligiblePassages) {
        const av = passageAvail.get(psg.id);
        if (av && av.has(c1.id) && av.has(c2.id)) {
          shared.push(psg);
        }
      }
      if (shared.length > 0) {
        const hasFresh = shared.some((psg) => !seenPassagesSession.has(psg.id));
        const poolFactor = 1.0 + 0.15 * Math.log2(Math.max(1, shared.length / 40));
        candidates.push({ a: c1, b: c2, shared, weight: (hasFresh ? 1.0 : 0.2) * poolFactor });
      }
    }
  }

  if (candidates.length === 0) {
    return { error: 'Tổ hợp truyện và mô hình đã chọn hiện không có đoạn trích chung nào.' };
  }

  const history = meta ? JSON.parse(meta.value_json).headToHead : undefined;
  const { a, b, shared } = choosePair(candidates, Array.isArray(history) ? history : [], recent);
  const chosenPassage = pickBestPassageForPair(
    shared,
    a.id,
    b.id,
    seenPassagesAllTime,
    seenPassagesSession,
    seenExactPairs
  );

  const [leftP, rightP] = Math.random() < 0.5 ? [a, b] : [b, a];

  const { results: trRows } = await db
    .prepare(
      `SELECT participant_id, vi_paragraphs_json FROM translations
       WHERE passage_id = ? AND participant_id IN (?, ?)`
    )
    .bind(chosenPassage.id, leftP.id, rightP.id)
    .all<{ participant_id: string; vi_paragraphs_json: string }>();

  const trMap = new Map<string, string[]>();
  for (const r of trRows) {
    trMap.set(r.participant_id, JSON.parse(r.vi_paragraphs_json));
  }

  const leftParagraphs = trMap.get(leftP.id);
  const rightParagraphs = trMap.get(rightP.id);
  if (!leftParagraphs || !rightParagraphs) {
    return { error: 'Không thể tải bản dịch ứng viên, vui lòng thử lại.' };
  }

  return {
    match: {
      passage: chosenPassage,
      leftParticipant: leftP,
      rightParticipant: rightP,
      leftParagraphs,
      rightParagraphs,
      filterMode: isCustom ? 'custom' : 'default',
    },
  };
}
