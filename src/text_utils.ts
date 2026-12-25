import { GlossaryEntry, QCReport } from './types';

const CJK_CHARS_RE = /[\u4e00-\u9fff]/g;
const VI_LATIN_RE = /[A-Za-zÀ-ỹ]/;

export function normalizeViParagraph(text: string): string {
  let s = String(text ?? '').normalize('NFC').replace(/\r\n?/g, '\n').trim();
  s = s.replace(/\s*\n+\s*/g, ' ');
  s = s.replace(/[ \t]{2,}/g, ' ');
  return s.trim();
}

export function normalizeParagraphs(paragraphs: string[]): string[] {
  return paragraphs.map((p) => normalizeViParagraph(String(p ?? '')));
}

export function runTranslationQC(
  zhParagraphs: string[],
  viParagraphsRaw: unknown,
  glossary: GlossaryEntry[]
): { normalized: string[]; report: QCReport } {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!Array.isArray(viParagraphsRaw)) {
    return {
      normalized: [],
      report: {
        passed: false,
        errors: ['Bản dịch gửi lên phải là mảng chuỗi ký tự (khớp 1-1 với từng đoạn nguyên tác tiếng Trung).'],
        warnings: [],
        lineCountExpected: zhParagraphs.length,
        lineCountActual: 0,
        cjkResidueCount: 0,
        glossaryChecked: 0,
        glossaryMatched: 0,
        glossaryMissed: [],
      },
    };
  }

  const normalized = normalizeParagraphs(viParagraphsRaw.map((x) => String(x ?? '')));

  if (normalized.length !== zhParagraphs.length) {
    errors.push(`Lệch số đoạn: nguyên tác có ${zhParagraphs.length} đoạn nhưng bản dịch gửi ${normalized.length} đoạn.`);
  }

  let emptyLines = 0;
  let badRatioLines = 0;
  const maxCheck = Math.min(zhParagraphs.length, normalized.length);
  for (let i = 0; i < maxCheck; i++) {
    const zh = zhParagraphs[i].normalize('NFC');
    const vi = normalized[i];
    if (!vi) {
      emptyLines++;
      continue;
    }
    const zhCjk = (zh.match(CJK_CHARS_RE) || []).length;
    if (zhCjk >= 6 && !VI_LATIN_RE.test(vi)) {
      errors.push(`Đoạn ${i + 1} không chứa chữ cái tiếng Việt hợp lệ.`);
    }
    if (zh.length >= 16) {
      const ratio = vi.length / zh.length;
      if (ratio < 0.55 || ratio > 9.5) {
        badRatioLines++;
      }
    }
  }

  if (emptyLines > 0) {
    errors.push(`Có ${emptyLines} đoạn dịch bị bỏ trống.`);
  }
  if (badRatioLines > 0) {
    warnings.push(`Có ${badRatioLines} đoạn có tỷ lệ độ dài bất thường so với nguyên tác.`);
  }

  const fullVi = normalized.join('\n');
  const fullZh = zhParagraphs.join('\n').normalize('NFC');

  const cjkMatches = fullVi.match(CJK_CHARS_RE) || [];
  if (cjkMatches.length > 0) {
    errors.push(
      `Phát hiện ${cjkMatches.length} chữ Hán chưa dịch trong bản dịch (ví dụ: ${Array.from(new Set(cjkMatches)).slice(0, 8).join('')}).`
    );
  }

  let glossaryChecked = 0;
  let glossaryMatched = 0;
  const glossaryMissed: string[] = [];
  const fullViLower = fullVi.toLowerCase();

  for (const g of glossary) {
    const zt = (g.zh || '').normalize('NFC').trim();
    const vt = (g.vi || '').normalize('NFC').trim();
    if (!zt || !vt) continue;
    if (fullZh.includes(zt)) {
      glossaryChecked++;
      if (fullViLower.includes(vt.toLowerCase())) {
        glossaryMatched++;
      } else {
        glossaryMissed.push(`${zt} → ${vt}`);
      }
    }
  }

  if (glossaryMissed.length > 0) {
    warnings.push(`Một số thuật ngữ/tên riêng chưa khớp bảng từ vựng: ${glossaryMissed.slice(0, 5).join('; ')}`);
  }

  return {
    normalized,
    report: {
      passed: errors.length === 0,
      errors,
      warnings,
      lineCountExpected: zhParagraphs.length,
      lineCountActual: normalized.length,
      cjkResidueCount: cjkMatches.length,
      glossaryChecked,
      glossaryMatched,
      glossaryMissed,
    },
  };
}
