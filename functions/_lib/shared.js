// SSS娱乐服务器共享模块：账号、会话、D1 账本与幂等结算。
// 本文件位于 functions/_lib，不会成为公开路由；其中不包含任何密钥。

export const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const SESSION_COOKIE = "sss_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const PBKDF2_ITERATIONS = 100000;
const schemaPromises = new WeakMap();

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

export function apiError(code, message, status = 400) {
  return json({ ok: false, code, message }, status);
}

export function requireSameOrigin(request) {
  const url = new URL(request.url);
  const origin = request.headers.get("Origin");
  if ((origin && origin !== url.origin) || request.headers.get("Sec-Fetch-Site") === "cross-site") {
    return apiError("FORBIDDEN", "请求来源不正确", 403);
  }
  if (request.method === "POST" && request.headers.get("X-SSS-Request") !== "1") {
    return apiError("FORBIDDEN", "请求校验失败，请刷新页面后重试", 403);
  }
  return null;
}

export async function parseJsonBody(request, maxBytes = 8192) {
  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > maxBytes) {
    const error = new Error("请求内容过大");
    error.code = "TOO_LARGE";
    error.status = 413;
    throw error;
  }
  try {
    return await request.json();
  } catch {
    const error = new Error("请求格式不正确");
    error.code = "BAD_REQUEST";
    error.status = 400;
    throw error;
  }
}

export function validRequestId(value) {
  return /^[A-Za-z0-9-]{16,80}$/.test(String(value || ""));
}

export function randomBytes(length) {
  return crypto.getRandomValues(new Uint8Array(length));
}

export function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function hexToBytes(hex) {
  const clean = String(hex || "").replace(/[^0-9a-fA-F]/g, "");
  const out = new Uint8Array(Math.floor(clean.length / 2));
  for (let i = 0; i < out.length; i += 1) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function base64Url(bytes) {
  let binary = "";
  for (const byte of new Uint8Array(bytes)) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function randomId(prefix = "") {
  return prefix + base64Url(randomBytes(18));
}

export async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)));
  return bytesToHex(digest);
}

export async function hmacHex(keyText, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(keyText)),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(String(value)));
  return bytesToHex(sig);
}

export function timingSafeEqual(a, b) {
  const left = String(a || "");
  const right = String(b || "");
  let diff = left.length ^ right.length;
  const length = Math.max(left.length, right.length);
  for (let i = 0; i < length; i += 1) {
    diff |= (left.charCodeAt(i) || 0) ^ (right.charCodeAt(i) || 0);
  }
  return diff === 0;
}

async function derivePassword(password, saltBytes, iterations) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(String(password)),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", hash: "SHA-256", salt: saltBytes, iterations },
    key,
    256,
  );
  return bytesToHex(bits);
}

export async function hashPassword(password) {
  const salt = randomBytes(16);
  const hash = await derivePassword(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToHex(salt)}$${hash}`;
}

export async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 4 || parts[0] !== "pbkdf2") return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 10000 || iterations > PBKDF2_ITERATIONS) return false;
  const actual = await derivePassword(password, hexToBytes(parts[2]), iterations);
  return timingSafeEqual(actual, parts[3]);
}

async function addColumnIfMissing(db, table, column, definition) {
  const result = await db.prepare(`PRAGMA table_info(${table})`).all();
  const rows = result?.results || [];
  if (!rows.some((row) => row.name === column)) {
    await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`).run();
  }
}

