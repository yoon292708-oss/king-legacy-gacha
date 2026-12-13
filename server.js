const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || 3000);
const ROOT_DIR = __dirname;
const DATA_DIR = process.env.GACHA_DATA_DIR || path.join(ROOT_DIR, 'data');
const DB_FILE = path.join(DATA_DIR, 'gacha_db.json');

fs.mkdirSync(DATA_DIR, { recursive: true });

// Load card catalog on server for authoritative score & rarity validation
const cardsFile = fs.readFileSync(path.join(ROOT_DIR, 'data', 'cards.js'), 'utf8');
const sandbox = {};
new Function('window', cardsFile)(sandbox);
const GACHA_DATA = sandbox.KING_GACHA_DATA;
const CARD_MAP = new Map(GACHA_DATA.cards.map(c => [c.id, c]));
const RARITIES = GACHA_DATA.rarities;

function emptyDb() {
  return { users: {}, tokens: {}, trades: [] };
}

function normalizeDb(raw) {
  return {
    users: raw && typeof raw.users === 'object' && raw.users ? raw.users : {},
    tokens: raw && typeof raw.tokens === 'object' && raw.tokens ? raw.tokens : {},
    trades: Array.isArray(raw?.trades) ? raw.trades : []
  };
}

function loadLocalDb() {
  try {
    return normalizeDb(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
  } catch {
    return emptyDb();
  }
}

const UPSTASH_URL = (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/+$/, '');
const UPSTASH_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN || '';
const UPSTASH_KEY = process.env.UPSTASH_DB_KEY || 'king_legacy_gacha_db_v1';
const GH_GIST_ID = process.env.GH_GIST_ID || '';
const GH_GIST_TOKEN = process.env.GH_GIST_TOKEN || '';
const PERSIST_MODE = (UPSTASH_URL && UPSTASH_TOKEN)
  ? 'upstash'
  : (GH_GIST_ID && GH_GIST_TOKEN ? 'gist' : 'ephemeral-file');

let db = loadLocalDb();
let remoteSaveTimer = null;

async function initDb() {
  try {
    if (PERSIST_MODE === 'upstash') {
      const res = await fetch(`${UPSTASH_URL}/get/${encodeURIComponent(UPSTASH_KEY)}`, {
        headers: { Authorization: `Bearer ${UPSTASH_TOKEN}` }
      });
      if (res.ok) {
        const j = await res.json();
        if (j && j.result) {
          db = normalizeDb(JSON.parse(j.result));
          fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
        }
      }
    } else if (PERSIST_MODE === 'gist') {
      const res = await fetch(`https://api.github.com/gists/${GH_GIST_ID}`, {
        headers: {
          Authorization: `Bearer ${GH_GIST_TOKEN}`,
          'User-Agent': 'king-legacy-gacha-server',
          Accept: 'application/vnd.github+json'
        }
      });
      if (res.ok) {
        const j = await res.json();
        const raw = j?.files?.['gacha_db.json']?.content;
        if (raw) {
          db = normalizeDb(JSON.parse(raw));
          fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
        }
      }
    }
  } catch (err) {
    console.warn('[King Legacy Gacha] Remote DB load fallback to local:', err.message);
  }
}

function flushRemoteDb() {
  if (PERSIST_MODE === 'upstash') {
    fetch(`${UPSTASH_URL}/set/${encodeURIComponent(UPSTASH_KEY)}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${UPSTASH_TOKEN}`,
        'Content-Type': 'text/plain; charset=utf-8'
      },
      body: JSON.stringify(db)
    }).catch(err => console.warn('[Upstash save warn]', err.message));
  } else if (PERSIST_MODE === 'gist') {
    fetch(`https://api.github.com/gists/${GH_GIST_ID}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${GH_GIST_TOKEN}`,
        'User-Agent': 'king-legacy-gacha-server',
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ files: { 'gacha_db.json': { content: JSON.stringify(db) } } })
    }).catch(err => console.warn('[Gist save warn]', err.message));
  }
}

