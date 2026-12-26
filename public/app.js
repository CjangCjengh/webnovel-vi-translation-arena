(() => {
  const STORAGE_KEYS = {
    annotator: 'vna_annotator_v1',
    theme: 'vna_theme_v1',
    font: 'vna_font_v1',
    size: 'vna_size_v1',
    layout: 'vna_layout_v3',
    selectedIds: 'vna_selected_ids_v1',
    selectedBooks: 'vna_selected_books_v1',
    voterToken: 'vna_voter_token_v1',
    lastSubToken: 'vna_last_sub_token_v1',
    lastContribToken: 'vna_last_contrib_token_v1',
    sessionId: 'vna_session_id_v1',
    sessionCount: 'vna_session_count_v1',
    adminToken: 'vna_admin_token_v1',
  };

  const GENRE_VI_MAP = {
    '仙侠日常': 'Tiên hiệp đời thường',
    '仙侠轻喜剧': 'Tiên hiệp hài nhẹ',
    '奇幻冒险': 'Kỳ ảo phiêu lưu',
    '都市奇幻': 'Đô thị kỳ ảo',
    '都市日常': 'Đô thị đời thường',
    '奇幻恋爱': 'Kỳ ảo tình cảm',
    '仙侠奇幻': 'Tiên hiệp kỳ ảo',
    '穿书武侠': 'Xuyên sách võ hiệp',
    '奇幻日常': 'Kỳ ảo học viện',
    '武侠江湖': 'Võ hiệp giang hồ',
    '悬疑成人': 'Tâm lý giật gân',
    '都市悬疑': 'Đô thị tâm lý',
    '都市剧情': 'Đô thị tâm lý',
  };

  const state = {
    tab: 'arena',
    annotator: null,
    participants: [],
    arenaBooks: [], // [{ series_zh, title_vi, author, genre, search_aliases, passage_count }]
    selectedIds: [],
    draftSelectedIds: new Set(),
    participantQuery: '',
    selectedBooks: [], // array of series_zh
    draftSelectedBooks: new Set(),
    arenaBookQuery: '',
    voterToken: '',
    corpusBooks: [],
    corpusLoaded: false,
    sessionId: sessionStorage.getItem(STORAGE_KEYS.sessionId) || randomSessionId(),
    sessionCount: parseInt(sessionStorage.getItem(STORAGE_KEYS.sessionCount) || '0', 10) || 0,
    currentMatch: null,
    matchLoadedAt: 0,
    linePicks: new Map(), // lineIdx -> 'left' | 'right' | 'tie'
    currentMatchCounted: false,
    lastSyncedSignature: '',
    voteSyncChain: Promise.resolve(),
    switchingBusy: false,
    lastRecap: null,
    layout: localStorage.getItem(STORAGE_KEYS.layout) || 'stacked',
    diffEnabled: false,
    peekZhRows: new Set(),
    lbFilter: 'all',
    lbData: null,
    submitMode: 'agent',
    hcExtracted: {
      zh: null,
      vi: null,
    },
    hcParsing: { zh: false, vi: false },
    adminToken: sessionStorage.getItem(STORAGE_KEYS.adminToken) || '',
  };

  function randomSessionId() {
    const id = 'sess_' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
    sessionStorage.setItem(STORAGE_KEYS.sessionId, id);
    return id;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function foldViSearch(str) {
    return String(str ?? '')
      .toLowerCase()
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/đ/g, 'd');
  }

  function translateGenre(rawGenre) {
    const clean = String(rawGenre || '').replace(/\(R18\)/g, '').trim();
    return GENRE_VI_MAP[clean] || clean;
  }

  function showToast(msg) {
    const box = document.getElementById('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 2800);
  }

  async function apiFetch(path, options = {}) {
    const headers = Object.assign({ 'Content-Type': 'application/json' }, options.headers || {});
    if (state.annotator?.recovery_code) {
      headers['X-Annotator-Code'] = state.annotator.recovery_code;
    }
    if (state.voterToken) {
      headers['X-Voter-Token'] = state.voterToken;
    }
    if (state.adminToken) {
      headers['X-Admin-Token'] = state.adminToken;
    }
    const resp = await fetch(path, { ...options, headers });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      throw new Error(data.error || `Yêu cầu thất bại (${resp.status})`);
    }
    return data;
  }

  // --- Word-Level Whitespace-Aware LCS Diff for Vietnamese ---
  function computeDiffHtmlPair(strA, strB) {
    const a = String(strA || '').split(/(\s+)/).filter((t) => t.length > 0);
    const b = String(strB || '').split(/(\s+)/).filter((t) => t.length > 0);
    if (a.length * b.length > 220000) {
      return [escapeHtml(strA), escapeHtml(strB)];
    }
    const n = a.length;
    const m = b.length;
    const dp = new Uint16Array((n + 1) * (m + 1));
    const w = m + 1;
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        if (a[i] === b[j]) {
          dp[i * w + j] = dp[(i + 1) * w + (j + 1)] + 1;
        } else {
          const d1 = dp[(i + 1) * w + j];
          const d2 = dp[i * w + (j + 1)];
          dp[i * w + j] = d1 >= d2 ? d1 : d2;
        }
      }
    }

    const markA = new Uint8Array(n);
    const markB = new Uint8Array(m);
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (a[i] === b[j]) {
        markA[i] = 1;
        markB[j] = 1;
        i++;
        j++;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
        i++;
      } else {
        j++;
      }
    }

    const buildSpan = (tokens, keepMask) => {
      let html = '';
      let inDiff = false;
      for (let k = 0; k < tokens.length; k++) {
        const tok = tokens[k];
        const isWs = /^\s+$/.test(tok);
        const isDiff = keepMask[k] === 0 && !isWs;
        if (isDiff && !inDiff) {
          html += '<span class="diff-tok">';
          inDiff = true;
        } else if (!isDiff && inDiff && !(isWs && k + 1 < tokens.length && keepMask[k + 1] === 0)) {
          html += '</span>';
          inDiff = false;
        }
        html += escapeHtml(tok);
      }
      if (inDiff) html += '</span>';
      return html;
    };

    return [buildSpan(a, markA), buildSpan(b, markB)];
  }

  // --- Theme & Reading Preferences ---
  function initPreferences() {
    const savedTheme = localStorage.getItem(STORAGE_KEYS.theme) || 'paper';
    setTheme(savedTheme);

    const savedFont = localStorage.getItem(STORAGE_KEYS.font) || 'serif';
    setFont(savedFont);

    const savedSize = localStorage.getItem(STORAGE_KEYS.size) || 'md';
    setSize(savedSize);

    setLayout(state.layout);

    try {
      const savedSel = JSON.parse(localStorage.getItem(STORAGE_KEYS.selectedIds) || '[]');
      if (Array.isArray(savedSel)) state.selectedIds = savedSel;
    } catch {
      state.selectedIds = [];
    }
    state.draftSelectedIds = new Set(state.selectedIds);

    try {
      const savedBooks = JSON.parse(localStorage.getItem(STORAGE_KEYS.selectedBooks) || '[]');
      if (Array.isArray(savedBooks)) state.selectedBooks = savedBooks;
    } catch {
      state.selectedBooks = [];
    }
    state.draftSelectedBooks = new Set(state.selectedBooks);

    let vt = localStorage.getItem(STORAGE_KEYS.voterToken) || '';
    if (!vt || vt.length < 16) {
      vt = 'vna_vt_' + Math.random().toString(36).slice(2, 12) + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
      localStorage.setItem(STORAGE_KEYS.voterToken, vt);
    }
    state.voterToken = vt;

    const lastSub = localStorage.getItem(STORAGE_KEYS.lastSubToken);
    if (lastSub) {
      document.getElementById('agLookupToken').value = lastSub;
    }
    const lastContrib = localStorage.getItem(STORAGE_KEYS.lastContribToken);
    if (lastContrib) {
      const hcTok = document.getElementById('hcLookupToken');
      if (hcTok) hcTok.value = lastContrib;
    }
  }

  function setTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme);
    localStorage.setItem(STORAGE_KEYS.theme, theme);
    document.getElementById('btnThemeToggle').textContent = theme === 'dark' ? 'Giấy ấm' : 'Tối';
  }

  function setFont(font) {
    document.body.classList.remove('font-serif', 'font-sans');
    document.body.classList.add(font === 'sans' ? 'font-sans' : 'font-serif');
    localStorage.setItem(STORAGE_KEYS.font, font);
    document.getElementById('btnFontToggle').textContent = font === 'sans' ? 'Phông: Không chân' : 'Phông: Có chân';
  }

  function setSize(sz) {
    document.body.classList.remove('size-sm', 'size-md', 'size-lg');
    document.body.classList.add(`size-${sz}`);
    localStorage.setItem(STORAGE_KEYS.size, sz);
    document.querySelectorAll('[data-size]').forEach((b) => {
      b.classList.toggle('active', b.dataset.size === sz);
    });
  }

  function setLayout(layout) {
    state.layout = layout;
    localStorage.setItem(STORAGE_KEYS.layout, layout);
    const surf = document.getElementById('comparisonSurface');
    surf.classList.remove('layout-three-col', 'layout-two-col', 'layout-stacked');
    surf.classList.add(`layout-${layout}`);
    document.querySelectorAll('[data-layout]').forEach((b) => {
      b.classList.toggle('active', b.dataset.layout === layout);
    });
    renderMatchParagraphs();
  }

  // --- Annotator Identity Management ---
  async function initAnnotator() {
    try {
      const raw = localStorage.getItem(STORAGE_KEYS.annotator);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed?.recovery_code) {
          state.annotator = parsed;
          const verified = await apiFetch('/api/annotator/me').catch(() => null);
          if (verified) {
            state.annotator.nickname = verified.nickname;
            state.annotator.votes_count = verified.votes_count;
            localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(state.annotator));
          } else {
            state.annotator = null;
            localStorage.removeItem(STORAGE_KEYS.annotator);
          }
        }
      }
      if (!state.annotator) {
        const guestNick = `Độc giả #${1000 + Math.floor(Math.random() * 9000)}`;
        const created = await apiFetch('/api/annotator/register', {
          method: 'POST',
          body: JSON.stringify({ nickname: guestNick }),
        }).catch(() => null);
        if (created) {
          state.annotator = created;
          localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(created));
        }
      }
    } catch {
      state.annotator = null;
    }
    renderAnnotatorUI();
  }

  function renderAnnotatorUI() {
    const pill = document.getElementById('btnAnnotatorBadge');
    const lbl = document.getElementById('annotatorLabel');
    const curBox = document.getElementById('currentIdentityBox');

    if (state.annotator) {
      pill.classList.add('logged-in');
      lbl.textContent = `Người chấm: ${state.annotator.nickname}`;
      curBox.classList.remove('hidden');
      document.getElementById('curIdNickname').textContent = state.annotator.nickname;
      document.getElementById('curIdVotes').textContent = state.annotator.votes_count ?? 0;
      document.getElementById('curIdCode').textContent = state.annotator.recovery_code;
    } else {
      pill.classList.remove('logged-in');
      lbl.textContent = 'Đặt ID người chấm';
      curBox.classList.add('hidden');
    }

    document.getElementById('sessionCountNum').textContent = String(state.sessionCount);
    document.getElementById('btnFinishSession').disabled = state.sessionCount === 0;
  }

  function openModal(id) {
    document.getElementById(id).classList.remove('hidden');
  }

  function closeModal(id) {
    document.getElementById(id).classList.add('hidden');
  }

  function safeExternalUrl(rawUrl) {
    if (typeof rawUrl !== 'string') return '';
    const trimmed = rawUrl.trim();
    return /^https?:\/\//i.test(trimmed) ? escapeHtml(trimmed) : '';
  }

  function matchesBookQuery(book, rawQuery) {
    const q = foldViSearch(rawQuery).trim();
    if (!q) return true;
    const hay = foldViSearch(
      `${book.title_vi || ''} ${book.series_zh || ''} ${book.author || ''} ${translateGenre(book.genre)} ${book.search_aliases || ''} ${book.source_url || ''}`
    );
    const parts = q.split(/\s+/).filter(Boolean);
    return parts.every((tok) => hay.includes(tok));
  }

  function matchesParticipantQuery(p, rawQuery) {
    const q = foldViSearch(rawQuery).trim();
    if (!q) return true;
    const tierTxt =
      p.model_tier === 'fan'
        ? 'dich gia ca nhan fan'
        : p.model_tier === 'local'
          ? 'mo hinh cuc bo local'
          : p.model_tier === 'community' || p.source === 'community'
            ? 'cong dong community'
            : 'ai chu luc flagship';
    const hay = foldViSearch(
      `${p.display_name || ''} ${p.model_name || ''} ${p.reasoning_effort || ''} ${p.translator_name || ''} ${p.submitter_name || ''} ${tierTxt}`
    );
    const parts = q.split(/\s+/).filter(Boolean);
    return parts.every((tok) => hay.includes(tok));
  }

  async function loadParticipants() {
    const data = await apiFetch('/api/participants');
    state.participants = data.participants || [];
    state.arenaBooks = data.arena_books || [];

    const validSet = new Set(state.participants.map((p) => p.id));
    state.selectedIds = state.selectedIds.filter((id) => validSet.has(id));
    state.draftSelectedIds = new Set(state.selectedIds);

    if (state.arenaBooks.length > 0) {
      const validBookSet = new Set(state.arenaBooks.map((b) => b.series_zh));
      state.selectedBooks = state.selectedBooks.filter((s) => validBookSet.has(s));
    }
    state.draftSelectedBooks = new Set(state.selectedBooks);

    renderFilterCheckboxes();
    renderArenaBookFilter();
    renderFilterSummaryBanner();
  }

  function renderArenaBookFilter() {
    const listBox = document.getElementById('filterListBooks');
    const barBox = document.getElementById('selectedBooksBar');
    if (!listBox || !barBox) return;

    const bookMap = new Map(state.arenaBooks.map((b) => [b.series_zh, b]));
    const draftArr = Array.from(state.draftSelectedBooks)
      .map((s) => bookMap.get(s))
      .filter(Boolean);

    if (draftArr.length > 0) {
      const totalPsgs = draftArr.reduce((acc, b) => acc + (b.passage_count || 0), 0);
      barBox.classList.remove('hidden');
      barBox.innerHTML =
        `<span class="selected-books-summary">Đã chọn ${draftArr.length} truyện (${totalPsgs} bài):</span>` +
        draftArr
          .map(
            (b) =>
              `<button type="button" class="selected-book-pill" data-remove-book="${escapeHtml(b.series_zh)}" title="Bỏ chọn">
                <span>${escapeHtml(b.title_vi || b.series_zh)}</span><span>✕</span>
              </button>`
          )
          .join('');
      barBox.querySelectorAll('[data-remove-book]').forEach((btn) => {
        btn.addEventListener('click', () => {
          state.draftSelectedBooks.delete(btn.dataset.removeBook);
          renderArenaBookFilter();
        });
      });
    } else {
      barBox.classList.add('hidden');
      barBox.innerHTML = '';
    }

    const q = state.arenaBookQuery.trim();
    const filtered = state.arenaBooks.filter((b) => matchesBookQuery(b, q));

    if (filtered.length === 0) {
      listBox.innerHTML = `
        <div class="empty-hint" style="grid-column:1/-1;padding:18px">
          <div>Bộ đề hiện chưa có “<strong>${escapeHtml(q)}</strong>”</div>
          <div style="margin-top:8px">
            <button type="button" id="btnEmptyJumpSuggest" class="btn-outline btn-xs link-accent-btn">
              Tìm trong kho truyện &amp; đề cử ↗
            </button>
          </div>
        </div>
      `;
      document.getElementById('btnEmptyJumpSuggest')?.addEventListener('click', () => jumpToBookSuggestions(q));
      return;
    }

    listBox.innerHTML = filtered
      .map((b) => {
        const checked = state.draftSelectedBooks.has(b.series_zh);
        const showZh = b.series_zh && b.series_zh !== b.title_vi;
        const tip = [b.title_vi, showZh ? `Tên gốc: ${b.series_zh}` : '', b.author ? `Tác giả: ${b.author}` : '']
          .filter(Boolean)
          .join('\n');
        return `
          <label class="chk-item book-chk-item" title="${escapeHtml(tip)}">
            <span class="chk-item-left" style="align-items:flex-start;min-width:0">
              <input type="checkbox" class="arena-book-chk" value="${escapeHtml(b.series_zh)}" ${checked ? 'checked' : ''} style="margin-top:3px" />
              <span class="book-chk-titles">
                <span class="book-chk-zh">${escapeHtml(b.title_vi || b.series_zh)}</span>
                ${showZh ? `<span class="book-chk-ja">${escapeHtml(b.series_zh)}</span>` : ''}
              </span>
            </span>
            <span class="chk-count" style="flex-shrink:0">${b.passage_count} bài</span>
          </label>
        `;
      })
      .join('');

    listBox.querySelectorAll('.arena-book-chk').forEach((chk) => {
      chk.addEventListener('change', () => {
        if (chk.checked) state.draftSelectedBooks.add(chk.value);
        else state.draftSelectedBooks.delete(chk.value);
        renderArenaBookFilter();
      });
    });
  }

  function renderFilterCheckboxes() {
    const modelsBox = document.getElementById('filterListModels');
    const localSec = document.getElementById('localFilterSection');
    const localBox = document.getElementById('filterListLocalModels');
    const commBox = document.getElementById('filterListCommunity');
    const fanSec = document.getElementById('fanFilterSection');
    const fanBox = document.getElementById('filterListFan');
    const barBox = document.getElementById('selectedParticipantsBar');

    const pMap = new Map(state.participants.map((p) => [p.id, p]));
    const draftArr = Array.from(state.draftSelectedIds)
      .map((id) => pMap.get(id))
      .filter(Boolean);

    if (barBox) {
      if (draftArr.length > 0) {
        barBox.classList.remove('hidden');
        barBox.innerHTML =
          `<span class="selected-books-summary">Đã chọn ${draftArr.length}:</span>` +
          draftArr
            .map(
              (p) =>
                `<button type="button" class="selected-book-pill" data-remove-participant="${escapeHtml(p.id)}" title="Bỏ chọn">
                  <span>${escapeHtml(p.display_name)}</span><span>✕</span>
                </button>`
            )
            .join('');
        barBox.querySelectorAll('[data-remove-participant]').forEach((btn) => {
          btn.addEventListener('click', () => {
            state.draftSelectedIds.delete(btn.dataset.removeParticipant);
            renderFilterCheckboxes();
          });
        });
      } else {
        barBox.classList.add('hidden');
        barBox.innerHTML = '';
      }
    }

    const q = state.participantQuery.trim();
    const makeItem = (p) => `
      <label class="chk-item">
        <span class="chk-item-left">
          <input type="checkbox" class="participant-chk" value="${escapeHtml(p.id)}" ${state.draftSelectedIds.has(p.id) ? 'checked' : ''} />
          <span>${escapeHtml(p.display_name)}</span>
        </span>
        <span class="chk-count">${p.passage_count} bài</span>
      </label>
    `;
    const emptyNote = '<div style="font-size:12px;color:var(--ink-muted);padding:4px 2px">Không có kết quả khớp</div>';

    modelsBox.innerHTML =
      state.participants
        .filter((p) => p.kind === 'model' && p.source !== 'community' && matchesParticipantQuery(p, q))
        .map(makeItem)
        .join('') || emptyNote;

    if (localSec && localBox) {
      localSec.classList.add('hidden');
      localBox.innerHTML = '';
    }

    const allComm = state.participants.filter((p) => p.kind === 'model' && p.source === 'community');
    if (commBox) {
      commBox.innerHTML =
        allComm.length === 0
          ? '<div style="font-size:12px;color:var(--ink-muted);padding:4px 2px">Chưa có mô hình cộng đồng gửi</div>'
          : allComm.filter((p) => matchesParticipantQuery(p, q)).map(makeItem).join('') || emptyNote;
    }

    const allFan = state.participants.filter((p) => p.model_tier === 'fan' || p.kind === 'human_translator');
    if (fanSec && fanBox) {
      if (allFan.length === 0) {
        fanSec.classList.add('hidden');
        fanBox.innerHTML = '';
      } else {
        fanSec.classList.remove('hidden');
        fanBox.innerHTML = allFan.filter((p) => matchesParticipantQuery(p, q)).map(makeItem).join('') || emptyNote;
      }
    }

    document.querySelectorAll('#filterDrawer .participant-chk').forEach((chk) => {
      chk.addEventListener('change', () => {
        if (chk.checked) state.draftSelectedIds.add(chk.value);
        else state.draftSelectedIds.delete(chk.value);
        renderFilterCheckboxes();
      });
    });
  }

  function renderFilterSummaryBanner() {
    const badge = document.getElementById('filterModeBadge');
    const desc = document.getElementById('filterModeDesc');
    const btnModel = document.getElementById('btnToggleFilter');
    const btnBook = document.getElementById('btnToggleBookFilter');

    const hasModels = state.selectedIds.length > 0;
    const hasBooks = state.selectedBooks.length > 0;

    if (btnBook) {
      btnBook.textContent = hasBooks ? `Chọn truyện (${state.selectedBooks.length})` : 'Chọn truyện';
      btnBook.classList.toggle('filter-active', hasBooks);
    }
    if (btnModel) {
      btnModel.textContent = hasModels ? `Chọn mô hình / dịch giả (${state.selectedIds.length})` : 'Chọn mô hình / dịch giả';
      btnModel.classList.toggle('filter-active', hasModels);
    }

    const bookMap = new Map(state.arenaBooks.map((b) => [b.series_zh, b]));
    const pickedBookObjs = state.selectedBooks.map((s) => bookMap.get(s)).filter(Boolean);
    const totalBookPsgs = pickedBookObjs.reduce((acc, b) => acc + (b.passage_count || 0), 0);
    const sampleBookNames = pickedBookObjs
      .slice(0, 2)
      .map((b) => `«${b.title_vi || b.series_zh}»`)
      .join(', ');
    const bookSummaryTxt =
      pickedBookObjs.length <= 2
        ? `Giới hạn ${sampleBookNames} (${totalBookPsgs} bài)`
        : `Giới hạn ${sampleBookNames} và ${pickedBookObjs.length - 2} truyện khác (${totalBookPsgs} bài)`;

    if (!hasModels && !hasBooks) {
      badge.textContent = 'Ngẫu nhiên';
      badge.classList.remove('custom');
      desc.textContent = 'Ghép cặp đối kháng trực tiếp giữa các mô hình AI';
    } else if (hasBooks && !hasModels) {
      badge.textContent = `Đã lọc truyện (${state.selectedBooks.length})`;
      badge.classList.add('custom');
      desc.textContent = bookSummaryTxt;
    } else if (!hasBooks && hasModels) {
      badge.textContent = `Đã lọc mô hình (${state.selectedIds.length})`;
      badge.classList.add('custom');
      const names = state.selectedIds
        .map((id) => state.participants.find((p) => p.id === id)?.display_name || id)
        .slice(0, 4);
      desc.textContent =
        `Giới hạn ${names.join(', ')}` + (state.selectedIds.length > 4 ? ` (+${state.selectedIds.length - 4})` : '');
    } else {
      badge.textContent = 'Chấm chọn lọc';
      badge.classList.add('custom');
      const names = state.selectedIds
        .map((id) => state.participants.find((p) => p.id === id)?.display_name || id)
        .slice(0, 3);
      desc.textContent =
        `${bookSummaryTxt} × ${names.join(', ')}` + (state.selectedIds.length > 3 ? ` (+${state.selectedIds.length - 3})` : '');
    }
  }

  // --- Arena Match Loading, Sentence-by-Sentence Picking & Auto-Tally ---
  function computeLineTally() {
    let countA = 0;
    let countB = 0;
    let countTie = 0;
    const lineComments = [];
    const sortedIdx = Array.from(state.linePicks.keys()).sort((a, b) => a - b);
    for (const idx of sortedIdx) {
      const pref = state.linePicks.get(idx);
      if (pref === 'left') countA++;
      else if (pref === 'right') countB++;
      else if (pref === 'tie') countTie++;
      if (pref) {
        lineComments.push({ line_index: idx, preference: pref, comment: '' });
      }
    }
    const totalPicked = countA + countB + countTie;
    let outcome = 'none';
    if (totalPicked > 0) {
      if (countA > countB) outcome = 'left';
      else if (countB > countA) outcome = 'right';
      else outcome = 'tie';
    }
    const reason =
      totalPicked > 0
        ? `Theo câu: A ${countA} – ${countB} B${countTie > 0 ? ` (${countTie} ngang)` : ''}`
        : null;
    const signature = `${outcome}|${ sortedIdx.map((i) => `${i}:${state.linePicks.get(i)}`).join(',') }`;
    return { countA, countB, countTie, totalPicked, outcome, reason, lineComments, signature };
  }

  function renderAutoTallyDock() {
    const statusEl = document.getElementById('autoTallyStatus');
    const btnEl = document.getElementById('btnFinishMatchNext');
    if (!statusEl || !btnEl) return;

    const { countA, countB, countTie, totalPicked, outcome } = computeLineTally();
    if (totalPicked === 0) {
      statusEl.innerHTML = `<span class="tally-muted">Nhấn trực tiếp vào câu A hoặc B thấy hay hơn</span>`;
      btnEl.textContent = 'Xong rồi, đổi bộ test khác →';
      return;
    }

    const verdictHtml =
      outcome === 'left'
        ? `<span class="tally-verdict verdict-left">A nhiều hơn</span>`
        : outcome === 'right'
          ? `<span class="tally-verdict verdict-right">B nhiều hơn</span>`
          : `<span class="tally-verdict verdict-tie">Ngang nhau</span>`;
    const tiePart = countTie > 0 ? ` <span class="tally-muted">· Ngang ${countTie}</span>` : '';
    statusEl.innerHTML = `<span class="tally-counts">Tổng: <strong class="cnt-a">A ${countA}</strong> – <strong class="cnt-b">${countB} B</strong>${tiePart}</span> ${verdictHtml}`;
    btnEl.textContent = 'Xong rồi, đổi bộ test khác →';
  }

  function updateSessionCountersForActiveMatch(hasActiveVote) {
    if (hasActiveVote && !state.currentMatchCounted) {
      state.currentMatchCounted = true;
      state.sessionCount += 1;
      sessionStorage.setItem(STORAGE_KEYS.sessionCount, String(state.sessionCount));
      if (state.annotator) {
        state.annotator.votes_count = (state.annotator.votes_count || 0) + 1;
        localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(state.annotator));
      }
      renderAnnotatorUI();
    } else if (!hasActiveVote && state.currentMatchCounted) {
      state.currentMatchCounted = false;
      state.sessionCount = Math.max(0, state.sessionCount - 1);
      sessionStorage.setItem(STORAGE_KEYS.sessionCount, String(state.sessionCount));
      if (state.annotator) {
        state.annotator.votes_count = Math.max(0, (state.annotator.votes_count || 1) - 1);
        localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(state.annotator));
      }
      renderAnnotatorUI();
    }
  }

  function enqueueVoteSync({ finalize = false, includeReveal = false } = {}) {
    const matchSnap = state.currentMatch;
    if (!matchSnap) return state.voteSyncChain;
    const tally = computeLineTally();
    const duration = Math.max(0, Date.now() - state.matchLoadedAt);

    if (!finalize && !includeReveal && tally.signature === state.lastSyncedSignature) {
      return state.voteSyncChain;
    }
    if (!finalize && tally.outcome === 'none' && state.lastSyncedSignature === '') {
      return state.voteSyncChain;
    }

    const assignmentId = matchSnap.assignment_id;
    const sigToSave = tally.outcome === 'none' ? '' : tally.signature;

    state.voteSyncChain = state.voteSyncChain
      .catch(() => null)
      .then(async () => {
        const res = await apiFetch('/api/match/vote', {
          method: 'POST',
          body: JSON.stringify({
            assignment_id: assignmentId,
            outcome: tally.outcome,
            reason: tally.reason,
            line_comments: tally.lineComments,
            read_duration_ms: duration,
            finalize,
            include_reveal: includeReveal,
          }),
        });
        if (state.currentMatch && state.currentMatch.assignment_id === assignmentId) {
          state.lastSyncedSignature = sigToSave;
        }
        return { res, tally, matchSnap };
      });

    return state.voteSyncChain;
  }

  async function flushCurrentVoteIfNeeded() {
    if (!state.currentMatch) return null;
    const tally = computeLineTally();
    if (tally.totalPicked > 0 || state.lastSyncedSignature !== '') {
      try {
        return await enqueueVoteSync({ finalize: true, includeReveal: false });
      } catch {
        return null;
      }
    }
    return state.voteSyncChain.catch(() => null);
  }

  function renderLastRecapBar() {
    const bar = document.getElementById('lastMatchRecapBar');
    if (!bar) return;
    const r = state.lastRecap;
    if (!r) {
      bar.classList.add('hidden');
      bar.innerHTML = '';
      return;
    }
    bar.classList.remove('hidden');
    if (r.revoked) {
      bar.innerHTML = `
        <div class="recap-main">
          <span class="recap-muted">Đã hủy phiếu bài trước (${escapeHtml(r.passageId)})</span>
        </div>
        <div class="recap-actions">
          <button type="button" class="btn-ghost btn-xs" id="btnDismissRecap">✕</button>
        </div>
      `;
    } else {
      const winTxt =
        r.outcome === 'left'
          ? 'Bản A thắng'
          : r.outcome === 'right'
            ? 'Bản B thắng'
            : 'Hòa';
      const tieTxt = r.countTie > 0 ? `, ${r.countTie} ngang` : '';
      bar.innerHTML = `
        <div class="recap-main">
          <span class="recap-badge">${escapeHtml(r.passageId)} · A ${r.countA} – ${r.countB} B${escapeHtml(tieTxt)} (${winTxt})</span>
          <span class="recap-reveal">A: <strong>${escapeHtml(r.leftName)}</strong> · B: <strong>${escapeHtml(r.rightName)}</strong></span>
        </div>
        <div class="recap-actions">
          <button type="button" class="btn-ghost btn-xs btn-recap-revoke" id="btnRevokeLastRecap">Hủy phiếu này</button>
          <button type="button" class="btn-ghost btn-xs" id="btnDismissRecap">✕</button>
        </div>
      `;
    }

    document.getElementById('btnDismissRecap')?.addEventListener('click', () => {
      state.lastRecap = null;
      renderLastRecapBar();
    });
    document.getElementById('btnRevokeLastRecap')?.addEventListener('click', async () => {
      if (!state.lastRecap || state.lastRecap.revoked) return;
      const targetId = state.lastRecap.assignmentId;
      try {
        const res = await apiFetch('/api/match/revoke', {
          method: 'POST',
          body: JSON.stringify({ assignment_id: targetId }),
        });
        if (!res.already_revoked) {
          state.sessionCount = Math.max(0, state.sessionCount - 1);
          sessionStorage.setItem(STORAGE_KEYS.sessionCount, String(state.sessionCount));
          if (state.annotator) {
            state.annotator.votes_count = Math.max(0, (state.annotator.votes_count || 1) - 1);
            localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(state.annotator));
          }
          renderAnnotatorUI();
        }
        state.lastRecap.revoked = true;
        renderLastRecapBar();
        showToast('Đã hủy phiếu bài trước');
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  async function finishCurrentAndLoadNext() {
    if (state.switchingBusy) return;
    state.switchingBusy = true;
    const btn = document.getElementById('btnFinishMatchNext');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'Đang chuyển bộ test…';
    }

    try {
      const matchSnap = state.currentMatch;
      const tally = computeLineTally();
      if (matchSnap && tally.totalPicked > 0) {
        const out = await enqueueVoteSync({ finalize: true, includeReveal: true });
        const rev = out?.res?.reveal;
        state.lastRecap = {
          assignmentId: matchSnap.assignment_id,
          passageId: matchSnap.passage.id,
          outcome: tally.outcome,
          countA: tally.countA,
          countB: tally.countB,
          countTie: tally.countTie,
          leftName: rev?.left?.display_name || 'Bản A',
          rightName: rev?.right?.display_name || 'Bản B',
          revoked: false,
        };
      } else if (matchSnap && state.lastSyncedSignature !== '') {
        await enqueueVoteSync({ finalize: true, includeReveal: false }).catch(() => null);
      }
      renderLastRecapBar();
      await loadNextMatch({ keepRecap: true });
    } catch (err) {
      showToast(err.message);
    } finally {
      state.switchingBusy = false;
      if (btn) btn.disabled = false;
      renderAutoTallyDock();
    }
  }

  async function loadNextMatch(opts = {}) {
    if (!state.annotator) {
      await initAnnotator();
      if (!state.annotator) {
        openModal('modalAnnotator');
        return;
      }
    }

    if (!opts.keepRecap) {
      await flushCurrentVoteIfNeeded();
    }

    const alertBox = document.getElementById('arenaAlert');
    alertBox.classList.add('hidden');
    document.getElementById('psgBookTitle').textContent = 'Đang bốc đoạn trích…';
    document.getElementById('paragraphRows').innerHTML =
      '<div style="padding:36px;text-align:center;color:var(--ink-muted)">Đang tải bộ test chấm mù…</div>';

    state.peekZhRows.clear();
    state.linePicks.clear();
    state.currentMatchCounted = false;
    state.lastSyncedSignature = '';
    renderAutoTallyDock();

    try {
      const data = await apiFetch('/api/match/next', {
        method: 'POST',
        body: JSON.stringify({
          session_id: state.sessionId,
          selected_participant_ids: state.selectedIds.length > 0 ? state.selectedIds : null,
          selected_series: state.selectedBooks.length > 0 ? state.selectedBooks : null,
        }),
      });

      state.currentMatch = data;
      state.matchLoadedAt = Date.now();
      renderCurrentMatchMeta();
      renderMatchParagraphs();
      renderAutoTallyDock();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err) {
      document.getElementById('paragraphRows').innerHTML = '';
      alertBox.textContent = err.message;
      alertBox.classList.remove('hidden');
    }
  }

  function renderCurrentMatchMeta() {
    const m = state.currentMatch;
    if (!m) return;
    const p = m.passage;
    document.getElementById('psgIdTag').textContent = p.id;
    const viTitle = p.series_vi || p.series_zh;
    document.getElementById('psgBookTitle').textContent =
      viTitle !== p.series_zh ? `«${viTitle}» (${p.series_zh})` : `«${p.series_zh}»`;
    const genreLabel = translateGenre(p.genre);
    document.getElementById('psgStats').textContent =
      `${genreLabel ? genreLabel + ' · ' : ''}${p.line_count} câu · ${p.char_count_zh} chữ Hán`;

    const ctxBox = document.getElementById('psgContextBox');
    const ctxTxt = document.getElementById('psgContextText');
    if (p.context_note && p.context_note.trim()) {
      ctxBox.classList.remove('hidden');
      ctxTxt.textContent = p.context_note.trim();
    } else {
      ctxBox.classList.add('hidden');
      ctxTxt.textContent = '';
    }
  }

  function applyRowPickVisualState(rowEl, curPick) {
    if (!rowEl) return;
    rowEl.classList.toggle('row-picked-left', curPick === 'left');
    rowEl.classList.toggle('row-picked-right', curPick === 'right');
    rowEl.classList.toggle('row-picked-tie', curPick === 'tie');
    rowEl.querySelectorAll('.choice-cell').forEach((cell) => {
      const side = cell.dataset.choice;
      const active = side === curPick;
      cell.classList.toggle('is-picked', active);
      cell.setAttribute('aria-pressed', active ? 'true' : 'false');
    });
  }

  function toggleLinePick(idx, pref) {
    if (!state.currentMatch) return;
    const prev = state.linePicks.get(idx) || null;
    const next = prev === pref ? null : pref;
    if (next) state.linePicks.set(idx, next);
    else state.linePicks.delete(idx);

    const rowEl = document.querySelector(`#paragraphRows .para-row[data-row-idx="${idx}"]`);
    applyRowPickVisualState(rowEl, next);

    const tally = computeLineTally();
    updateSessionCountersForActiveMatch(tally.totalPicked > 0);
    renderAutoTallyDock();
    enqueueVoteSync({ finalize: false, includeReveal: false }).catch((err) => {
      showToast(err.message);
    });
  }

  function renderMatchParagraphs() {
    const m = state.currentMatch;
    const container = document.getElementById('paragraphRows');
    if (!m) return;

    const zhList = m.passage.zh_paragraphs || [];
    const leftList = m.left_paragraphs || [];
    const rightList = m.right_paragraphs || [];
    const count = zhList.length;
    const isMobileViewport = window.matchMedia('(max-width: 768px)').matches;

    const rowsHtml = [];
    for (let i = 0; i < count; i++) {
      const zh = zhList[i] || '';
      const dispA = leftList[i] || '';
      const dispB = rightList[i] || '';

      let htmlA = escapeHtml(dispA);
      let htmlB = escapeHtml(dispB);
      if (state.diffEnabled) {
        [htmlA, htmlB] = computeDiffHtmlPair(dispA, dispB);
      }

      const showPeek = state.layout === 'two-col' && state.peekZhRows.has(i);
      const peekHtml = showPeek && !isMobileViewport ? `<div class="inline-ja-peek">${escapeHtml(zh)}</div>` : '';

      const curPick = state.linePicks.get(i) || null;
      const rowPickCls =
        curPick === 'left'
          ? 'row-picked-left'
          : curPick === 'right'
            ? 'row-picked-right'
            : curPick === 'tie'
              ? 'row-picked-tie'
              : '';

      const peekBtnHtml =
        state.layout === 'two-col'
          ? `<button type="button" class="peek-ja-trigger" data-peek-idx="${i}">${showPeek ? 'Ẩn gốc' : 'Nguyên tác'}</button>`
          : '';

      rowsHtml.push(`
        <div class="para-row ${showPeek ? 'peek-open' : ''} ${rowPickCls}" data-row-idx="${i}">
          <div class="cell-num">
            <span class="num-left-wrap">
              <span class="num-idx">${i + 1}</span>
              ${peekBtnHtml}
            </span>
          </div>
          <div class="cell-ja"><span class="ja-inline-head"><span class="ja-idx-badge">#${i + 1}</span>Nguyên tác:</span>${escapeHtml(zh)}</div>
          <div class="cell-a reading-text choice-cell ${curPick === 'left' ? 'is-picked' : ''}" data-choice="left" data-row="${i}" role="button" tabindex="0" aria-pressed="${curPick === 'left' ? 'true' : 'false'}">
            <span class="choice-radio" aria-hidden="true"></span>
            <div class="choice-body"><span class="choice-side-tag tag-a">Bản A</span>${htmlA}${peekHtml}</div>
          </div>
          <div class="cell-b reading-text choice-cell ${curPick === 'right' ? 'is-picked' : ''}" data-choice="right" data-row="${i}" role="button" tabindex="0" aria-pressed="${curPick === 'right' ? 'true' : 'false'}">
            <span class="choice-radio" aria-hidden="true"></span>
            <div class="choice-body"><span class="choice-side-tag tag-b">Bản B</span>${htmlB}</div>
          </div>
        </div>
      `);
    }

    container.innerHTML = rowsHtml.join('');

    container.querySelectorAll('.peek-ja-trigger').forEach((btn) => {
      btn.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const idx = parseInt(btn.dataset.peekIdx, 10);
        if (state.peekZhRows.has(idx)) state.peekZhRows.delete(idx);
        else state.peekZhRows.add(idx);
        renderMatchParagraphs();
      });
    });

    container.querySelectorAll('.choice-cell').forEach((cell) => {
      let downX = 0;
      let downY = 0;
      cell.addEventListener('mousedown', (ev) => {
        downX = ev.clientX;
        downY = ev.clientY;
      });
      cell.addEventListener('click', (ev) => {
        if (ev.target.closest('button, a, .inline-ja-peek')) return;
        const moved = Math.hypot(ev.clientX - downX, ev.clientY - downY);
        const sel = window.getSelection ? String(window.getSelection() || '').trim() : '';
        if (moved > 6 && sel.length > 0) return;
        const idx = parseInt(cell.dataset.row, 10);
        toggleLinePick(idx, cell.dataset.choice);
      });
      cell.addEventListener('keydown', (ev) => {
        if (ev.key === ' ' || ev.key === 'Enter') {
          ev.preventDefault();
          const idx = parseInt(cell.dataset.row, 10);
          toggleLinePick(idx, cell.dataset.choice);
        }
      });
    });
  }

  // --- Session Summary Modal ---
  async function showSessionSummary() {
    await flushCurrentVoteIfNeeded();
    if (state.sessionCount === 0) {
      showToast('Lượt này chưa có phiếu chấm nào');
      return;
    }
    try {
      const data = await apiFetch(`/api/session/summary?session_id=${encodeURIComponent(state.sessionId)}`);
      const box = document.getElementById('sessionSummaryBody');

      const formatKindLabel = (r) => {
        if (r.model_tier === 'fan' || r.kind === 'human_translator') return 'Dịch giả cá nhân';
        if (r.model_tier === 'local') return 'Mô hình cục bộ';
        if (r.model_tier === 'community') return 'Cộng đồng';
        return 'AI chủ lực';
      };

      const rowsHtml = (data.participant_breakdown || [])
        .map(
          (r, i) => `
          <tr>
            <td>${i + 1}</td>
            <td><strong>${escapeHtml(r.display_name)}</strong></td>
            <td>${formatKindLabel(r)}</td>
            <td>${r.wins} thắng / ${r.ties} hòa / ${r.losses} thua (${r.matches} trận)</td>
            <td><strong>${r.win_rate.toFixed(1)}%</strong></td>
          </tr>
        `
        )
        .join('');

      const histHtml = (data.history || [])
        .map((h) => {
          const resTxt =
            h.outcome === 'left'
              ? `A thắng (${escapeHtml(h.left_name)})`
              : h.outcome === 'right'
                ? `B thắng (${escapeHtml(h.right_name)})`
                : 'Ngang nhau';
          return `
            <tr>
              <td>#${h.index} (${escapeHtml(h.passage_id)})</td>
              <td>${escapeHtml(h.book_label)}</td>
              <td>${escapeHtml(h.left_name)}</td>
              <td>${escapeHtml(h.right_name)}</td>
              <td><strong>${resTxt}</strong></td>
              <td>${escapeHtml(h.reason || '—')}</td>
            </tr>
          `;
        })
        .join('');

      box.innerHTML = `
        <div class="context-box" style="margin-bottom:14px">Lượt này bạn đã chấm tổng cộng <strong>${data.total_questions}</strong> bộ test.</div>
        <h4 style="margin:12px 0 8px">Thống kê kết quả theo từng mô hình / dịch giả trong lượt này</h4>
        <div class="table-card" style="margin-bottom:16px">
          <table class="lb-table">
            <thead>
              <tr><th>#</th><th>Mô hình / Dịch giả</th><th>Phân loại</th><th>Thành tích</th><th>Tỷ lệ điểm</th></tr>
            </thead>
            <tbody>${rowsHtml}</tbody>
          </table>
        </div>
        <h4 style="margin:12px 0 8px">Chi tiết từng bài đã chấm</h4>
        <div class="table-card">
          <table class="lb-table">
            <thead>
              <tr><th>Bài</th><th>Truyện</th><th>Bản A</th><th>Bản B</th><th>Kết quả tổng</th><th>Tỷ số theo câu</th></tr>
            </thead>
            <tbody>${histHtml}</tbody>
          </table>
        </div>
      `;
      openModal('modalSessionSummary');
    } catch (err) {
      showToast(err.message);
    }
  }

  function resetNewSession() {
    state.sessionId = randomSessionId();
    state.sessionCount = 0;
    sessionStorage.setItem(STORAGE_KEYS.sessionCount, '0');
    renderAnnotatorUI();
    closeModal('modalSessionSummary');
    loadNextMatch();
  }

  // --- Leaderboard Rendering ---
  async function loadLeaderboard() {
    try {
      const data = await apiFetch('/api/leaderboard');
      state.lbData = data;
      renderLeaderboard();
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderLeaderboard() {
    const data = state.lbData;
    if (!data) return;

    document.getElementById('lbStatVotes').textContent = String(data.stats?.total_votes ?? 0);
    document.getElementById('lbStatUsers').textContent = String(data.stats?.total_annotators ?? 0);
    document.getElementById('lbStatPassages').textContent = String(data.stats?.total_passages ?? 100);
    if (data.stats?.hf_dataset_repo) {
      document.getElementById('lbHfLink').href = `https://huggingface.co/datasets/${data.stats.hf_dataset_repo}`;
    }

    const catGrid = document.getElementById('categorySummaryGrid');
    const cats = (data.category_summaries || []).filter((c) => !c.unrated || c.key === 'ai_flagship');
    catGrid.innerHTML = cats
      .map((c) => {
        const isUnrated = c.unrated || c.matches === 0;
        const eloHtml = isUnrated
          ? `<div class="cat-card-elo muted-elo">Chưa có trận</div>`
          : `<div class="cat-card-elo">${c.elo.toFixed(1)}</div>`;
        const subHtml = isUnrated
          ? `<div class="cat-card-sub">${escapeHtml(c.hint || 'Đang chờ phiếu chấm mù đầu tiên')}</div>`
          : `<div class="cat-card-sub">${c.matches} trận liên nhóm (${c.wins} thắng / ${c.ties} hòa / ${c.losses} thua · ${(c.winRate * 100).toFixed(1)}%)</div>`;
        return `
          <div class="cat-card">
            <div class="cat-card-title">${escapeHtml(c.label)}</div>
            ${eloHtml}
            ${subHtml}
          </div>
        `;
      })
      .join('');

    let list = data.participants || [];
    if (state.lbFilter === 'flagship') {
      list = list.filter((p) => p.kind === 'model' && p.model_tier !== 'local' && p.source !== 'community');
    } else if (state.lbFilter === 'local') {
      list = list.filter((p) => p.kind === 'model' && p.model_tier === 'local');
    } else if (state.lbFilter === 'community') {
      list = list.filter((p) => p.kind === 'model' && p.source === 'community');
    } else if (state.lbFilter === 'fan') {
      list = list.filter((p) => p.model_tier === 'fan' || p.kind === 'human_translator');
    }

    const tbody = document.getElementById('lbTableBody');
    if (list.length === 0) {
      tbody.innerHTML = `<tr><td colspan="7" style="text-align:center;padding:24px;color:var(--ink-muted)">Chưa có đối tượng nào trong nhóm này</td></tr>`;
      renderHeadToHead(data.participants || [], data.head_to_head || []);
      return;
    }

    tbody.innerHTML = list
      .map((p, i) => {
        const winRate =
          p.matches_count > 0
            ? (((p.wins_count + 0.5 * p.ties_count) / p.matches_count) * 100).toFixed(1) + '%'
            : '—';
        let kindHtml = '';
        let nameHtml = `<strong>${escapeHtml(p.display_name)}</strong>`;

        if (p.kind === 'model') {
          if (p.model_tier === 'local') {
            kindHtml = `<span class="kind-pill kind-local">Mô hình mở / cục bộ</span>`;
          } else if (p.source === 'community') {
            kindHtml = `<span class="kind-pill kind-model">Cộng đồng</span>`;
          } else {
            kindHtml = `<span class="kind-pill kind-model">AI chủ lực</span>`;
          }
          nameHtml = `<strong>${escapeHtml(p.model_name || p.display_name)}</strong><span class="effort-tag">${escapeHtml(
            p.reasoning_effort || 'default'
          )}</span>`;
          if (p.source === 'community' && p.submitter_name) {
            nameHtml += `<span class="provisional-tag">@${escapeHtml(p.submitter_name)}</span>`;
          }
        } else {
          kindHtml = `<span class="kind-pill kind-fan">Dịch giả cá nhân</span>`;
        }

        if (p.matches_count > 0 && p.provisional) {
          nameHtml += `<span class="provisional-tag">[Đang định hạng]</span>`;
        }

        const eloCell =
          p.matches_count > 0
            ? `<span class="elo-num">${p.elo_rating.toFixed(1)}</span><span class="ci-span">[${p.elo_ci_low.toFixed(0)}, ${p.elo_ci_high.toFixed(0)}]</span>`
            : `<span class="ci-span">Chưa có trận</span>`;

        return `
          <tr>
            <td><strong>#${i + 1}</strong></td>
            <td>${nameHtml}</td>
            <td>${kindHtml}</td>
            <td>${eloCell}</td>
            <td>${p.wins_count} / ${p.ties_count} / ${p.losses_count}</td>
            <td>${winRate}</td>
            <td>${p.passage_count} / ${data.stats?.total_passages ?? 100}</td>
          </tr>
        `;
      })
      .join('');

    renderHeadToHead(data.participants || [], data.head_to_head || []);
  }

  function renderHeadToHead(participants, h2hCells) {
    const box = document.getElementById('h2hContainer');
    const top = participants.slice(0, 10);
    if (top.length < 2 || h2hCells.length === 0) {
      box.innerHTML = '<div style="padding:20px;color:var(--ink-muted);text-align:center">Ma trận đối đầu trực tiếp sẽ hiển thị sau khi có phiếu chấm mù.</div>';
      return;
    }

    const cellLookup = new Map();
    for (const c of h2hCells) {
      cellLookup.set(`${c.a}::${c.b}`, { wins: c.winsA, losses: c.winsB, ties: c.ties, total: c.total });
      cellLookup.set(`${c.b}::${c.a}`, { wins: c.winsB, losses: c.winsA, ties: c.ties, total: c.total });
    }

    const headerCols = top.map((p) => `<th>${escapeHtml(p.display_name.slice(0, 14))}</th>`).join('');
    const bodyRows = top
      .map((rowP) => {
        const cols = top
          .map((colP) => {
            if (rowP.id === colP.id) return '<td style="background:var(--surface-alt);color:var(--ink-muted)">—</td>';
            const rec = cellLookup.get(`${rowP.id}::${colP.id}`);
            if (!rec || rec.total === 0) return '<td style="color:var(--ink-muted)">·</td>';
            const rate = Math.round(((rec.wins + 0.5 * rec.ties) / rec.total) * 100);
            return `<td title="${rec.wins} thắng / ${rec.ties} hòa / ${rec.losses} thua (${rec.total} trận)"><strong>${rate}%</strong> <span style="color:var(--ink-muted);font-size:11px">(${rec.total})</span></td>`;
          })
          .join('');
        return `<tr><th style="text-align:left">${escapeHtml(rowP.display_name)}</th>${cols}</tr>`;
      })
      .join('');

    box.innerHTML = `<table class="h2h-table"><thead><tr><th>Hàng \\ Cột</th>${headerCols}</tr></thead><tbody>${bodyRows}</tbody></table>`;
  }

  // --- Direct Book Nominations ---
  function switchTab(tabName) {
    const prevTab = state.tab;
    state.tab = tabName;
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.toggle('active', b.dataset.tab === tabName));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('active', p.id === `tab-${tabName}`));
    if (prevTab === 'arena' && tabName !== 'arena') {
      flushCurrentVoteIfNeeded().then(() => {
        if (tabName === 'leaderboard') loadLeaderboard();
      });
    } else if (tabName === 'leaderboard') {
      loadLeaderboard();
    }
    if (tabName === 'books') loadCorpusCatalog();
    if (tabName === 'admin' && state.adminToken) loadAdminOverview();
  }

  function jumpToBookSuggestions(prefillTitle = '') {
    document.getElementById('bookFilterDrawer')?.classList.add('hidden');
    switchTab('books');
    const titleInp = document.getElementById('inputCustomBookTitle');
    if (titleInp) {
      if (prefillTitle) titleInp.value = prefillTitle;
      titleInp.focus();
    }
  }

  function playArenaBook(seriesZh) {
    if (!seriesZh) return;
    state.selectedBooks = [seriesZh];
    state.draftSelectedBooks = new Set([seriesZh]);
    localStorage.setItem(STORAGE_KEYS.selectedBooks, JSON.stringify(state.selectedBooks));
    renderArenaBookFilter();
    renderFilterSummaryBanner();
    switchTab('arena');
    loadNextMatch();
  }

  async function loadCorpusCatalog(force = false) {
    if (state.corpusLoaded && !force) {
      renderCorpusTab();
      return;
    }
    try {
      const data = await apiFetch('/api/books/catalog');
      state.corpusBooks = data.books || [];
      state.corpusLoaded = true;
      renderCorpusTab();
    } catch (err) {
      const meta = document.getElementById('nominatedBooksMeta');
      if (meta) meta.textContent = `Không tải được danh sách: ${err.message}`;
    }
  }

  function formatBookMetaLineHtml(b) {
    const srcHref = safeExternalUrl(b.source_url);
    const srcLinkHtml = srcHref
      ? `<a class="bw-link" href="${srcHref}" target="_blank" rel="noopener noreferrer">Liên kết nguồn ↗</a>`
      : '';
    const parts = [];
    if (b.author) parts.push(`Tác giả: ${escapeHtml(b.author)}`);
    if (b.genre) parts.push(escapeHtml(translateGenre(b.genre)));
    if (srcLinkHtml) parts.push(srcLinkHtml);
    return parts.join(' · ') || 'Độc giả đề cử';
  }

  function renderCorpusTab() {
    const books = state.corpusBooks || [];
    const nominated = books
      .filter((b) => b.source === 'custom' || b.votes_count > 0)
      .sort(
        (a, b) =>
          b.votes_count - a.votes_count ||
          (a.title_vi || a.series_zh).localeCompare(b.title_vi || b.series_zh, 'vi')
      );

    const metaEl = document.getElementById('nominatedBooksMeta');
    const listBox = document.getElementById('nominatedBookList');
    if (!listBox) return;

    const mineCount = nominated.filter((b) => b.my_voted).length;
    if (metaEl) {
      metaEl.textContent =
        nominated.length === 0
          ? 'Chưa có đề cử nào'
          : `${nominated.length} truyện đã được đề cử` + (mineCount > 0 ? ` · Bạn đã đề cử ${mineCount}` : '');
    }

    if (nominated.length === 0) {
      listBox.innerHTML = `
        <div class="empty-hint" style="grid-column:1/-1">
          Chưa có đề cử nào — bạn chỉ cần điền tên truyện hoặc dán liên kết vào ô bên trên rồi nhấn <strong>Gửi đề cử</strong>.
        </div>
      `;
      return;
    }

    listBox.innerHTML = nominated
      .map((b, idx) => {
        const showZh = b.series_zh && b.series_zh !== b.title_vi;
        const allNotes = (b.notes || [])
          .filter((n) => n.note)
          .slice(0, 3)
          .map(
            (n) =>
              `<div class="corpus-note-chip">💬 ${n.nickname ? escapeHtml(n.nickname) + ': ' : ''}${escapeHtml(n.note)}</div>`
          )
          .join('');

        return `
          <div class="corpus-book-card ${b.my_voted ? 'is-voted' : ''}">
            <div class="corpus-card-main">
              <div class="corpus-card-info">
                <div class="corpus-title-row">
                  <span class="wishlist-rank-num">#${idx + 1}</span>
                  <span class="corpus-title-zh">${escapeHtml(b.title_vi || b.series_zh)}</span>
                  ${b.arena_count > 0 ? `<span class="corpus-badge-arena">Đã có trong đề (${b.arena_count} bài)</span>` : ''}
                </div>
                ${showZh ? `<div class="corpus-title-ja">${escapeHtml(b.series_zh)}</div>` : ''}
                <div class="corpus-meta-line">${formatBookMetaLineHtml(b)}</div>
                ${allNotes ? `<div class="corpus-notes-list">${allNotes}</div>` : ''}
              </div>
              <div class="corpus-card-actions">
                <button type="button" class="upvote-btn ${b.my_voted ? 'voted' : ''}" data-upvote-series="${escapeHtml(b.series_zh)}">
                  <span>${b.my_voted ? '✓ Đã đề cử' : '▲ Đồng tình'}</span>
                  <span>${b.votes_count}</span>
                </button>
                ${
                  b.arena_count > 0
                    ? `<button type="button" class="btn-ghost btn-xs" data-play-series="${escapeHtml(b.series_zh)}">Test truyện này →</button>`
                    : ''
                }
              </div>
            </div>
          </div>
        `;
      })
      .join('');

    listBox.querySelectorAll('[data-upvote-series]').forEach((btn) => {
      btn.addEventListener('click', () => toggleBookUpvote(btn.dataset.upvoteSeries));
    });
    listBox.querySelectorAll('[data-play-series]').forEach((btn) => {
      btn.addEventListener('click', () => playArenaBook(btn.dataset.playSeries));
    });
  }

  async function toggleBookUpvote(seriesZh) {
    if (!seriesZh) return;
    try {
      const res = await apiFetch('/api/books/suggest', {
        method: 'POST',
        body: JSON.stringify({ series_zh: seriesZh, action: 'toggle' }),
      });
      if (res.removed_custom) {
        state.corpusBooks = state.corpusBooks.filter((b) => b.series_zh !== seriesZh);
      } else {
        const item = state.corpusBooks.find((b) => b.series_zh === seriesZh);
        if (item) {
          item.my_voted = res.voted;
          item.votes_count = res.votes_count;
          item.my_note = res.note || '';
        }
      }
      renderCorpusTab();
      showToast(res.voted ? 'Đã cộng phiếu đề cử' : 'Đã hủy đề cử');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function handleCustomBookSubmit(ev) {
    ev.preventDefault();
    const titleInput = document.getElementById('inputCustomBookTitle');
    const urlInput = document.getElementById('inputCustomBookUrl');
    const noteInput = document.getElementById('inputCustomBookNote');
    const btn = document.getElementById('btnSubmitCustomBook');

    const title = titleInput ? titleInput.value.trim() : '';
    const source_url = urlInput ? urlInput.value.trim() : '';
    const note = noteInput ? noteInput.value.trim() : '';

    if (!title && !source_url) {
      showToast('Vui lòng nhập tên truyện hoặc dán liên kết truyện');
      titleInput?.focus();
      return;
    }

    btn.disabled = true;
    try {
      const res = await apiFetch('/api/books/custom', {
        method: 'POST',
        body: JSON.stringify({ title, source_url, note }),
      });

      if (titleInput) titleInput.value = '';
      if (urlInput) urlInput.value = '';
      if (noteInput) noteInput.value = '';

      await loadCorpusCatalog(true);
      showToast(res.created ? 'Đã gửi đề cử truyện thành công' : 'Truyện đã được đề cử trước đó, đã cộng phiếu của bạn');
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  }

  // --- External Agent & Personal Translator Submission ---
  function switchSubmitMode(mode) {
    state.submitMode = mode === 'human' ? 'human' : 'agent';
    document.querySelectorAll('[data-submit-mode]').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.submitMode === state.submitMode);
    });
    document.getElementById('submitPanelAgent')?.classList.toggle('hidden', state.submitMode !== 'agent');
    document.getElementById('submitPanelHuman')?.classList.toggle('hidden', state.submitMode !== 'human');
    if (state.submitMode === 'human' && state.annotator?.nickname) {
      const nickInput = document.getElementById('hcNickname');
      if (nickInput && !nickInput.value.trim()) {
        nickInput.value = state.annotator.nickname;
      }
    }
  }

  function decodeSmartBytes(uint8, side) {
    if (uint8.length >= 3 && uint8[0] === 0xef && uint8[1] === 0xbb && uint8[2] === 0xbf) {
      return new TextDecoder('utf-8').decode(uint8.subarray(3));
    }
    if (uint8.length >= 2 && uint8[0] === 0xff && uint8[1] === 0xfe) {
      return new TextDecoder('utf-16le').decode(uint8.subarray(2));
    }
    if (uint8.length >= 2 && uint8[0] === 0xfe && uint8[1] === 0xff) {
      return new TextDecoder('utf-16be').decode(uint8.subarray(2));
    }
    const encodings = side === 'zh' ? ['utf-8', 'gb18030', 'big5'] : ['utf-8', 'windows-1258', 'gb18030'];
    for (const enc of encodings) {
      try {
        return new TextDecoder(enc, { fatal: true }).decode(uint8);
      } catch {
        // try next
      }
    }
    return new TextDecoder('utf-8').decode(uint8);
  }

  function normalizeExtractedProse(raw) {
    return String(raw || '')
      .normalize('NFC')
      .replace(/^\uFEFF/, '')
      .replace(/\0/g, '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((l) => l.replace(/[ \t\u3000]+$/g, '').trimEnd())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function resolveZipRelativePath(baseDir, rawHref) {
    let clean = String(rawHref || '').split('#')[0].split('?')[0];
    try {
      clean = decodeURIComponent(clean);
    } catch {
      // ignore
    }
    clean = clean.replace(/\\/g, '/');
    const combined = clean.startsWith('/') ? clean.slice(1) : baseDir + clean;
    const parts = [];
    for (const seg of combined.split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') parts.pop();
      else parts.push(seg);
    }
    return parts.join('/');
  }

  function xhtmlToPlainProse(xhtmlStr) {
    const parser = new DOMParser();
    let doc = parser.parseFromString(xhtmlStr, 'application/xhtml+xml');
    if (doc.querySelector('parsererror')) {
      doc = parser.parseFromString(xhtmlStr, 'text/html');
    }
    doc.querySelectorAll('head, script, style, svg, img, audio, video, nav, rt, rp').forEach((el) => el.remove());
    doc.querySelectorAll('br').forEach((br) => br.replaceWith('\n'));
    const root = doc.body || doc.documentElement;
    if (!root) return '';
    root.querySelectorAll('p, div, h1, h2, h3, h4, h5, h6, li, blockquote, tr, section, article').forEach((el) => {
      el.appendChild(doc.createTextNode('\n'));
    });
    return normalizeExtractedProse(root.textContent || '');
  }

  async function inflateRawBytes(compSlice) {
    if (typeof DecompressionStream === 'undefined') {
      throw new Error('Trình duyệt không hỗ trợ đọc EPUB trực tiếp, vui lòng tải lên tệp .txt');
    }
    const ds = new DecompressionStream('deflate-raw');
    const writer = ds.writable.getWriter();
    writer.write(compSlice).catch(() => {});
    writer.close().catch(() => {});

    const reader = ds.readable.getReader();
    const chunks = [];
    let totalLen = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        if (value) {
          chunks.push(value);
          totalLen += value.byteLength;
        }
      }
    } catch (err) {
      if (totalLen === 0) throw err;
    }
    const out = new Uint8Array(totalLen);
    let offset = 0;
    for (const c of chunks) {
      out.set(c, offset);
      offset += c.byteLength;
    }
    return out;
  }

  async function extractPlainTextFromEpub(file, side) {
    if (file.size > 65 * 1024 * 1024) {
      throw new Error('Tệp EPUB vượt quá 65MB, vui lòng tách theo tập hoặc xuất sang .txt');
    }
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);

    let eocdPos = -1;
    const minSearch = Math.max(0, bytes.length - 65558);
    for (let p = bytes.length - 22; p >= minSearch; p--) {
      if (view.getUint32(p, true) === 0x06054b50) {
        eocdPos = p;
        break;
      }
    }
    if (eocdPos < 0) {
      throw new Error('Tệp EPUB bị hỏng hoặc không đúng chuẩn ZIP');
    }

    const cdSize = view.getUint32(eocdPos + 12, true);
    const cdOffset = view.getUint32(eocdPos + 16, true);
    const entriesByExact = new Map();
    const entriesByLower = new Map();
    const entryList = [];

    let ptr = cdOffset;
    const endPtr = Math.min(bytes.length, cdOffset + cdSize);
    while (ptr + 46 <= endPtr) {
      if (view.getUint32(ptr, true) !== 0x02014b50) break;
      const method = view.getUint16(ptr + 10, true);
      const compSize = view.getUint32(ptr + 20, true);
      const nameLen = view.getUint16(ptr + 28, true);
      const extraLen = view.getUint16(ptr + 30, true);
      const commentLen = view.getUint16(ptr + 32, true);
      const localOffset = view.getUint32(ptr + 42, true);
      const name = new TextDecoder('utf-8')
        .decode(bytes.subarray(ptr + 46, ptr + 46 + nameLen))
        .replace(/\\/g, '/');

      const entry = { name, method, compSize, localOffset };
      entriesByExact.set(name, entry);
      entriesByLower.set(name.toLowerCase(), entry);
      entryList.push(entry);
      ptr += 46 + nameLen + extraLen + commentLen;
    }

    const getEntry = (p) => entriesByExact.get(p) || entriesByLower.get(String(p || '').toLowerCase()) || null;

    const readEntryText = async (entry) => {
      if (!entry || entry.localOffset + 30 > bytes.length || view.getUint32(entry.localOffset, true) !== 0x04034b50) {
        throw new Error('Cấu trúc chương bên trong EPUB bị lỗi');
      }
      const lNameLen = view.getUint16(entry.localOffset + 26, true);
      const lExtraLen = view.getUint16(entry.localOffset + 28, true);
      const start = entry.localOffset + 30 + lNameLen + lExtraLen;
      const compSlice = bytes.subarray(start, start + entry.compSize);
      const rawBytes =
        entry.method === 0 ? compSlice : entry.method === 8 ? await inflateRawBytes(compSlice) : null;
      if (!rawBytes) {
        throw new Error(`Thuật toán nén EPUB không được hỗ trợ (method=${entry.method})`);
      }
      return decodeSmartBytes(rawBytes, side);
    };

    let opfPath = '';
    const containerEntry = getEntry('META-INF/container.xml');
    if (containerEntry) {
      const containerXml = await readEntryText(containerEntry);
      const cDoc = new DOMParser().parseFromString(containerXml, 'application/xml');
      const rf = cDoc.querySelector('rootfile');
      if (rf) opfPath = rf.getAttribute('full-path') || '';
    }
    if (!opfPath) {
      const fallbackOpf = entryList.find((e) => e.name.toLowerCase().endsWith('.opf'));
      if (fallbackOpf) opfPath = fallbackOpf.name;
    }

    const chapterEntries = [];
    const opfEntry = opfPath ? getEntry(opfPath) : null;
    if (opfEntry) {
      const opfXml = await readEntryText(opfEntry);
      const opfDoc = new DOMParser().parseFromString(opfXml, 'application/xml');
      const baseDir = opfEntry.name.includes('/') ? opfEntry.name.slice(0, opfEntry.name.lastIndexOf('/') + 1) : '';
      const manifest = new Map();
      opfDoc.querySelectorAll('manifest > item, item').forEach((it) => {
        const id = it.getAttribute('id');
        const href = it.getAttribute('href');
        const mt = (it.getAttribute('media-type') || '').toLowerCase();
        const props = (it.getAttribute('properties') || '').toLowerCase();
        if (id && href) {
          manifest.set(id, { path: resolveZipRelativePath(baseDir, href), mt, props });
        }
      });

      opfDoc.querySelectorAll('spine > itemref, itemref').forEach((ref) => {
        const idref = ref.getAttribute('idref');
        const item = idref ? manifest.get(idref) : null;
        if (!item || item.props.includes('nav')) return;
        if (item.mt && !item.mt.includes('html') && !item.mt.includes('xml')) return;
        const found = getEntry(item.path);
        if (found) chapterEntries.push(found);
      });
    }

    if (chapterEntries.length === 0) {
      entryList
        .filter((e) => /\.(xhtml|html|htm)$/i.test(e.name) && !/(^|\/)(nav|toc|cover)\.(xhtml|html|htm)$/i.test(e.name))
        .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
        .forEach((e) => chapterEntries.push(e));
    }

    if (chapterEntries.length === 0) {
      throw new Error('Không tìm thấy chương văn bản nào trong EPUB');
    }

    const chapterTexts = [];
    for (const chEntry of chapterEntries) {
      const rawHtml = await readEntryText(chEntry);
      const txt = xhtmlToPlainProse(rawHtml);
      if (txt) chapterTexts.push(txt);
    }

    return chapterTexts.join('\n\n');
  }

  async function extractNovelFile(file, side) {
    const lower = (file.name || '').toLowerCase();
    let text = '';
    if (lower.endsWith('.epub')) {
      text = await extractPlainTextFromEpub(file, side);
    } else if (lower.endsWith('.txt')) {
      if (file.size > 12 * 1024 * 1024) {
        throw new Error('Tệp TXT vượt quá 12MB, vui lòng tải lên từng tập');
      }
      const buf = await file.arrayBuffer();
      text = normalizeExtractedProse(decodeSmartBytes(new Uint8Array(buf), side));
    } else {
      throw new Error('Chỉ hỗ trợ tệp .txt hoặc .epub');
    }

    const noWs = text.replace(/\s+/g, '');
    const charCount = side === 'zh' ? noWs.length : text.length;
    const lineCount = text ? text.split('\n').filter((l) => l.trim().length > 0).length : 0;

    if (side === 'zh') {
      if (noWs.length < 1500) {
        throw new Error(`Nguyên tác chỉ có ${noWs.length} chữ (tối thiểu 1.500 chữ Hán)`);
      }
      if (noWs.length > 600000) {
        throw new Error('Nguyên tác vượt quá 600.000 chữ, vui lòng tách theo tập');
      }
      const cjkCount = (noWs.match(/[\u4e00-\u9fff]/g) || []).length;
      if (cjkCount / noWs.length < 0.45) {
        throw new Error('Tỷ lệ chữ Hán trong tệp nguyên tác quá thấp, vui lòng kiểm tra tệp');
      }
    } else {
      if (text.length < 3000) {
        throw new Error(`Bản dịch chỉ có ${text.length} ký tự (tối thiểu 3.000 ký tự)`);
      }
      if (text.length > 2400000) {
        throw new Error('Bản dịch vượt quá giới hạn một lần tải lên, vui lòng tách theo tập');
      }
      const latinCount = (noWs.match(/[A-Za-zÀ-ỹ]/g) || []).length;
      const cjkCount = (noWs.match(/[\u4e00-\u9fff]/g) || []).length;
      if (latinCount / Math.max(1, noWs.length) < 0.6) {
        throw new Error('Tỷ lệ chữ cái tiếng Việt quá thấp, vui lòng kiểm tra tệp bản dịch');
      }
      if (cjkCount / Math.max(1, noWs.length) > 0.03) {
        throw new Error('Tệp bản dịch tiếng Việt còn chứa quá nhiều chữ Hán');
      }
    }

    return {
      filename: file.name,
      text,
      charCount,
      noWsLen: noWs.length,
      lineCount,
    };
  }

  function renderHumanContribPreview() {
    const zh = state.hcExtracted.zh;
    const vi = state.hcExtracted.vi;
    const placeholder = document.getElementById('hcPreviewPlaceholder');
    const box = document.getElementById('hcPreviewBox');
    if (!placeholder || !box) return;

    if (!zh && !vi) {
      placeholder.classList.remove('hidden');
      box.classList.add('hidden');
      return;
    }
    placeholder.classList.add('hidden');
    box.classList.remove('hidden');
    document.getElementById('hcPreviewZh').textContent = zh ? zh.text.slice(0, 600) : '(Chưa chọn tệp nguyên tác)';
    document.getElementById('hcPreviewVi').textContent = vi ? vi.text.slice(0, 1000) : '(Chưa chọn tệp bản dịch)';
  }

  async function handleContribFileChange(side, fileInput) {
    const statEl = document.getElementById(side === 'zh' ? 'hcStatZh' : 'hcStatVi');
    const file = fileInput.files && fileInput.files[0];
    state.hcExtracted[side] = null;
    statEl.classList.remove('is-error', 'is-ok');

    if (!file) {
      statEl.textContent = 'Chưa chọn tệp';
      renderHumanContribPreview();
      return;
    }

    state.hcParsing[side] = true;
    statEl.textContent = 'Đang trích xuất văn bản trên trình duyệt…';
    try {
      const parsed = await extractNovelFile(file, side);
      state.hcExtracted[side] = parsed;
      statEl.classList.add('is-ok');
      const unit = side === 'zh' ? 'chữ' : 'ký tự';
      statEl.textContent = `Đã trích xuất ${parsed.charCount.toLocaleString()} ${unit} (${parsed.lineCount.toLocaleString()} đoạn)`;
    } catch (err) {
      statEl.classList.add('is-error');
      statEl.textContent = err.message;
      showToast(err.message);
    } finally {
      state.hcParsing[side] = false;
      renderHumanContribPreview();
    }
  }

  async function handleHumanContribSubmit(ev) {
    ev.preventDefault();
    if (state.hcParsing.zh || state.hcParsing.vi) {
      showToast('Đang trích xuất tệp, vui lòng đợi');
      return;
    }
    const zh = state.hcExtracted.zh;
    const vi = state.hcExtracted.vi;
    if (!zh || !vi) {
      showToast('Vui lòng chọn đủ tệp nguyên tác tiếng Trung và bản dịch tiếng Việt');
      return;
    }

    const ratio = vi.noWsLen / Math.max(1, zh.noWsLen);
    if (ratio < 0.8 || ratio > 7.5) {
      showToast('Tỷ lệ độ dài giữa nguyên tác và bản dịch không khớp cùng phạm vi chương/tập');
      return;
    }

    const translator_nickname = document.getElementById('hcNickname').value.trim();
    const series_zh = document.getElementById('hcSeriesZh').value.trim();
    const title_vi = document.getElementById('hcTitleVi').value.trim();
    const source_url = document.getElementById('hcSourceUrl').value.trim();

    const btn = document.getElementById('btnSubmitHumanContrib');
    btn.disabled = true;
    const origLabel = btn.textContent;
    btn.textContent = 'Đang tải văn bản lên…';

    try {
      const res = await apiFetch('/api/contribute/submit', {
        method: 'POST',
        body: JSON.stringify({
          translator_nickname,
          series_zh,
          title_vi,
          source_url,
          zh_filename: zh.filename,
          vi_filename: vi.filename,
          zh_text: zh.text,
          vi_text: vi.text,
        }),
      });

      localStorage.setItem(STORAGE_KEYS.lastContribToken, res.receipt_token);
      document.getElementById('hcLookupToken').value = res.receipt_token;
      document.getElementById('hcTokenCode').textContent = res.receipt_token;
      document.getElementById('hcReceiptResult').classList.remove('hidden');
      showToast('Đã gửi thành công! Hãy lưu lại mã biên nhận.');
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
      btn.textContent = origLabel;
    }
  }

  async function lookupHumanContribStatus() {
    const token = document.getElementById('hcLookupToken').value.trim();
    if (!token) {
      showToast('Vui lòng dán mã biên nhận vna_contrib_…');
      return;
    }
    const box = document.getElementById('hcStatusOutput');
    box.innerHTML = 'Đang tra cứu…';
    try {
      const res = await apiFetch(`/api/contribute/status?token=${encodeURIComponent(token)}`);
      const statusMap = {
        pending_review: 'Đang chờ duyệt & trích đoạn',
        accepted: 'Đã duyệt đưa vào bộ đề',
        rejected: 'Chưa tiếp nhận',
      };
      const bookTitle = res.title_vi ? `«${escapeHtml(res.title_vi)}» (${escapeHtml(res.series_zh)})` : `«${escapeHtml(res.series_zh)}»`;
      box.innerHTML = `
        <div class="admin-sub-item">
          <div><strong>Truyện:</strong> ${bookTitle} · <strong>Dịch giả:</strong> @${escapeHtml(res.translator_nickname)}</div>
          <div><strong>Độ dài:</strong> Nguyên tác ${Number(res.zh_char_count).toLocaleString()} chữ / Bản dịch ${Number(res.vi_char_count).toLocaleString()} ký tự</div>
          <div><strong>Trạng thái:</strong> ${escapeHtml(statusMap[res.status] || res.status)}</div>
          ${res.admin_note ? `<div><strong>Ghi chú quản trị:</strong> ${escapeHtml(res.admin_note)}</div>` : ''}
        </div>
      `;
    } catch (err) {
      box.innerHTML = `<div style="color:var(--danger)">${escapeHtml(err.message)}</div>`;
    }
  }

  async function handleAgentRegister(ev) {
    ev.preventDefault();
    const submitter_nickname = document.getElementById('agNickname').value.trim();
    const model_name = document.getElementById('agModelName').value.trim();
    const reasoning_effort = document.getElementById('agEffort').value.trim();
    const notes = document.getElementById('agNotes').value.trim();

    try {
      const res = await apiFetch('/api/agent/register', {
        method: 'POST',
        body: JSON.stringify({ submitter_nickname, model_name, reasoning_effort, notes }),
      });

      localStorage.setItem(STORAGE_KEYS.lastSubToken, res.submission_token);
      document.getElementById('agLookupToken').value = res.submission_token;
      document.getElementById('agentPromptPlaceholder').classList.add('hidden');
      document.getElementById('agentPromptResult').classList.remove('hidden');
      document.getElementById('agTokenCode').textContent = res.submission_token;
      document.getElementById('agPromptTextarea').value = res.agent_prompt;
      document.getElementById('agGuidePreviewLink').href = res.guide_url;
      showToast('Đã tạo Prompt hướng dẫn cho Agent');
    } catch (err) {
      showToast(err.message);
    }
  }

  async function lookupAgentStatus() {
    const token = document.getElementById('agLookupToken').value.trim();
    if (!token) {
      showToast('Vui lòng dán mã vna_sub_…');
      return;
    }
    const box = document.getElementById('agStatusOutput');
    box.innerHTML = 'Đang tra cứu…';
    try {
      const res = await apiFetch(`/api/agent/status?token=${encodeURIComponent(token)}`);
      const statusMap = {
        in_progress: 'Đang thực hiện',
        pending_review: 'Chờ quản trị duyệt',
        approved: 'Đã duyệt đưa vào chấm mù',
        rejected: 'Đã từ chối',
      };
      const itemsHtml = (res.items || [])
        .map((it) => {
          const badge = it.qc_passed ? '✅ Hợp lệ' : `❌ Lỗi: ${(it.qc_report?.errors || []).join('; ')}`;
          const warn =
            it.qc_report?.warnings?.length > 0 ? ` (Lưu ý: ${it.qc_report.warnings.join('; ')})` : '';
          return `<div style="padding:4px 0;border-bottom:1px solid var(--border)"><strong>${escapeHtml(
            it.passage_id
          )}</strong>: ${escapeHtml(badge)}${escapeHtml(warn)}</div>`;
        })
        .join('');

      box.innerHTML = `
        <div class="admin-sub-item">
          <div><strong>Mô hình:</strong> ${escapeHtml(res.model_name)} (${escapeHtml(res.reasoning_effort)}) · <strong>Người gửi:</strong> @${escapeHtml(res.submitter_nickname)}</div>
          <div><strong>Trạng thái:</strong> ${escapeHtml(statusMap[res.status] || res.status)} · <strong>Tiến độ:</strong> ${res.submitted_count} / ${res.total_passages} bài (hợp lệ ${res.valid_count} bài)</div>
          ${res.admin_note ? `<div><strong>Ghi chú:</strong> ${escapeHtml(res.admin_note)}</div>` : ''}
          ${itemsHtml ? `<div style="margin-top:8px;max-height:200px;overflow-y:auto">${itemsHtml}</div>` : ''}
        </div>
      `;
    } catch (err) {
      box.innerHTML = `<div style="color:var(--danger)">${escapeHtml(err.message)}</div>`;
    }
  }

  // --- Admin Panel ---
  async function loadAdminOverview() {
    const keyInput = document.getElementById('adminTokenInput').value.trim();
    if (keyInput) {
      state.adminToken = keyInput;
      sessionStorage.setItem(STORAGE_KEYS.adminToken, keyInput);
    }
    if (!state.adminToken) {
      showToast('Vui lòng nhập khóa quản trị');
      return;
    }

    try {
      const data = await apiFetch('/api/admin/overview');
      document.getElementById('adminContent').classList.remove('hidden');

      const subBox = document.getElementById('adminSubmissionsList');
      const subs = data.submissions || [];
      if (subs.length === 0) {
        subBox.innerHTML = '<div class="empty-hint">Chưa có bài gửi từ AI Agent ngoài</div>';
      } else {
        subBox.innerHTML = subs
          .map(
            (s) => `
            <div class="admin-sub-item">
              <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                <div>
                  <strong>${escapeHtml(s.model_name)} (${escapeHtml(s.reasoning_effort)})</strong>
                  <span style="color:var(--ink-secondary)"> · @${escapeHtml(s.submitter_nickname)}</span>
                </div>
                <span class="badge-mode ${s.status === 'pending_review' ? 'custom' : ''}">${escapeHtml(s.status)}</span>
              </div>
              <div style="margin-top:4px;color:var(--ink-secondary)">
                Đã gửi ${s.submitted_count} bài (hợp lệ ${s.valid_count} bài) · ${escapeHtml(s.updated_at.slice(0, 19).replace('T', ' '))}
              </div>
              <div style="margin-top:8px">
                <button type="button" class="btn-outline btn-xs admin-inspect-btn" data-sub-id="${escapeHtml(s.id)}">Xem &amp; duyệt</button>
              </div>
            </div>
          `
          )
          .join('');

        subBox.querySelectorAll('.admin-inspect-btn').forEach((btn) => {
          btn.addEventListener('click', () => inspectSubmission(btn.dataset.subId));
        });
      }

      const logBox = document.getElementById('adminSyncLogs');
      const logs = data.sync_logs || [];
      logBox.innerHTML =
        logs.length === 0
          ? '<div class="empty-hint">Chưa có lịch sử đồng bộ</div>'
          : logs
              .map(
                (l) => `
                <div class="sync-log-item">
                  <div><strong>[${escapeHtml(l.status)}]</strong> Nguồn: ${escapeHtml(l.trigger_source)} · Phiếu: ${l.votes_count} · ${escapeHtml(l.created_at.slice(0, 19).replace('T', ' '))}</div>
                  ${l.commit_url ? `<div><a href="${escapeHtml(l.commit_url)}" target="_blank" rel="noopener">Xem Commit trên HF ↗</a></div>` : ''}
                  ${l.error_message ? `<div style="color:var(--danger)">${escapeHtml(l.error_message)}</div>` : ''}
                </div>
              `
              )
              .join('');

      const contribBox = document.getElementById('adminContributionsList');
      if (contribBox) {
        const cList = data.book_contributions || [];
        const statusLabel = {
          pending_review: 'Chờ duyệt',
          accepted: 'Đã nhận',
          rejected: 'Từ chối',
        };
        contribBox.innerHTML =
          cList.length === 0
            ? '<div class="empty-hint">Chưa có hồ sơ dịch giả tự ứng cử</div>'
            : cList
                .map((c) => {
                  const titleTxt = c.title_vi
                    ? `«${escapeHtml(c.title_vi)}» <span style="color:var(--ink-secondary);font-weight:400">(${escapeHtml(c.series_zh)})</span>`
                    : `«${escapeHtml(c.series_zh)}»`;
                  const srcHref = safeExternalUrl(c.source_url);
                  const srcLink = srcHref
                    ? ` · <a class="bw-link" href="${srcHref}" target="_blank" rel="noopener noreferrer">Nguồn ↗</a>`
                    : '';
                  return `
                    <div class="admin-sub-item">
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                        <div>
                          <strong>${titleTxt}</strong>
                          <span style="color:var(--ink-secondary)"> · @${escapeHtml(c.translator_nickname)}</span>
                        </div>
                        <div style="display:flex;gap:6px;align-items:center">
                          ${c.text_purged ? `<span class="provisional-tag">[Đã dọn văn bản]</span>` : ''}
                          <span class="badge-mode ${c.status === 'pending_review' ? 'custom' : ''}">${escapeHtml(
                            statusLabel[c.status] || c.status
                          )}</span>
                        </div>
                      </div>
                      <div style="margin-top:4px;color:var(--ink-secondary)">
                        Nguyên tác ${Number(c.zh_char_count).toLocaleString()} chữ (${escapeHtml(c.zh_filename)}) ·
                        Bản dịch ${Number(c.vi_char_count).toLocaleString()} ký tự (${escapeHtml(c.vi_filename)})${srcLink} ·
                        ${escapeHtml((c.updated_at || '').slice(0, 19).replace('T', ' '))}
                      </div>
                      ${c.admin_note ? `<div style="margin-top:4px;color:var(--ink-secondary)">Ghi chú: ${escapeHtml(c.admin_note)}</div>` : ''}
                      <div style="margin-top:8px">
                        <button type="button" class="btn-outline btn-xs admin-inspect-contrib-btn" data-contrib-id="${escapeHtml(
                          c.id
                        )}">Kiểm tra &amp; xuất tệp</button>
                      </div>
                    </div>
                  `;
                })
                .join('');

        contribBox.querySelectorAll('.admin-inspect-contrib-btn').forEach((btn) => {
          btn.addEventListener('click', () => inspectBookContribution(btn.dataset.contribId));
        });
      }

      const bookSugBox = document.getElementById('adminBookSuggestionsList');
      if (bookSugBox) {
        const bList = data.book_suggestions || [];
        bookSugBox.innerHTML =
          bList.length === 0
            ? '<div class="empty-hint">Chưa có lượt đề cử truyện nào</div>'
            : bList
                .map((b, i) => {
                  const isCustom = b.source === 'custom';
                  const srcHref = safeExternalUrl(b.source_url);
                  const srcLink = srcHref
                    ? `<a class="bw-link" href="${srcHref}" target="_blank" rel="noopener noreferrer">Nguồn ↗</a>`
                    : '';
                  const metaTxt = isCustom
                    ? `Đề cử ngoài danh sách${srcLink ? ` · ${srcLink}` : ''}`
                    : `Hiện có ${b.arena_count} bài trong bộ đề${srcLink ? ` · ${srcLink}` : ''}`;
                  const titleTxt =
                    b.title_vi && b.title_vi !== b.series_zh
                      ? `«${escapeHtml(b.title_vi)}» <span style="color:var(--ink-secondary);font-weight:400">(${escapeHtml(b.series_zh)})</span>`
                      : `«${escapeHtml(b.series_zh)}»`;
                  return `
                    <div class="admin-sub-item">
                      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
                        <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                          <strong>#${i + 1} ${titleTxt}</strong>
                          ${isCustom ? `<span class="corpus-badge-custom">Ngoài danh sách</span>` : ''}
                        </div>
                        <div style="display:flex;align-items:center;gap:6px">
                          <span class="badge-mode custom">▲ ${b.votes_count} phiếu</span>
                          ${
                            isCustom
                              ? `<button type="button" class="btn-ghost btn-xs" style="color:var(--danger)" data-del-custom-series="${escapeHtml(b.series_zh)}">Xóa</button>`
                              : ''
                          }
                        </div>
                      </div>
                      <div style="margin-top:4px;color:var(--ink-secondary)">${metaTxt}</div>
                      ${b.notes_summary ? `<div style="margin-top:6px;color:var(--ink)">💬 ${escapeHtml(b.notes_summary)}</div>` : ''}
                    </div>
                  `;
                })
                .join('');

        bookSugBox.querySelectorAll('[data-del-custom-series]').forEach((btn) => {
          btn.addEventListener('click', async () => {
            const sZh = btn.dataset.delCustomSeries;
            try {
              await apiFetch('/api/admin/custom-book/delete', {
                method: 'POST',
                body: JSON.stringify({ series_zh: sZh }),
              });
              showToast('Đã xóa đề cử ngoài danh sách');
              state.corpusLoaded = false;
              loadAdminOverview();
            } catch (err) {
              showToast(err.message);
            }
          });
        });
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  async function downloadContributionText(contribId, side) {
    try {
      showToast(`Đang tải tệp ${side.toUpperCase()}…`);
      const res = await apiFetch(`/api/admin/contribution/${encodeURIComponent(contribId)}/text?side=${encodeURIComponent(side)}`);
      const blob = new Blob([res.text || ''], { type: 'text/plain;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = res.filename || `${contribId}_${side}.txt`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
    } catch (err) {
      showToast(err.message);
    }
  }

  async function inspectBookContribution(contribId) {
    const detailCard = document.getElementById('adminContributionDetail');
    detailCard.classList.remove('hidden');
    detailCard.innerHTML = 'Đang tải mẫu đối chiếu…';

    try {
      const data = await apiFetch(`/api/admin/contribution/${encodeURIComponent(contribId)}`);
      const c = data.contribution;
      const samples = data.samples || [];

      const samplesHtml = samples
        .map(
          (s) => `
          <div class="admin-sub-item" style="margin-top:10px">
            <div style="font-weight:600;margin-bottom:6px">${escapeHtml(s.label)}</div>
            <div class="hc-preview-grid">
              <pre class="hc-preview-pre">${escapeHtml(s.zh)}</pre>
              <pre class="hc-preview-pre">${escapeHtml(s.vi)}</pre>
            </div>
          </div>
        `
        )
        .join('');

      detailCard.innerHTML = `
        <div class="card-hdr-flex" style="flex-wrap:wrap;gap:10px">
          <h3>Duyệt ứng cử: «${escapeHtml(c.title_vi || c.series_zh)}» · @${escapeHtml(c.translator_nickname)}</h3>
          <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">
            <button type="button" id="btnDlContribZh" class="btn-outline btn-xs" ${c.text_purged ? 'disabled' : ''}>Tải zh.txt</button>
            <button type="button" id="btnDlContribVi" class="btn-outline btn-xs" ${c.text_purged ? 'disabled' : ''}>Tải vi.txt</button>
            <input type="text" id="adminContribNote" value="${escapeHtml(c.admin_note || '')}" placeholder="Ghi chú duyệt…" style="width:180px" />
            <button type="button" id="btnAcceptContrib" class="btn-primary btn-xs">Chấp nhận</button>
            <button type="button" id="btnRejectContrib" class="btn-outline btn-xs">Từ chối</button>
            <button type="button" id="btnPurgeContribText" class="btn-ghost btn-xs" ${c.text_purged ? 'disabled' : ''}>Dọn văn bản</button>
            <button type="button" id="btnDeleteContrib" class="btn-ghost btn-xs" style="color:var(--danger)">Xóa</button>
          </div>
        </div>
        <div>${samplesHtml}</div>
      `;

      document.getElementById('btnDlContribZh')?.addEventListener('click', () => downloadContributionText(c.id, 'zh'));
      document.getElementById('btnDlContribVi')?.addEventListener('click', () => downloadContributionText(c.id, 'vi'));

      const runUpdate = async (action, msg) => {
        const admin_note = document.getElementById('adminContribNote').value.trim();
        try {
          await apiFetch('/api/admin/contribution/update', {
            method: 'POST',
            body: JSON.stringify({ id: c.id, action, admin_note }),
          });
          showToast(msg);
          if (action === 'delete') {
            detailCard.classList.add('hidden');
          } else {
            await inspectBookContribution(c.id);
          }
          await loadAdminOverview();
        } catch (err) {
          showToast(err.message);
        }
      };

      document.getElementById('btnAcceptContrib').addEventListener('click', () => runUpdate('accept', 'Đã đánh dấu chấp nhận'));
      document.getElementById('btnRejectContrib').addEventListener('click', () => runUpdate('reject', 'Đã từ chối'));
      document.getElementById('btnPurgeContribText').addEventListener('click', () => runUpdate('purge_text', 'Đã dọn văn bản'));
      document.getElementById('btnDeleteContrib').addEventListener('click', () => runUpdate('delete', 'Đã xóa hồ sơ'));
    } catch (err) {
      detailCard.innerHTML = `<div style="color:var(--danger)">${escapeHtml(err.message)}</div>`;
    }
  }

  async function inspectSubmission(subId) {
    const detailCard = document.getElementById('adminSubmissionDetail');
    detailCard.classList.remove('hidden');
    detailCard.innerHTML = 'Đang tải chi tiết bản dịch…';

    try {
      const data = await apiFetch(`/api/admin/submission/${encodeURIComponent(subId)}`);
      const sub = data.submission;
      const items = data.items || [];

      const itemsPreview = items
        .map((it) => {
          const sampleRows = it.zh_paragraphs
            .slice(0, 6)
            .map(
              (zh, idx) => `
              <tr>
                <td style="width:33%">${escapeHtml(zh)}</td>
                <td style="width:33%">${escapeHtml(it.ref_paragraphs[idx] || '')}</td>
                <td style="width:34%">${escapeHtml(it.submitted_paragraphs[idx] || '')}</td>
              </tr>
            `
            )
            .join('');

          return `
            <div class="admin-sub-item" style="margin-top:12px">
              <label style="display:flex;align-items:center;gap:8px;font-weight:600">
                <input type="checkbox" class="admin-approve-chk" value="${escapeHtml(it.passage_id)}" ${it.qc_passed ? 'checked' : ''} />
                <span>${escapeHtml(it.passage_id)} · ${escapeHtml(it.book_label)}</span>
                <span style="font-weight:400;color:${it.qc_passed ? 'var(--accent)' : 'var(--danger)'}">
                  ${it.qc_passed ? 'Đạt kiểm tra tự động' : 'Lỗi QC: ' + (it.qc_report?.errors || []).join('; ')}
                </span>
              </label>
              <div class="table-card" style="margin-top:8px">
                <table class="lb-table" style="white-space:normal">
                  <thead><tr><th>Nguyên tác (6 đoạn đầu)</th><th>Bản tham chiếu</th><th>Bản dịch gửi duyệt</th></tr></thead>
                  <tbody>${sampleRows}</tbody>
                </table>
              </div>
            </div>
          `;
        })
        .join('');

      detailCard.innerHTML = `
        <div class="card-hdr-flex">
          <h3>Chi tiết duyệt: ${escapeHtml(sub.model_name)} (${escapeHtml(sub.reasoning_effort)}) · @${escapeHtml(sub.submitter_nickname)}</h3>
          <div style="display:flex;gap:8px;align-items:center">
            <input type="text" id="adminReviewNote" placeholder="Ghi chú duyệt…" style="width:220px" />
            <button type="button" id="btnApproveSub" class="btn-primary btn-sm">Duyệt các bài đã tích vào bể chấm</button>
            <button type="button" id="btnRejectSub" class="btn-outline btn-sm" style="color:var(--danger)">Từ chối</button>
          </div>
        </div>
        ${sub.notes ? `<p class="section-desc" style="margin-top:6px">Ghi chú người gửi: ${escapeHtml(sub.notes)}</p>` : ''}
        <div>${itemsPreview || '<div class="empty-hint">Chưa có bài dịch nào được gửi lên</div>'}</div>
      `;

      document.getElementById('btnApproveSub').addEventListener('click', async () => {
        const checkedIds = Array.from(detailCard.querySelectorAll('.admin-approve-chk:checked')).map((c) => c.value);
        const admin_note = document.getElementById('adminReviewNote').value.trim();
        try {
          const res = await apiFetch('/api/admin/review', {
            method: 'POST',
            body: JSON.stringify({ submission_id: sub.id, action: 'approve', passage_ids: checkedIds, admin_note }),
          });
          showToast(`Đã duyệt thành công (${res.approved_passages} bài)`);
          await loadParticipants();
          await loadAdminOverview();
        } catch (err) {
          showToast(err.message);
        }
      });

      document.getElementById('btnRejectSub').addEventListener('click', async () => {
        const admin_note = document.getElementById('adminReviewNote').value.trim();
        try {
          await apiFetch('/api/admin/review', {
            method: 'POST',
            body: JSON.stringify({ submission_id: sub.id, action: 'reject', admin_note }),
          });
          showToast('Đã từ chối phiên gửi này');
          await loadAdminOverview();
        } catch (err) {
          showToast(err.message);
        }
      });
    } catch (err) {
      detailCard.innerHTML = `<div style="color:var(--danger)">${escapeHtml(err.message)}</div>`;
    }
  }

  // --- Event Listeners Wiring ---
  function bindEvents() {
    document.querySelectorAll('.nav-btn').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.dataset.tab));
    });

    document.getElementById('btnThemeToggle').addEventListener('click', () => {
      const cur = document.documentElement.getAttribute('data-theme');
      setTheme(cur === 'dark' ? 'paper' : 'dark');
    });

    document.getElementById('btnFontToggle').addEventListener('click', () => {
      const next = document.body.classList.contains('font-sans') ? 'serif' : 'sans';
      setFont(next);
    });

    document.querySelectorAll('[data-size]').forEach((btn) => {
      btn.addEventListener('click', () => setSize(btn.dataset.size));
    });

    document.querySelectorAll('[data-layout]').forEach((btn) => {
      btn.addEventListener('click', () => setLayout(btn.dataset.layout));
    });

    document.getElementById('btnDiffHighlight').addEventListener('click', (ev) => {
      state.diffEnabled = !state.diffEnabled;
      ev.currentTarget.classList.toggle('active', state.diffEnabled);
      ev.currentTarget.textContent = state.diffEnabled ? 'So khác biệt: Bật' : 'So khác biệt: Tắt';
      renderMatchParagraphs();
    });

    document.getElementById('btnToggleFilter').addEventListener('click', () => {
      document.getElementById('bookFilterDrawer').classList.add('hidden');
      const drawer = document.getElementById('filterDrawer');
      const opening = drawer.classList.contains('hidden');
      if (opening) {
        state.draftSelectedIds = new Set(state.selectedIds);
        renderFilterCheckboxes();
      }
      drawer.classList.toggle('hidden');
      if (opening) document.getElementById('participantSearchInput').focus();
    });

    document.getElementById('participantSearchInput').addEventListener('input', (ev) => {
      state.participantQuery = ev.target.value;
      renderFilterCheckboxes();
    });

    document.getElementById('btnToggleBookFilter').addEventListener('click', () => {
      document.getElementById('filterDrawer').classList.add('hidden');
      const drawer = document.getElementById('bookFilterDrawer');
      const opening = drawer.classList.contains('hidden');
      if (opening) {
        state.draftSelectedBooks = new Set(state.selectedBooks);
        renderArenaBookFilter();
      }
      drawer.classList.toggle('hidden');
      if (opening) document.getElementById('arenaBookSearchInput').focus();
    });

    document.getElementById('arenaBookSearchInput').addEventListener('input', (ev) => {
      state.arenaBookQuery = ev.target.value;
      renderArenaBookFilter();
    });

    document.querySelectorAll('[data-book-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.bookPreset;
        if (preset === 'clear') {
          state.draftSelectedBooks.clear();
        } else if (preset === 'match-all') {
          const q = state.arenaBookQuery.trim();
          state.arenaBooks.filter((b) => matchesBookQuery(b, q)).forEach((b) => state.draftSelectedBooks.add(b.series_zh));
        }
        renderArenaBookFilter();
      });
    });

    document.getElementById('btnJumpToSuggestFromDrawer').addEventListener('click', () => {
      jumpToBookSuggestions(state.arenaBookQuery.trim());
    });

    document.getElementById('btnApplyBookFilter').addEventListener('click', () => {
      state.selectedBooks = Array.from(state.draftSelectedBooks);
      localStorage.setItem(STORAGE_KEYS.selectedBooks, JSON.stringify(state.selectedBooks));
      renderFilterSummaryBanner();
      document.getElementById('bookFilterDrawer').classList.add('hidden');
      loadNextMatch();
    });

    document.getElementById('customBookForm').addEventListener('submit', handleCustomBookSubmit);
    document.getElementById('btnJumpToHumanContribute').addEventListener('click', () => {
      switchTab('agent');
      switchSubmitMode('human');
    });

    document.querySelectorAll('[data-filter-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = btn.dataset.filterPreset;
        if (preset === 'clear') {
          state.draftSelectedIds.clear();
        } else if (preset === 'flagship-models') {
          state.draftSelectedIds = new Set(
            state.participants
              .filter((p) => p.kind === 'model' && p.model_tier !== 'local' && p.source !== 'community')
              .map((p) => p.id)
          );
        } else if (preset === 'local-models') {
          state.draftSelectedIds = new Set(
            state.participants.filter((p) => p.kind === 'model' && p.model_tier === 'local').map((p) => p.id)
          );
        } else if (preset === 'match-all') {
          const q = state.participantQuery.trim();
          state.participants.filter((p) => matchesParticipantQuery(p, q)).forEach((p) => state.draftSelectedIds.add(p.id));
        } else if (preset === 'all') {
          state.draftSelectedIds = new Set(state.participants.map((p) => p.id));
        }
        renderFilterCheckboxes();
      });
    });

    document.getElementById('btnApplyFilter').addEventListener('click', () => {
      state.selectedIds = Array.from(state.draftSelectedIds);
      localStorage.setItem(STORAGE_KEYS.selectedIds, JSON.stringify(state.selectedIds));
      renderFilterSummaryBanner();
      document.getElementById('filterDrawer').classList.add('hidden');
      loadNextMatch();
    });

    document.getElementById('btnFinishMatchNext').addEventListener('click', () => finishCurrentAndLoadNext());
    document.getElementById('btnFinishSession').addEventListener('click', () => showSessionSummary());
    document.getElementById('btnStartNewSession').addEventListener('click', () => resetNewSession());

    window.addEventListener('keydown', (ev) => {
      if (state.tab !== 'arena') return;
      const tag = (ev.target?.tagName || '').toLowerCase();
      if (tag === 'input' || tag === 'textarea') return;
      if (!document.getElementById('modalAnnotator').classList.contains('hidden')) return;
      if (!document.getElementById('modalSessionSummary').classList.contains('hidden')) return;

      if (ev.key === 'Enter') {
        ev.preventDefault();
        finishCurrentAndLoadNext();
      }
    });

    document.getElementById('btnAnnotatorBadge').addEventListener('click', () => {
      if (state.annotator?.nickname) {
        const inp = document.getElementById('inputNewNickname');
        if (inp && !inp.value.trim()) inp.value = state.annotator.nickname;
      }
      openModal('modalAnnotator');
    });
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => closeModal(btn.dataset.closeModal));
    });

    document.getElementById('formNewAnnotator').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const nickname = document.getElementById('inputNewNickname').value.trim();
      if (!nickname) return;
      try {
        let res;
        if (state.annotator?.recovery_code) {
          res = await apiFetch('/api/annotator/recover', {
            method: 'POST',
            body: JSON.stringify({ recovery_code: state.annotator.recovery_code, nickname }),
          });
        } else {
          res = await apiFetch('/api/annotator/register', {
            method: 'POST',
            body: JSON.stringify({ nickname }),
          });
        }
        state.annotator = res;
        localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(res));
        renderAnnotatorUI();
        closeModal('modalAnnotator');
        showToast(`Đã lưu biệt danh: ${res.nickname}`);
        if (!state.currentMatch) loadNextMatch();
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById('formRecoverAnnotator').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const recovery_code = document.getElementById('inputRecoveryCode').value.trim();
      if (!recovery_code) return;
      try {
        const res = await apiFetch('/api/annotator/recover', {
          method: 'POST',
          body: JSON.stringify({ recovery_code }),
        });
        state.annotator = res;
        localStorage.setItem(STORAGE_KEYS.annotator, JSON.stringify(res));
        renderAnnotatorUI();
        closeModal('modalAnnotator');
        showToast(`Đã khôi phục tài khoản: ${res.nickname}`);
        if (!state.currentMatch) loadNextMatch();
      } catch (err) {
        showToast(err.message);
      }
    });

    document.getElementById('btnCopyRecoveryCode').addEventListener('click', () => {
      if (state.annotator?.recovery_code) {
        navigator.clipboard.writeText(state.annotator.recovery_code);
        showToast('Đã sao chép mã khôi phục');
      }
    });

    document.querySelectorAll('[data-lb-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.lbFilter = btn.dataset.lbFilter;
        document.querySelectorAll('[data-lb-filter]').forEach((b) => b.classList.toggle('active', b === btn));
        renderLeaderboard();
      });
    });
    document.getElementById('btnRefreshLb').addEventListener('click', () => loadLeaderboard());

    document.querySelectorAll('[data-submit-mode]').forEach((btn) => {
      btn.addEventListener('click', () => switchSubmitMode(btn.dataset.submitMode));
    });
    document.getElementById('hcFileZh').addEventListener('change', (ev) => handleContribFileChange('zh', ev.target));
    document.getElementById('hcFileVi').addEventListener('change', (ev) => handleContribFileChange('vi', ev.target));
    document.getElementById('humanContributeForm').addEventListener('submit', handleHumanContribSubmit);
    document.getElementById('btnCopyHcToken').addEventListener('click', () => {
      const tok = document.getElementById('hcTokenCode').textContent;
      if (tok) {
        navigator.clipboard.writeText(tok);
        showToast('Đã sao chép mã biên nhận');
      }
    });
    document.getElementById('btnCheckHcStatus').addEventListener('click', lookupHumanContribStatus);

    document.getElementById('agentRegisterForm').addEventListener('submit', handleAgentRegister);
    document.getElementById('btnCopyAgentPrompt').addEventListener('click', () => {
      const txt = document.getElementById('agPromptTextarea').value;
      if (txt) {
        navigator.clipboard.writeText(txt);
        showToast('Đã sao chép Prompt hướng dẫn');
      }
    });
    document.getElementById('btnCheckAgStatus').addEventListener('click', lookupAgentStatus);

    document.getElementById('btnAdminLogin').addEventListener('click', loadAdminOverview);
    document.getElementById('btnAdminRefresh').addEventListener('click', loadAdminOverview);
    document.getElementById('btnTriggerHfSync').addEventListener('click', async () => {
      showToast('Đang đồng bộ dữ liệu lên Hugging Face…');
      try {
        const res = await apiFetch('/api/admin/sync-hf', { method: 'POST', body: '{}' });
        showToast(`Đồng bộ thành công (${res.votesCount} phiếu)`);
        loadAdminOverview();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  // --- Boot ---
  (async function boot() {
    const topbarEl = document.querySelector('.topbar');
    if (topbarEl) {
      const syncTopbarHeight = () => {
        document.documentElement.style.setProperty('--topbar-h', `${topbarEl.offsetHeight}px`);
      };
      syncTopbarHeight();
      if (typeof ResizeObserver !== 'undefined') {
        new ResizeObserver(syncTopbarHeight).observe(topbarEl);
      } else {
        window.addEventListener('resize', syncTopbarHeight);
      }
    }
    initPreferences();
    bindEvents();
    await Promise.all([initAnnotator(), loadParticipants()]).catch((e) => console.error(e));
    if (state.annotator) {
      loadNextMatch();
    } else {
      document.getElementById('psgIdTag').textContent = 'Sẵn sàng';
      document.getElementById('psgBookTitle').textContent = 'Đặt biệt danh người chấm để bắt đầu';
      document.getElementById('paragraphRows').innerHTML =
        '<div style="padding:44px;text-align:center;color:var(--ink-secondary)">Đặt biệt danh người chấm để bắt đầu chấm mù A/B.</div>';
      openModal('modalAnnotator');
    }
  })();
})();