export async function ensureSchema(db) {
  if (!db) throw new Error("DB binding missing");
  let promise = schemaPromises.get(db);
  if (!promise) {
    promise = (async () => {
      await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS users (
          id TEXT PRIMARY KEY,
          username TEXT NOT NULL,
          username_key TEXT NOT NULL UNIQUE,
          cg_address TEXT,
          cg_address_key TEXT UNIQUE,
          password_hash TEXT NOT NULL,
          balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
          free_left INTEGER NOT NULL DEFAULT 0 CHECK (free_left >= 0),
          free_bet_cents INTEGER NOT NULL DEFAULT 0,
          free_win_cents INTEGER NOT NULL DEFAULT 0,
          last_round_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS sessions (
          token_hash TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS ledger (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          type TEXT NOT NULL,
          amount_cents INTEGER NOT NULL,
          balance_after_cents INTEGER NOT NULL,
          ref_id TEXT,
          metadata_json TEXT,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_ledger_user_time ON ledger(user_id, created_at DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS game_rounds (
          request_id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          game TEXT NOT NULL,
          bet_cents INTEGER NOT NULL,
          win_cents INTEGER NOT NULL,
          delta_cents INTEGER NOT NULL,
          balance_after_cents INTEGER,
          status TEXT NOT NULL,
          applied INTEGER NOT NULL DEFAULT 0,
          result_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_rounds_user_game_time ON game_rounds(user_id, game, created_at DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS redeemed_cards (
          card_hash TEXT PRIMARY KEY,
          amount_cents INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          request_id TEXT NOT NULL,
          user_id TEXT,
          device_hash TEXT,
          balance_after_cents INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS redeem_attempts (
          bucket_key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS api_attempts (
          bucket_key TEXT PRIMARY KEY,
          count INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS admin_sessions (
          token_hash TEXT PRIMARY KEY,
          expires_at INTEGER NOT NULL,
          created_at INTEGER NOT NULL,
          last_seen_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires ON admin_sessions(expires_at)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS exchange_requests (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          username TEXT NOT NULL,
          cg_address TEXT NOT NULL,
          units INTEGER NOT NULL CHECK (units > 0),
          points_cents INTEGER NOT NULL CHECK (points_cents > 0),
          cg_amount INTEGER NOT NULL CHECK (cg_amount > 0),
          status TEXT NOT NULL CHECK (status IN ('pending','completed','rejected')),
          admin_note TEXT,
          created_at INTEGER NOT NULL,
          processed_at INTEGER,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_exchange_status_time ON exchange_requests(status, created_at DESC)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_exchange_user_time ON exchange_requests(user_id, created_at DESC)"),
        // 平台庄家资金池（龙虎斗庄家赔付）：与机器人虚拟筹码严格分离。
        db.prepare(`CREATE TABLE IF NOT EXISTS house_banker (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          balance_cents INTEGER NOT NULL DEFAULT 0,
          total_income_cents INTEGER NOT NULL DEFAULT 0,
          total_payout_cents INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL DEFAULT 0
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS house_banker_ledger (
          id TEXT PRIMARY KEY,
          room_id TEXT,
          hand_no INTEGER,
          delta_cents INTEGER NOT NULL,
          balance_after_cents INTEGER NOT NULL,
          detail_json TEXT,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_house_banker_ledger_time ON house_banker_ledger(created_at DESC)"),
        db.prepare("INSERT OR IGNORE INTO house_banker (id, balance_cents, updated_at) VALUES (1, 0, 0)"),
      ]);

      // 兼容上一版仅卡密验证时可能已经创建的 redeemed_cards 表。
      await addColumnIfMissing(db, "redeemed_cards", "user_id", "TEXT");
      await addColumnIfMissing(db, "redeemed_cards", "balance_after_cents", "INTEGER");
      // CG 地址迁移：老账号先为空，登录后必须补绑；唯一索引允许多个 NULL。
      await addColumnIfMissing(db, "users", "cg_address", "TEXT");
      await addColumnIfMissing(db, "users", "cg_address_key", "TEXT");
      await db
        .prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_cg_address_key ON users(cg_address_key)")
        .run();

      await db
        .prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('rate_pepper', ?)")
        .bind(bytesToHex(randomBytes(32)))
        .run();
    })().catch((error) => {
      schemaPromises.delete(db);
      throw error;
    });
    schemaPromises.set(db, promise);
  }
  await promise;
}

async function ratePepper(db) {
  const row = await db.prepare("SELECT value FROM app_settings WHERE key = 'rate_pepper'").first();
  return row?.value || "sss-rate-limit";
}

export function clientIp(request) {
  return (
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown"
  );
}

export async function checkRateLimit(db, request, scope, limit, windowMs, extra = "") {
  const now = Date.now();
  const bucket = Math.floor(now / windowMs);
  const pepper = await ratePepper(db);
  const bucketKey = await hmacHex(pepper, `${scope}:${clientIp(request)}:${extra}:${bucket}`);
  const row = await db
    .prepare(
      `INSERT INTO api_attempts (bucket_key, count, updated_at)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = api_attempts.count + 1,
         updated_at = excluded.updated_at
       RETURNING count`,
    )
    .bind(bucketKey, now)
    .first();
  return Number(row?.count || 0) <= limit;
}

export function parseCookies(request) {
  const header = request.headers.get("Cookie") || "";
  const cookies = {};
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    cookies[part.slice(0, index).trim()] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return cookies;
}

function cookieHeader(request, value, maxAgeSeconds) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${SESSION_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

export async function createSession(db, request, userId) {
  const token = base64Url(randomBytes(32));
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  await db
    .prepare(
      "INSERT INTO sessions (token_hash, user_id, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(tokenHash, userId, now + SESSION_TTL_MS, now, now)
    .run();
  return cookieHeader(request, token, Math.floor(SESSION_TTL_MS / 1000));
}

export async function destroySession(db, request) {
  const token = parseCookies(request)[SESSION_COOKIE];
  if (token) {
    const tokenHash = await sha256Hex(token);
    await db.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(tokenHash).run();
  }
  return cookieHeader(request, "", 0);
}

export async function getSessionUser(db, request) {
  await ensureSchema(db);
  const token = parseCookies(request)[SESSION_COOKIE];
  if (!token) return null;
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const user = await db
    .prepare(
      `SELECT u.*, s.expires_at AS session_expires_at, s.last_seen_at AS session_last_seen_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND s.expires_at > ?`,
    )
    .bind(tokenHash, now)
    .first();
  if (!user) return null;
  if (now - Number(user.session_last_seen_at || 0) > 60 * 60 * 1000) {
    await db
      .prepare("UPDATE sessions SET last_seen_at = ? WHERE token_hash = ?")
      .bind(now, tokenHash)
      .run();
  }
  return user;
}

export async function requireUser(env, request) {
  if (!env?.DB) {
    return { error: apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503) };
  }
  const user = await getSessionUser(env.DB, request);
  if (!user) {
    return { error: apiError("UNAUTHORIZED", "请先登录账号", 401) };
  }
  return { user };
}

export function isValidCgAddress(value) {
  const cgAddress = String(value || "").trim();
  return cgAddress.length === 19 && /^[A-Za-z0-9._:-]+$/.test(cgAddress);
}

export function publicUser(user) {
  if (!user) return null;
  const cgAddress = String(user.cg_address || "").trim();
  const cgValid = isValidCgAddress(cgAddress);
  return {
    username: user.username,
    cgAddress: cgAddress || null,
    needsCg: !cgValid,
    cgInvalid: Boolean(cgAddress) && !cgValid,
    balanceCents: Number(user.balance_cents || 0),
    freeLeft: Number(user.free_left || 0),
    freeBetCents: Number(user.free_bet_cents || 0),
    freeWinCents: Number(user.free_win_cents || 0),
  };
}

export function requireCgBound(user) {
  if (user && isValidCgAddress(user.cg_address)) return null;
  return apiError("NEEDS_CG", "请先绑定 19 位 CG 钱包地址后再游戏、充值或兑换", 403);
}

export function publicExchangeRequest(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    cgAddress: row.cg_address,
    units: Number(row.units || 0),
    pointsCents: Number(row.points_cents || 0),
    cgAmount: Number(row.cg_amount || 0),
    status: row.status,
    adminNote: row.admin_note || "",
    createdAt: new Date(Number(row.created_at)).toISOString(),
    processedAt: row.processed_at ? new Date(Number(row.processed_at)).toISOString() : null,
  };
}

export async function getUserById(db, userId) {
  return db.prepare("SELECT * FROM users WHERE id = ?").bind(userId).first();
}

export async function stateForUser(db, user) {
  if (!user) {
    return { ok: true, authenticated: false, user: null, orders: [], g28History: [], cardGameHistory: {}, exchangeRequests: [] };
  }
  const [ordersResult, historyResult, exchangeResult, cardHistoryResult] = await db.batch([
    db
      .prepare(
        `SELECT amount_cents, metadata_json, created_at
         FROM ledger
         WHERE user_id = ? AND type = 'redeem'
         ORDER BY created_at DESC LIMIT 30`,
      )
      .bind(user.id),
    db
      .prepare(
        `SELECT request_id, bet_cents, win_cents, result_json, created_at
         FROM game_rounds
         WHERE user_id = ? AND game = 'g28' AND applied = 1
         ORDER BY created_at DESC LIMIT 30`,
      )
      .bind(user.id),
    db
      .prepare(
        `SELECT * FROM exchange_requests
         WHERE user_id = ?
         ORDER BY created_at DESC LIMIT 30`,
      )
      .bind(user.id),
    db
      .prepare(
        `SELECT request_id, game, bet_cents, win_cents, result_json, created_at
         FROM game_rounds
         WHERE user_id = ? AND game IN ('dragonTiger','baccarat','niuniu','sicbo') AND applied = 1
         ORDER BY created_at DESC LIMIT 80`,
      )
      .bind(user.id),
  ]);

  const orders = (ordersResult?.results || []).map((row) => {
    let metadata = {};
    try {
      metadata = JSON.parse(row.metadata_json || "{}");
    } catch {}
    return {
      card: metadata.cardMask || "卡密充值",
      amountCents: Number(row.amount_cents || 0),
      time: new Date(Number(row.created_at)).toISOString(),
    };
  });

  const g28History = (historyResult?.results || []).map((row) => {
    let result = {};
    try {
      result = JSON.parse(row.result_json || "{}");
    } catch {}
    return {
      requestId: row.request_id,
      digits: result.digits || [],
      sum: result.sum,
      tags: result.tagName || "",
      betCents: Number(row.bet_cents || 0),
      payoutCents: Number(row.win_cents || 0),
      time: new Date(Number(row.created_at)).toISOString(),
    };
  });

  const cardGameHistory = { dragonTiger: [], baccarat: [], niuniu: [], sicbo: [] };
  for (const row of cardHistoryResult?.results || []) {
    if (!cardGameHistory[row.game] || cardGameHistory[row.game].length >= 16) continue;
    let result = {};
    try {
      result = JSON.parse(row.result_json || "{}");
    } catch {}
    cardGameHistory[row.game].push({
      ...result,
      requestId: row.request_id,
      betCents: Number(row.bet_cents || 0),
      payoutCents: Number(row.win_cents || 0),
      time: new Date(Number(row.created_at)).toISOString(),
    });
  }

  return {
    ok: true,
    authenticated: true,
    user: publicUser(user),
    orders,
    g28History,
    cardGameHistory,
    exchangeRequests: (exchangeResult?.results || []).map(publicExchangeRequest),
  };
}

function changes(result) {
  return Number(result?.meta?.changes || 0);
}

export async function getRound(db, requestId) {
  return db.prepare("SELECT * FROM game_rounds WHERE request_id = ?").bind(requestId).first();
}

/**
 * 原子提交一局游戏：
 * 1) 先以 request_id 占位，保证同一请求只结算一次；
 * 2) 只有占位成功且余额/免费旋转状态仍符合预期时才更新用户；
 * 3) 账本与局记录在同一 D1 batch 事务中完成。
 */
export async function commitRound(db, options) {
  const {
    requestId,
    user,
    game,
    betCents,
    winCents,
    deltaCents,
    result,
    requireBalanceCents = 0,
    expectedFreeLeft = null,
    expectedFreeBetCents = null,
    newFreeLeft = Number(user.free_left || 0),
    newFreeBetCents = Number(user.free_bet_cents || 0),
    newFreeWinCents = Number(user.free_win_cents || 0),
    ledgerType,
    metadata = {},
  } = options;
  const now = Date.now();
  const resultJson = JSON.stringify(result);

  const existing = await getRound(db, requestId);
  if (existing) {
    if (existing.user_id !== user.id) return { conflict: true };
    if (Number(existing.applied) === 1) return { duplicate: true, round: existing };
    if (existing.status === "rejected") return { rejected: true, round: existing };
  }

  const freeGuard =
    expectedFreeLeft === null
      ? ""
      : " AND free_left = ? AND free_bet_cents = ?";
  const userBind = [
    deltaCents,
    newFreeLeft,
    newFreeBetCents,
    newFreeWinCents,
    requestId,
    now,
    user.id,
    requireBalanceCents,
    requestId,
  ];
  if (expectedFreeLeft !== null) {
    userBind.push(expectedFreeLeft, expectedFreeBetCents ?? Number(user.free_bet_cents || 0));
  }

  await db.batch([
    db
      .prepare(
        `INSERT INTO game_rounds
          (request_id, user_id, game, bet_cents, win_cents, delta_cents,
           balance_after_cents, status, applied, result_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', 0, ?, ?, ?)
         ON CONFLICT(request_id) DO NOTHING`,
      )
      .bind(requestId, user.id, game, betCents, winCents, deltaCents, resultJson, now, now),
    db
      .prepare(
        `UPDATE users
         SET balance_cents = balance_cents + ?,
             free_left = ?,
             free_bet_cents = ?,
             free_win_cents = ?,
             last_round_id = ?,
             updated_at = ?
         WHERE id = ? AND balance_cents >= ?
           AND EXISTS (
             SELECT 1 FROM game_rounds
             WHERE request_id = ? AND user_id = users.id AND applied = 0 AND status = 'pending'
           )${freeGuard}`,
      )
      .bind(...userBind),
    db
      .prepare(
        `UPDATE game_rounds
         SET applied = 1, status = 'applied',
             balance_after_cents = (SELECT balance_cents FROM users WHERE id = ?),
             updated_at = ?
         WHERE request_id = ? AND user_id = ? AND applied = 0 AND status = 'pending'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)`,
      )
      .bind(user.id, now, requestId, user.id, user.id, requestId),
    db
      .prepare(
        `INSERT INTO ledger
          (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, ?, ?, balance_cents, ?, ?, ?
         FROM users
         WHERE id = ? AND last_round_id = ?
           AND EXISTS (
             SELECT 1 FROM game_rounds
             WHERE request_id = ? AND user_id = ? AND applied = 1
           )
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        requestId,
        user.id,
        ledgerType,
        deltaCents,
        requestId,
        JSON.stringify(metadata),
        now,
        user.id,
        requestId,
        requestId,
        user.id,
      ),
  ]);

  const round = await getRound(db, requestId);
  if (!round || round.user_id !== user.id) return { conflict: true };
  if (Number(round.applied) === 1) {
    return { applied: true, duplicate: Boolean(existing), round };
  }

  await db
    .prepare(
      "UPDATE game_rounds SET status = 'rejected', updated_at = ? WHERE request_id = ? AND applied = 0 AND status = 'pending'",
    )
    .bind(Date.now(), requestId)
    .run();
  return { rejected: true, round: await getRound(db, requestId) };
}

export function roundResult(round) {
  let result = {};
  try {
    result = JSON.parse(round?.result_json || "{}");
  } catch {}
  return {
    ...result,
    requestId: round.request_id,
    balanceCents: Number(round.balance_after_cents || 0),
  };
}

export function validateUsername(value) {
  const username = String(value || "").trim();
  if (username.length < 2 || username.length > 24) {
    return { ok: false, message: "账号需为 2~24 个字符" };
  }
  if (!/^[\p{L}\p{N}_-]+$/u.test(username)) {
    return { ok: false, message: "账号只能使用文字、字母、数字、下划线和连字符" };
  }
  return { ok: true, username, usernameKey: username.toLocaleLowerCase("en-US") };
}

export function validateCgAddress(value) {
  const cgAddress = String(value || "").trim();
  if (!cgAddress) return { ok: false, message: "请填写 CG 地址" };
  if (cgAddress.length !== 19) {
    return { ok: false, message: "CG 钱包地址必须恰好为 19 位" };
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(cgAddress)) {
    return { ok: false, message: "CG 钱包地址只能包含字母、数字及 - _ . :，不能有空白" };
  }
  return {
    ok: true,
    cgAddress,
    cgAddressKey: cgAddress.toLocaleLowerCase("en-US"),
  };
}

export function validatePassword(value) {
  const password = String(value || "");
  if (password.length < 6 || password.length > 64) {
    return { ok: false, message: "密码需为 6~64 位" };
  }
  return { ok: true, password };
}

export { changes };