function saveDb() {
  fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf8');
  if (PERSIST_MODE !== 'ephemeral-file') {
    clearTimeout(remoteSaveTimer);
    remoteSaveTimer = setTimeout(flushRemoteDb, 400);
  }
}

function userPublicPayload(user) {
  return {
    username: user.username,
    inventory: user.inventory,
    shelf: user.shelf,
    pityLegend: user.pityLegend || 0,
    stats: user.stats
  };
}

function userRestoreProof(user) {
  return {
    username: user.username,
    salt: user.salt,
    pwHash: user.pwHash
  };
}

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function hashPassword(pw, salt) {
  return crypto.scryptSync(pw, salt, 32).toString('hex');
}

function sanitizeInventory(inv) {
  const out = {};
  if (!inv || typeof inv !== 'object') return out;
  for (const [id, cnt] of Object.entries(inv)) {
    if (CARD_MAP.has(id) && Number.isInteger(cnt) && cnt > 0) {
      out[id] = Math.min(cnt, 99999);
    }
  }
  return out;
}

function sanitizeShelf(shelf, inv) {
  if (!Array.isArray(shelf)) return Array(9).fill(null);
  return Array.from({ length: 9 }, (_, i) => {
    const id = shelf[i];
    return id && CARD_MAP.has(id) && (inv[id] || 0) > 0 ? id : null;
  });
}

function computeUserSummary(user) {
  const inv = user.inventory || {};
  let ownedCount = 0;
  let score = 0;
  let mythicals = 0;
  let limiteds = 0;
  let legendaries = 0;
  let bestCard = null;

  for (const [id, cnt] of Object.entries(inv)) {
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

  const featuredId = (user.shelf || []).find(id => id && (inv[id] || 0) > 0) || bestCard?.id || null;

  return {
    username: user.username,
    ownedCount,
    totalCards: GACHA_DATA.cards.length,
    score: Math.round(score),
    mythicals,
    limiteds,
    legendaries,
    packsOpened: user.stats?.packsOpened || 0,
    featuredCardId: featuredId,
    updatedAt: user.updatedAt || user.createdAt
  };
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > 1e6) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(payload);
}

function getAuthUser(req) {
  const auth = req.headers.authorization || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token || !db.tokens[token]) return null;
  const key = db.tokens[token];
  return db.users[key] || null;
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml'
};

