(() => {
  const DATA = window.KING_GACHA_DATA;
  const RARITIES = DATA.rarities;
  const PACKS = DATA.packs;
  const CARDS = DATA.cards;
  const CARD_MAP = new Map(CARDS.map(c => [c.id, c]));

  const SAVE_KEY = 'king_legacy_gacha_save_v8';
  const TOKEN_KEY = 'king_legacy_gacha_token_v1';
  const RESTORE_KEY = 'king_legacy_cloud_restore_v1';
  const LOCAL_ACCOUNTS_KEY = 'king_legacy_gacha_local_accounts_v1';
  const LOCAL_TRADES_KEY = 'king_legacy_gacha_local_trades_v1';
  const FRIEND_RANKS_KEY = 'king_legacy_gacha_friend_ranks_v1';
  const LEGEND_PITY_MAX = 15;

  let state = loadState();
  let serverOnline = false;
  let authToken = localStorage.getItem(TOKEN_KEY) || '';
  let currentUser = null; // { username }
  let authMode = 'login'; // 'login' | 'register'
  let soundEnabled = true;
  let audioCtx = null;

  let activeSession = null;
  let collFilter = { cat: 'all', rarity: 'all', owned: 'all', sort: 'rarity-desc', search: '' };
  let activeShelfSlot = null;

  function defaultState() {
    return {
      inventory: {},
      shelf: Array(9).fill(null),
      pityLegend: 0,
      stats: {
        packsOpened: 0,
        cardsPulled: 0,
        mythicalsPulled: 0,
        limitedsPulled: 0,
        legendariesPulled: 0,
        bestPullId: null
      }
    };
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(SAVE_KEY)
        || localStorage.getItem('king_legacy_gacha_save_v7')
        || localStorage.getItem('king_legacy_gacha_save_v6');
      if (!raw) return defaultState();
      const parsed = JSON.parse(raw);
      const shelf = Array.isArray(parsed.shelf) && parsed.shelf.length === 9 ? parsed.shelf : Array(9).fill(null);
      return {
        ...defaultState(),
        inventory: parsed.inventory || {},
        shelf,
        pityLegend: parsed.pityLegend || 0,
        stats: { ...defaultState().stats, ...(parsed.stats || {}) }
      };
    } catch {
      return defaultState();
    }
  }

  function saveRestoreBackup(restoreProof) {
    if (!restoreProof || !restoreProof.username || !restoreProof.salt || !restoreProof.pwHash) return;
    localStorage.setItem(RESTORE_KEY, JSON.stringify({
      username: restoreProof.username,
      salt: restoreProof.salt,
      pwHash: restoreProof.pwHash,
      save: state,
      updatedAt: Date.now()
    }));
  }

  function updateRestoreSnapshotSave() {
    const existing = loadJson(RESTORE_KEY, null);
    if (!existing || !existing.username) return;
    existing.save = state;
    existing.updatedAt = Date.now();
    localStorage.setItem(RESTORE_KEY, JSON.stringify(existing));
  }

  function persistLocalSaveOnly() {
    localStorage.setItem(SAVE_KEY, JSON.stringify(state));
    updateRestoreSnapshotSave();
  }

  function saveState() {
    persistLocalSaveOnly();
    // Also persist to local multi-account DB if logged in locally
    if (!serverOnline && currentUser) {
      const accs = loadJson(LOCAL_ACCOUNTS_KEY, {});
      const key = currentUser.username.toLowerCase();
      if (accs[key]) {
        accs[key].save = state;
        accs[key].updatedAt = Date.now();
        localStorage.setItem(LOCAL_ACCOUNTS_KEY, JSON.stringify(accs));
      }
    }
    if (serverOnline && authToken && currentUser) {
      syncToServer();
    }
  }

  function loadJson(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch {
      return fallback;
    }
  }

  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, s => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[s]));
  }

  function computeSummary(username, inv, shelf, stats) {
    let ownedCount = 0, score = 0, mythicals = 0, limiteds = 0, legendaries = 0, bestCard = null;
    for (const [id, cnt] of Object.entries(inv || {})) {
      if (cnt <= 0) continue;
      const c = CARD_MAP.get(id);
      if (!c) continue;
      ownedCount++;
      const r = RARITIES[c.rarity];
      score += r.powerBase * (1 + Math.min(cnt - 1, 5) * 0.1);
      if (c.rarity === 'Mythical') mythicals++;
      if (c.rarity === 'Limited') limiteds++;
      if (c.rarity === 'Legendary') legendaries++;
      if (!bestCard || r.order > RARITIES[bestCard.rarity].order) bestCard = c;
    }
    const featuredCardId = (shelf || []).find(id => id && (inv?.[id] || 0) > 0) || bestCard?.id || null;
    return {
      username,
      ownedCount,
      totalCards: CARDS.length,
      score: Math.round(score),
      mythicals,
      limiteds,
      legendaries,
      packsOpened: stats?.packsOpened || 0,
      featuredCardId
    };
  }

  // ==================== SERVER / AUTH API ====================
  async function apiFetch(url, options = {}) {
    const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
    if (authToken) headers.Authorization = `Bearer ${authToken}`;
    const res = await fetch(url, { ...options, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  let syncTimer = null;
  let restoreInFlight = null;

  async function tryAutoRestoreAccount() {
    if (!serverOnline) return false;
    const backup = loadJson(RESTORE_KEY, null);
    if (!backup || !backup.username || !backup.salt || !backup.pwHash) return false;
    if (restoreInFlight) return restoreInFlight;

    restoreInFlight = (async () => {
      try {
        const useLiveState = Object.keys(state?.inventory || {}).length > 0 || (state?.stats?.packsOpened || 0) >= (backup.save?.stats?.packsOpened || 0);
        const saveToSend = useLiveState ? state : (backup.save || state);
        const data = await apiFetch('/api/restore', {
          method: 'POST',
          body: JSON.stringify({
            username: backup.username,
            salt: backup.salt,
            pwHash: backup.pwHash,
            save: saveToSend
          })
        });
        authToken = data.token;
        localStorage.setItem(TOKEN_KEY, authToken);
        applyLoggedInUser(data.user, data.restoreProof);
        if (data.restored) {
          showToast(`♻️ [${data.user.username}] 계정과 도감이 자동 복구되었습니다!`);
        }
        return true;
      } catch {
        return false;
      } finally {
        restoreInFlight = null;
      }
    })();

    return restoreInFlight;
  }

  function syncToServer() {
    if (!serverOnline || !authToken) return;
    clearTimeout(syncTimer);
    syncTimer = setTimeout(async () => {
      try {
        await apiFetch('/api/sync', {
          method: 'POST',
          body: JSON.stringify(state)
        });
      } catch {
        const ok = await tryAutoRestoreAccount();
        if (ok && authToken) {
          apiFetch('/api/sync', {
            method: 'POST',
            body: JSON.stringify(state)
          }).catch(() => {});
        }
      }
    }, 250);
  }

  async function detectServerAndSession() {
    if (window.location.protocol === 'http:' || window.location.protocol === 'https:') {
      try {
        const res = await fetch('/api/health', { cache: 'no-store' });
        if (res.ok) {
          const j = await res.json();
          if (j && j.ok) serverOnline = true;
        }
      } catch {}
    }

    const badge = document.getElementById('serverModeBadge');
    if (serverOnline) {
      badge.textContent = '🟢 실시간 서버';
      badge.classList.add('online');
      badge.title = 'Node.js 서버 연결됨 (실시간 랭킹 & 거래 지원)';
      if (authToken) {
        try {
          const data = await apiFetch('/api/me');
          applyLoggedInUser(data.user, data.restoreProof);
        } catch {
          const restored = await tryAutoRestoreAccount();
          if (!restored) {
            authToken = '';
            localStorage.removeItem(TOKEN_KEY);
          }
        }
      } else if (loadJson(RESTORE_KEY, null)) {
        await tryAutoRestoreAccount();
      }
    } else {
      badge.textContent = '📁 로컬/정적';
      badge.classList.remove('online');
      badge.title = '서버 미연결 (GitHub Pages / 파일 모드: 로컬 계정 & 코드 거래 지원)';
      const savedLocalUser = localStorage.getItem('king_legacy_local_current_user');
      if (savedLocalUser) {
        const accs = loadJson(LOCAL_ACCOUNTS_KEY, {});
        const acc = accs[savedLocalUser.toLowerCase()];
        if (acc) {
          currentUser = { username: acc.username };
          state = { ...defaultState(), ...(acc.save || {}), stats: { ...defaultState().stats, ...(acc.save?.stats || {}) } };
        }
      }
    }
    updateAuthHud();
    updateTopHud();
  }

  function applyLoggedInUser(user, restoreProof = null) {
    currentUser = { username: user.username };
    state = {
      ...defaultState(),
      inventory: user.inventory || {},
      shelf: Array.isArray(user.shelf) && user.shelf.length === 9 ? user.shelf : Array(9).fill(null),
      pityLegend: user.pityLegend || 0,
      stats: { ...defaultState().stats, ...(user.stats || {}) }
    };
    localStorage.setItem(SAVE_KEY, JSON.stringify(state));
    if (restoreProof) saveRestoreBackup(restoreProof);
    else updateRestoreSnapshotSave();
    updateAuthHud();
    updateTopHud();
  }

  function updateAuthHud() {
    const openBtn = document.getElementById('authOpenBtn');
    const userBox = document.getElementById('userHudBox');
    if (currentUser) {
      openBtn.classList.add('hidden');
      userBox.classList.remove('hidden');
      document.getElementById('hudUsername').textContent = currentUser.username;
    } else {
      openBtn.classList.remove('hidden');
      userBox.classList.add('hidden');
    }
  }

  // Auth Modal Listeners
  const authModal = document.getElementById('authModal');
  function openAuthModal(mode = 'login') {
    authMode = mode;
    document.getElementById('authTabLogin').classList.toggle('active', mode === 'login');
    document.getElementById('authTabRegister').classList.toggle('active', mode === 'register');
    document.getElementById('authTitle').textContent = mode === 'login' ? '계정 로그인' : '새 계정 만들기';
    document.getElementById('authSubmitBtn').textContent = mode === 'login' ? '로그인하기' : '회원가입 및 시작';
    document.getElementById('authErrorMsg').classList.add('hidden');
    authModal.classList.remove('hidden');
    document.getElementById('authUsername').focus();
  }

  document.getElementById('authOpenBtn').addEventListener('click', () => openAuthModal('login'));
  document.getElementById('closeAuthBtn').addEventListener('click', () => authModal.classList.add('hidden'));
  document.getElementById('authBackdrop').addEventListener('click', () => authModal.classList.add('hidden'));
  document.getElementById('authTabLogin').addEventListener('click', () => openAuthModal('login'));
  document.getElementById('authTabRegister').addEventListener('click', () => openAuthModal('register'));

  document.getElementById('authForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const username = document.getElementById('authUsername').value.trim();
    const password = document.getElementById('authPassword').value;
    const errBox = document.getElementById('authErrorMsg');
    errBox.classList.add('hidden');

    try {
      if (serverOnline) {
        const endpoint = authMode === 'register' ? '/api/register' : '/api/login';
        const payload = authMode === 'register' ? { username, password, initialSave: state } : { username, password };
        const data = await apiFetch(endpoint, { method: 'POST', body: JSON.stringify(payload) });
        authToken = data.token;
        localStorage.setItem(TOKEN_KEY, authToken);
        applyLoggedInUser(data.user, data.restoreProof);
        authModal.classList.add('hidden');
        showToast(`👋 ${data.user.username}님 환영합니다!`);
      } else {
        // Local multi-account mode
        if (!/^[a-zA-Z0-9가-힣_-]{2,16}$/.test(username)) {
          throw new Error('닉네임은 2~16자의 한글/영문/숫자/_/-만 가능합니다.');
        }
        const accs = loadJson(LOCAL_ACCOUNTS_KEY, {});
        const key = username.toLowerCase();
        if (authMode === 'register') {
          if (accs[key]) throw new Error('이미 사용 중인 닉네임입니다.');
          accs[key] = { username, password, save: state, updatedAt: Date.now() };
          localStorage.setItem(LOCAL_ACCOUNTS_KEY, JSON.stringify(accs));
        } else {
          if (!accs[key] || accs[key].password !== password) {
            throw new Error('닉네임 또는 비밀번호가 올바르지 않습니다.');
          }
          state = { ...defaultState(), ...(accs[key].save || {}), stats: { ...defaultState().stats, ...(accs[key].save?.stats || {}) } };
          localStorage.setItem(SAVE_KEY, JSON.stringify(state));
        }
        currentUser = { username: accs[key].username };
        localStorage.setItem('king_legacy_local_current_user', currentUser.username);
        updateAuthHud();
        updateTopHud();
        authModal.classList.add('hidden');
        showToast(`👋 ${currentUser.username}님 로그인 완료!`);
      }
      refreshActiveTabData();
    } catch (err) {
      errBox.textContent = err.message;
      errBox.classList.remove('hidden');
    }
  });

  document.getElementById('logoutBtn').addEventListener('click', () => {
    authToken = '';
    currentUser = null;
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem(RESTORE_KEY);
    localStorage.removeItem('king_legacy_local_current_user');
    state = defaultState();
    localStorage.setItem(SAVE_KEY, JSON.stringify(state));
    updateAuthHud();
    updateTopHud();
    refreshActiveTabData();
    showToast('로그아웃되었습니다.');
  });

  // ==================== AUDIO FX ====================
  function ensureAudio() {
    if (!soundEnabled) return null;
    if (!audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) audioCtx = new AC();
    }
    if (audioCtx && audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  function playTone(freq, dur, type = 'sine', gainVal = 0.08, delay = 0) {
    const ctx = ensureAudio();
    if (!ctx) return;
    const t = ctx.currentTime + delay;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t);
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(gainVal, t + 0.015);
    g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    osc.connect(g);
    g.connect(ctx.destination);
    osc.start(t);
    osc.stop(t + dur + 0.02);
  }

  function playSfx(kind) {
    if (!soundEnabled) return;
    if (kind === 'rip') {
      playTone(180, 0.08, 'sawtooth', 0.06, 0);
      playTone(320, 0.12, 'triangle', 0.08, 0.05);
      playTone(540, 0.18, 'sine', 0.08, 0.11);
    } else if (kind === 'flip') {
      playTone(420, 0.07, 'triangle', 0.05, 0);
      playTone(620, 0.09, 'sine', 0.05, 0.03);
    } else if (kind === 'rare') {
      playTone(523.25, 0.18, 'triangle', 0.08, 0);
      playTone(659.25, 0.22, 'triangle', 0.08, 0.07);
    } else if (kind === 'legend') {
      [523.25, 659.25, 783.99, 1046.5].forEach((f, i) => playTone(f, 0.28, 'triangle', 0.09, i * 0.06));
    } else if (kind === 'mythic') {
      [523.25, 659.25, 783.99, 1046.5, 1318.5, 1567.98].forEach((f, i) => playTone(f, 0.42, 'sawtooth', 0.06, i * 0.055));
    }
  }

  // ==================== PARTICLE FX & CUTSCENE ====================
  const fxCanvas = document.getElementById('fxCanvas');
  const fxCtx = fxCanvas.getContext('2d');
  let particles = [];
  let fxAnimating = false;

  function resizeFx() {
    fxCanvas.width = window.innerWidth;
    fxCanvas.height = window.innerHeight;
  }
  window.addEventListener('resize', resizeFx);
  resizeFx();

  function spawnParticles(x, y, color, count = 36) {
    for (let i = 0; i < count; i++) {
      const ang = Math.random() * Math.PI * 2;
      const spd = 2 + Math.random() * 8;
      particles.push({
        x, y,
        vx: Math.cos(ang) * spd,
        vy: Math.sin(ang) * spd - 2,
        size: 3 + Math.random() * 5,
        color,
        alpha: 1
      });
    }
    if (!fxAnimating) {
      fxAnimating = true;
      requestAnimationFrame(stepParticles);
    }
  }

  function stepParticles() {
    fxCtx.clearRect(0, 0, fxCanvas.width, fxCanvas.height);
    particles = particles.filter(p => p.alpha > 0.02);
    for (const p of particles) {
      p.x += p.vx;
      p.y += p.vy;
      p.vy += 0.18;
      p.alpha *= 0.94;
      fxCtx.globalAlpha = p.alpha;
      fxCtx.fillStyle = p.color;
      fxCtx.beginPath();
      fxCtx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
      fxCtx.fill();
    }
    fxCtx.globalAlpha = 1;
    if (particles.length > 0) requestAnimationFrame(stepParticles);
    else fxAnimating = false;
  }

  const cutsceneOverlay = document.getElementById('cutsceneOverlay');
  function showCutscene(card) {
    cutsceneOverlay.className = `cutscene tier-${card.rarity}`;
    document.getElementById('cutsceneTier').textContent =
      card.rarity === 'Mythical' ? '🔥 MYTHICAL UNLOCKED! 🔥'
      : card.rarity === 'Limited' ? '❄️ LIMITED UNLOCKED! ❄️'
      : '🌟 LEGENDARY UNLOCKED!';
    document.getElementById('cutsceneImg').src = card.image;
    document.getElementById('cutsceneName').textContent = card.name;
    cutsceneOverlay.classList.remove('hidden');

    if (card.rarity === 'Mythical') {
      document.body.classList.remove('shake');
      void document.body.offsetWidth;
      document.body.classList.add('shake');
      spawnParticles(window.innerWidth / 2, window.innerHeight / 2, '#ec4899', 80);
    }
  }
  cutsceneOverlay.addEventListener('click', () => cutsceneOverlay.classList.add('hidden'));

  // ==================== GACHA ENGINE (NO MYTHICAL PITY!) ====================
  function getPackPool(pack, rarity) {
    return CARDS.filter(c => pack.categories.includes(c.category) && c.rarity === rarity);
  }

  function pickRarity(rateTable, pack) {
    const entries = Object.entries(rateTable).filter(([r, w]) => w > 0 && getPackPool(pack, r).length > 0);
    const total = entries.reduce((s, [, w]) => s + w, 0);
    let roll = Math.random() * total;
    for (const [r, w] of entries) {
      roll -= w;
      if (roll <= 0) return r;
    }
    return entries[entries.length - 1][0];
  }

  function getItemRateInSlot(pack, card, isLastSlot) {
    if (!pack.categories.includes(card.category)) return 0;
    const table = isLastSlot ? pack.lastSlotRates : pack.normalRates;
    const entries = Object.entries(table).filter(([r, w]) => w > 0 && getPackPool(pack, r).length > 0);
    const totalW = entries.reduce((s, [, w]) => s + w, 0);
    const tierW = table[card.rarity] || 0;
    if (tierW <= 0 || totalW <= 0) return 0;
    const pool = getPackPool(pack, card.rarity);
    return (tierW / totalW) * (100 / pool.length);
  }

  function rollSingleCard(pack, isLastSlot, forcedLegendPity = false) {
    let rarity;
    if (forcedLegendPity) {
      // Legend+ pity gives ONLY Legendary or Limited — NO Mythical pity!
      rarity = pickRarity({ Legendary: 80, Limited: 20 }, pack);
    } else {
      rarity = pickRarity(isLastSlot ? pack.lastSlotRates : pack.normalRates, pack);
    }
    const pool = getPackPool(pack, rarity);
    return pool[Math.floor(Math.random() * pool.length)];
  }

  function openPacks(packId, packCount) {
    const pack = PACKS[packId];
    const pulls = [];

    for (let p = 0; p < packCount; p++) {
      state.pityLegend += 1;
      state.stats.packsOpened += 1;

      const hitLegendPity = state.pityLegend >= LEGEND_PITY_MAX;
      let gotLegendPlus = false;

      for (let s = 0; s < pack.cardsPerPack; s++) {
        const isLast = s === pack.cardsPerPack - 1;
        const forcePity = isLast && hitLegendPity && !gotLegendPlus;
        const card = rollSingleCard(pack, isLast, forcePity);
        if (['Legendary', 'Limited', 'Mythical'].includes(card.rarity)) gotLegendPlus = true;

        const prevCount = state.inventory[card.id] || 0;
        const isNew = prevCount === 0;
        state.inventory[card.id] = prevCount + 1;

        state.stats.cardsPulled += 1;
        if (card.rarity === 'Mythical') state.stats.mythicalsPulled += 1;
        if (card.rarity === 'Limited') state.stats.limitedsPulled += 1;
        if (card.rarity === 'Legendary') state.stats.legendariesPulled += 1;

        const bestPrev = state.stats.bestPullId ? CARD_MAP.get(state.stats.bestPullId) : null;
        if (!bestPrev || RARITIES[card.rarity].order > RARITIES[bestPrev.rarity].order) {
          state.stats.bestPullId = card.id;
        }

        pulls.push({ card, isNew, newTotal: state.inventory[card.id], flipped: false });
      }

      if (gotLegendPlus) state.pityLegend = 0;
    }

    saveState();
    updateTopHud();

    activeSession = { packId, count: packCount, pulls, ripped: false };
    enterPackStage();
  }

  // ==================== UI: NAVIGATION & HUD ====================
  function refreshActiveTabData() {
    const activeBtn = document.querySelector('.nav-btn.active');
    const tab = activeBtn?.dataset.tab || 'gacha';
    if (tab === 'collection') renderCollection();
    if (tab === 'shelf') renderShelf();
    if (tab === 'rank') renderLeaderboard();
    if (tab === 'trade') renderTradeTab();
    if (tab === 'rates') renderRatesAndStats();
  }

  function switchTab(tab) {
    document.querySelectorAll('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.toggle('active', p.id === `tab-${tab}`));
    refreshActiveTabData();
  }

  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  document.getElementById('soundToggleBtn').addEventListener('click', (e) => {
    soundEnabled = !soundEnabled;
    e.currentTarget.textContent = soundEnabled ? '🔊' : '🔇';
    showToast(soundEnabled ? '효과음 켜짐' : '효과음 꺼짐');
  });

  function updateTopHud() {
    const ownedCount = CARDS.filter(c => (state.inventory[c.id] || 0) > 0).length;
    document.getElementById('navCollBadge').textContent = `${ownedCount}/${CARDS.length}`;
    const shelfCount = state.shelf.filter(Boolean).length;
    document.getElementById('navShelfBadge').textContent = `${shelfCount}/9`;

    document.getElementById('legendPityFill').style.width = `${Math.min(100, (state.pityLegend / LEGEND_PITY_MAX) * 100)}%`;
    document.getElementById('legendPityText').textContent = `${state.pityLegend} / ${LEGEND_PITY_MAX} 팩`;
  }

  // ==================== PACK SHOP ====================
  function getPreviewThumbs() {
    return ['dragon_fruit', 'night_blade', 'depth_king_armor']
      .map(id => CARD_MAP.get(id))
      .filter(Boolean);
  }

  function renderPackShop() {
    const grid = document.getElementById('packShopView');
    const packList = Object.values(PACKS);
    grid.classList.toggle('single-pack', packList.length === 1);
    grid.innerHTML = '';

    for (const pack of packList) {
      const thumbs = getPreviewThumbs();
      const cardEl = document.createElement('div');
      cardEl.className = 'pack-card';
      cardEl.innerHTML = `
        <div class="pack-visual" style="border-color:${pack.color}55">
          <div class="shop-visual-rays"></div>
          <span class="pack-badge" style="background:${pack.color}">${esc(pack.badge)}</span>
          <span class="pack-cost-pill">✨ 무료 무제한</span>
          <div class="mini-foil-pack">
            <div class="mini-foil-crimp top"></div>
            <div class="mini-foil-seam"></div>
            <div class="mini-foil-body">
              <div class="mini-foil-shine"></div>
              <div class="mini-foil-crown">👑</div>
              <div class="pack-thumbs">
                ${thumbs.map(t => `<div class="mini-thumb-card"><img src="${esc(t.image)}" alt="${esc(t.name)}" loading="lazy" /></div>`).join('')}
              </div>
              <div class="mini-foil-label">KING LEGACY</div>
              <div class="mini-foil-sub">BOOSTER · 5 CARDS</div>
            </div>
            <div class="mini-foil-crimp bottom"></div>
          </div>
        </div>
        <div class="pack-meta">
          <h3>${esc(pack.name)}</h3>
          <div class="eng">${esc(pack.engName)} · 팩당 ${pack.cardsPerPack}장 (마지막 5번째 카드 확률 대폭 UP!)</div>
          <p>${esc(pack.desc)}</p>
        </div>
        <div class="pack-rate-chips">
          <span class="rate-chip" style="color:var(--mythic)">🔥 신화 ${pack.normalRates.Mythical}% (마지막 ${pack.lastSlotRates.Mythical}% · 천장없음)</span>
          <span class="rate-chip" style="color:var(--limited)">한정 ${pack.normalRates.Limited}% (마지막 ${pack.lastSlotRates.Limited}%)</span>
          <span class="rate-chip" style="color:var(--legend)">전설 ${pack.normalRates.Legendary}% (마지막 ${pack.lastSlotRates.Legendary}%)</span>
          <span class="rate-chip" style="color:var(--epic)">영웅 ${pack.normalRates.Epic}% (마지막 ${pack.lastSlotRates.Epic}%)</span>
        </div>
        <div class="pack-btns single-btn">
          <button class="btn-gold open-1-btn">🎴 카드팩 1개 열기 (5장)</button>
        </div>
      `;
      cardEl.querySelector('.open-1-btn').addEventListener('click', () => openPacks(pack.id, 1));
      grid.appendChild(cardEl);
    }
  }

  // ==================== PACK OPENING STAGE (DRAG TO TEAR + SWIPE STACK) ====================
  const packShopView = document.getElementById('packShopView');
  const packStageView = document.getElementById('packStageView');
  const sealedPackArea = document.getElementById('sealedPackArea');
  const sealedPackCard = document.getElementById('sealedPackCard');
  const foilTopCap = document.getElementById('foilTopCap');
  const packTearTrack = document.getElementById('packTearTrack');
  const tearHandle = document.getElementById('tearHandle');
  const tearSeamGlow = document.getElementById('tearSeamGlow');
  const cardStackArea = document.getElementById('cardStackArea');
  const cardStackPile = document.getElementById('cardStackPile');
  const dealtCardsArea = document.getElementById('dealtCardsArea');
  const pullAgainBtn = document.getElementById('pullAgainBtn');
  const pullSummaryBar = document.getElementById('pullSummaryBar');

  let tearing = false;

  function resetTearUI() {
    tearing = false;
    tearHandle.style.left = '4px';
    tearHandle.setAttribute('aria-valuenow', '0');
    tearSeamGlow.style.width = '0%';
    foilTopCap.classList.remove('torn-off');
    foilTopCap.style.transform = '';
    sealedPackCard.classList.remove('ripping');
  }

  function enterPackStage() {
    const pack = PACKS[activeSession.packId];
    activeSession.stackIdx = 0;
    packShopView.classList.add('hidden');
    packStageView.classList.remove('hidden');

    document.getElementById('stagePackName').textContent = pack.name;
    document.getElementById('stagePackInfo').textContent = '✂️ 절취선을 오른쪽 끝까지 드래그해서 카드 봉지를 뜯으세요!';

    resetTearUI();
    sealedPackArea.classList.remove('hidden');
    cardStackArea.classList.add('hidden');
    cardStackPile.innerHTML = '';
    dealtCardsArea.classList.add('hidden');
    dealtCardsArea.innerHTML = '';
    pullAgainBtn.classList.add('hidden');
    pullSummaryBar.classList.add('hidden');

    document.getElementById('foilBadge').textContent = pack.badge;
    document.getElementById('foilPackTitle').textContent = pack.name;
    document.getElementById('foilPackSub').textContent = `${activeSession.pulls.length} CARDS INSIDE`;
    const thumbs = getPreviewThumbs();
    document.getElementById('foilPreviewThumbs').innerHTML = thumbs
      .map(t => `<div class="foil-mini-card"><img src="${esc(t.image)}" alt="${esc(t.name)}" /></div>`)
      .join('');
  }

  // Drag-to-tear along the foil top track (touch + mouse pointer events)

  function updateTearProgress(clientX) {
    const rect = packTearTrack.getBoundingClientRect();
    const maxTravel = Math.max(40, rect.width - 44);
    const dx = Math.max(0, Math.min(maxTravel, clientX - rect.left - 18));
    const pct = dx / maxTravel;

    tearHandle.style.left = `${4 + dx}px`;
    tearHandle.setAttribute('aria-valuenow', String(Math.round(pct * 100)));
    tearSeamGlow.style.width = `${Math.round(pct * 100)}%`;
    foilTopCap.style.transform = `translate(${pct * 12}px, ${-pct * 16}px) rotate(${-pct * 12}deg)`;

    if (pct >= 0.82 && !activeSession.ripped) {
      tearing = false;
      ripOpenPack();
    }
  }

  packTearTrack.addEventListener('pointerdown', (e) => {
    if (!activeSession || activeSession.ripped) return;
    tearing = true;
    packTearTrack.setPointerCapture(e.pointerId);
    updateTearProgress(e.clientX);
  });
  packTearTrack.addEventListener('pointermove', (e) => {
    if (!tearing || !activeSession || activeSession.ripped) return;
    updateTearProgress(e.clientX);
  });
  function endTearDrag() {
    if (!tearing) return;
    tearing = false;
    if (activeSession && !activeSession.ripped) {
      resetTearUI();
      showToast('✂️ 가위 아이콘을 오른쪽 끝까지 드래그해서 뜯으세요!');
    }
  }
  packTearTrack.addEventListener('pointerup', endTearDrag);
  packTearTrack.addEventListener('pointercancel', endTearDrag);

  function ripOpenPack() {
    if (!activeSession || activeSession.ripped) return;
    activeSession.ripped = true;
    playSfx('rip');
    foilTopCap.classList.add('torn-off');
    sealedPackCard.classList.add('ripping');

    const rect = sealedPackCard.getBoundingClientRect();
    spawnParticles(rect.left + rect.width / 2, rect.top + 40, '#fbbf24', 50);

    setTimeout(() => {
      sealedPackArea.classList.add('hidden');
      renderSwipeStack();
    }, 360);
  }

  function renderSwipeStack() {
    cardStackArea.classList.remove('hidden');
    dealtCardsArea.classList.remove('hidden');
    dealtCardsArea.classList.remove('multi-pack');
    document.getElementById('stagePackInfo').textContent = '카드를 좌우로 드래그해서 한 장씩 넘겨보세요!';
    renderTopStackView();
  }

  function renderTopStackView() {
    const pulls = activeSession.pulls;
    const idx = activeSession.stackIdx;

    if (idx >= pulls.length) {
      finishSwipePack();
      return;
    }

    const isLastCard = idx === pulls.length - 1;
    const counterEl = document.getElementById('stackCounterBadge');
    counterEl.textContent = isLastCard
      ? `🔥 마지막 ${idx + 1} / ${pulls.length} 번째 카드! (고등급 확률 UP!)`
      : `${idx + 1} / ${pulls.length} 번째 카드`;
    document.getElementById('stackHintText').textContent = isLastCard
      ? '🔍 좌클릭 꾹 눌러 옆면 확인 · 마지막 카드를 좌우로 드래그! ◀──▶'
      : '🔍 좌클릭 꾹 눌러 옆면 확인 · 좌우로 드래그해 넘기기! ◀──▶';

    cardStackPile.classList.remove('peeking-stack');
    cardStackPile.innerHTML = '';
    // Render all remaining cards from bottom (pulls.length - 1) up to top (idx) so 3D stack edges match card count
    for (let i = pulls.length - 1; i >= idx; i--) {
      const p = pulls[i];
      const depth = i - idx;
      const isTop = depth === 0;
      const rInfo = RARITIES[p.card.rarity];
      const catInfo = DATA.categories[p.card.category];
      const isHighRarity = ['Legendary', 'Limited', 'Mythical'].includes(p.card.rarity);
      const edgeClass = isHighRarity ? `edge-${esc(p.card.rarity)}` : '';

      const cardEl = document.createElement('div');
      cardEl.className = `stack-card r-border-${esc(p.card.rarity)} ${isTop ? 'is-top' : ''} ${isTop && isLastCard ? 'last-card-special' : ''}`;
      if (!isTop) {
        cardEl.style.transform = `translateY(${depth * 6}px) translateZ(${-depth * 14}px) scale(${1 - depth * 0.03})`;
        cardEl.style.filter = 'brightness(0.85)';
      }

      cardEl.innerHTML = `
        <div class="stack-card-edge ${edgeClass}"></div>
        <div class="swipe-dir-badge left">◀ 넘기기</div>
        <div class="swipe-dir-badge right">넘기기 ▶</div>
        <div class="card-front-top">
          <span class="rarity-tag" style="background:${rInfo.color}">${esc(p.card.rarity)}</span>
          <span class="cat-tag">${catInfo.icon} ${esc(catInfo.ko)}</span>
        </div>
        <div class="card-art-box">
          ${p.isNew ? '<span class="new-ribbon">NEW!</span>' : `<span class="dupe-pill">×${p.newTotal}</span>`}
          <img src="${esc(p.card.image)}" alt="${esc(p.card.name)}" draggable="false" />
        </div>
        <div class="card-front-footer">
          <div class="card-title" title="${esc(p.card.name)}">${esc(p.card.name)}</div>
          <div class="card-sub">${esc(p.card.subType)}</div>
        </div>
      `;

      if (isTop) {
        triggerCardRevealEffects(p.card, cardEl);
        attachSwipeDrag(cardEl, idx);
      }

      cardStackPile.appendChild(cardEl);
    }
  }

  function triggerCardRevealEffects(card, el) {
    const r = card.rarity;
    const rect = cardStackPile.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;

    if (r === 'Mythical') {
      playSfx('mythic');
      spawnParticles(cx, cy, '#ec4899', 65);
      showCutscene(card);
    } else if (r === 'Limited') {
      playSfx('legend');
      spawnParticles(cx, cy, '#06b6d4', 44);
      showCutscene(card);
    } else if (r === 'Legendary') {
      playSfx('legend');
      spawnParticles(cx, cy, '#f59e0b', 36);
      showCutscene(card);
    } else if (r === 'Epic' || r === 'Rare') {
      playSfx('rare');
      spawnParticles(cx, cy, RARITIES[r].color, 18);
    } else {
      playSfx('flip');
    }
  }

  function attachSwipeDrag(cardEl, idx) {
    let dragging = false;
    let startX = 0;
    let curDx = 0;
    const leftBadge = cardEl.querySelector('.swipe-dir-badge.left');
    const rightBadge = cardEl.querySelector('.swipe-dir-badge.right');

    cardEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      dragging = true;
      startX = e.clientX;
      curDx = 0;
      cardEl.classList.add('dragging');
      if (e.button === 0 || e.pointerType !== 'mouse') {
        cardStackPile.classList.add('peeking-stack');
      }
      cardEl.setPointerCapture(e.pointerId);
    });

    cardEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      curDx = e.clientX - startX;
      if (Math.abs(curDx) < 14) return;
      cardStackPile.classList.remove('peeking-stack');
      cardEl.style.transform = `translateX(${curDx}px) rotate(${curDx * 0.06}deg)`;
      leftBadge.style.opacity = curDx < -25 ? String(Math.min(1, (-curDx - 25) / 50)) : '0';
      rightBadge.style.opacity = curDx > 25 ? String(Math.min(1, (curDx - 25) / 50)) : '0';
    });

    function finishDrag() {
      if (!dragging) return;
      dragging = false;
      cardEl.classList.remove('dragging');
      cardStackPile.classList.remove('peeking-stack');
      leftBadge.style.opacity = '0';
      rightBadge.style.opacity = '0';

      if (Math.abs(curDx) >= 70) {
        const dir = curDx > 0 ? 'fly-right' : 'fly-left';
        cardEl.classList.add(dir);
        playSfx('flip');
        appendToRevealedTray(activeSession.pulls[idx]);
        activeSession.stackIdx += 1;
        setTimeout(() => renderTopStackView(), 210);
      } else {
        cardEl.style.transform = '';
      }
    }

    cardEl.addEventListener('pointerup', finishDrag);
    cardEl.addEventListener('pointercancel', finishDrag);
  }

  function appendToRevealedTray(p) {
    const rInfo = RARITIES[p.card.rarity];
    const catInfo = DATA.categories[p.card.category];
    const el = document.createElement('div');
    el.className = `coll-card r-border-${esc(p.card.rarity)}`;
    el.innerHTML = `
      <div class="coll-img-wrap">
        ${p.isNew ? '<span class="new-ribbon">NEW!</span>' : `<span class="count-badge">×${p.newTotal}</span>`}
        <img src="${esc(p.card.image)}" alt="${esc(p.card.name)}" />
      </div>
      <div class="coll-name" title="${esc(p.card.name)}">${esc(p.card.name)}</div>
      <div class="coll-sub">
        <span style="color:${rInfo.color};font-weight:800">${esc(p.card.rarity)}</span>
        <span>${catInfo.icon} ${esc(catInfo.ko)}</span>
      </div>
    `;
    el.addEventListener('click', () => openDetailModal(p.card.id));
    dealtCardsArea.appendChild(el);
  }

  function finishSwipePack() {
    cardStackArea.classList.add('hidden');
    document.getElementById('stagePackInfo').textContent = '카드팩 개봉 완료! 카드를 눌러 상세 정보를 확인하세요.';
    pullAgainBtn.classList.remove('hidden');
    pullAgainBtn.textContent = '🎴 1팩 더 뽑기';

    const newCount = activeSession.pulls.filter(p => p.isNew).length;
    const countsByR = {};
    for (const p of activeSession.pulls) {
      countsByR[p.card.rarity] = (countsByR[p.card.rarity] || 0) + 1;
    }
    const badges = Object.entries(countsByR).map(([r, n]) =>
      `<span class="rate-chip" style="color:${RARITIES[r].color}">${r} ×${n}</span>`
    ).join('');

    pullSummaryBar.innerHTML = `
      <div><strong>개봉 완료!</strong> 신규 획득 <strong>${newCount}장</strong> · 총 ${activeSession.pulls.length}장</div>
      <div style="display:flex;gap:6px;flex-wrap:wrap">${badges}</div>
    `;
    pullSummaryBar.classList.remove('hidden');
  }

  pullAgainBtn.addEventListener('click', () => {
    if (!activeSession) return;
    openPacks(activeSession.packId, 1);
  });

  document.getElementById('backToShopBtn').addEventListener('click', () => {
    packStageView.classList.add('hidden');
    packShopView.classList.remove('hidden');
  });

  // ==================== FRIENDS RANKING ====================
  async function renderLeaderboard() {
    const listBox = document.getElementById('leaderboardList');
    const localShare = document.getElementById('localRankShareBox');
    let rows = [];

    if (serverOnline) {
      localShare.classList.add('hidden');
      document.getElementById('rankModeDesc').textContent = '실시간 서버에 로그인·등록된 모든 친구들의 수집 랭킹입니다.';
      try {
        const data = await apiFetch('/api/leaderboard');
        rows = data.leaderboard || [];
      } catch (e) {
        listBox.innerHTML = `<p class="muted">랭킹을 불러오지 못했습니다: ${esc(e.message)}</p>`;
        return;
      }
    } else {
      localShare.classList.remove('hidden');
      document.getElementById('rankModeDesc').textContent = '로컬/정적 모드: 이 브라우저의 계정들과 등록한 친구 랭크 코드 순위입니다.';
      const map = new Map();
      const accs = loadJson(LOCAL_ACCOUNTS_KEY, {});
      for (const acc of Object.values(accs)) {
        const sum = computeSummary(acc.username, acc.save?.inventory, acc.save?.shelf, acc.save?.stats);
        map.set(sum.username.toLowerCase(), sum);
      }
      const friends = loadJson(FRIEND_RANKS_KEY, {});
      for (const fr of Object.values(friends)) {
        map.set(fr.username.toLowerCase(), fr);
      }
      if (!currentUser) {
        const guest = computeSummary('나 (게스트)', state.inventory, state.shelf, state.stats);
        map.set('__guest__', guest);
      }
      rows = Array.from(map.values()).sort((a, b) => b.score - a.score || b.ownedCount - a.ownedCount);
    }

    if (rows.length === 0) {
      listBox.innerHTML = `<div class="muted" style="padding:24px;text-align:center;">아직 랭킹에 등록된 유저가 없습니다. 상단의 <strong>[👤 로그인]</strong>으로 계정을 만들어 1등을 차지해보세요!</div>`;
      return;
    }

    listBox.innerHTML = '';
    rows.forEach((u, idx) => {
      const rank = idx + 1;
      const medal = rank === 1 ? '🥇' : rank === 2 ? '🥈' : rank === 3 ? '🥉' : `#${rank}`;
      const isMe = currentUser && u.username.toLowerCase() === currentUser.username.toLowerCase();
      const featCard = u.featuredCardId ? CARD_MAP.get(u.featuredCardId) : null;

      const el = document.createElement('div');
      el.className = `rank-row ${isMe ? 'me' : ''} ${rank === 1 ? 'top-1' : ''}`;
      el.innerHTML = `
        <div class="rank-num">${medal}</div>
        <div class="rank-thumb">
          ${featCard ? `<img src="${esc(featCard.image)}" alt="" />` : '<span>👑</span>'}
        </div>
        <div class="rank-info">
          <div class="rank-name">
            <span>${esc(u.username)}</span>
            ${isMe ? '<span class="pill">나</span>' : ''}
          </div>
          <div class="rank-badges">
            <span>📖 도감 ${u.ownedCount}/${u.totalCards}</span>
            <span style="color:var(--mythic)">🔥 신화 ${u.mythicals}</span>
            <span style="color:var(--limited)">❄️ 한정 ${u.limiteds}</span>
            <span style="color:var(--legend)">🌟 전설 ${u.legendaries}</span>
            <span>🎴 ${u.packsOpened}팩</span>
          </div>
        </div>
        <div class="rank-score-col">
          <strong>${u.score.toLocaleString()}점</strong>
          <span>수집 점수</span>
        </div>
      `;
      listBox.appendChild(el);
    });
  }

  document.getElementById('refreshRankBtn').addEventListener('click', renderLeaderboard);

  document.getElementById('copyRankCodeBtn').addEventListener('click', async () => {
    const name = currentUser?.username || prompt('랭킹에 표시할 내 닉네임을 입력하세요:', '내친구') || '플레이어';
    const sum = computeSummary(name.trim(), state.inventory, state.shelf, state.stats);
    const code = 'KG-RANK-' + btoa(unescape(encodeURIComponent(JSON.stringify(sum))));
    try {
      await navigator.clipboard.writeText(code);
      showToast('📋 내 랭크 코드가 복사되었습니다! 친구에게 보내보세요.');
    } catch {
      prompt('아래 랭크 코드를 복사하세요:', code);
    }
  });

  document.getElementById('addFriendRankBtn').addEventListener('click', () => {
    const raw = document.getElementById('friendRankCodeInput').value.trim();
    if (!raw.startsWith('KG-RANK-')) return showToast('올바른 친구 랭크 코드(KG-RANK-...)가 아닙니다.');
    try {
      const json = decodeURIComponent(escape(atob(raw.slice(8))));
      const sum = JSON.parse(json);
      if (!sum || !sum.username) throw new Error('Invalid');
      const friends = loadJson(FRIEND_RANKS_KEY, {});
      friends[sum.username.toLowerCase()] = sum;
      localStorage.setItem(FRIEND_RANKS_KEY, JSON.stringify(friends));
      document.getElementById('friendRankCodeInput').value = '';
      renderLeaderboard();
      showToast(`🥇 '${sum.username}' 친구를 랭킹에 등록했습니다!`);
    } catch {
      showToast('❌ 랭크 코드를 해석할 수 없습니다.');
    }
  });

  // ==================== CARD TRADING ====================
  const tradeOfferSelect = document.getElementById('tradeOfferSelect');
  const tradeWantSelect = document.getElementById('tradeWantSelect');

  function updateTradeFormSelectors() {
    const ownedCards = CARDS
      .filter(c => (state.inventory[c.id] || 0) > 0)
      .sort((a, b) => RARITIES[b.rarity].order - RARITIES[a.rarity].order || a.name.localeCompare(b.name));

    tradeOfferSelect.innerHTML = ownedCards.length > 0
      ? ownedCards.map(c => `<option value="${esc(c.id)}">[${c.rarity}] ${esc(c.name)} (보유 ×${state.inventory[c.id]})</option>`).join('')
      : '<option value="">보유한 카드가 없습니다</option>';

    const allSorted = [...CARDS].sort((a, b) => RARITIES[b.rarity].order - RARITIES[a.rarity].order || a.name.localeCompare(b.name));
    tradeWantSelect.innerHTML = `<option value="">🎁 무료 선물하기 (대가 없음)</option>` +
      allSorted.map(c => `<option value="${esc(c.id)}">[${c.rarity}] ${esc(c.name)}</option>`).join('');

    updateTradePreviews();
  }

  function updateTradePreviews() {
    const offerCard = CARD_MAP.get(tradeOfferSelect.value);
    const wantCard = CARD_MAP.get(tradeWantSelect.value);

    document.getElementById('tradeOfferPreview').innerHTML = offerCard
      ? `<img src="${esc(offerCard.image)}" alt="" /><div><strong>${esc(offerCard.name)}</strong><div style="font-size:11px;color:${RARITIES[offerCard.rarity].color}">${offerCard.rarity} · 보유 ×${state.inventory[offerCard.id] || 0}</div></div>`
      : '<span class="muted">먼저 카드팩에서 카드를 뽑아주세요!</span>';

    document.getElementById('tradeWantPreview').innerHTML = wantCard
      ? `<img src="${esc(wantCard.image)}" alt="" /><div><strong>${esc(wantCard.name)}</strong><div style="font-size:11px;color:${RARITIES[wantCard.rarity].color}">${wantCard.rarity}</div></div>`
      : '<span class="muted">🎁 대가 없이 친구에게 선물로 보냅니다.</span>';
  }

  tradeOfferSelect.addEventListener('change', updateTradePreviews);
  tradeWantSelect.addEventListener('change', updateTradePreviews);

  async function renderTradeTab() {
    updateTradeFormSelectors();
    const offlineBox = document.getElementById('offlineTradeCodeBox');
    offlineBox.classList.toggle('hidden', serverOnline);

    const listBox = document.getElementById('tradeListBox');
    let trades = [];

    if (serverOnline) {
      document.getElementById('tradeModeDesc').textContent = '실시간 서버 거래소입니다. 로그인 후 카드를 등록하거나 다른 친구의 카드를 즉시 교환하세요!';
      try {
        const data = await apiFetch('/api/trades');
        trades = data.trades || [];
      } catch (e) {
        listBox.innerHTML = `<p class="muted">거래 목록 로드 실패: ${esc(e.message)}</p>`;
        return;
      }
    } else {
      document.getElementById('tradeModeDesc').textContent = '로컬/정적 모드: 같은 브라우저 계정 간 거래 또는 아래 P2P 선물 코드로 친구와 카드를 주고받을 수 있습니다.';
      trades = loadJson(LOCAL_TRADES_KEY, []).filter(t => t.status === 'open');
    }

    if (trades.length === 0) {
      listBox.innerHTML = '<div class="muted" style="padding:24px;text-align:center;">현재 등록된 거래가 없습니다. 왼쪽에서 카드를 올려보세요!</div>';
      return;
    }

    listBox.innerHTML = '';
    for (const tr of trades) {
      const offerC = CARD_MAP.get(tr.offerCardId);
      const wantC = tr.wantCardId ? CARD_MAP.get(tr.wantCardId) : null;
      if (!offerC) continue;

      const isMine = currentUser && tr.fromUser.toLowerCase() === currentUser.username.toLowerCase();
      const el = document.createElement('div');
      el.className = 'trade-item';
      el.innerHTML = `
        <div class="trade-item-head">
          <span>등록자: <strong style="color:#fff">${esc(tr.fromUser)}</strong></span>
          <span>${tr.targetUser ? `🎯 지정: ${esc(tr.targetUser)}` : '🌐 전체 공개'}</span>
        </div>
        <div class="trade-pair">
          <div class="trade-side">
            <img src="${esc(offerC.image)}" alt="" />
            <div class="trade-side-meta">
              <div>${esc(offerC.name)}</div>
              <span style="color:${RARITIES[offerC.rarity].color}">${offerC.rarity}</span>
            </div>
          </div>
          <div class="trade-arrow">⇄</div>
          <div class="trade-side">
            ${wantC
              ? `<img src="${esc(wantC.image)}" alt="" /><div class="trade-side-meta"><div>${esc(wantC.name)}</div><span style="color:${RARITIES[wantC.rarity].color}">${wantC.rarity}</span></div>`
              : `<div class="trade-side-meta"><div>🎁 무료 선물</div><span style="color:#6ee7b7">조건 없음</span></div>`}
          </div>
        </div>
        <div class="trade-actions">
          ${isMine
            ? `<button class="btn-ghost btn-sm cancel-trade-btn">❌ 거래 취소</button>`
            : `<button class="btn-gold btn-sm accept-trade-btn">${wantC ? '🤝 교환하기' : '🎁 선물 받기'}</button>`}
        </div>
      `;

      const cancelBtn = el.querySelector('.cancel-trade-btn');
      if (cancelBtn) cancelBtn.addEventListener('click', () => cancelTrade(tr.id));
      const acceptBtn = el.querySelector('.accept-trade-btn');
      if (acceptBtn) acceptBtn.addEventListener('click', () => acceptTrade(tr.id));

      listBox.appendChild(el);
    }
  }

  document.getElementById('refreshTradesBtn').addEventListener('click', renderTradeTab);

  document.getElementById('createTradeBtn').addEventListener('click', async () => {
    if (!currentUser) {
      openAuthModal('login');
      return showToast('거래를 등록하려면 먼저 로그인하세요!');
    }
    const offerCardId = tradeOfferSelect.value;
    const wantCardId = tradeWantSelect.value || null;
    const targetUsername = document.getElementById('tradeTargetInput').value.trim();

    if (!offerCardId || (state.inventory[offerCardId] || 0) < 1) {
      return showToast('보낼 보유 카드를 선택하세요!');
    }

    try {
      if (serverOnline) {
        const data = await apiFetch('/api/trade/create', {
          method: 'POST',
          body: JSON.stringify({ offerCardId, wantCardId, targetUsername })
        });
        state.inventory = data.inventory;
        state.shelf = data.shelf;
        persistLocalSaveOnly();
      } else {
        const accs = loadJson(LOCAL_ACCOUNTS_KEY, {});
        if (targetUsername && !accs[targetUsername.toLowerCase()]) {
          return showToast(`로컬 계정 '${targetUsername}'을 찾을 수 없습니다. (다른 기기 친구에게는 아래 선물 코드를 사용하세요!)`);
        }
        state.inventory[offerCardId] -= 1;
        if (state.inventory[offerCardId] <= 0) delete state.inventory[offerCardId];
        saveState();
        const trades = loadJson(LOCAL_TRADES_KEY, []);
        trades.unshift({
          id: Math.random().toString(36).slice(2, 10),
          fromUser: currentUser.username,
          targetUser: targetUsername ? accs[targetUsername.toLowerCase()].username : null,
          offerCardId,
          wantCardId,
          status: 'open',
          createdAt: Date.now()
        });
        localStorage.setItem(LOCAL_TRADES_KEY, JSON.stringify(trades));
      }
      updateTopHud();
      renderTradeTab();
      showToast('📤 거래소가 성공적으로 등록되었습니다!');
    } catch (err) {
      showToast('❌ ' + err.message);
    }
  });

  async function acceptTrade(tradeId) {
    if (!currentUser) {
      openAuthModal('login');
      return showToast('거래를 수락하려면 먼저 로그인하세요!');
    }
    try {
      if (serverOnline) {
        const data = await apiFetch('/api/trade/accept', {
          method: 'POST',
          body: JSON.stringify({ tradeId })
        });
        state.inventory = data.inventory;
        state.shelf = data.shelf;
        persistLocalSaveOnly();
        const received = CARD_MAP.get(data.receivedCardId);
        showToast(`🤝 거래 완료! [${received.name}] 카드를 획득했습니다!`);
      } else {
        const trades = loadJson(LOCAL_TRADES_KEY, []);
        const tr = trades.find(t => t.id === tradeId && t.status === 'open');
        if (!tr) return showToast('이미 완료된 거래입니다.');
        if (tr.targetUser && tr.targetUser.toLowerCase() !== currentUser.username.toLowerCase()) {
          return showToast(`'${tr.targetUser}'님에게 지정된 거래입니다.`);
        }
        if (tr.wantCardId && (state.inventory[tr.wantCardId] || 0) < 1) {
          return showToast(`교환에 필요한 '${CARD_MAP.get(tr.wantCardId).name}' 카드가 없습니다!`);
        }
        const accs = loadJson(LOCAL_ACCOUNTS_KEY, {});
        const seller = accs[tr.fromUser.toLowerCase()];
        if (tr.wantCardId) {
          state.inventory[tr.wantCardId] -= 1;
          if (state.inventory[tr.wantCardId] <= 0) delete state.inventory[tr.wantCardId];
          if (seller) seller.save.inventory[tr.wantCardId] = (seller.save.inventory[tr.wantCardId] || 0) + 1;
        }
        state.inventory[tr.offerCardId] = (state.inventory[tr.offerCardId] || 0) + 1;
        tr.status = 'completed';
        localStorage.setItem(LOCAL_TRADES_KEY, JSON.stringify(trades));
        localStorage.setItem(LOCAL_ACCOUNTS_KEY, JSON.stringify(accs));
        saveState();
        showToast(`🤝 거래 완료! [${CARD_MAP.get(tr.offerCardId).name}] 획득!`);
      }
      updateTopHud();
      renderTradeTab();
    } catch (err) {
      showToast('❌ ' + err.message);
    }
  }

  async function cancelTrade(tradeId) {
    try {
      if (serverOnline) {
        const data = await apiFetch('/api/trade/cancel', {
          method: 'POST',
          body: JSON.stringify({ tradeId })
        });
        state.inventory = data.inventory;
        state.shelf = data.shelf;
        persistLocalSaveOnly();
      } else {
        const trades = loadJson(LOCAL_TRADES_KEY, []);
        const tr = trades.find(t => t.id === tradeId && t.status === 'open');
        if (!tr) return;
        tr.status = 'cancelled';
        state.inventory[tr.offerCardId] = (state.inventory[tr.offerCardId] || 0) + 1;
        localStorage.setItem(LOCAL_TRADES_KEY, JSON.stringify(trades));
        saveState();
      }
      updateTopHud();
      renderTradeTab();
      showToast('거래가 취소되어 카드가 반환되었습니다.');
    } catch (err) {
      showToast('❌ ' + err.message);
    }
  }

  // Offline / GitHub Pages P2P Gift Code
  document.getElementById('genGiftCodeBtn').addEventListener('click', async () => {
    const cardId = tradeOfferSelect.value;
    if (!cardId || (state.inventory[cardId] || 0) < 1) return showToast('보낼 카드를 선택하세요!');
    const card = CARD_MAP.get(cardId);
    state.inventory[cardId] -= 1;
    if (state.inventory[cardId] <= 0) delete state.inventory[cardId];
    saveState();
    updateTopHud();
    updateTradeFormSelectors();

    const payload = { from: currentUser?.username || '친구', cardId, nonce: Date.now() };
    const code = 'KG-GIFT-' + btoa(unescape(encodeURIComponent(JSON.stringify(payload))));
    const box = document.getElementById('tradeCodeIO');
    box.value = code;
    try {
      await navigator.clipboard.writeText(code);
      showToast(`🎁 [${card.name}] 선물 코드가 복사되었습니다!`);
    } catch {
      box.select();
      showToast(`🎁 [${card.name}] 선물 코드가 생성되었습니다!`);
    }
  });

  document.getElementById('claimGiftCodeBtn').addEventListener('click', () => {
    const raw = document.getElementById('tradeCodeIO').value.trim();
    if (!raw.startsWith('KG-GIFT-')) return showToast('올바른 선물 코드(KG-GIFT-...)를 입력하세요.');
    const usedKey = 'king_legacy_used_gifts';
    const used = loadJson(usedKey, []);
    if (used.includes(raw)) return showToast('이미 수령한 선물 코드입니다!');
    try {
      const payload = JSON.parse(decodeURIComponent(escape(atob(raw.slice(8)))));
      const card = CARD_MAP.get(payload.cardId);
      if (!card) throw new Error('Invalid card');
      used.push(raw);
      localStorage.setItem(usedKey, JSON.stringify(used));
      state.inventory[card.id] = (state.inventory[card.id] || 0) + 1;
      saveState();
      updateTopHud();
      renderTradeTab();
      showToast(`🎁 ${payload.from}님의 선물 [${card.name}]을(를) 받았습니다!`);
    } catch {
      showToast('❌ 선물 코드를 읽을 수 없습니다.');
    }
  });

  // ==================== COLLECTION & INVENTORY ====================
  document.querySelectorAll('#catFilters .chip').forEach(ch => {
    ch.addEventListener('click', () => {
      document.querySelectorAll('#catFilters .chip').forEach(c => c.classList.remove('active'));
      ch.classList.add('active');
      collFilter.cat = ch.dataset.cat;
      renderCollection();
    });
  });

  document.querySelectorAll('#rarityFilters .chip').forEach(ch => {
    ch.addEventListener('click', () => {
      document.querySelectorAll('#rarityFilters .chip').forEach(c => c.classList.remove('active'));
      ch.classList.add('active');
      collFilter.rarity = ch.dataset.rarity;
      renderCollection();
    });
  });

  document.getElementById('ownedFilter').addEventListener('change', (e) => {
    collFilter.owned = e.target.value;
    renderCollection();
  });
  document.getElementById('sortSelect').addEventListener('change', (e) => {
    collFilter.sort = e.target.value;
    renderCollection();
  });
  document.getElementById('searchInput').addEventListener('input', (e) => {
    collFilter.search = e.target.value.trim().toLowerCase();
    renderCollection();
  });

  function renderCollection() {
    let ownedTotal = 0, ownedFruit = 0, ownedWeapon = 0, ownedAcc = 0, power = 0;
    for (const c of CARDS) {
      const n = state.inventory[c.id] || 0;
      if (n > 0) {
        ownedTotal++;
        if (c.category === 'fruit') ownedFruit++;
        if (c.category === 'weapon') ownedWeapon++;
        if (c.category === 'accessory') ownedAcc++;
        power += RARITIES[c.rarity].powerBase * (1 + Math.min(n - 1, 5) * 0.1);
      }
    }

    document.getElementById('collTotal').textContent = `${ownedTotal} / ${CARDS.length} (${Math.round((ownedTotal / CARDS.length) * 100)}%)`;
    document.getElementById('collFruit').textContent = `${ownedFruit} / 45`;
    document.getElementById('collWeapon').textContent = `${ownedWeapon} / 61`;
    document.getElementById('collAcc').textContent = `${ownedAcc} / 78`;
    document.getElementById('collPower').textContent = Math.round(power).toLocaleString();

    let list = CARDS.filter(c => {
      if (collFilter.cat !== 'all' && c.category !== collFilter.cat) return false;
      if (collFilter.rarity !== 'all' && c.rarity !== collFilter.rarity) return false;
      const n = state.inventory[c.id] || 0;
      if (collFilter.owned === 'owned' && n === 0) return false;
      if (collFilter.owned === 'missing' && n > 0) return false;
      if (collFilter.search && !c.name.toLowerCase().includes(collFilter.search) && !c.subType.toLowerCase().includes(collFilter.search)) return false;
      return true;
    });

    list.sort((a, b) => {
      if (collFilter.sort === 'rarity-desc') {
        const d = RARITIES[b.rarity].order - RARITIES[a.rarity].order;
        return d !== 0 ? d : a.name.localeCompare(b.name);
      }
      if (collFilter.sort === 'rarity-asc') {
        const d = RARITIES[a.rarity].order - RARITIES[b.rarity].order;
        return d !== 0 ? d : a.name.localeCompare(b.name);
      }
      if (collFilter.sort === 'count-desc') {
        const d = (state.inventory[b.id] || 0) - (state.inventory[a.id] || 0);
        return d !== 0 ? d : RARITIES[b.rarity].order - RARITIES[a.rarity].order;
      }
      return a.name.localeCompare(b.name);
    });

    const grid = document.getElementById('collectionGrid');
    grid.innerHTML = '';
    for (const c of list) {
      const n = state.inventory[c.id] || 0;
      const rInfo = RARITIES[c.rarity];
      const catInfo = DATA.categories[c.category];
      const el = document.createElement('div');
      el.className = `coll-card r-border-${c.rarity} ${n === 0 ? 'unowned' : ''}`;
      el.innerHTML = `
        <div class="coll-img-wrap">
          <img src="${esc(c.image)}" alt="${esc(c.name)}" loading="lazy" />
          ${n > 0 ? `<span class="count-badge">×${n}</span>` : ''}
        </div>
        <div class="coll-name" title="${esc(c.name)}">${esc(c.name)}</div>
        <div class="coll-sub">
          <span style="color:${rInfo.color};font-weight:800">${esc(c.rarity)}</span>
          <span>${catInfo.icon} ${esc(catInfo.ko)}</span>
        </div>
      `;
      el.addEventListener('click', () => openDetailModal(c.id));
      grid.appendChild(el);
    }
  }

  // ==================== 9-SLOT SHOWCASE SHELF ====================
  const shelfPickerModal = document.getElementById('shelfPickerModal');

  function renderShelf() {
    const grid = document.getElementById('shelfGrid');
    grid.innerHTML = '';
    for (let i = 0; i < 9; i++) {
      const cardId = state.shelf[i];
      const c = cardId && (state.inventory[cardId] || 0) > 0 ? CARD_MAP.get(cardId) : null;
      const slot = document.createElement('div');
      if (c) {
        const rInfo = RARITIES[c.rarity];
        slot.className = `shelf-slot filled r-border-${c.rarity}`;
        slot.innerHTML = `
          <span class="slot-num">#${i + 1}</span>
          <img src="${esc(c.image)}" alt="${esc(c.name)}" />
          <div class="slot-name">${esc(c.name)}</div>
          <div class="slot-rarity" style="color:${rInfo.color}">${esc(c.rarity)} (${rInfo.ko})</div>
        `;
      } else {
        slot.className = 'shelf-slot';
        slot.innerHTML = `
          <span class="slot-num">#${i + 1}</span>
          <div class="slot-empty-icon">➕</div>
          <div class="slot-empty-txt">카드 배치하기</div>
        `;
      }
      slot.addEventListener('click', () => openShelfPicker(i));
      grid.appendChild(slot);
    }
  }

  function openShelfPicker(slotIdx) {
    activeShelfSlot = slotIdx;
    document.getElementById('shelfPickerSlotNum').textContent = slotIdx + 1;
    document.getElementById('shelfSearchInput').value = '';
    renderShelfPickerGrid('');
    shelfPickerModal.classList.remove('hidden');
  }

  function renderShelfPickerGrid(query) {
    const grid = document.getElementById('shelfPickerGrid');
    const q = query.trim().toLowerCase();
    const owned = CARDS
      .filter(c => (state.inventory[c.id] || 0) > 0 && (!q || c.name.toLowerCase().includes(q)))
      .sort((a, b) => RARITIES[b.rarity].order - RARITIES[a.rarity].order || a.name.localeCompare(b.name));

    if (owned.length === 0) {
      grid.innerHTML = '<p class="muted" style="grid-column:1/-1;padding:20px;text-align:center;">배치할 수 있는 보유 카드가 없습니다. 먼저 카드팩을 열어보세요!</p>';
      return;
    }

    grid.innerHTML = '';
    for (const c of owned) {
      const rInfo = RARITIES[c.rarity];
      const el = document.createElement('div');
      el.className = `coll-card r-border-${c.rarity}`;
      el.innerHTML = `
        <div class="coll-img-wrap">
          <img src="${esc(c.image)}" alt="${esc(c.name)}" />
          <span class="count-badge">×${state.inventory[c.id]}</span>
        </div>
        <div class="coll-name">${esc(c.name)}</div>
        <div class="coll-sub"><span style="color:${rInfo.color};font-weight:800">${esc(c.rarity)}</span></div>
      `;
      el.addEventListener('click', () => {
        state.shelf[activeShelfSlot] = c.id;
        saveState();
        updateTopHud();
        renderShelf();
        shelfPickerModal.classList.add('hidden');
        showToast(`🏆 #${activeShelfSlot + 1} 진열대에 ${c.name} 배치 완료!`);
      });
      grid.appendChild(el);
    }
  }

  document.getElementById('shelfSearchInput').addEventListener('input', (e) => renderShelfPickerGrid(e.target.value));
  document.getElementById('clearShelfSlotBtn').addEventListener('click', () => {
    if (activeShelfSlot === null) return;
    state.shelf[activeShelfSlot] = null;
    saveState();
    updateTopHud();
    renderShelf();
    shelfPickerModal.classList.add('hidden');
  });
  document.getElementById('closeShelfPickerBtn').addEventListener('click', () => shelfPickerModal.classList.add('hidden'));
  document.getElementById('shelfPickerBackdrop').addEventListener('click', () => shelfPickerModal.classList.add('hidden'));

  document.getElementById('autoFillShelfBtn').addEventListener('click', () => {
    const owned = CARDS
      .filter(c => (state.inventory[c.id] || 0) > 0)
      .sort((a, b) => RARITIES[b.rarity].order - RARITIES[a.rarity].order || (state.inventory[b.id] - state.inventory[a.id]));
    state.shelf = Array.from({ length: 9 }, (_, i) => owned[i]?.id || null);
    saveState();
    updateTopHud();
    renderShelf();
    showToast('✨ 보유 카드 중 최고 등급 9장을 자동 배치했습니다!');
  });

  // ==================== RATES, STATS & TRANSFER CODE ====================
  function renderRatesAndStats() {
    const container = document.getElementById('ratesTableContainer');
    container.innerHTML = '';

    for (const pack of Object.values(PACKS)) {
      const block = document.createElement('div');
      block.className = 'pack-rate-block';

      const rows = Object.keys(RARITIES).reverse().map(r => {
        const poolCount = getPackPool(pack, r).length;
        const norm = pack.normalRates[r] || 0;
        const last = pack.lastSlotRates[r] || 0;
        const perItemNorm = poolCount > 0 && norm > 0 ? (norm / poolCount).toFixed(4) + '%' : '-';
        const perItemLast = poolCount > 0 && last > 0 ? (last / poolCount).toFixed(4) + '%' : '-';
        return `
          <tr>
            <td><strong style="color:${RARITIES[r].color}">${r} (${RARITIES[r].ko})</strong></td>
            <td>${poolCount}종</td>
            <td>${norm.toFixed(2)}% <span class="muted">(개당 ${perItemNorm})</span></td>
            <td>${last.toFixed(2)}% <span class="muted">(개당 ${perItemLast})</span></td>
          </tr>
        `;
      }).join('');

      block.innerHTML = `
        <h3>${esc(pack.name)} <span class="muted">(무료 무제한 / ${pack.cardsPerPack}장 · 총 ${CARDS.length}종)</span></h3>
        <table class="rate-table">
          <thead>
            <tr>
              <th>등급</th>
              <th>포함 카드</th>
              <th>1~4번째 카드 확률</th>
              <th>5번째 보장 카드 확률</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table>
      `;
      container.appendChild(block);
    }

    const bestCard = state.stats.bestPullId ? CARD_MAP.get(state.stats.bestPullId) : null;
    const statsBox = document.getElementById('playerStatsBox');
    statsBox.innerHTML = `
      <div class="stat-row"><span>총 개봉한 카드팩</span><strong>${state.stats.packsOpened.toLocaleString()} 팩</strong></div>
      <div class="stat-row"><span>총 뽑은 카드 수</span><strong>${state.stats.cardsPulled.toLocaleString()} 장</strong></div>
      <div class="stat-row"><span>신화(Mythical) 획득</span><strong style="color:var(--mythic)">${state.stats.mythicalsPulled} 회</strong></div>
      <div class="stat-row"><span>한정(Limited) 획득</span><strong style="color:var(--limited)">${state.stats.limitedsPulled} 회</strong></div>
      <div class="stat-row"><span>전설(Legendary) 획득</span><strong style="color:var(--legend)">${state.stats.legendariesPulled} 회</strong></div>
      <div class="stat-row"><span>최고 등급 획득 카드</span><strong>${bestCard ? `${esc(bestCard.name)} (${bestCard.rarity})` : '없음'}</strong></div>
    `;
  }

  document.getElementById('exportCodeBtn').addEventListener('click', async () => {
    const payload = JSON.stringify(state);
    const code = btoa(unescape(encodeURIComponent(payload)));
    const box = document.getElementById('transferCodeInput');
    box.value = code;
    try {
      await navigator.clipboard.writeText(code);
      showToast('🔑 인계 코드가 클립보드에 복사되었습니다!');
    } catch {
      box.select();
      showToast('🔑 아래 입력창에 인계 코드가 생성되었습니다. 직접 복사하세요!');
    }
  });

  document.getElementById('importCodeBtn').addEventListener('click', () => {
    const code = document.getElementById('transferCodeInput').value.trim();
    if (!code) return showToast('인계 코드를 먼저 붙여넣으세요!');
    try {
      const json = decodeURIComponent(escape(atob(code)));
      const parsed = JSON.parse(json);
      if (!parsed || typeof parsed.inventory !== 'object') throw new Error('Invalid');
      state = {
        ...defaultState(),
        ...parsed,
        shelf: Array.isArray(parsed.shelf) && parsed.shelf.length === 9 ? parsed.shelf : Array(9).fill(null),
        stats: { ...defaultState().stats, ...(parsed.stats || {}) }
      };
      saveState();
      updateTopHud();
      renderRatesAndStats();
      showToast('📥 인계 코드 불러오기 완료!');
    } catch {
      showToast('❌ 올바르지 않은 인계 코드입니다.');
    }
  });

  document.getElementById('resetSaveBtn').addEventListener('click', () => {
    if (!confirm('정말로 모든 도감과 선반 데이터를 초기화하시겠습니까?')) return;
    state = defaultState();
    saveState();
    updateTopHud();
    renderCollection();
    renderShelf();
    renderRatesAndStats();
    showToast('데이터가 초기화되었습니다.');
  });

  // ==================== DETAIL MODAL ====================
  const detailModal = document.getElementById('detailModal');
  const modalHoloCard = document.getElementById('modalHoloCard');

  function openDetailModal(cardId) {
    const c = CARD_MAP.get(cardId);
    if (!c) return;
    const rInfo = RARITIES[c.rarity];
    const catInfo = DATA.categories[c.category];
    const count = state.inventory[c.id] || 0;

    document.getElementById('modalImg').src = c.image;
    document.getElementById('modalImg').alt = c.name;
    modalHoloCard.className = `holo-card-3d r-border-${c.rarity}`;

    const rb = document.getElementById('modalRarityBadge');
    rb.textContent = `${c.rarity} (${rInfo.ko})`;
    rb.style.background = rInfo.color;

    document.getElementById('modalCatBadge').textContent = `${catInfo.icon} ${catInfo.ko}`;
    document.getElementById('modalSubBadge').textContent = c.subType || '-';
    document.getElementById('modalTitle').textContent = c.name;
    document.getElementById('modalOwnedInfo').textContent = count > 0 ? `보유 수량: ${count}장` : '미보유 카드 (도감 미등록)';

    document.getElementById('modalDesc').textContent = c.description || '킹 피스(King Legacy)의 아이템입니다.';
    document.getElementById('modalStats').textContent = c.stats || '특수 효과 없음';

    const ratesHtml = Object.values(PACKS).map(pack => {
      const r1 = getItemRateInSlot(pack, c, false);
      const r2 = getItemRateInSlot(pack, c, true);
      return `<div>• ${esc(pack.name)}: 일반 <strong>${r1.toFixed(4)}%</strong> / 막장 <strong>${r2.toFixed(4)}%</strong></div>`;
    }).join('');
    document.getElementById('modalDropRates').innerHTML = ratesHtml;

    detailModal.classList.remove('hidden');
  }

  function closeModal() {
    detailModal.classList.add('hidden');
  }
  document.getElementById('closeModalBtn').addEventListener('click', closeModal);
  document.getElementById('modalBackdrop').addEventListener('click', closeModal);
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModal();
      shelfPickerModal.classList.add('hidden');
      authModal.classList.add('hidden');
      cutsceneOverlay.classList.add('hidden');
    }
  });

  modalHoloCard.addEventListener('mousemove', (e) => {
    const r = modalHoloCard.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - 0.5;
    const y = (e.clientY - r.top) / r.height - 0.5;
    modalHoloCard.style.transform = `rotateY(${x * 22}deg) rotateX(${-y * 22}deg) scale(1.03)`;
    const glare = modalHoloCard.querySelector('.holo-glare');
    glare.style.background = `radial-gradient(circle at ${(x + 0.5) * 100}% ${(y + 0.5) * 100}%, rgba(255,255,255,0.42), transparent 58%)`;
  });
  modalHoloCard.addEventListener('mouseleave', () => {
    modalHoloCard.style.transform = '';
  });

  // ==================== TOAST ====================
  function showToast(msg) {
    const box = document.getElementById('toastContainer');
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    box.appendChild(el);
    setTimeout(() => el.remove(), 3000);
  }

  // Init
  renderPackShop();
  updateTopHud();
  detectServerAndSession();
})();