function serveStatic(req, res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const safePath = path.normalize(path.join(ROOT_DIR, rel));
  if (!safePath.startsWith(ROOT_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  // Never expose users DB over static HTTP
  if (safePath === DB_FILE || safePath.endsWith('gacha_db.json')) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(safePath, (err, content) => {
    if (err) {
      res.writeHead(404);
      return res.end('Not found');
    }
    const ext = path.extname(safePath).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
    res.end(content);
  });
}

const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = urlObj.pathname;

  if (pathname === '/healthz' || pathname === '/api/health') {
    return sendJson(res, 200, { ok: true, users: Object.keys(db.users).length, persistMode: PERSIST_MODE });
  }

  // ==================== API ROUTES ====================
  if (pathname.startsWith('/api/')) {
    try {
      if (pathname === '/api/register' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        if (!/^[a-zA-Z0-9가-힣_-]{2,16}$/.test(username)) {
          return sendJson(res, 400, { error: '닉네임은 2~16자의 한글/영문/숫자/_/-만 가능합니다.' });
        }
        if (password.length < 3 || password.length > 40) {
          return sendJson(res, 400, { error: '비밀번호는 3자 이상 입력하세요.' });
        }
        const key = username.toLowerCase();
        if (db.users[key]) {
          return sendJson(res, 409, { error: '이미 사용 중인 닉네임입니다.' });
        }

        const salt = crypto.randomBytes(16).toString('hex');
        const inv = sanitizeInventory(body.initialSave?.inventory);
        const shelf = sanitizeShelf(body.initialSave?.shelf, inv);
        const user = {
          key,
          username,
          salt,
          pwHash: hashPassword(password, salt),
          inventory: inv,
          shelf,
          pityLegend: Math.max(0, Math.min(14, Number(body.initialSave?.pityLegend) || 0)),
          stats: {
            packsOpened: Number(body.initialSave?.stats?.packsOpened) || 0,
            cardsPulled: Number(body.initialSave?.stats?.cardsPulled) || 0,
            mythicalsPulled: Number(body.initialSave?.stats?.mythicalsPulled) || 0,
            limitedsPulled: Number(body.initialSave?.stats?.limitedsPulled) || 0,
            legendariesPulled: Number(body.initialSave?.stats?.legendariesPulled) || 0,
            bestPullId: CARD_MAP.has(body.initialSave?.stats?.bestPullId) ? body.initialSave.stats.bestPullId : null
          },
          createdAt: Date.now(),
          updatedAt: Date.now()
        };
        const token = crypto.randomBytes(24).toString('hex');
        db.users[key] = user;
        db.tokens[token] = key;
        saveDb();
        return sendJson(res, 200, {
          token,
          user: userPublicPayload(user),
          restoreProof: userRestoreProof(user)
        });
      }

      if (pathname === '/api/login' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        const key = username.toLowerCase();
        const user = db.users[key];
        if (!user || !safeEqualHex(hashPassword(password, user.salt), user.pwHash)) {
          return sendJson(res, 401, { error: '닉네임 또는 비밀번호가 올바르지 않습니다.' });
        }
        const token = crypto.randomBytes(24).toString('hex');
        db.tokens[token] = key;
        saveDb();
        return sendJson(res, 200, {
          token,
          user: userPublicPayload(user),
          restoreProof: userRestoreProof(user)
        });
      }

      if (pathname === '/api/me' && req.method === 'GET') {
        const user = getAuthUser(req);
        if (!user) return sendJson(res, 401, { error: '로그인이 필요합니다.' });
        return sendJson(res, 200, {
          user: userPublicPayload(user),
          restoreProof: userRestoreProof(user)
        });
      }

      if (pathname === '/api/restore' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const username = String(body.username || '').trim();
        const salt = String(body.salt || '');
        const pwHash = String(body.pwHash || '');
        if (!/^[a-zA-Z0-9가-힣_-]{2,16}$/.test(username)) {
          return sendJson(res, 400, { error: '잘못된 복구 닉네임입니다.' });
        }
        if (!/^[a-f0-9]{32}$/.test(salt) || !/^[a-f0-9]{64}$/.test(pwHash)) {
          return sendJson(res, 400, { error: '유효하지 않은 복구 인증 정보입니다.' });
        }
        const key = username.toLowerCase();
        let restored = false;
        let user = db.users[key];

        if (!user) {
          const inv = sanitizeInventory(body.save?.inventory);
          const shelf = sanitizeShelf(body.save?.shelf, inv);
          user = {
            key,
            username,
            salt,
            pwHash,
            inventory: inv,
            shelf,
            pityLegend: Math.max(0, Math.min(15, Number(body.save?.pityLegend) || 0)),
            stats: {
              packsOpened: Number(body.save?.stats?.packsOpened) || 0,
              cardsPulled: Number(body.save?.stats?.cardsPulled) || 0,
              mythicalsPulled: Number(body.save?.stats?.mythicalsPulled) || 0,
              limitedsPulled: Number(body.save?.stats?.limitedsPulled) || 0,
              legendariesPulled: Number(body.save?.stats?.legendariesPulled) || 0,
              bestPullId: CARD_MAP.has(body.save?.stats?.bestPullId) ? body.save.stats.bestPullId : null
            },
            createdAt: Date.now(),
            updatedAt: Date.now()
          };
          db.users[key] = user;
          restored = true;
        } else if (!safeEqualHex(user.salt, salt) || !safeEqualHex(user.pwHash, pwHash)) {
          return sendJson(res, 409, { error: '계정 복구 인증이 일치하지 않습니다.' });
        }

        const token = crypto.randomBytes(24).toString('hex');
        db.tokens[token] = key;
        saveDb();
        return sendJson(res, 200, {
          token,
          restored,
          user: userPublicPayload(user),
          restoreProof: userRestoreProof(user)
        });
      }

      if (pathname === '/api/sync' && req.method === 'POST') {
        const user = getAuthUser(req);
        if (!user) return sendJson(res, 401, { error: '로그인이 필요합니다.' });
        const body = await readJsonBody(req);
        if (body.inventory) user.inventory = sanitizeInventory(body.inventory);
        if (body.shelf) user.shelf = sanitizeShelf(body.shelf, user.inventory);
        if (typeof body.pityLegend === 'number') user.pityLegend = Math.max(0, Math.min(15, body.pityLegend));
        if (body.stats && typeof body.stats === 'object') {
          user.stats = {
            packsOpened: Number(body.stats.packsOpened) || 0,
            cardsPulled: Number(body.stats.cardsPulled) || 0,
            mythicalsPulled: Number(body.stats.mythicalsPulled) || 0,
            limitedsPulled: Number(body.stats.limitedsPulled) || 0,
            legendariesPulled: Number(body.stats.legendariesPulled) || 0,
            bestPullId: CARD_MAP.has(body.stats.bestPullId) ? body.stats.bestPullId : null
          };
        }
        user.updatedAt = Date.now();
        saveDb();
        return sendJson(res, 200, { ok: true, summary: computeUserSummary(user) });
      }

      if (pathname === '/api/leaderboard' && req.method === 'GET') {
        const list = Object.values(db.users)
          .map(computeUserSummary)
          .sort((a, b) => b.score - a.score || b.ownedCount - a.ownedCount || b.mythicals - a.mythicals);
        return sendJson(res, 200, { leaderboard: list });
      }

      if (pathname === '/api/trades' && req.method === 'GET') {
        const list = db.trades
          .filter(t => t.status === 'open')
          .sort((a, b) => b.createdAt - a.createdAt)
          .slice(0, 60);
        return sendJson(res, 200, { trades: list });
      }

      if (pathname === '/api/trade/create' && req.method === 'POST') {
        const user = getAuthUser(req);
        if (!user) return sendJson(res, 401, { error: '거래하려면 먼저 로그인하세요.' });
        const body = await readJsonBody(req);
        const offerCardId = String(body.offerCardId || '');
        const wantCardId = body.wantCardId ? String(body.wantCardId) : null;
        const targetUsername = String(body.targetUsername || '').trim();

        if (!CARD_MAP.has(offerCardId) || (user.inventory[offerCardId] || 0) < 1) {
          return sendJson(res, 400, { error: '보유하지 않은 카드는 등록할 수 없습니다.' });
        }
        if (wantCardId && !CARD_MAP.has(wantCardId)) {
          return sendJson(res, 400, { error: '요청 카드가 올바르지 않습니다.' });
        }
        if (targetUsername && !db.users[targetUsername.toLowerCase()]) {
          return sendJson(res, 404, { error: `친구 '${targetUsername}' 계정을 찾을 수 없습니다.` });
        }
        if (targetUsername && targetUsername.toLowerCase() === user.key) {
          return sendJson(res, 400, { error: '자기 자신에게 거래를 보낼 수 없습니다.' });
        }

        // Escrow offered card immediately so it cannot be double-spent
        user.inventory[offerCardId] -= 1;
        if (user.inventory[offerCardId] <= 0) delete user.inventory[offerCardId];
        user.shelf = sanitizeShelf(user.shelf, user.inventory);

        const trade = {
          id: crypto.randomBytes(8).toString('hex'),
          fromKey: user.key,
          fromUser: user.username,
          targetKey: targetUsername ? targetUsername.toLowerCase() : null,
          targetUser: targetUsername ? db.users[targetUsername.toLowerCase()].username : null,
          offerCardId,
          wantCardId, // null = gift!
          status: 'open',
          createdAt: Date.now()
        };
        db.trades.push(trade);
        saveDb();
        return sendJson(res, 200, {
          trade,
          inventory: user.inventory,
          shelf: user.shelf
        });
      }

      if (pathname === '/api/trade/accept' && req.method === 'POST') {
        const user = getAuthUser(req);
        if (!user) return sendJson(res, 401, { error: '로그인 후 거래를 수락할 수 있습니다.' });
        const body = await readJsonBody(req);
        const trade = db.trades.find(t => t.id === body.tradeId && t.status === 'open');
        if (!trade) return sendJson(res, 404, { error: '이미 완료되었거나 취소된 거래입니다.' });
        if (trade.fromKey === user.key) return sendJson(res, 400, { error: '자신의 거래는 수락할 수 없습니다.' });
        if (trade.targetKey && trade.targetKey !== user.key) {
          return sendJson(res, 403, { error: `'${trade.targetUser}'님에게 지정된 거래입니다.` });
        }

        const seller = db.users[trade.fromKey];
        if (!seller) return sendJson(res, 404, { error: '등록자를 찾을 수 없습니다.' });

        if (trade.wantCardId) {
          if ((user.inventory[trade.wantCardId] || 0) < 1) {
            return sendJson(res, 400, { error: `교환에 필요한 '${CARD_MAP.get(trade.wantCardId).name}' 카드를 보유하고 있지 않습니다.` });
          }
          user.inventory[trade.wantCardId] -= 1;
          if (user.inventory[trade.wantCardId] <= 0) delete user.inventory[trade.wantCardId];
          seller.inventory[trade.wantCardId] = (seller.inventory[trade.wantCardId] || 0) + 1;
        }

        user.inventory[trade.offerCardId] = (user.inventory[trade.offerCardId] || 0) + 1;
        user.shelf = sanitizeShelf(user.shelf, user.inventory);
        seller.shelf = sanitizeShelf(seller.shelf, seller.inventory);
        user.updatedAt = Date.now();
        seller.updatedAt = Date.now();
        trade.status = 'completed';
        trade.acceptedBy = user.username;
        trade.completedAt = Date.now();
        saveDb();

        return sendJson(res, 200, {
          ok: true,
          receivedCardId: trade.offerCardId,
          inventory: user.inventory,
          shelf: user.shelf
        });
      }

      if (pathname === '/api/trade/cancel' && req.method === 'POST') {
        const user = getAuthUser(req);
        if (!user) return sendJson(res, 401, { error: '로그인이 필요합니다.' });
        const body = await readJsonBody(req);
        const trade = db.trades.find(t => t.id === body.tradeId && t.status === 'open');
        if (!trade) return sendJson(res, 404, { error: '취소할 거래가 없습니다.' });
        if (trade.fromKey !== user.key) return sendJson(res, 403, { error: '본인의 거래만 취소할 수 있습니다.' });

        trade.status = 'cancelled';
        user.inventory[trade.offerCardId] = (user.inventory[trade.offerCardId] || 0) + 1;
        saveDb();
        return sendJson(res, 200, {
          ok: true,
          inventory: user.inventory,
          shelf: user.shelf
        });
      }

      return sendJson(res, 404, { error: 'Unknown API route' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Server error' });
    }
  }

  return serveStatic(req, res, pathname);
});

initDb().then(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`[King Legacy Gacha Server] Listening on http://127.0.0.1:${PORT} (persist: ${PERSIST_MODE})`);
  });
});
