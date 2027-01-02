// SSS娱乐服务器共享模块：账号、会话、D1 账本与幂等结算。
// 本文件位于 functions/_lib，不会成为公开路由；其中不包含任何密钥。
import {
  BOT_PROFILES, BOT_SEED_KIND_NAMES, BOT_SLANG_WORDS, BOT_SPEECH_PLACEHOLDERS,
  BOT_STAGE_DAILY_CAP, BOT_STAGE_SLOT_MS,
  botBigWinSpec, botById, botCommentText, botCountRange, botEngagementPlan, botImpliedStats, botJoinedDays,
  botOnlineCounts, botPoolSample, botRng, botShotImage, botSlotPoolRate, botSlangLexicon,
  botSpeechBannedHit, botSpeechDefaultConfig, botSpeechPreview, botSpeechSeeds, botSpeechVariant,
  botStakeCents, botStakeTierYuan, botStageSpec,
  isBotId, normalizeBotSpeechConfig, pickBotSeed, pickRoundBots, renderBotSpeech,
  validateBotSpeechTemplate,
} from "./bots.js";
export { BOT_PROFILES, botById, botOnlineCounts, isBotId };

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
// D1 读额度优化（20270102-d1-lean）：进程内 TTL 缓存。Cloudflare isolate
// 复用时命中缓存零读行；冷启动自动回源。只缓存配置/聚合/路单类慢变数据，
// 余额/下注/结算等资金路径永远直读。写入方同步更新缓存避免读到旧值。
const ttlCaches = new Map();
function ttlGet(key, now = Date.now()) {
  const hit = ttlCaches.get(key);
  return hit && hit.expiresAt > now ? hit.value : undefined;
}
function ttlSet(key, value, ttlMs, now = Date.now()) {
  if (ttlCaches.size > 2000) ttlCaches.clear();
  ttlCaches.set(key, { value, expiresAt: now + ttlMs });
  return value;
}
function ttlDel(key) { ttlCaches.delete(key); }

// 老虎机全员同房间奖金：NEON REELS 与麻将夺宝共用一个周期。
// 触发口径为“玩家累计净输”（有效投注 - 派彩），达到 ¥250,000 后
// 自动拿出 ¥100,000，按本周期有效投注比例瓜分到分。
export const SLOT_ROOM_THRESHOLD_CENTS = 25000000;
export const SLOT_ROOM_PRIZE_CENTS = 10000000;
// 输额补偿：同一共享房间周期内，玩家累计净输每满 ¥5,000 排队一次；
// 下一次付费老虎机投注结算后发放 ¥500~¥1,500，2% 概率发放 ¥5,500~¥7,500。
export const SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS = 500000;
export const SLOT_LOSS_COMPENSATION_MIN_CENTS = 50000;
export const SLOT_LOSS_COMPENSATION_MAX_CENTS = 150000;
export const SLOT_LOSS_COMPENSATION_JACKPOT_MIN_CENTS = 550000;
export const SLOT_LOSS_COMPENSATION_JACKPOT_MAX_CENTS = 750000;
export const SLOT_LOSS_COMPENSATION_JACKPOT_BPS = 200;
const SLOT_ROOM_GAMES = ["nr", "mj", "mf", "nr-buy", "mf-buy"];

// UID / 下级 / 58 扶持 / 返水（2026-12-31 Xin 确认口径）。
export const SUPPORT58_CENTS = 5800;
export const REFERRAL_AUTO_REWARD_CENTS = 28800;
export const REFERRAL_AUTO_QUOTA = 20;
export const REFERRAL_AUTO_DOWNLINE_RECHARGE_CENTS = 60000;
export const REFERRAL_AUTO_TURNOVER_CENTS = 300000; // 自身流水须严格大于 ¥3,000
export const SUPPORT_EXCHANGE_TURNOVER_CENTS = 50000;
export const REBATE_SELF_BPS = 90; // 0.9%
export const REBATE_DOWNLINE_BPS = 40; // 0.4%
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...JSON_HEADERS, ...extraHeaders },
  });
}

export function apiError(code, message, status = 400) {
  return json({ ok: false, code, message }, status);
}

// ---- 边缘缓存 + 公开接口防爬（20270102-edge-cache）----
// 只缓存无个人数据的公开部分（桌状态/爆奖/公告）；余额/我的下注/后台/客服
// 永远直读且响应 no-store。cache key 只含接口名+时间桶，绝不含 token/用户/IP。
// Cache API 按数据中心共享；进程内 Map 作同 isolate 快路与本地测试替身。
const edgeMemCache = new Map();
export function edgeCacheKey(scope, now, bucketMs) {
  return `${scope}-${Math.floor(now / bucketMs)}`;
}
function edgeCacheRequest(key) {
  return new Request(`https://edge-cache.sss.internal/${encodeURIComponent(key)}`);
}
export async function edgeCacheGet(key) {
  const mem = edgeMemCache.get(key);
  if (mem && mem.expiresAt > Date.now()) return mem.value;
  if (mem) edgeMemCache.delete(key);
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return null;
    const hit = await cache.match(edgeCacheRequest(key));
    if (!hit) return null;
    const value = await hit.json();
    edgeMemCache.set(key, { value, expiresAt: Date.now() + 1000 });
    return value;
  } catch { return null; }
}
export async function edgeCachePut(key, value, ttlSec) {
  if (edgeMemCache.size > 500) edgeMemCache.clear();
  edgeMemCache.set(key, { value, expiresAt: Date.now() + Math.max(250, ttlSec * 1000) });
  try {
    const cache = globalThis.caches?.default;
    if (!cache) return;
    await cache.put(edgeCacheRequest(key), new Response(JSON.stringify(value), {
      headers: {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": `public, s-maxage=${ttlSec}, max-age=0`,
      },
    }));
  } catch { /* 缓存失败不影响业务 */ }
}
export function publicJson(data, ttlSec, hit = false) {
  return json(data, 200, {
    "Cache-Control": `public, s-maxage=${ttlSec}, max-age=0`,
    "X-SSS-Edge": hit ? "HIT" : "MISS",
  });
}
// 从完整状态剥离个人字段，得到可共享缓存的公开部分。
export function publicStatePart(state) {
  const part = { ...state };
  delete part.user; delete part.wallets; delete part.balanceCents;
  delete part.myBets; delete part.myTotals; delete part.myHistory;
  delete part.authenticated;
  if (part.lastSettled) {
    part.lastSettled = { ...part.lastSettled };
    delete part.lastSettled.myBetCents;
    delete part.lastSettled.myPayoutCents;
    delete part.lastSettled.myTotalsByZone;
  }
  if (part.limits) {
    part.limits = { ...part.limits };
    delete part.limits.houseDailyNetCents;
  }
  return part;
}
const CRAWLER_UA_RE = /(bot\b|bot\/|crawler|spider|slurp|bingpreview|facebookexternalhit|twitterbot|linkedinbot|whatsapp|telegrambot|discordbot|googlebot|bingbot|baiduspider|yandex|sogou|360spider|bytespider|gptbot|claudebot|ccbot|ahrefs|semrush|mj12bot|dotbot|petalbot|applebot|duckduckbot|headlesschrome|phantomjs|python-requests|python-urllib|curl\/|wget\/|scrapy|httpclient|okhttp|go-http-client|java\/|libwww)/i;
export function isCrawlerRequest(request) {
  const ua = request.headers.get("User-Agent") || "";
  return !ua || CRAWLER_UA_RE.test(ua);
}
// 公开接口 IP 速率限制（进程内固定窗，宽松阈值防误伤共享 NAT）：
// 默认 3600 次/分钟/IP/接口 ≈ 60 次/秒，玩家正常轮询约 1-2 次/秒。
const publicRateBuckets = new Map();
export function publicApiGuard(request, scope, limitPerMin = 3600, now = Date.now()) {
  if (isCrawlerRequest(request)) {
    return apiError("FORBIDDEN", "请求被拒绝", 403);
  }
  const key = `${scope}:${clientIp(request)}:${Math.floor(now / 60000)}`;
  const count = (publicRateBuckets.get(key) || 0) + 1;
  if (publicRateBuckets.size > 5000) publicRateBuckets.clear();
  publicRateBuckets.set(key, count);
  if (count > limitPerMin) {
    return apiError("RATE_LIMIT", "请求过于频繁，请稍后再试", 429);
  }
  return null;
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

// schema 版本标记：命中时 ensureSchema 只花 1 个 D1 query。
// 背景（20270102-admin-fix）：旧版每次冷启动 1 batch + 40 次 PRAGMA + 索引/回填/种子
// ≈50 queries，撞 D1 免费版每 invocation 50 queries 上限，实际请求成第 51 个被拒，
// 全站 DB 接口 HTTP500。新增迁移时必须 bump 此版本，并把新列加进 COLUMN_MIGRATIONS。
const SCHEMA_VERSION = "20270102-d1-lean-1";

// 故障隔离执行一批语句：分块 batch（每块计 1 query），块失败则逐条容错。
// 背景（admin-fix2）：老库存在重复 cg_address_key='' 时，最终 batch 里
// CREATE UNIQUE INDEX 失败导致整批回滚、schema_version 标记永不写入，
// 每次冷启动重跑完整迁移并抛错，全站 DB 接口 500。单条索引/种子失败
// 绝不能阻断标记与请求；失败清单返回给调用方决定是否写标记。
async function runBatchTolerant(db, stmts, chunkSize = 25) {
  const failures = [];
  for (let i = 0; i < stmts.length; i += chunkSize) {
    const chunk = stmts.slice(i, i + chunkSize);
    try {
      await db.batch(chunk);
    } catch {
      for (const stmt of chunk) {
        try { await stmt.run(); } catch (error) {
          failures.push({ sql: String(stmt.sql || "").slice(0, 80), message: String(error?.message || error).slice(0, 160) });
        }
      }
    }
  }
  return failures;
}
const COLUMN_MIGRATIONS = [
  ["redeemed_cards", "user_id", "TEXT"],
  ["redeemed_cards", "balance_after_cents", "INTEGER"],
  ["redeem_count_requests", "challenge_params", "TEXT"],
  ["redeem_count_requests", "challenge_timestamp", "INTEGER"],
  ["redeem_count_requests", "challenge_expires_at", "INTEGER"],
  ["users", "cg_address", "TEXT"],
  ["users", "cg_address_key", "TEXT"],
  ["users", "uid", "TEXT"],
  ["users", "parent_id", "TEXT"],
  ["users", "support_quota", "INTEGER NOT NULL DEFAULT 0"],
  ["users", "mj_free_left", "INTEGER NOT NULL DEFAULT 0"],
  ["users", "mj_free_bet_cents", "INTEGER NOT NULL DEFAULT 0"],
  ["users", "mj_free_win_cents", "INTEGER NOT NULL DEFAULT 0"],
  ["users", "mf_free_left", "INTEGER NOT NULL DEFAULT 0"],
  ["users", "mf_free_bet_cents", "INTEGER NOT NULL DEFAULT 0"],
  ["users", "mf_free_win_cents", "INTEGER NOT NULL DEFAULT 0"],
  ["user_ban_audit", "detail_json", "TEXT"],
  ["balance_clear_audit", "detail_json", "TEXT"],
  ["users", "banned_at", "INTEGER"],
  ["users", "ban_reason", "TEXT"],
  ["stage_posts", "is_bot", "INTEGER NOT NULL DEFAULT 0"],
  ["stage_comments", "is_bot", "INTEGER NOT NULL DEFAULT 0"],
  ["users", "display_name", "TEXT"],
  ["users", "avatar_data", "TEXT"],
  ["users", "avatar_review_status", "TEXT"],
  ["users", "avatar_review_reason", "TEXT"],
  ["users", "display_name_changed_at", "INTEGER"],
  ["users", "profile_public", "INTEGER NOT NULL DEFAULT 1"],
  ["stage_posts", "pinned_at", "INTEGER"],
  ["stage_likes", "is_boost", "INTEGER NOT NULL DEFAULT 0"],
  ["stage_comments", "is_boost", "INTEGER NOT NULL DEFAULT 0"],
  ["gift_tips", "is_boost", "INTEGER NOT NULL DEFAULT 0"],
  ["slot_room_cycles", "bot_bet_cents", "INTEGER NOT NULL DEFAULT 0"],
  ["slot_room_cycles", "bot_payout_cents", "INTEGER NOT NULL DEFAULT 0"],
  ["slot_room_cycles", "bot_participants", "INTEGER NOT NULL DEFAULT 0"],
  ["slot_room_cycles", "bot_last_settled_at", "INTEGER"],
  ["slot_room_cycles", "bot_prize_cents", "INTEGER NOT NULL DEFAULT 0"],
  ["slot_room_cycles", "real_prize_cents", "INTEGER NOT NULL DEFAULT 0"],
  ["slot_room_cycles", "net_loss_offset_cents", "INTEGER NOT NULL DEFAULT 0"],
  ["promo_signins", "cycle_day", "INTEGER NOT NULL DEFAULT 0"],
];

export async function ensureSchema(db) {
  if (!db) throw new Error("DB binding missing");
  let promise = schemaPromises.get(db);
  if (!promise) {
    promise = (async () => {
      try {
        const marker = await db
          .prepare("SELECT value FROM app_settings WHERE key = 'schema_version'")
          .first();
        if (marker?.value === SCHEMA_VERSION) return;
      } catch { /* app_settings 尚未建表，走完整初始化 */ }
      const coreStmts = [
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
          mj_free_left INTEGER NOT NULL DEFAULT 0 CHECK (mj_free_left >= 0),
          mj_free_bet_cents INTEGER NOT NULL DEFAULT 0,
          mj_free_win_cents INTEGER NOT NULL DEFAULT 0,
          mf_free_left INTEGER NOT NULL DEFAULT 0 CHECK (mf_free_left >= 0),
          mf_free_bet_cents INTEGER NOT NULL DEFAULT 0,
          mf_free_win_cents INTEGER NOT NULL DEFAULT 0,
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
        db.prepare(`CREATE TABLE IF NOT EXISTS redeem_count_cards (
          card_hash TEXT PRIMARY KEY,
          amount_cents INTEGER NOT NULL DEFAULT 0,
          lock_request_id TEXT,
          lock_user_id TEXT,
          lock_expires_at INTEGER NOT NULL DEFAULT 0,
          redeemed_count INTEGER NOT NULL DEFAULT 0,
          redeemed_amount_cents INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS redeem_count_requests (
          request_id TEXT PRIMARY KEY,
          card_hash TEXT NOT NULL,
          user_id TEXT NOT NULL,
          device_hash TEXT,
          amount_cents INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL,
          balance_after_cents INTEGER,
          challenge_params TEXT,
          challenge_timestamp INTEGER,
          challenge_expires_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_redeem_count_requests_card ON redeem_count_requests(card_hash, created_at DESC)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_redeem_count_requests_user ON redeem_count_requests(user_id, created_at DESC)"),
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
        // 老虎机概率实时调控审计：request_id 幂等，记录旧值/新值/时间。
        db.prepare(`CREATE TABLE IF NOT EXISTS slot_tuning_audit (
          id TEXT PRIMARY KEY,
          old_json TEXT NOT NULL,
          new_json TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        // 庄家输赢自动运营审计：auto 调整 / manual 手动保存 / toggle 开关。
        db.prepare(`CREATE TABLE IF NOT EXISTS house_ops_audit (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          reason TEXT,
          old_json TEXT,
          new_json TEXT,
          metrics_json TEXT,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_house_ops_audit_time ON house_ops_audit(created_at DESC)"),
        // 官方公告审计：request_id 幂等，记录保存/清空的旧值/新值。
        db.prepare(`CREATE TABLE IF NOT EXISTS announcement_audit (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          old_json TEXT,
          new_json TEXT,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_announcement_audit_time ON announcement_audit(created_at DESC)"),
        // 账号封禁审计：id=requestId 幂等，记录封禁清零金额与自动拒绝的待处理兑换。
        db.prepare(`CREATE TABLE IF NOT EXISTS user_ban_audit (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('ban','unban')),
          reason TEXT,
          cleared_cents INTEGER NOT NULL DEFAULT 0,
          rejected_exchange_count INTEGER NOT NULL DEFAULT 0,
          rejected_exchange_cents INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_user_ban_audit_user ON user_ban_audit(user_id, created_at DESC)"),
        // 后台清空余额审计：id=requestId 幂等，只清余额不清免费旋转、不封禁。
        db.prepare(`CREATE TABLE IF NOT EXISTS balance_clear_audit (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          reason TEXT,
          cleared_cents INTEGER NOT NULL DEFAULT 0,
          pending_exchange_count INTEGER NOT NULL DEFAULT 0,
          pending_exchange_cents INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_balance_clear_audit_user ON balance_clear_audit(user_id, created_at DESC)"),
        // 自有卡密（替代 T3）：服务器只存 SHA256 哈希，生成时明文仅当次返回后台。
        db.prepare(`CREATE TABLE IF NOT EXISTS own_cards (
          id TEXT PRIMARY KEY,
          code_hash TEXT NOT NULL UNIQUE,
          tail TEXT NOT NULL,
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          total_uses INTEGER NOT NULL CHECK (total_uses > 0),
          remaining_uses INTEGER NOT NULL CHECK (remaining_uses >= 0),
          status TEXT NOT NULL DEFAULT 'active',
          batch_id TEXT NOT NULL,
          note TEXT,
          last_request_id TEXT,
          created_at INTEGER NOT NULL,
          voided_at INTEGER
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_own_cards_batch ON own_cards(batch_id, created_at DESC)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_own_cards_status ON own_cards(status, amount_cents, created_at DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS own_card_redemptions (
          id TEXT PRIMARY KEY,
          card_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          amount_cents INTEGER NOT NULL,
          remaining_after INTEGER NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_own_card_redemptions_card ON own_card_redemptions(card_id, created_at DESC)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_own_card_redemptions_time ON own_card_redemptions(created_at DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS own_card_audit (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          batch_id TEXT,
          detail_json TEXT,
          created_at INTEGER NOT NULL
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
        // 老虎机共享房间奖金。open_key=1 表示当前未完成周期；完成后置 NULL。
        // 唯一索引允许多个 NULL，因此同一时间最多只有一个 active/distributing 周期。
        db.prepare(`CREATE TABLE IF NOT EXISTS slot_room_cycles (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          cycle_no INTEGER NOT NULL UNIQUE,
          status TEXT NOT NULL CHECK (status IN ('active','distributing','completed')),
          open_key INTEGER UNIQUE,
          threshold_cents INTEGER NOT NULL,
          prize_cents INTEGER NOT NULL,
          total_bet_cents INTEGER NOT NULL DEFAULT 0,
          total_payout_cents INTEGER NOT NULL DEFAULT 0,
          total_rounds INTEGER NOT NULL DEFAULT 0,
          trigger_request_id TEXT,
          started_at INTEGER NOT NULL,
          distributing_at INTEGER,
          completed_at INTEGER,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS slot_room_entries (
          cycle_id INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          bet_cents INTEGER NOT NULL DEFAULT 0,
          payout_cents INTEGER NOT NULL DEFAULT 0,
          rounds INTEGER NOT NULL DEFAULT 0,
          updated_at INTEGER NOT NULL,
          PRIMARY KEY (cycle_id, user_id)
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_slot_room_entries_cycle_bet ON slot_room_entries(cycle_id, bet_cents DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS slot_room_rounds (
          request_id TEXT PRIMARY KEY,
          cycle_id INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          game TEXT NOT NULL,
          bet_cents INTEGER NOT NULL,
          payout_cents INTEGER NOT NULL,
          accounting_claim_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_slot_room_rounds_cycle_time ON slot_room_rounds(cycle_id, created_at)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS slot_room_payouts (
          id TEXT PRIMARY KEY,
          cycle_id INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          amount_cents INTEGER NOT NULL,
          bet_cents INTEGER NOT NULL,
          total_bet_cents INTEGER NOT NULL,
          status TEXT NOT NULL CHECK (status IN ('pending','paid')),
          claim_id TEXT,
          balance_after_cents INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          paid_at INTEGER,
          UNIQUE (cycle_id, user_id)
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_slot_room_payouts_cycle_status ON slot_room_payouts(cycle_id, status)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS slot_loss_compensations (
          id TEXT PRIMARY KEY,
          cycle_id INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          milestone_no INTEGER NOT NULL,
          threshold_cents INTEGER NOT NULL,
          trigger_request_id TEXT,
          status TEXT NOT NULL CHECK (status IN ('pending','paid')),
          amount_cents INTEGER,
          jackpot INTEGER NOT NULL DEFAULT 0,
          paid_request_id TEXT,
          claim_id TEXT,
          balance_after_cents INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          paid_at INTEGER,
          UNIQUE (cycle_id, user_id, milestone_no)
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_slot_loss_comp_user_status ON slot_loss_compensations(user_id, status, created_at)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_slot_loss_comp_cycle_status ON slot_loss_compensations(cycle_id, status)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS slot_loss_compensation_events (
          request_id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          cycle_id INTEGER,
          compensation_id TEXT,
          claim_id TEXT NOT NULL,
          amount_cents INTEGER,
          jackpot INTEGER NOT NULL DEFAULT 0,
          balance_after_cents INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        // 58 扶持名额赠送审计（后台赠送 / 自动奖励）。
        db.prepare(`CREATE TABLE IF NOT EXISTS support_quota_grants (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          quota INTEGER NOT NULL,
          source TEXT NOT NULL,
          note TEXT,
          claim_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_support_quota_grants_user ON support_quota_grants(user_id, created_at DESC)"),
        // 上级给下级赠送 58 扶持记录，id 为请求幂等编号。
        db.prepare(`CREATE TABLE IF NOT EXISTS support_grants (
          id TEXT PRIMARY KEY,
          from_user_id TEXT NOT NULL,
          to_user_id TEXT NOT NULL,
          amount_cents INTEGER NOT NULL,
          claim_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        // 龙虎斗直播桌：30 秒一局服务器时钟循环，局号由 epoch 确定性推导。
        // dt_rounds 懒创建（首次被 state/bet 触及才落库发牌），无人观看的局不落库；
        // dt_bets.id 即下注 requestId（幂等）；dt_action_requests 记录 cancel/cancelAll 幂等。
        db.prepare(`CREATE TABLE IF NOT EXISTS dt_rounds (
          round_no INTEGER PRIMARY KEY,
          dragon_rank INTEGER NOT NULL,
          dragon_suit INTEGER NOT NULL,
          tiger_rank INTEGER NOT NULL,
          tiger_suit INTEGER NOT NULL,
          outcome TEXT NOT NULL CHECK (outcome IN ('dragon','tie','tiger')),
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','settling','settled')),
          claim_id TEXT,
          claim_at INTEGER,
          cycle_started_at INTEGER NOT NULL,
          betting_ends_at INTEGER NOT NULL,
          reveal_at INTEGER NOT NULL,
          settle_at INTEGER NOT NULL,
          total_bet_cents INTEGER NOT NULL DEFAULT 0,
          total_payout_cents INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          settled_at INTEGER
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_dt_rounds_status_settle ON dt_rounds(status, settle_at)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS dt_bets (
          id TEXT PRIMARY KEY,
          round_no INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          zone TEXT NOT NULL CHECK (zone IN ('dragon','tie','tiger')),
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled','paid','rejected')),
          payout_cents INTEGER,
          cancel_request_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_dt_bets_round_status ON dt_bets(round_no, status)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_dt_bets_user_round ON dt_bets(user_id, round_no)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS dt_action_requests (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('cancel','cancelAll')),
          target_id TEXT,
          round_no INTEGER NOT NULL,
          amount_cents INTEGER NOT NULL DEFAULT 0,
          claim_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_support_grants_from ON support_grants(from_user_id, created_at DESC)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_support_grants_to ON support_grants(to_user_id, created_at DESC)"),
        // 自动奖励（288 + 20 名额）每账号只发一次。
        db.prepare(`CREATE TABLE IF NOT EXISTS referral_auto_rewards (
          user_id TEXT PRIMARY KEY,
          balance_cents INTEGER NOT NULL,
          quota INTEGER NOT NULL,
          downline_recharge_cents INTEGER NOT NULL,
          turnover_cents INTEGER NOT NULL,
          claim_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        // 每日返水结算记录：user + 上海日期 + 类型唯一，懒结算幂等。
        db.prepare(`CREATE TABLE IF NOT EXISTS rebate_settlements (
          user_id TEXT NOT NULL,
          date_key TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('rebate_self','rebate_downline')),
          turnover_cents INTEGER NOT NULL DEFAULT 0,
          amount_cents INTEGER NOT NULL DEFAULT 0,
          claim_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, date_key, type)
        )`),
        // 大舞台（朋友圈式晒图）+ 爆奖公告。图片压缩后以 data URL 存 D1（无 R2 绑定）。
        db.prepare(`CREATE TABLE IF NOT EXISTS stage_posts (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          text TEXT NOT NULL DEFAULT '',
          image_data TEXT,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted')),
          deleted_by TEXT,
          is_bot INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_stage_posts_status_time ON stage_posts(status, created_at DESC)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_stage_posts_user_time ON stage_posts(user_id, created_at DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS stage_likes (
          post_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (post_id, user_id)
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS stage_comments (
          id TEXT PRIMARY KEY,
          post_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          text TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','deleted')),
          deleted_by TEXT,
          is_bot INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_stage_comments_post_time ON stage_comments(post_id, status, created_at)"),
        // 打赏记录 id 即 requestId（幂等）；玩家间转账全额到作者、不抽成、不计游戏流水。
        db.prepare(`CREATE TABLE IF NOT EXISTS stage_tips (
          id TEXT PRIMARY KEY,
          post_id TEXT NOT NULL,
          from_user_id TEXT NOT NULL,
          to_user_id TEXT NOT NULL,
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          claim_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_stage_tips_post_time ON stage_tips(post_id, created_at DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS stage_admin_audit (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          target_id TEXT NOT NULL,
          detail TEXT,
          created_at INTEGER NOT NULL
        )`),
        // CG飞行员（Crash）：变长周期（投注8s→飞行→坠毁展示3s），局号顺序递增；
        // seed 由服务器主密钥派生，hash 先公布、坠毁后公布 seed 可验；爆点飞行中不下发。
        db.prepare(`CREATE TABLE IF NOT EXISTS pilot_rounds (
          round_no INTEGER PRIMARY KEY,
          seed TEXT NOT NULL,
          seed_hash TEXT NOT NULL,
          crash_x10000 INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','settling','settled')),
          claim_id TEXT,
          claim_at INTEGER,
          cycle_started_at INTEGER NOT NULL,
          betting_ends_at INTEGER NOT NULL,
          flight_started_at INTEGER NOT NULL,
          crash_at INTEGER NOT NULL,
          cycle_ends_at INTEGER NOT NULL,
          total_bet_cents INTEGER NOT NULL DEFAULT 0,
          total_payout_cents INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          settled_at INTEGER
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_pilot_rounds_status_crash ON pilot_rounds(status, crash_at)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS pilot_bets (
          id TEXT PRIMARY KEY,
          round_no INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          slot TEXT NOT NULL CHECK (slot IN ('A','B')),
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          auto_x100 INTEGER,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled','cashed','lost')),
          cashout_x10000 INTEGER,
          payout_cents INTEGER,
          cashout_request_id TEXT,
          cancel_request_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_pilot_bets_round_status ON pilot_bets(round_no, status)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_pilot_bets_user_round ON pilot_bets(user_id, round_no)"),
        // shannxi28：60 秒一期服务器时钟（投注40→开奖10→结算展示10），期号确定性推导。
        db.prepare(`CREATE TABLE IF NOT EXISTS sx28_rounds (
          period_no INTEGER PRIMARY KEY,
          seed TEXT NOT NULL,
          seed_hash TEXT NOT NULL,
          d1 INTEGER NOT NULL,
          d2 INTEGER NOT NULL,
          d3 INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','settling','settled')),
          claim_id TEXT,
          claim_at INTEGER,
          cycle_started_at INTEGER NOT NULL,
          betting_ends_at INTEGER NOT NULL,
          settle_at INTEGER NOT NULL,
          cycle_ends_at INTEGER NOT NULL,
          total_bet_cents INTEGER NOT NULL DEFAULT 0,
          total_payout_cents INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          settled_at INTEGER
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_sx28_rounds_status_settle ON sx28_rounds(status, settle_at)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS sx28_bets (
          id TEXT PRIMARY KEY,
          period_no INTEGER NOT NULL,
          user_id TEXT NOT NULL,
          zone TEXT NOT NULL,
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled','paid')),
          payout_cents INTEGER,
          cancel_request_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_sx28_bets_period_status ON sx28_bets(period_no, status)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_sx28_bets_user_period ON sx28_bets(user_id, period_no)"),
        // 客服系统：每玩家一条会话（user_id 唯一），消息 id 即 requestId 幂等；
        // 图片压缩后 data URL 存 D1（同大舞台限长）。封禁账号也可联系客服申诉。
        db.prepare(`CREATE TABLE IF NOT EXISTS support_threads (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
          user_unread INTEGER NOT NULL DEFAULT 0,
          admin_unread INTEGER NOT NULL DEFAULT 0,
          last_sender TEXT,
          last_message_at INTEGER NOT NULL,
          resolved_at INTEGER,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_support_threads_status_time ON support_threads(status, admin_unread DESC, last_message_at DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS support_messages (
          id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          sender TEXT NOT NULL CHECK (sender IN ('user','admin','system')),
          text TEXT NOT NULL DEFAULT '',
          image_data TEXT,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_support_messages_thread_time ON support_messages(thread_id, created_at)"),
        // VIP 奖励领取记录：id 确定性唯一键（晋级 user:up:等级 / 月礼 user:mo:期号），
        // 天然防重复领；claim_token=requestId 区分本次新领与幂等重复。
        db.prepare(`CREATE TABLE IF NOT EXISTS vip_claims (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('upgrade','monthly')),
          level INTEGER NOT NULL,
          period_key TEXT NOT NULL DEFAULT '',
          amount_cents INTEGER NOT NULL,
          claim_token TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_vip_claims_user_time ON vip_claims(user_id, created_at DESC)"),
        // 场馆制钱包（20270102-venue）：主余额 users.balance_cents + 五个场馆钱包。
        // 游戏扣款/派彩只动对应场馆；充值/返水/VIP/58/288/打赏/兑换/手动上分仍走主余额。
        db.prepare(`CREATE TABLE IF NOT EXISTS venue_wallets (
          user_id TEXT NOT NULL,
          venue TEXT NOT NULL CHECK (venue IN ('cjb','live','qipai','lottery','pilot')),
          balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
          updated_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (user_id, venue)
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS venue_transfer_audit (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          venue TEXT NOT NULL,
          direction TEXT NOT NULL CHECK (direction IN ('in','out')),
          amount_cents INTEGER NOT NULL DEFAULT 0,
          applied INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_venue_transfer_audit_user ON venue_transfer_audit(user_id, created_at DESC)"),
        // 用户主页/头像审核/礼物打赏（20270102-profile-gifts）。
        // avatar_reviews 即审核队列+审计（pending/approved/rejected+原因+审核时间）；
        // gift_tips id 即 requestId 幂等，礼物全额到对方主余额、不抽成、不计流水/充值/VIP。
        db.prepare(`CREATE TABLE IF NOT EXISTS avatar_reviews (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          image_data TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','superseded')),
          reason TEXT,
          created_at INTEGER NOT NULL,
          reviewed_at INTEGER
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_avatar_reviews_status_time ON avatar_reviews(status, created_at)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_avatar_reviews_user_time ON avatar_reviews(user_id, created_at DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS gift_tips (
          id TEXT PRIMARY KEY,
          from_user_id TEXT NOT NULL,
          to_user_id TEXT NOT NULL,
          post_id TEXT,
          gift_id TEXT NOT NULL,
          gift_name TEXT NOT NULL,
          unit_cents INTEGER NOT NULL CHECK (unit_cents > 0),
          qty INTEGER NOT NULL DEFAULT 1 CHECK (qty > 0),
          amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
          claim_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_gift_tips_to_time ON gift_tips(to_user_id, created_at DESC)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_gift_tips_post_time ON gift_tips(post_id, created_at DESC)"),
        // 后台人机运营置顶帖（20270102-bot-boost）：计划 id 即 requestId 幂等，
        // 明细逐条排期（立即或未来 N 小时不规则到达，懒生成到点生效，可撤销未到达）。
        db.prepare(`CREATE TABLE IF NOT EXISTS bot_boost_plans (
          id TEXT PRIMARY KEY,
          post_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','cancelled')),
          like_count INTEGER NOT NULL DEFAULT 0,
          comment_count INTEGER NOT NULL DEFAULT 0,
          tip_bot_count INTEGER NOT NULL DEFAULT 0,
          tip_total_cents INTEGER NOT NULL DEFAULT 0,
          delay_hours REAL NOT NULL DEFAULT 0,
          detail_json TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          cancelled_at INTEGER
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_bot_boost_plans_post_time ON bot_boost_plans(post_id, created_at DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS bot_boost_items (
          id TEXT PRIMARY KEY,
          plan_id TEXT NOT NULL,
          post_id TEXT NOT NULL,
          bot_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('like','comment','tip')),
          text TEXT,
          gift_id TEXT,
          gift_name TEXT,
          unit_cents INTEGER NOT NULL DEFAULT 0,
          qty INTEGER NOT NULL DEFAULT 0,
          amount_cents INTEGER NOT NULL DEFAULT 0,
          scheduled_at INTEGER NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','applied','skipped','cancelled')),
          claim_id TEXT,
          applied_at INTEGER,
          created_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_bot_boost_items_due ON bot_boost_items(status, scheduled_at)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_bot_boost_items_plan ON bot_boost_items(plan_id, status)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS promo_first_recharge (
          user_id TEXT PRIMARY KEY,
          recharge_cents INTEGER NOT NULL DEFAULT 0,
          bonus_cents INTEGER NOT NULL DEFAULT 0,
          source TEXT NOT NULL DEFAULT '',
          reason TEXT NOT NULL DEFAULT '',
          request_id TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS promo_signins (
          user_id TEXT NOT NULL,
          date_key TEXT NOT NULL,
          amount_cents INTEGER NOT NULL DEFAULT 0,
          turnover_cents INTEGER NOT NULL DEFAULT 0,
          cycle_day INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          PRIMARY KEY (user_id, date_key)
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS promo_signin_streak_bonus (
          user_id TEXT PRIMARY KEY,
          amount_cents INTEGER NOT NULL DEFAULT 0,
          date_key TEXT NOT NULL DEFAULT '',
          created_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS promo_audit (
          id TEXT PRIMARY KEY,
          action TEXT NOT NULL,
          detail_json TEXT,
          created_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS sx28_action_requests (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          action TEXT NOT NULL CHECK (action IN ('cancel','cancelAll')),
          target_id TEXT,
          period_no INTEGER NOT NULL,
          amount_cents INTEGER NOT NULL DEFAULT 0,
          claim_id TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`),
      ];
      // 核心建表分块容错：单条失败（如老表缺列导致索引失败）不整批回滚。
      let failures = await runBatchTolerant(db, coreStmts);

      // 列迁移：PRAGMA 一次 batch 查全部表（计 1 query），缺列 ALTER 分块容错。
      const migTables = [...new Set(COLUMN_MIGRATIONS.map(([t]) => t))];
      const pragmaResults = await db.batch(
        migTables.map((t) => db.prepare(`PRAGMA table_info(${t})`)),
      );
      const existing = new Set();
      migTables.forEach((t, i) => {
        for (const row of pragmaResults[i]?.results || []) {
          const name = row?.name ?? row?.[1];
          if (name) existing.add(`${t}.${name}`);
        }
      });
      const missingCols = COLUMN_MIGRATIONS.filter(([t, c]) => !existing.has(`${t}.${c}`));
      if (missingCols.length) {
        // 并发 isolate 可能已加列：重复列逐条容错忽略，不计入 failures。
        await runBatchTolerant(db, missingCols.map(([t, c, d]) =>
          db.prepare(`ALTER TABLE ${t} ADD COLUMN ${c} ${d}`)), 20);
      }
      // 列补齐后重试核心失败项（多为索引引用新列）；仍失败则不写标记，
      // 下次 invocation 继续重试，但本次请求照常放行（已有表可用）。
      if (failures.length) {
        const retry = await runBatchTolerant(db, coreStmts);
        failures = retry;
      }
      const backfillDone = await backfillUids(db);
      // 索引 + 种子设置分块容错；版本标记单独最后写，绝不与索引同批。
      const nowMs = String(Date.now());
      const finalFailures = await runBatchTolerant(db, [
        db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_cg_address_key ON users(cg_address_key)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_stage_posts_pinned ON stage_posts(status, pinned_at DESC, created_at DESC)"),
        db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS idx_users_uid ON users(uid) WHERE uid IS NOT NULL"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_users_parent ON users(parent_id)"),
        // D1 读优化覆盖索引：聚合/流水/爆奖/路单走索引免全表扫（行读按索引项计但免回表）。
        db.prepare("CREATE INDEX IF NOT EXISTS idx_rounds_applied_time_cover ON game_rounds(applied, created_at, game, bet_cents, win_cents, delta_cents, user_id)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_rounds_user_applied_cover ON game_rounds(user_id, applied, created_at, bet_cents, win_cents)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_rounds_applied_game_time ON game_rounds(applied, game, created_at)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_ledger_time_type ON ledger(created_at, type, amount_cents, user_id)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_ledger_user_type_time ON ledger(user_id, type, created_at, amount_cents)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_house_ledger_time_delta ON house_banker_ledger(created_at, delta_cents)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_stage_posts_bot_time ON stage_posts(is_bot, created_at)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_users_created_asc ON users(created_at)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_exchange_time_status ON exchange_requests(created_at, status, points_cents, cg_amount)"),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_dt_rounds_status_round ON dt_rounds(status, round_no DESC)"),
        db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('rate_pepper', ?)")
          .bind(bytesToHex(randomBytes(32))),
        // 飞行员/shannxi28 种子主密钥：只存服务器 app_settings，绝不下发。
        db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('pilot_master_secret', ?)")
          .bind(bytesToHex(randomBytes(32))),
        db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('sx28_master_secret', ?)")
          .bind(bytesToHex(randomBytes(32))),
        db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('slot_room_started_at', ?)")
          .bind(nowMs),
        db.prepare("INSERT OR IGNORE INTO app_settings (key, value) VALUES ('referral_started_at', ?)")
          .bind(nowMs),
      ]);
      // 全部成功、或仅索引类失败（如重复 cg_address_key='' 使唯一索引建不了，
      // 应用层仍查唯一性）才写标记走快路径；建表/种子失败不写标记、
      // 下次重试迁移。无论哪种都不抛错阻断请求。
      const indexOnly = [...failures, ...finalFailures]
        .every((f) => /UNIQUE constraint|already exists|no such column/i.test(f.message));
      if (indexOnly && backfillDone) {
        await db.prepare(`INSERT INTO app_settings (key, value) VALUES ('schema_version', ?)
                    ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
          .bind(SCHEMA_VERSION).run();
      }
    })().catch((error) => {
      schemaPromises.delete(db);
      throw error;
    });
    schemaPromises.set(db, promise);
  }
  await promise;
}

async function ratePepper(db) {
  const cached = ttlGet("rate_pepper");
  if (cached !== undefined) return cached;
  const row = await db.prepare("SELECT value FROM app_settings WHERE key = 'rate_pepper'").first();
  return ttlSet("rate_pepper", row?.value || "sss-rate-limit", 10 * 60 * 1000);
}

/* ---------- 老虎机概率实时调控 ----------
   每款游戏一组百分比倍率（100=当前定版概率），存 app_settings.slot_tuning_v1。
   spin 每局直接读 D1，保存后下一局立即生效；玩家端接口不下发这些参数。 */
export const SLOT_TUNING_GAMES = ["nr", "mj", "mf"];
export const SLOT_TUNING_KEYS = ["hit", "wild", "high", "free"];
export const SLOT_TUNING_DEFAULT = { hit: 100, wild: 100, high: 100, free: 100 };

export function defaultSlotTuning() {
  return {
    nr: { ...SLOT_TUNING_DEFAULT },
    mj: { ...SLOT_TUNING_DEFAULT },
    mf: { ...SLOT_TUNING_DEFAULT },
  };
}

function normalizeSlotTuning(raw) {
  const out = defaultSlotTuning();
  if (raw && typeof raw === "object") {
    for (const game of SLOT_TUNING_GAMES) {
      const src = raw[game];
      if (!src || typeof src !== "object") continue;
      for (const key of SLOT_TUNING_KEYS) {
        const value = Number(src[key]);
        if (Number.isFinite(value)) {
          out[game][key] = Math.max(0, Math.min(300, Math.round(value)));
        }
      }
    }
  }
  return out;
}

// 校验后台提交的调控值：支持 {nr:{hit..}} 部分游戏/部分字段合并；
// 任一值非整数或超出 0-300 返回 null（服务器拒绝，不做静默钳制）。
export function validateSlotTuningPatch(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) return null;
  const games = Object.keys(patch);
  if (!games.length) return null;
  const out = {};
  for (const game of games) {
    if (!SLOT_TUNING_GAMES.includes(game)) return null;
    const src = patch[game];
    if (!src || typeof src !== "object" || Array.isArray(src)) return null;
    const keys = Object.keys(src);
    if (!keys.length) return null;
    out[game] = {};
    for (const key of keys) {
      if (!SLOT_TUNING_KEYS.includes(key)) return null;
      const value = src[key];
      if (!Number.isInteger(value) || value < 0 || value > 300) return null;
      out[game][key] = value;
    }
  }
  return out;
}

export async function getSlotTuning(db) {
  const cached = ttlGet("slot_tuning");
  if (cached !== undefined) return cached;
  await ensureSchema(db);
  const row = await db
    .prepare("SELECT value FROM app_settings WHERE key = 'slot_tuning_v1'")
    .first();
  let parsed = null;
  try { parsed = row?.value ? JSON.parse(row.value) : null; } catch { parsed = null; }
  return ttlSet("slot_tuning", {
    tuning: normalizeSlotTuning(parsed?.games),
    updatedAt: Number(parsed?.updatedAt || 0) || null,
  }, 10000);
}

// 百分比 -> 倍率因子（100 -> 1），供引擎使用。
export function slotTuningFactors(tuning, game) {
  const src = (tuning && tuning[game]) || SLOT_TUNING_DEFAULT;
  const out = {};
  for (const key of SLOT_TUNING_KEYS) {
    const value = Number(src[key]);
    out[key] = Number.isFinite(value) ? Math.max(0, Math.min(300, value)) / 100 : 1;
  }
  return out;
}

export async function setSlotTuning(db, patch, requestId) {
  await ensureSchema(db);
  const existing = await db
    .prepare("SELECT id FROM slot_tuning_audit WHERE id = ?")
    .bind(requestId)
    .first();
  if (existing) {
    const current = await getSlotTuning(db);
    return { ...current, duplicate: true };
  }
  const before = await getSlotTuning(db);
  const next = normalizeSlotTuning(before.tuning);
  for (const game of Object.keys(patch)) Object.assign(next[game], patch[game]);
  const now = Date.now();
  const value = JSON.stringify({ games: next, updatedAt: now });
  await db.batch([
    db.prepare(
      "INSERT INTO slot_tuning_audit (id, old_json, new_json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
    ).bind(requestId, JSON.stringify(before.tuning), JSON.stringify(next), now),
    // 手动保存也记入庄家运营审计：自动运营以手动值为起点调整。
    db.prepare(
      `INSERT INTO house_ops_audit (id, action, reason, old_json, new_json, metrics_json, created_at)
       VALUES (?, 'manual', ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    ).bind(
      `manual:${requestId}`,
      "管理员手动保存概率调控，自动运营以此为起点",
      JSON.stringify(before.tuning),
      JSON.stringify(next),
      JSON.stringify({ source: "manual" }),
      now,
    ),
    db.prepare(
      `INSERT INTO app_settings (key, value) VALUES ('slot_tuning_v1', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(value),
  ]);
  ttlSet("slot_tuning", { tuning: next, updatedAt: now }, 10000);
  return { tuning: next, updatedAt: now, duplicate: false };
}

/* ---------- 官方公告（后台编辑，大舞台顶部置顶，玩家只读） ----------
   存 app_settings.official_announcement_v1；从未编辑过时下发默认欢迎语，
   管理员清空后存空标题/正文，玩家端不显示。保存/清空写 announcement_audit，
   requestId 幂等（重复请求不重复应用）。 */
export const DEFAULT_ANNOUNCEMENT = {
  title: "欢迎来到 SSS娱乐",
  body: "希望你的每一次投注都是SSS级。龙虎斗、CG飞行员、shannxi28 24 小时不间断开局，老虎机共享房间奖金池持续累积中，祝各位老板爆奖连连！",
  updatedAt: null,
};
export function validateAnnouncement(title, body) {
  const t = String(title ?? "").trim();
  const b = String(body ?? "").trim();
  if (!t && !b) return { title: "", body: "" }; // 清空
  if (!t || !b) return null;
  if (t.length > 60 || b.length > 1000) return null;
  return { title: t, body: b };
}
export async function getAnnouncement(db) {
  const cached = ttlGet("announcement");
  if (cached !== undefined) return cached;
  await ensureSchema(db);
  const row = await db
    .prepare("SELECT value FROM app_settings WHERE key = 'official_announcement_v1'")
    .first();
  if (!row?.value) return ttlSet("announcement", { ...DEFAULT_ANNOUNCEMENT }, 30000);
  let parsed = null;
  try { parsed = JSON.parse(row.value); } catch { parsed = null; }
  if (!parsed) return ttlSet("announcement", { ...DEFAULT_ANNOUNCEMENT }, 30000);
  return ttlSet("announcement", {
    title: String(parsed.title || ""),
    body: String(parsed.body || ""),
    updatedAt: Number(parsed.updatedAt || 0) || null,
  }, 30000);
}
export async function setAnnouncement(db, announcement, requestId, now = Date.now()) {
  await ensureSchema(db);
  const auditId = `announce:${requestId}`;
  const existing = await db
    .prepare("SELECT id FROM announcement_audit WHERE id = ?")
    .bind(auditId)
    .first();
  const before = await getAnnouncement(db);
  if (existing) return { announcement: before, duplicate: true };
  const next = { title: announcement.title, body: announcement.body, updatedAt: now };
  const action = next.title || next.body ? "save" : "clear";
  await db.batch([
    db.prepare(
      `INSERT INTO announcement_audit (id, action, old_json, new_json, created_at)
       VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    ).bind(auditId, action, JSON.stringify(before), JSON.stringify(next), now),
    db.prepare(
      `INSERT INTO app_settings (key, value) VALUES ('official_announcement_v1', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(JSON.stringify(next)),
  ]);
  ttlSet("announcement", next, 30000);
  return { announcement: next, duplicate: false };
}

/* ---------- 庄家输赢 + 自动运营调控 ----------
   口径：庄家净输赢 = 流水(bet) - 派彩(win)，正=庄家赢。
   庄家游戏：三款老虎机(含购买免费)、28、龙虎斗(直播桌+历史平台庄家房)、
   百家乐(独立+多人房平台庄)、牛牛(独立版)、骰宝。
   多人房间玩家互打（炸金花/德州/麻将/房间牛牛轮庄）庄家不抽水，
   只显示流水，不计入庄家输赢。
   自动运营只调三款老虎机 hit/wild/high/free，不改卡牌/28/龙虎发牌赔率。 */
export const HOUSE_OPS = {
  sampleTurnoverCents: 2000000, // ¥20,000
  sampleRounds: 1000,
  singleTurnoverCents: 1000000, // ¥10,000
  cooldownMs: 6 * 60 * 60 * 1000,
  evalThrottleMs: 30 * 60 * 1000,
  clampMin: 80,
  clampMax: 115,
  windowMs: 24 * 60 * 60 * 1000,
};
const HOUSE_GAME_DEFS = [
  { key: "nr", name: "NEON REELS", house: true },
  { key: "mj", name: "麻将夺宝", house: true },
  { key: "mf", name: "黑帮风云", house: true },
  { key: "g28", name: "大小单双 28", house: true },
  { key: "dragonTiger", name: "龙虎斗直播桌", house: true, note: "含历史平台庄家房；待结算见汇总" },
  { key: "baccarat", name: "百家乐", house: true, note: "独立版+多人房平台庄" },
  { key: "niuniu", name: "牛牛", house: true, note: "独立版（房间轮庄计入多人房间）" },
  { key: "sicbo", name: "骰宝", house: true },
  { key: "pilot", name: "CG飞行员", house: true, note: "Crash 约97%返奖" },
  { key: "shannxi28", name: "shannxi28（陕西28）", house: true },
  { key: "rooms", name: "多人房间（玩家互打）", house: false, note: "炸金花/德州/麻将/房间牛牛，庄家不抽水，不计庄家输赢" },
];
const HOUSE_BUCKET_SQL = `CASE
  WHEN game IN ('nr','nr-buy') THEN 'nr'
  WHEN game = 'mj' THEN 'mj'
  WHEN game IN ('mf','mf-buy') THEN 'mf'
  WHEN game = 'g28' THEN 'g28'
  WHEN game = 'dragonTiger' THEN 'dragonTiger'
  WHEN game = 'baccarat' THEN 'baccarat'
  WHEN game = 'sicbo' THEN 'sicbo'
  WHEN game = 'pilot' THEN 'pilot'
  WHEN game = 'shannxi28' THEN 'shannxi28'
  WHEN game = 'niuniu' AND COALESCE(result_json,'') LIKE '%"room":true%' THEN 'rooms'
  WHEN game = 'niuniu' THEN 'niuniu'
  WHEN game IN ('zhajinhua','holdem') OR game LIKE 'mahjong-%' THEN 'rooms'
  ELSE 'other' END`;
const HOUSE_COST_TYPES = {
  slotRoomPrizeCents: ["slot_room_prize"],
  slotLossCompensationCents: ["slot_loss_compensation"],
  rebateCents: ["rebate_self", "rebate_downline"],
  support58Cents: ["support58"],
  autoRewardCents: ["referral_auto_reward"],
  vipRewardCents: ["vip_reward"],
};

export function houseRangeBounds(rangeKey, now = Date.now()) {
  const day = shanghaiDateBounds(shanghaiDateKey(now));
  const DAY = 24 * 60 * 60 * 1000;
  switch (rangeKey) {
    case "today": return { key: "today", label: "今日", start: day.start, end: day.end };
    case "last7": return { key: "last7", label: "近7日", start: day.start - 6 * DAY, end: day.end };
    case "last30": return { key: "last30", label: "近30日", start: day.start - 29 * DAY, end: day.end };
    default: return { key: "all", label: "全部", start: 0, end: 4102444800000 };
  }
}

async function houseAggregate(db, start, end) {
  const cacheKey = `houseAgg:${start}:${Math.floor(end / 30000)}`;
  const cachedAgg = ttlGet(cacheKey);
  if (cachedAgg !== undefined) return cachedAgg;
  const [roundsRes, ledgerRes] = await db.batch([
    db.prepare(
      `SELECT ${HOUSE_BUCKET_SQL} AS bucket,
              COALESCE(SUM(bet_cents),0) AS turnover_cents,
              COALESCE(SUM(win_cents),0) AS payout_cents,
              COUNT(*) AS rounds,
              COUNT(DISTINCT user_id) AS players
       FROM game_rounds
       WHERE applied = 1 AND created_at >= ? AND created_at < ?
       GROUP BY bucket`,
    ).bind(start, end),
    db.prepare(
      `SELECT type, COALESCE(SUM(amount_cents),0) AS amount_cents
       FROM ledger
       WHERE created_at >= ? AND created_at < ?
         AND type IN ('slot_room_prize','slot_loss_compensation','rebate_self','rebate_downline','support58','referral_auto_reward','vip_reward')
       GROUP BY type`,
    ).bind(start, end),
  ]);
  const byBucket = {};
  for (const row of roundsRes?.results || []) byBucket[row.bucket] = row;
  const games = HOUSE_GAME_DEFS.map((def) => {
    const row = byBucket[def.key] || {};
    const turnoverCents = Number(row.turnover_cents || 0);
    const payoutCents = Number(row.payout_cents || 0);
    return {
      key: def.key,
      name: def.name,
      house: def.house,
      note: def.note || null,
      turnoverCents,
      payoutCents,
      houseNetCents: def.house ? turnoverCents - payoutCents : null,
      rtp: turnoverCents > 0 ? payoutCents / turnoverCents : null,
      rounds: Number(row.rounds || 0),
      players: Number(row.players || 0),
    };
  });
  const ledgerByType = {};
  for (const row of ledgerRes?.results || []) ledgerByType[row.type] = Number(row.amount_cents || 0);
  const costs = {};
  let costsTotalCents = 0;
  for (const [field, types] of Object.entries(HOUSE_COST_TYPES)) {
    costs[field] = types.reduce((sum, t) => sum + Number(ledgerByType[t] || 0), 0);
    costsTotalCents += costs[field];
  }
  costs.totalCents = costsTotalCents;
  const houseGames = games.filter((g) => g.house);
  const turnoverCents = houseGames.reduce((s, g) => s + g.turnoverCents, 0);
  const payoutCents = houseGames.reduce((s, g) => s + g.payoutCents, 0);
  const houseNetCents = turnoverCents - payoutCents;
  return ttlSet(cacheKey, {
    games,
    totals: {
      turnoverCents,
      payoutCents,
      houseNetCents,
      rtp: turnoverCents > 0 ? payoutCents / turnoverCents : null,
      rounds: houseGames.reduce((s, g) => s + g.rounds, 0),
      costs,
      comprehensiveNetCents: houseNetCents - costsTotalCents,
      comprehensiveRtp: turnoverCents > 0 ? (payoutCents + costsTotalCents) / turnoverCents : null,
    },
  }, 30000);
}

/** 龙虎直播桌风控档位：按当日庄家净输赢分级（不改牌、不改赔率，只控敞口/限额）。
    dailyNetCents 正=庄家净盈。返回单人/全桌/单局最坏敞口上限（分）。 */
export function dtRiskTier(dailyNetCents) {
  const net = Number(dailyNetCents || 0);
  if (net <= -5000000) return { tier: "tight2", label: "收紧二档（当日净亏≥¥50,000）", maxUserCents: 250000, maxTableCents: 2500000, exposureCapCents: 1000000 };
  if (net <= -2000000) return { tier: "tight1", label: "收紧一档（当日净亏≥¥20,000）", maxUserCents: 500000, maxTableCents: 5000000, exposureCapCents: 2000000 };
  if (net >= 5000000) return { tier: "loose", label: "放宽档（当日净盈≥¥50,000）", maxUserCents: 1500000, maxTableCents: 15000000, exposureCapCents: 6000000 };
  return { tier: "normal", label: "正常档", maxUserCents: 1000000, maxTableCents: 10000000, exposureCapCents: 4000000 };
}

export async function houseStats(db, rangeKey = "today", now = Date.now()) {
  await ensureSchema(db);
  const bounds = houseRangeBounds(rangeKey, now);
  const agg = await houseAggregate(db, bounds.start, bounds.end);
  const houseRow = await db
    .prepare("SELECT balance_cents FROM house_banker WHERE id = 1")
    .first();
  const todayBounds = houseRangeBounds("today", now);
  const dtNetRow = await db
    .prepare(
      `SELECT COALESCE(SUM(delta_cents),0) AS net FROM house_banker_ledger
       WHERE created_at >= ? AND created_at < ?
         AND (detail_json IS NULL OR detail_json NOT LIKE '%"settlement":true%')`,
    )
    .bind(todayBounds.start, todayBounds.end)
    .first();
  const dtDailyNetCents = Number(dtNetRow?.net || 0);
  const dragonTigerRisk = { dailyNetCents: dtDailyNetCents, ...dtRiskTier(dtDailyNetCents) };
  // 运营建议：非老虎机庄家游戏近7日净亏且流水>=¥10,000 红色提醒，不自动改赔率。
  const week = houseRangeBounds("last7", now);
  const weekAgg = bounds.key === "last7" ? agg : await houseAggregate(db, week.start, week.end);
  const suggestions = weekAgg.games
    .filter((g) => g.house && !SLOT_TUNING_GAMES.includes(g.key)
      && g.houseNetCents < 0 && g.turnoverCents >= HOUSE_OPS.singleTurnoverCents)
    .map((g) => ({
      game: g.key,
      name: g.name,
      level: "danger",
      turnoverCents: g.turnoverCents,
      houseNetCents: g.houseNetCents,
      rtp: g.rtp,
      advice: g.key === "dragonTiger"
        ? "近7日庄家净亏：建议降低单人/全桌限额、核查大额玩家与和局注占比；已有单日净亏止损，不自动改赔率。"
        : `近7日${g.name}庄家净亏：建议核查大额玩家、降低单注上限或人工评估赔率；不自动改发牌/赔率。`,
    }));
  return {
    range: bounds.key,
    rangeLabel: bounds.label,
    startAt: bounds.start > 0 ? new Date(bounds.start).toISOString() : null,
    endAt: new Date(bounds.end).toISOString(),
    games: agg.games,
    totals: { ...agg.totals, housePendingCents: Number(houseRow?.balance_cents || 0) },
    suggestions,
    dragonTigerRisk,
  };
}

/* ----- 自动运营设置与评估 ----- */
export async function getHouseAutoOps(db) {
  const cached = ttlGet("house_auto_ops");
  if (cached !== undefined) return cached;
  await ensureSchema(db);
  const row = await db
    .prepare("SELECT value FROM app_settings WHERE key = 'house_auto_ops_v1'")
    .first();
  let parsed = null;
  try { parsed = row?.value ? JSON.parse(row.value) : null; } catch { parsed = null; }
  return ttlSet("house_auto_ops", {
    enabled: parsed?.enabled !== false, // 默认开启
    lastAdjustAt: Number(parsed?.lastAdjustAt || 0) || null,
    lastEvalAt: Number(parsed?.lastEvalAt || 0) || null,
    lastDecision: parsed?.lastDecision || null,
    updatedAt: Number(parsed?.updatedAt || 0) || null,
  }, 10000);
}

async function saveHouseAutoOps(db, settings, now) {
  ttlSet("house_auto_ops", { ...settings, updatedAt: now }, 10000);
  const value = JSON.stringify({ ...settings, updatedAt: now });
  await db.prepare(
    `INSERT INTO app_settings (key, value) VALUES ('house_auto_ops_v1', ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).bind(value).run();
}

export async function setHouseAutoOpsEnabled(db, enabled, requestId, now = Date.now()) {
  await ensureSchema(db);
  const auditId = `toggle:${requestId}`;
  const existing = await db.prepare("SELECT id FROM house_ops_audit WHERE id = ?").bind(auditId).first();
  const current = await getHouseAutoOps(db);
  if (existing) return { ...current, duplicate: true };
  const next = { ...current, enabled: Boolean(enabled) };
  await db.batch([
    db.prepare(
      `INSERT INTO house_ops_audit (id, action, reason, old_json, new_json, metrics_json, created_at)
       VALUES (?, 'toggle', ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    ).bind(auditId, enabled ? "管理员开启自动运营" : "管理员关闭自动运营",
      JSON.stringify({ enabled: current.enabled }), JSON.stringify({ enabled: next.enabled }),
      JSON.stringify({ source: "manual" }), now),
    db.prepare(
      `INSERT INTO app_settings (key, value) VALUES ('house_auto_ops_v1', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(JSON.stringify({ ...next, updatedAt: now })),
  ]);
  return { ...next, duplicate: false };
}

// 纯判定：输入近24h三款合计(含叠加成本)与单款数据，输出动作。便于测试与后台展示。
export function decideHouseAutoOps({ turnoverCents, payoutCents, costsCents, rounds, perGame }) {
  const comprehensivePayoutCents = payoutCents + costsCents;
  const rtp = turnoverCents > 0 ? comprehensivePayoutCents / turnoverCents : null;
  const houseNetCents = turnoverCents - comprehensivePayoutCents;
  const base = { turnoverCents, payoutCents, costsCents, comprehensivePayoutCents, rounds, rtp, houseNetCents };
  if (turnoverCents < HOUSE_OPS.sampleTurnoverCents || rounds < HOUSE_OPS.sampleRounds) {
    return { ...base, action: "hold", delta: 0, targets: [],
      reason: `样本不足（近24h老虎机流水 ¥${(turnoverCents / 100).toFixed(2)} / ${rounds} 局，门槛 ¥20,000 且 1000 局），不动` };
  }
  // 单款明显偏离优先只调该款（单款返奖率不含共享叠加成本）。
  const singles = (perGame || []).filter((g) => g.turnoverCents >= HOUSE_OPS.singleTurnoverCents && g.rtp != null);
  const downSingle = singles.filter((g) => g.rtp > 1).sort((a, b) => b.rtp - a.rtp)[0];
  if (downSingle) {
    return { ...base, action: "down", delta: -5, targets: [downSingle.key],
      reason: `${downSingle.name} 近24h返奖率 ${(downSingle.rtp * 100).toFixed(1)}% > 100% 且流水达标，只下调该款 5 个百分点` };
  }
  const upSingle = singles.filter((g) => g.rtp < 0.85).sort((a, b) => a.rtp - b.rtp)[0];
  if (upSingle) {
    return { ...base, action: "up", delta: 5, targets: [upSingle.key],
      reason: `${upSingle.name} 近24h返奖率 ${(upSingle.rtp * 100).toFixed(1)}% < 85% 且流水达标，只上调该款 5 个百分点` };
  }
  const pct = (rtp * 100).toFixed(1);
  if (rtp > 0.98 || houseNetCents < 0) {
    return { ...base, action: "down", delta: -5, targets: [...SLOT_TUNING_GAMES],
      reason: `近24h综合返奖率 ${pct}% > 98%（含瓜分/补偿/返水），庄家优先，三款同步下调 5 个百分点` };
  }
  if (rtp > 0.96) {
    return { ...base, action: "down", delta: -3, targets: [...SLOT_TUNING_GAMES],
      reason: `近24h综合返奖率 ${pct}% 在 96–98%，三款同步下调 3 个百分点` };
  }
  if (rtp >= 0.90) {
    return { ...base, action: "hold", delta: 0, targets: [],
      reason: `近24h综合返奖率 ${pct}% 在健康区 90–96%（庄家毛利 4–10%），不动` };
  }
  if (rtp >= 0.85) {
    return { ...base, action: "up", delta: 3, targets: [...SLOT_TUNING_GAMES],
      reason: `近24h综合返奖率 ${pct}% 在 85–90%，庄家盈利较多，三款同步上调 3 个百分点回馈玩家` };
  }
  return { ...base, action: "up", delta: 5, targets: [...SLOT_TUNING_GAMES],
    reason: `近24h综合返奖率 ${pct}% < 85%，庄家净利超过流水 15%，三款同步上调 5 个百分点回馈玩家` };
}

export async function evaluateHouseAutoOps(db, now = Date.now()) {
  await ensureSchema(db);
  const start = now - HOUSE_OPS.windowMs;
  const agg = await houseAggregate(db, start, now + 1);
  const slots = agg.games.filter((g) => SLOT_TUNING_GAMES.includes(g.key));
  const turnoverCents = slots.reduce((s, g) => s + g.turnoverCents, 0);
  const payoutCents = slots.reduce((s, g) => s + g.payoutCents, 0);
  const rounds = slots.reduce((s, g) => s + g.rounds, 0);
  // 自动评估叠加成本：共享瓜分 + 输额补偿 + 返水（窗口内）。
  const costsCents = agg.totals.costs.slotRoomPrizeCents
    + agg.totals.costs.slotLossCompensationCents
    + agg.totals.costs.rebateCents;
  const decision = decideHouseAutoOps({ turnoverCents, payoutCents, costsCents, rounds, perGame: slots });
  return { ...decision, perGame: slots, windowStartAt: new Date(start).toISOString(), evaluatedAt: now };
}

// 把 delta 应用到目标游戏四项：每项钳制 80–115；手动值在区间外时不强行拉回
// （尊重手动活动/停机设置），该项跳过并在审计 metrics 中标注。
export function applyHouseDelta(tuning, targets, delta) {
  const next = normalizeSlotTuning(tuning);
  const skipped = [];
  let changed = false;
  for (const game of targets) {
    for (const key of SLOT_TUNING_KEYS) {
      const old = next[game][key];
      if (old < HOUSE_OPS.clampMin || old > HOUSE_OPS.clampMax) {
        skipped.push(`${game}.${key}=${old}`);
        continue;
      }
      const value = Math.max(HOUSE_OPS.clampMin, Math.min(HOUSE_OPS.clampMax, old + delta));
      if (value !== old) changed = true;
      next[game][key] = value;
    }
  }
  return { next, changed, skipped };
}

// spin 后懒触发：开关/冷却/评估节流检查后才聚合评估；调整写审计并更新调控。
// 任何失败由调用方吞掉，绝不影响本局结算。
export async function maybeRunHouseAutoOps(db, now = Date.now()) {
  await ensureSchema(db);
  const settings = await getHouseAutoOps(db);
  if (!settings.enabled) return { ran: false, reason: "disabled", settings };
  const nextAdjustAt = settings.lastAdjustAt ? settings.lastAdjustAt + HOUSE_OPS.cooldownMs : null;
  if (nextAdjustAt && now < nextAdjustAt) {
    return { ran: false, reason: "cooldown", nextAdjustAt, settings };
  }
  if (settings.lastEvalAt && now - settings.lastEvalAt < HOUSE_OPS.evalThrottleMs) {
    return { ran: false, reason: "eval_throttle", settings };
  }
  const decision = await evaluateHouseAutoOps(db, now);
  const decisionSummary = {
    action: decision.action, delta: decision.delta, targets: decision.targets,
    reason: decision.reason, rtp: decision.rtp, turnoverCents: decision.turnoverCents,
    rounds: decision.rounds, houseNetCents: decision.houseNetCents, evaluatedAt: now,
  };
  if (!decision.delta || !decision.targets.length) {
    await saveHouseAutoOps(db, { ...settings, lastEvalAt: now, lastDecision: decisionSummary }, now);
    return { ran: true, adjusted: false, decision, settings: { ...settings, lastEvalAt: now } };
  }
  const { tuning } = await getSlotTuning(db);
  const { next, changed, skipped } = applyHouseDelta(tuning, decision.targets, decision.delta);
  if (!changed) {
    const reason = skipped.length
      ? `手动参数在自动区间 80–115 外（${skipped.join(", ")}），自动运营不强行覆盖`
      : "参数已到钳制边界（80–115），本次无实际变化";
    await saveHouseAutoOps(db, {
      ...settings, lastEvalAt: now,
      lastDecision: { ...decisionSummary, action: "hold", delta: 0, reason },
    }, now);
    return { ran: true, adjusted: false, decision: { ...decision, reason }, skipped, settings };
  }
  // 6 小时桶确定性审计 id 防并发双调；与调控/设置同批写入。
  const bucket = Math.floor(now / HOUSE_OPS.cooldownMs);
  const auditId = `house-auto:${bucket}`;
  const existing = await db.prepare("SELECT id FROM house_ops_audit WHERE id = ?").bind(auditId).first();
  if (existing) return { ran: false, reason: "concurrent", settings };
  const metrics = { ...decisionSummary, source: "auto", skipped };
  await db.batch([
    db.prepare(
      `INSERT INTO house_ops_audit (id, action, reason, old_json, new_json, metrics_json, created_at)
       VALUES (?, 'auto', ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
    ).bind(auditId, decision.reason, JSON.stringify(tuning), JSON.stringify(next), JSON.stringify(metrics), now),
    db.prepare(
      "INSERT INTO slot_tuning_audit (id, old_json, new_json, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO NOTHING",
    ).bind(auditId, JSON.stringify(tuning), JSON.stringify(next), now),
    db.prepare(
      `INSERT INTO app_settings (key, value) VALUES ('slot_tuning_v1', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(JSON.stringify({ games: next, updatedAt: now })),
    db.prepare(
      `INSERT INTO app_settings (key, value) VALUES ('house_auto_ops_v1', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(JSON.stringify({
      ...settings, lastAdjustAt: now, lastEvalAt: now, lastDecision: decisionSummary, updatedAt: now,
    })),
  ]);
  return { ran: true, adjusted: true, decision, tuning: next, skipped };
}

export async function houseOpsAdminData(db, rangeKey = "today", now = Date.now()) {
  await ensureSchema(db);
  const [stats, settings, tuningData, evaluation, auditRes] = await Promise.all([
    houseStats(db, rangeKey, now),
    getHouseAutoOps(db),
    getSlotTuning(db),
    evaluateHouseAutoOps(db, now),
    db.prepare(
      "SELECT id, action, reason, old_json, new_json, metrics_json, created_at FROM house_ops_audit ORDER BY created_at DESC LIMIT 20",
    ).all(),
  ]);
  const nextAdjustAt = settings.lastAdjustAt ? settings.lastAdjustAt + HOUSE_OPS.cooldownMs : null;
  const parse = (v) => { try { return v ? JSON.parse(v) : null; } catch { return null; } };
  return {
    ...stats,
    autoOps: {
      enabled: settings.enabled,
      lastAdjustAt: settings.lastAdjustAt ? new Date(settings.lastAdjustAt).toISOString() : null,
      lastEvalAt: settings.lastEvalAt ? new Date(settings.lastEvalAt).toISOString() : null,
      nextAdjustAt: nextAdjustAt ? new Date(nextAdjustAt).toISOString() : null,
      cooldownActive: Boolean(nextAdjustAt && now < nextAdjustAt),
      tuning: tuningData.tuning,
      evaluation: {
        action: evaluation.action, delta: evaluation.delta, targets: evaluation.targets,
        reason: evaluation.reason, rtp: evaluation.rtp,
        turnoverCents: evaluation.turnoverCents, payoutCents: evaluation.payoutCents,
        costsCents: evaluation.costsCents, rounds: evaluation.rounds,
        houseNetCents: evaluation.houseNetCents, perGame: evaluation.perGame,
        windowStartAt: evaluation.windowStartAt,
      },
      guardrails: {
        sampleTurnoverCents: HOUSE_OPS.sampleTurnoverCents,
        sampleRounds: HOUSE_OPS.sampleRounds,
        cooldownHours: 6, clampMin: HOUSE_OPS.clampMin, clampMax: HOUSE_OPS.clampMax,
      },
      recentAdjustments: (auditRes?.results || []).map((row) => ({
        id: row.id, action: row.action, reason: row.reason,
        oldTuning: parse(row.old_json), newTuning: parse(row.new_json),
        metrics: parse(row.metrics_json),
        createdAt: new Date(Number(row.created_at)).toISOString(),
      })),
    },
  };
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
    displayName: user.display_name || user.username,
    avatar: user.avatar_data || null,
    profilePublic: Number(user.profile_public ?? 1) !== 0,
    avatarReviewStatus: user.avatar_review_status || null,
    avatarReviewReason: user.avatar_review_reason || "",
    uid: user.uid || null,
    supportQuota: Number(user.support_quota || 0),
    cgAddress: cgAddress || null,
    needsCg: !cgValid,
    cgInvalid: Boolean(cgAddress) && !cgValid,
    balanceCents: Number(user.balance_cents || 0),
    freeLeft: Number(user.free_left || 0),
    freeBetCents: Number(user.free_bet_cents || 0),
    freeWinCents: Number(user.free_win_cents || 0),
    mjFreeLeft: Number(user.mj_free_left || 0),
    mjFreeBetCents: Number(user.mj_free_bet_cents || 0),
    mjFreeWinCents: Number(user.mj_free_win_cents || 0),
    mfFreeLeft: Number(user.mf_free_left || 0),
    mfFreeBetCents: Number(user.mf_free_bet_cents || 0),
    mfFreeWinCents: Number(user.mf_free_win_cents || 0),
    banned: Boolean(user.banned_at),
    bannedAt: user.banned_at ? new Date(Number(user.banned_at)).toISOString() : null,
    banReason: user.banned_at ? (user.ban_reason || "") : "",
    createdAt: user.created_at ? new Date(Number(user.created_at)).toISOString() : null,
  };
}

export function isBanned(user) {
  return Boolean(user?.banned_at);
}

/** 封禁拦截：下注/充值/兑换/大舞台互动/扶持赠送等动作统一返回此错误。 */
export function requireNotBanned(user) {
  if (!isBanned(user)) return null;
  const reason = String(user.ban_reason || "").trim();
  return apiError(
    "BANNED",
    `账号已被封禁，资金已清零，不能游戏、充值、兑换 CG 币或发布大舞台${reason ? `（原因：${reason}）` : ""}，如有疑问请联系管理员`,
    403,
  );
}


// ================= 场馆制钱包（20270102-venue） =================
// cjb=CJB电子（nr/mj/mf 老虎机）；live=真人视讯（龙虎直播+百家乐直播）；
// qipai=棋牌（炸金花/德州/麻将房/牛牛/骰宝，含多人房带入带出）；
// lottery=彩票（28 + shannxi28）；pilot=CG飞行员。
// 进入场馆默认主余额全额转入；退出时场馆余额全额转回主余额（有未结算/进行中状态时拦截）。
// 转账 ledger type venue_transfer_in/out：不计充值（只认 redeem）、不计流水
// （game_rounds 口径）、不计返水/庄家成本（只认指定 type），不污染统计。
export const VENUES = {
  cjb: { name: "CJB电子" },
  live: { name: "真人视讯" },
  qipai: { name: "棋牌" },
  lottery: { name: "彩票" },
  pilot: { name: "CG飞行员" },
};
export const GAME_VENUE = {
  nr: "cjb", mj: "cjb", mf: "cjb", "nr-buy": "cjb", "mf-buy": "cjb",
  dragonTiger: "live", baccarat: "live",
  zhajinhua: "qipai", holdem: "qipai", niuniu: "qipai", sicbo: "qipai",
  "mahjong-tuidaohu": "qipai", "mahjong-hongzhong": "qipai", "mahjong-xuezhan": "qipai",
  g28: "lottery", shannxi28: "lottery",
  pilot: "pilot",
};
export function isVenue(venue) {
  return Object.prototype.hasOwnProperty.call(VENUES, String(venue || ""));
}
export function venueName(venue) {
  return VENUES[venue]?.name || String(venue || "");
}
export function venueInsufficientMessage(venue) {
  return `${venueName(venue)}场馆余额不足，请点悬浮球从主余额转入后再玩`;
}
export async function ensureVenueWallet(db, userId, venue) {
  await ensureSchema(db);
  await db
    .prepare("INSERT OR IGNORE INTO venue_wallets (user_id, venue, balance_cents, updated_at) VALUES (?, ?, 0, ?)")
    .bind(userId, venue, Date.now())
    .run();
}
export async function venueBalance(db, userId, venue) {
  await ensureSchema(db);
  const row = await db
    .prepare("SELECT balance_cents FROM venue_wallets WHERE user_id = ? AND venue = ?")
    .bind(userId, venue)
    .first();
  return Number(row?.balance_cents || 0);
}
/** 钱包总览：{ mainCents, totalCents, venues:{cjb:{name,balanceCents},...} }。userOrId 可传 users 行或 id。 */
export async function getWallets(db, userOrId) {
  await ensureSchema(db);
  const userId = typeof userOrId === "string" ? userOrId : userOrId?.id;
  const venues = {};
  for (const [key, def] of Object.entries(VENUES)) venues[key] = { name: def.name, balanceCents: 0 };
  if (!userId) return { mainCents: 0, totalCents: 0, venues };
  const hasBalance = typeof userOrId === "object" && userOrId && userOrId.balance_cents !== undefined;
  const [userRow, rows] = await Promise.all([
    hasBalance ? Promise.resolve(null)
      : db.prepare("SELECT balance_cents FROM users WHERE id = ?").bind(userId).first(),
    db.prepare("SELECT venue, balance_cents FROM venue_wallets WHERE user_id = ?").bind(userId).all(),
  ]);
  const mainCents = Number(userRow?.balance_cents ?? (typeof userOrId === "object" ? userOrId?.balance_cents : 0) ?? 0);
  let venueTotal = 0;
  for (const row of rows?.results || []) {
    if (venues[row.venue]) {
      venues[row.venue].balanceCents = Number(row.balance_cents || 0);
      venueTotal += venues[row.venue].balanceCents;
    }
  }
  return { mainCents, totalCents: mainCents + venueTotal, venues };
}
async function venueTransferExisting(db, requestId, userId, venue, direction) {
  const existing = await db.prepare("SELECT * FROM venue_transfer_audit WHERE id = ?").bind(requestId).first();
  if (!existing) return null;
  if (existing.user_id !== userId || existing.venue !== venue || existing.direction !== direction) {
    return { error: apiError("REQUEST_CONFLICT", "请求编号冲突，请重试", 409) };
  }
  if (Number(existing.applied) === 1) {
    return { amountCents: Number(existing.amount_cents || 0), duplicate: true, wallets: await getWallets(db, userId) };
  }
  return { pending: true, existing };
}
/**
 * 主余额 -> 场馆钱包。amountCents 为 null/undefined 时全额转入。
 * 返回 { amountCents, wallets, duplicate } 或 { error: apiError Response }。
 * 原子 batch：审计占位(applied=0) -> 扣主余额 -> 场馆入账(UPSERT) -> ledger -> applied=1；
 * 同 requestId 重复提交不重复转账。封禁账号不可转入。
 */
export async function transferMainToVenue(db, userId, venue, amountCents, requestId) {
  await ensureSchema(db);
  if (!isVenue(venue)) return { error: apiError("BAD_VENUE", "场馆不正确", 400) };
  if (!validRequestId(requestId)) return { error: apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400) };
  const dup = await venueTransferExisting(db, requestId, userId, venue, "in");
  if (dup && !dup.pending) return dup;
  const user = await getUserById(db, userId);
  if (!user) return { error: apiError("UNAUTHORIZED", "请先登录账号", 401) };
  if (isBanned(user)) return { error: requireNotBanned(user) };
  const mainCents = Number(user.balance_cents || 0);
  const amount = amountCents === null || amountCents === undefined ? mainCents : Number(amountCents);
  if (!Number.isSafeInteger(amount) || amount <= 0) {
    return { error: apiError("BAD_AMOUNT", amountCents == null ? "主余额为 0，无可转入金额，请先充值" : "转入金额不正确", 400) };
  }
  if (amount > mainCents) return { error: apiError("INSUFFICIENT_BALANCE", "主余额不足，无法转入该金额", 402) };
  const now = Date.now();
  const venueBefore = await venueBalance(db, userId, venue);
  const metadata = JSON.stringify({
    venue, venueName: venueName(venue),
    note: `主余额转入${venueName(venue)}场馆`,
    mainAfterCents: mainCents - amount, venueAfterCents: venueBefore + amount,
  });
  await db.batch([
    db.prepare(
      `INSERT INTO venue_transfer_audit (id, user_id, venue, direction, amount_cents, applied, created_at)
       SELECT ?, id, ?, 'in', ?, 0, ? FROM users
       WHERE id = ? AND banned_at IS NULL AND balance_cents >= ?
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, venue, amount, now, userId, amount),
    db.prepare(
      `UPDATE users SET balance_cents = balance_cents - ?, updated_at = ?
       WHERE id = ? AND balance_cents >= ?
         AND EXISTS (SELECT 1 FROM venue_transfer_audit WHERE id = ? AND user_id = users.id AND applied = 0)`,
    ).bind(amount, now, userId, amount, requestId),
    db.prepare(
      `INSERT INTO venue_wallets (user_id, venue, balance_cents, updated_at)
       SELECT ?, ?, ?, ? WHERE EXISTS (
         SELECT 1 FROM venue_transfer_audit WHERE id = ? AND user_id = ? AND applied = 0)
       ON CONFLICT(user_id, venue) DO UPDATE SET
         balance_cents = venue_wallets.balance_cents + excluded.balance_cents,
         updated_at = excluded.updated_at`,
    ).bind(userId, venue, amount, now, requestId, userId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, user_id, 'venue_transfer_in', ?, balance_cents, ?, ?, ?
       FROM venue_wallets WHERE user_id = ? AND venue = ?
         AND EXISTS (SELECT 1 FROM venue_transfer_audit WHERE id = ? AND user_id = ? AND applied = 0)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(`venue-in:${requestId}`, amount, requestId, metadata, now, userId, venue, requestId, userId),
    db.prepare(
      `UPDATE venue_transfer_audit SET applied = 1
       WHERE id = ? AND applied = 0 AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(requestId, `venue-in:${requestId}`),
  ]);
  const audit = await db.prepare("SELECT * FROM venue_transfer_audit WHERE id = ?").bind(requestId).first();
  if (!audit || Number(audit.applied) !== 1) {
    const again = await venueTransferExisting(db, requestId, userId, venue, "in");
    if (again && !again.pending) return again;
    const fresh = await getUserById(db, userId);
    if (isBanned(fresh)) return { error: requireNotBanned(fresh) };
    if (Number(fresh?.balance_cents || 0) < amount) {
      return { error: apiError("INSUFFICIENT_BALANCE", "主余额不足，无法转入该金额", 402) };
    }
    return { error: apiError("STATE_CONFLICT", "转账状态已变化，请重试", 409) };
  }
  return { amountCents: Number(audit.amount_cents || 0), duplicate: false, wallets: await getWallets(db, userId) };
}
/** 退出场馆拦截原因（无拦截返回 null）。表未建（rooms/baccarat 自建表）时按无拦截处理。 */
export async function venueExitBlocker(db, user, venue) {
  await ensureSchema(db);
  const userId = typeof user === "string" ? user : user?.id;
  if (!userId || !isVenue(venue)) return null;
  const count = async (sql) => {
    try {
      const row = await db.prepare(sql).bind(userId).first();
      return Number(row?.n || 0);
    } catch { return 0; }
  };
  if (venue === "cjb") {
    const fresh = (await getUserById(db, userId)) || user;
    const free = Number(fresh?.free_left || 0) + Number(fresh?.mj_free_left || 0) + Number(fresh?.mf_free_left || 0);
    if (free > 0) return "CJB电子还有免费旋转未用完，用完后才能退出场馆（余额转回主余额）";
  } else if (venue === "live") {
    if (await count("SELECT COUNT(*) AS n FROM dt_bets WHERE user_id = ? AND status = 'active'") > 0) {
      return "真人视讯龙虎斗还有未结算下注，结算后才能退出场馆";
    }
    if (await count("SELECT COUNT(*) AS n FROM baccarat_bets WHERE user_id = ? AND status = 'active'") > 0) {
      return "真人视讯百家乐还有未结算下注，结算后才能退出场馆";
    }
  } else if (venue === "qipai") {
    if (await count("SELECT COUNT(*) AS n FROM room_players WHERE user_id = ?") > 0) {
      return "你还在棋牌房间内，离桌带出筹码后才能退出场馆";
    }
  } else if (venue === "lottery") {
    if (await count("SELECT COUNT(*) AS n FROM sx28_bets WHERE user_id = ? AND status = 'active'") > 0) {
      return "彩票 shannxi28 还有未结算下注，结算后才能退出场馆";
    }
  } else if (venue === "pilot") {
    if (await count("SELECT COUNT(*) AS n FROM pilot_bets WHERE user_id = ? AND status = 'active'") > 0) {
      return "CG飞行员还有未结算投注，结算后才能退出场馆";
    }
  }
  return null;
}
/**
 * 场馆钱包 -> 主余额（全额退出）。有未结算/进行中状态时返回 { blocked, error } 不转账；
 * 场馆余额为 0 时直接成功（amountCents=0，不写审计/ledger）。封禁账号余额已清零，同样走 0 路径。
 */
export async function exitVenueToMain(db, userId, venue, requestId) {
  return transferVenueToMain(db, userId, venue, null, requestId);
}
/**
 * 场馆钱包 -> 主余额（部分转出；amountCents 为 null 时全额）。
 * 未结算/进行中状态拦截与退出场馆同一口径；金额超场馆余额拒绝；
 * 原子 batch + requestId 幂等（direction='out'，与全额退出共用审计）。
 */
export async function transferVenueToMain(db, userId, venue, amountCents, requestId) {
  await ensureSchema(db);
  if (!isVenue(venue)) return { error: apiError("BAD_VENUE", "场馆不正确", 400) };
  if (!validRequestId(requestId)) return { error: apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400) };
  const dup = await venueTransferExisting(db, requestId, userId, venue, "out");
  if (dup && !dup.pending) return dup;
  const user = await getUserById(db, userId);
  if (!user) return { error: apiError("UNAUTHORIZED", "请先登录账号", 401) };
  const blocker = await venueExitBlocker(db, user, venue);
  if (blocker) return { blocked: blocker, error: apiError("VENUE_EXIT_BLOCKED", blocker, 409) };
  const venueCents = await venueBalance(db, userId, venue);
  const amount = amountCents === null || amountCents === undefined ? venueCents : Number(amountCents);
  if (!Number.isSafeInteger(amount) || amount < 0) {
    return { error: apiError("BAD_AMOUNT", "转出金额不正确", 400) };
  }
  if (amount > venueCents) {
    return { error: apiError("INSUFFICIENT_BALANCE", `${venueName(venue)}场馆余额不足，无法转出该金额`, 402) };
  }
  if (amount <= 0) return { amountCents: 0, duplicate: false, wallets: await getWallets(db, userId) };
  const now = Date.now();
  const metadata = JSON.stringify({
    venue, venueName: venueName(venue),
    note: `${venueName(venue)}场馆余额转回主余额`,
    mainAfterCents: Number(user.balance_cents || 0) + amount, venueAfterCents: venueCents - amount,
  });
  await db.batch([
    db.prepare(
      `INSERT INTO venue_transfer_audit (id, user_id, venue, direction, amount_cents, applied, created_at)
       SELECT ?, user_id, venue, 'out', ?, 0, ?
       FROM venue_wallets WHERE user_id = ? AND venue = ? AND balance_cents >= ?
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, amount, now, userId, venue, amount),
    db.prepare(
      `UPDATE venue_wallets SET balance_cents = balance_cents - ?, updated_at = ?
       WHERE user_id = ? AND venue = ? AND balance_cents >= ?
         AND EXISTS (SELECT 1 FROM venue_transfer_audit WHERE id = ? AND user_id = ? AND applied = 0)`,
    ).bind(amount, now, userId, venue, amount, requestId, userId),
    db.prepare(
      `UPDATE users SET balance_cents = balance_cents + (
         SELECT amount_cents FROM venue_transfer_audit WHERE id = ?), updated_at = ?
       WHERE id = ?
         AND EXISTS (SELECT 1 FROM venue_transfer_audit WHERE id = ? AND user_id = users.id AND applied = 0)`,
    ).bind(requestId, now, userId, requestId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, user_id, 'venue_transfer_out',
              -(SELECT amount_cents FROM venue_transfer_audit WHERE id = ?),
              balance_cents, ?, ?, ?
       FROM venue_wallets WHERE user_id = ? AND venue = ?
         AND EXISTS (SELECT 1 FROM venue_transfer_audit WHERE id = ? AND user_id = ? AND applied = 0)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(`venue-out:${requestId}`, requestId, requestId, metadata, now, userId, venue, requestId, userId),
    db.prepare(
      `UPDATE venue_transfer_audit SET applied = 1
       WHERE id = ? AND applied = 0 AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(requestId, `venue-out:${requestId}`),
  ]);
  const audit = await db.prepare("SELECT * FROM venue_transfer_audit WHERE id = ?").bind(requestId).first();
  if (!audit || Number(audit.applied) !== 1) {
    const again = await venueTransferExisting(db, requestId, userId, venue, "out");
    if (again && !again.pending) return again;
    if ((await venueBalance(db, userId, venue)) <= 0) {
      return { amountCents: 0, duplicate: false, wallets: await getWallets(db, userId) };
    }
    return { error: apiError("STATE_CONFLICT", "退出场馆状态已变化，请重试", 409) };
  }
  return { amountCents: Number(audit.amount_cents || 0), duplicate: false, wallets: await getWallets(db, userId) };
}
/** 进入场馆：主余额全额转入（主余额为 0 时直接进入，不报错）。封禁不可进入。 */
export async function enterVenue(db, user, venue, requestId) {
  await ensureSchema(db);
  if (!isVenue(venue)) return { error: apiError("BAD_VENUE", "场馆不正确", 400) };
  const userId = typeof user === "string" ? user : user?.id;
  const fresh = userId ? await getUserById(db, userId) : null;
  if (!fresh) return { error: apiError("UNAUTHORIZED", "请先登录账号", 401) };
  if (isBanned(fresh)) return { error: requireNotBanned(fresh) };
  const dup = validRequestId(requestId)
    ? await venueTransferExisting(db, requestId, userId, venue, "in")
    : null;
  if (dup && !dup.pending) return dup;
  if (Number(fresh.balance_cents || 0) <= 0) {
    return { amountCents: 0, duplicate: false, wallets: await getWallets(db, userId) };
  }
  return transferMainToVenue(db, userId, venue, null, requestId);
}

/**
 * 后台封禁（原子 batch）：清零主余额+全部场馆钱包+三款免费旋转、写 ledger ban_clear
 * （负额为总资产，metadata 拆分主/各场馆）、待处理兑换自动拒绝且不退款、
 * 写审计（cleared_cents=总资产，detail_json 拆分）。requestId 幂等；
 * 已封禁时不重复清零（封禁后已结算派彩入场馆冻结，不可兑换/游戏）。
 * ban_clear 不计流水（game_rounds 口径）、不计充值（只认 redeem）、
 * 不计返水/庄家成本（只认指定 type），不污染统计。
 */
export async function banUser(db, userId, reason, requestId) {
  await ensureSchema(db);
  const cleanReason = String(reason || "").trim().slice(0, 200);
  const existing = await db.prepare("SELECT * FROM user_ban_audit WHERE id = ?").bind(requestId).first();
  if (existing) {
    if (existing.user_id !== userId || existing.action !== "ban") return { conflict: true };
    return { duplicate: true, audit: existing };
  }
  const target = await getUserById(db, userId);
  if (!target) return { notFound: true };
  if (isBanned(target)) return { alreadyBanned: true, user: target };
  const now = Date.now();
  const wallets = await getWallets(db, userId);
  const breakdown = {
    mainCents: wallets.mainCents,
    venues: Object.fromEntries(Object.entries(wallets.venues).map(([k, v]) => [k, v.balanceCents])),
    totalCents: wallets.totalCents,
  };
  const metadata = JSON.stringify({ note: "账号封禁，资金清零", reason: cleanReason || null, admin: true, breakdown });
  const totalSql = `(balance_cents + COALESCE((SELECT SUM(balance_cents) FROM venue_wallets WHERE user_id = users.id), 0))`;
  await db.batch([
    db.prepare(
      `INSERT INTO user_ban_audit
         (id, user_id, action, reason, cleared_cents, rejected_exchange_count, rejected_exchange_cents, detail_json, created_at)
       SELECT ?, id, 'ban', ?, ${totalSql},
              (SELECT COUNT(*) FROM exchange_requests WHERE user_id = users.id AND status = 'pending'),
              (SELECT COALESCE(SUM(points_cents),0) FROM exchange_requests WHERE user_id = users.id AND status = 'pending'),
              ?, ?
       FROM users WHERE id = ? AND banned_at IS NULL
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, cleanReason || null, JSON.stringify(breakdown), now, userId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, id, 'ban_clear', -${totalSql}, 0, ?, ?, ?
       FROM users WHERE id = ? AND banned_at IS NULL
         AND EXISTS (SELECT 1 FROM user_ban_audit WHERE id = ? AND user_id = users.id)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(`ban-clear:${requestId}`, requestId, metadata, now, userId, requestId),
    db.prepare(
      `UPDATE exchange_requests
       SET status = 'rejected', admin_note = '账号封禁自动拒绝（资金已清零，不退款）',
           processed_at = ?, updated_at = ?
       WHERE user_id = ? AND status = 'pending'
         AND EXISTS (SELECT 1 FROM user_ban_audit WHERE id = ? AND user_id = ?)`,
    ).bind(now, now, userId, requestId, userId),
    db.prepare(
      `UPDATE venue_wallets SET balance_cents = 0, updated_at = ?
       WHERE user_id = ?
         AND EXISTS (SELECT 1 FROM user_ban_audit WHERE id = ? AND user_id = ?)`,
    ).bind(now, userId, requestId, userId),
    db.prepare(
      `UPDATE users
       SET balance_cents = 0, free_left = 0, free_bet_cents = 0, free_win_cents = 0,
           mj_free_left = 0, mj_free_bet_cents = 0, mj_free_win_cents = 0,
           mf_free_left = 0, mf_free_bet_cents = 0, mf_free_win_cents = 0,
           banned_at = ?, ban_reason = ?, updated_at = ?
       WHERE id = ? AND banned_at IS NULL
         AND EXISTS (SELECT 1 FROM user_ban_audit WHERE id = ? AND user_id = users.id)`,
    ).bind(now, cleanReason || null, now, userId, requestId),
  ]);
  const audit = await db.prepare("SELECT * FROM user_ban_audit WHERE id = ?").bind(requestId).first();
  if (!audit) {
    const fresh = await getUserById(db, userId);
    if (isBanned(fresh)) return { alreadyBanned: true, user: fresh };
    return { conflict: true };
  }
  return { duplicate: false, audit, breakdown, user: await getUserById(db, userId) };
}

/**
 * 后台清空余额（原子 batch）：清主余额+全部场馆钱包，不清免费旋转、不封禁、
 * 不动待处理兑换（已扣款待发保持，审计记录其笔数/金额供管理员另行处理）。
 * ledger admin_clear 负额为总资产（metadata 拆分）；审计 cleared_cents=总资产，
 * detail_json 拆分。主+各场馆全为 0 时不写审计/ledger，返回 alreadyZero。
 * 不计充值（只认 redeem）、不计流水（game_rounds）、不计庄家成本/返水，不污染统计。
 */
export async function clearUserBalance(db, userId, reason, requestId) {
  await ensureSchema(db);
  const cleanReason = String(reason || "").trim().slice(0, 200);
  const existing = await db.prepare("SELECT * FROM balance_clear_audit WHERE id = ?").bind(requestId).first();
  if (existing) {
    if (existing.user_id !== userId) return { conflict: true };
    return { duplicate: true, audit: existing, user: await getUserById(db, userId) };
  }
  const target = await getUserById(db, userId);
  if (!target) return { notFound: true };
  const wallets = await getWallets(db, userId);
  if (wallets.totalCents <= 0) return { alreadyZero: true, user: target };
  const now = Date.now();
  const breakdown = {
    mainCents: wallets.mainCents,
    venues: Object.fromEntries(Object.entries(wallets.venues).map(([k, v]) => [k, v.balanceCents])),
    totalCents: wallets.totalCents,
  };
  const metadata = JSON.stringify({ note: "管理员清空余额", reason: cleanReason || null, admin: true, breakdown });
  const totalSql = `(balance_cents + COALESCE((SELECT SUM(balance_cents) FROM venue_wallets WHERE user_id = users.id), 0))`;
  const positiveSql = `(balance_cents > 0 OR EXISTS (SELECT 1 FROM venue_wallets WHERE user_id = users.id AND balance_cents > 0))`;
  await db.batch([
    db.prepare(
      `INSERT INTO balance_clear_audit
         (id, user_id, reason, cleared_cents, pending_exchange_count, pending_exchange_cents, detail_json, created_at)
       SELECT ?, id, ?, ${totalSql},
              (SELECT COUNT(*) FROM exchange_requests WHERE user_id = users.id AND status = 'pending'),
              (SELECT COALESCE(SUM(points_cents),0) FROM exchange_requests WHERE user_id = users.id AND status = 'pending'),
              ?, ?
       FROM users WHERE id = ? AND ${positiveSql}
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, cleanReason || null, JSON.stringify(breakdown), now, userId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, id, 'admin_clear', -${totalSql}, 0, ?, ?, ?
       FROM users WHERE id = ? AND ${positiveSql}
         AND EXISTS (SELECT 1 FROM balance_clear_audit WHERE id = ? AND user_id = users.id)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(`admin-clear:${requestId}`, requestId, metadata, now, userId, requestId),
    db.prepare(
      `UPDATE venue_wallets SET balance_cents = 0, updated_at = ?
       WHERE user_id = ?
         AND EXISTS (SELECT 1 FROM balance_clear_audit WHERE id = ? AND user_id = ?)`,
    ).bind(now, userId, requestId, userId),
    db.prepare(
      `UPDATE users SET balance_cents = 0, updated_at = ?
       WHERE id = ? AND ${positiveSql}
         AND EXISTS (SELECT 1 FROM balance_clear_audit WHERE id = ? AND user_id = users.id)`,
    ).bind(now, userId, requestId),
  ]);
  const audit = await db.prepare("SELECT * FROM balance_clear_audit WHERE id = ?").bind(requestId).first();
  if (!audit) {
    const fresh = await getUserById(db, userId);
    if ((await getWallets(db, userId)).totalCents <= 0) return { alreadyZero: true, user: fresh };
    return { conflict: true };
  }
  return { duplicate: false, audit, breakdown, user: await getUserById(db, userId) };
}

/** 后台解封：只解除封禁状态，不恢复已清零资金。requestId 幂等，写审计。 */
export async function unbanUser(db, userId, reason, requestId) {
  await ensureSchema(db);
  const cleanReason = String(reason || "").trim().slice(0, 200);
  const existing = await db.prepare("SELECT * FROM user_ban_audit WHERE id = ?").bind(requestId).first();
  if (existing) {
    if (existing.user_id !== userId || existing.action !== "unban") return { conflict: true };
    return { duplicate: true, audit: existing };
  }
  const target = await getUserById(db, userId);
  if (!target) return { notFound: true };
  if (!isBanned(target)) return { notBanned: true, user: target };
  const now = Date.now();
  await db.batch([
    db.prepare(
      `INSERT INTO user_ban_audit (id, user_id, action, reason, cleared_cents, created_at)
       SELECT ?, id, 'unban', ?, 0, ? FROM users WHERE id = ? AND banned_at IS NOT NULL
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, cleanReason || null, now, userId),
    db.prepare(
      `UPDATE users SET banned_at = NULL, ban_reason = NULL, updated_at = ?
       WHERE id = ? AND banned_at IS NOT NULL
         AND EXISTS (SELECT 1 FROM user_ban_audit WHERE id = ? AND user_id = users.id)`,
    ).bind(now, userId, requestId),
  ]);
  const audit = await db.prepare("SELECT * FROM user_ban_audit WHERE id = ?").bind(requestId).first();
  if (!audit) {
    const fresh = await getUserById(db, userId);
    if (!isBanned(fresh)) return { notBanned: true, user: fresh };
    return { conflict: true };
  }
  return { duplicate: false, audit, user: await getUserById(db, userId) };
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

// ================= 老虎机全员同房间奖金 =================
// 有效投注口径：普通旋转按投注额，购买免费旋转按购买价，免费旋转投注为 0；
// 免费旋转派彩仍计入派彩，因此会降低玩家累计净输。瓜分权重只看有效投注。
async function slotRoomStartedAt(db) {
  const row = await db
    .prepare("SELECT value FROM app_settings WHERE key = 'slot_room_started_at'")
    .first();
  const value = Number(row?.value || 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

async function ensureSlotRoomCycle(db) {
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO slot_room_cycles
        (cycle_no, status, open_key, threshold_cents, prize_cents,
         total_bet_cents, total_payout_cents, total_rounds, started_at, updated_at)
       SELECT COALESCE((SELECT MAX(cycle_no) FROM slot_room_cycles), 0) + 1,
              'active', 1, ?, ?, 0, 0, 0, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM slot_room_cycles WHERE open_key = 1)
       ON CONFLICT DO NOTHING`,
    )
    .bind(SLOT_ROOM_THRESHOLD_CENTS, SLOT_ROOM_PRIZE_CENTS, now, now)
    .run();
  return db.prepare("SELECT * FROM slot_room_cycles WHERE open_key = 1").first();
}

export function allocateSlotRoomPrize(entries, totalBetCents, prizeCents) {
  const totalBet = BigInt(Math.max(0, Math.trunc(Number(totalBetCents || 0))));
  const prize = BigInt(Math.max(0, Math.trunc(Number(prizeCents || 0))));
  if (totalBet <= 0n || prize <= 0n) return [];
  const allocations = entries
    .filter((entry) => Number(entry.bet_cents || 0) > 0)
    .map((entry) => {
      const bet = BigInt(Math.trunc(Number(entry.bet_cents || 0)));
      const numerator = prize * bet;
      return {
        userId: entry.user_id,
        betCents: Number(bet),
        amountCents: Number(numerator / totalBet),
        remainder: numerator % totalBet,
      };
    });
  let assigned = allocations.reduce((sum, item) => sum + item.amountCents, 0);
  let remaining = Number(prize) - assigned;
  const byRemainder = [...allocations].sort((a, b) => {
    if (a.remainder === b.remainder) return String(a.userId).localeCompare(String(b.userId));
    return a.remainder > b.remainder ? -1 : 1;
  });
  for (const item of byRemainder) {
    if (remaining <= 0) break;
    item.amountCents += 1;
    remaining -= 1;
    assigned += 1;
  }
  return allocations.map(({ remainder, ...item }) => item);
}

async function paySlotRoomPrize(db, cycle, allocation, totalBetCents) {
  const now = Date.now();
  const payoutId = `slot-room-prize:${cycle.id}:${allocation.userId}`;
  if (allocation.amountCents <= 0) {
    await db
      .prepare(
        `INSERT INTO slot_room_payouts
          (id, cycle_id, user_id, amount_cents, bet_cents, total_bet_cents,
           status, claim_id, balance_after_cents, created_at, updated_at, paid_at)
         SELECT ?, ?, ?, 0, ?, ?, 'paid', NULL,
                COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = users.id AND venue = 'cjb'), 0),
                ?, ?, ?
         FROM users WHERE id = ?
         ON CONFLICT(cycle_id, user_id) DO NOTHING`,
      )
      .bind(
        payoutId,
        cycle.id,
        allocation.userId,
        allocation.betCents,
        totalBetCents,
        now,
        now,
        now,
        allocation.userId,
      )
      .run();
    return;
  }

  const existing = await db
    .prepare("SELECT * FROM slot_room_payouts WHERE cycle_id = ? AND user_id = ?")
    .bind(cycle.id, allocation.userId)
    .first();
  if (existing?.status === "paid") return;

  const claimId = randomId("slot-room-claim-");
  if (existing?.status === "pending") {
    // 正常情况下 pending 只存在于同一个原子 batch 内，不会单独落库；
    // 若异常留下 pending 且没有账本，可接管 claim 后继续，避免周期永久卡住。
    const ledger = await db.prepare("SELECT id FROM ledger WHERE id = ?").bind(payoutId).first();
    if (ledger) {
      await db
        .prepare(
          `UPDATE slot_room_payouts
           SET status = 'paid',
               balance_after_cents = (SELECT balance_after_cents FROM ledger WHERE id = ?),
               paid_at = COALESCE(paid_at, ?), updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(payoutId, now, now, payoutId)
        .run();
      return;
    }
    const takeover = await db
      .prepare(
        `UPDATE slot_room_payouts SET claim_id = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(claimId, now, payoutId, payoutId)
      .run();
    if (changes(takeover) !== 1) return;
  }

  const metadata = JSON.stringify({
    note: `老虎机房间第 ${cycle.cycle_no} 周期瓜分：本周期投注 ¥${(allocation.betCents / 100).toFixed(2)}，全房间投注 ¥${(totalBetCents / 100).toFixed(2)}`,
    cycleId: cycle.id,
    cycleNo: cycle.cycle_no,
    betCents: allocation.betCents,
    totalBetCents,
    prizeCents: Number(cycle.prize_cents || SLOT_ROOM_PRIZE_CENTS),
    thresholdCents: Number(cycle.threshold_cents || SLOT_ROOM_THRESHOLD_CENTS),
    venue: "cjb",
  });
  await db.batch([
    db
      .prepare("INSERT OR IGNORE INTO venue_wallets (user_id, venue, balance_cents, updated_at) VALUES (?, 'cjb', 0, ?)")
      .bind(allocation.userId, now),
    db
      .prepare(
        `INSERT INTO slot_room_payouts
          (id, cycle_id, user_id, amount_cents, bet_cents, total_bet_cents,
           status, claim_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
         ON CONFLICT(cycle_id, user_id) DO NOTHING`,
      )
      .bind(
        payoutId,
        cycle.id,
        allocation.userId,
        allocation.amountCents,
        allocation.betCents,
        totalBetCents,
        claimId,
        now,
        now,
      ),
    db
      .prepare(
        `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE user_id = ? AND venue = 'cjb' AND EXISTS (
           SELECT 1 FROM slot_room_payouts
           WHERE id = ? AND claim_id = ? AND status = 'pending'
         )`,
      )
      .bind(allocation.amountCents, now, allocation.userId, payoutId, claimId),
    db
      .prepare(
        `INSERT INTO ledger
          (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, user_id, 'slot_room_prize', ?, balance_cents, ?, ?, ?
         FROM venue_wallets
         WHERE user_id = ? AND venue = 'cjb' AND EXISTS (
           SELECT 1 FROM slot_room_payouts
           WHERE id = ? AND claim_id = ? AND status = 'pending'
         )
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        payoutId,
        allocation.amountCents,
        `slot-room-cycle:${cycle.id}`,
        metadata,
        now,
        allocation.userId,
        payoutId,
        claimId,
      ),
    db
      .prepare(
        `UPDATE slot_room_payouts
         SET status = 'paid',
             balance_after_cents = (SELECT balance_cents FROM venue_wallets WHERE user_id = ? AND venue = 'cjb'),
             paid_at = ?, updated_at = ?
         WHERE id = ? AND claim_id = ? AND status = 'pending'
           AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(allocation.userId, now, now, payoutId, claimId, payoutId),
  ]);
}

/**
 * 共享奖池人机模拟懒结算（checkin-pool）：按小时桶确定性推进人机模拟投注，
 * 净输率约5%；受人机总开关/数量倍率/奖池贡献倍率影响。只推进进度与瓜分占比，
 * 不写 users/ledger/game_rounds，不产生真钱。并发靠 bot_last_settled_at 守卫。
 */
export function slotRoomRawNetLossCents(cycle) {
  return (Number(cycle?.total_bet_cents || 0) - Number(cycle?.total_payout_cents || 0))
    + (Number(cycle?.bot_bet_cents || 0) - Number(cycle?.bot_payout_cents || 0));
}
export function slotRoomEffectiveNetLossCents(cycle) {
  const threshold = Number(cycle?.threshold_cents || SLOT_ROOM_THRESHOLD_CENTS);
  const effective = slotRoomRawNetLossCents(cycle) + Number(cycle?.net_loss_offset_cents || 0);
  return Math.max(0, Math.min(threshold, effective));
}
/**
 * 奖池自愈（pool-fix）：①人机模拟数据 sanity——投注非负、派彩钳制在 [0,投注]
 * （异常时按 95% RTP 重算）、人数钳制；②有效净输托底 0：原始净输为负时
 * 抬高 net_loss_offset_cents 使有效净输=0，之后真实/模拟净输增量正常推进，
 * 不再背负历史巨额负数。只改周期聚合字段，不动任何真人余额/流水。
 */
export async function healSlotRoomCycle(db, cycle) {
  if (!cycle || cycle.status !== "active") return cycle;
  let botBet = Number(cycle.bot_bet_cents || 0);
  let botPayout = Number(cycle.bot_payout_cents || 0);
  let participants = Number(cycle.bot_participants || 0);
  let dirty = false;
  if (!Number.isFinite(botBet) || botBet < 0) { botBet = 0; botPayout = 0; dirty = true; }
  if (!Number.isFinite(botPayout) || botPayout < 0 || botPayout > botBet) {
    botPayout = Math.round(botBet * 0.95); dirty = true;
  }
  if (!Number.isFinite(participants) || participants < 0 || participants > 100000) {
    participants = Math.max(0, Math.min(100000, Math.round(participants) || 0)); dirty = true;
  }
  const raw = (Number(cycle.total_bet_cents || 0) - Number(cycle.total_payout_cents || 0)) + (botBet - botPayout);
  let offset = Number(cycle.net_loss_offset_cents || 0);
  if (!Number.isFinite(offset) || offset < 0) { offset = 0; dirty = true; }
  if (raw + offset < 0) { offset = -raw; dirty = true; }
  if (!dirty) return cycle;
  await db.prepare(
    `UPDATE slot_room_cycles SET bot_bet_cents = ?, bot_payout_cents = ?,
       bot_participants = ?, net_loss_offset_cents = ?, updated_at = ?
     WHERE id = ? AND status = 'active'`,
  ).bind(botBet, botPayout, participants, offset, Date.now(), cycle.id).run();
  return { ...cycle, bot_bet_cents: botBet, bot_payout_cents: botPayout,
    bot_participants: participants, net_loss_offset_cents: offset };
}

export async function accrueBotSlotPool(db, nowMs = Date.now()) {
  await ensureSchema(db);
  let cycle = await ensureSlotRoomCycle(db);
  if (!cycle || cycle.status !== "active") return { accrued: false, cycle };
  cycle = await healSlotRoomCycle(db, cycle);
  const last = Number(cycle.bot_last_settled_at || 0);
  if (!last) {
    // 旧周期首次启用：从现在起算，不回溯补推进。
    const rate = botSlotPoolRate(nowMs, await getBotControl(db));
    await db.prepare(
      `UPDATE slot_room_cycles SET bot_last_settled_at = ?,
         bot_participants = MAX(bot_participants, ?) WHERE id = ? AND bot_last_settled_at IS NULL`,
    ).bind(nowMs, rate.participants, cycle.id).run();
    return { accrued: false, initialized: true, cycle };
  }
  const elapsedMs = nowMs - last;
  if (elapsedMs < 60000) return { accrued: false, cycle };
  const control = await getBotControl(db);
  const cappedMs = Math.min(elapsedMs, 7 * 24 * 3600000);
  let betCents = 0, payoutCents = 0, participants = 0;
  const stepMs = 3600000;
  for (let t = last; t < last + cappedMs; t += stepMs) {
    const frac = Math.min(stepMs, last + cappedMs - t) / stepMs;
    const rate = botSlotPoolRate(t + stepMs / 2, control);
    betCents += Math.round(rate.betCentsPerHour * frac);
    payoutCents += Math.round(rate.payoutCentsPerHour * frac);
    participants = Math.max(participants, rate.participants);
  }
  // 周期内人机参与者随时间累积（新面孔），约每小时新增在线人数的 2%。
  const newFaces = Math.round(participants * 0.02 * (cappedMs / stepMs));
  const updated = await db.prepare(
    `UPDATE slot_room_cycles
     SET bot_bet_cents = bot_bet_cents + ?, bot_payout_cents = bot_payout_cents + ?,
         bot_participants = MAX(bot_participants, ?) + ?, bot_last_settled_at = ?, updated_at = ?
     WHERE id = ? AND status = 'active' AND bot_last_settled_at = ?`,
  ).bind(betCents, payoutCents, participants, newFaces, last + cappedMs, nowMs, cycle.id, last).run();
  return { accrued: changes(updated) === 1, betCents, payoutCents, participants };
}

export async function processSlotRoomDistribution(db, triggerRequestId = null, nowMs = Date.now()) {
  await ensureSchema(db);
  await accrueBotSlotPool(db, nowMs);
  for (let attempt = 0; attempt < 4; attempt += 1) {
    let cycle = await ensureSlotRoomCycle(db);
    if (!cycle) return null;
    cycle = await healSlotRoomCycle(db, cycle);
    const playerNetLossCents = slotRoomEffectiveNetLossCents(cycle);
    if (cycle.status === "active" && playerNetLossCents < Number(cycle.threshold_cents || SLOT_ROOM_THRESHOLD_CENTS)) {
      return null;
    }
    if (cycle.status === "active") {
      const now = Date.now();
      const claimed = await db
        .prepare(
          `UPDATE slot_room_cycles
           SET status = 'distributing', distributing_at = COALESCE(distributing_at, ?),
               trigger_request_id = COALESCE(trigger_request_id, ?), updated_at = ?
           WHERE id = ? AND status = 'active'
             AND (total_bet_cents - total_payout_cents)
               + (bot_bet_cents - bot_payout_cents)
               + COALESCE(net_loss_offset_cents, 0) >= threshold_cents`,
        )
        .bind(now, triggerRequestId || null, now, cycle.id)
        .run();
      if (changes(claimed) !== 1) continue;
      cycle = await db.prepare("SELECT * FROM slot_room_cycles WHERE id = ?").bind(cycle.id).first();
    }
    if (!cycle || cycle.status !== "distributing") continue;

    const entriesResult = await db
      .prepare(
        `SELECT user_id, bet_cents, payout_cents, rounds
         FROM slot_room_entries WHERE cycle_id = ? AND bet_cents > 0
         ORDER BY user_id ASC`,
      )
      .bind(cycle.id)
      .all();
    const entries = entriesResult?.results || [];
    const realBetCents = entries.reduce((sum, entry) => sum + Number(entry.bet_cents || 0), 0);
    const botBetCents = Number(cycle.bot_bet_cents || 0);
    const totalBetCents = realBetCents + botBetCents;
    if (totalBetCents <= 0) {
      return { status: "blocked", cycleId: cycle.id, cycleNo: cycle.cycle_no, reason: "NO_BETS" };
    }
    // 人机也参与瓜分，人机份额不发放归庄家（Xin 定版）；真人按含人机总投注比例分。
    const allAllocations = allocateSlotRoomPrize(
      [...entries, ...(botBetCents > 0 ? [{ user_id: "__bot_pool__", bet_cents: botBetCents }] : [])],
      totalBetCents, Number(cycle.prize_cents || SLOT_ROOM_PRIZE_CENTS));
    const botPrizeCents = allAllocations.find((a) => a.userId === "__bot_pool__")?.amountCents || 0;
    const allocations = allAllocations.filter((a) => a.userId !== "__bot_pool__");
    const realPrizeCents = Number(cycle.prize_cents || SLOT_ROOM_PRIZE_CENTS) - botPrizeCents;
    await db.prepare(
      `UPDATE slot_room_cycles SET bot_prize_cents = ?, real_prize_cents = ?, updated_at = ?
       WHERE id = ? AND status = 'distributing'`,
    ).bind(botPrizeCents, realPrizeCents, Date.now(), cycle.id).run();
    for (const allocation of allocations) {
      await paySlotRoomPrize(db, cycle, allocation, totalBetCents);
    }
    const paid = await db
      .prepare(
        `SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents), 0) AS amount_cents
         FROM slot_room_payouts WHERE cycle_id = ? AND status = 'paid'`,
      )
      .bind(cycle.id)
      .first();
    if (Number(paid?.n || 0) < allocations.length || Number(paid?.amount_cents || 0) !== realPrizeCents) {
      return {
        status: "distributing",
        cycleId: cycle.id,
        cycleNo: cycle.cycle_no,
        paidCount: Number(paid?.n || 0),
        eligibleCount: allocations.length,
        paidCents: Number(paid?.amount_cents || 0),
      };
    }

    const now = Date.now();
    await db.batch([
      db
        .prepare(
          `UPDATE slot_room_cycles
           SET status = 'completed', open_key = NULL, completed_at = COALESCE(completed_at, ?), updated_at = ?
           WHERE id = ? AND status = 'distributing'`,
        )
        .bind(now, now, cycle.id),
      db
        .prepare(
          `INSERT INTO slot_room_cycles
            (cycle_no, status, open_key, threshold_cents, prize_cents,
             total_bet_cents, total_payout_cents, total_rounds, started_at, updated_at)
           SELECT COALESCE((SELECT MAX(cycle_no) FROM slot_room_cycles), 0) + 1,
                  'active', 1, ?, ?, 0, 0, 0, ?, ?
           WHERE NOT EXISTS (SELECT 1 FROM slot_room_cycles WHERE open_key = 1)
           ON CONFLICT DO NOTHING`,
        )
        .bind(SLOT_ROOM_THRESHOLD_CENTS, SLOT_ROOM_PRIZE_CENTS, now, now),
    ]);
    const completed = await db.prepare("SELECT * FROM slot_room_cycles WHERE id = ?").bind(cycle.id).first();
    if (completed?.status === "completed") {
      return {
        status: "completed",
        cycleId: completed.id,
        cycleNo: completed.cycle_no,
        totalBetCents: Number(completed.total_bet_cents || 0),
        totalPayoutCents: Number(completed.total_payout_cents || 0),
        playerNetLossCents: slotRoomEffectiveNetLossCents(completed),
        rawNetLossCents: slotRoomRawNetLossCents(completed),
        prizeCents: Number(completed.prize_cents || SLOT_ROOM_PRIZE_CENTS),
        botPrizeCents: Number(completed.bot_prize_cents || 0),
        realPrizeCents: Number(completed.real_prize_cents || 0),
        paidCount: allocations.length,
        completedAt: completed.completed_at ? new Date(Number(completed.completed_at)).toISOString() : null,
      };
    }
  }
  return null;
}

async function accountSlotRoomRoundInternal(db, requestId) {
  await ensureSchema(db);
  const startedAt = await slotRoomStartedAt(db);
  const round = await getRound(db, requestId);
  if (
    !round ||
    Number(round.applied) !== 1 ||
    !SLOT_ROOM_GAMES.includes(round.game) ||
    Number(round.created_at || 0) < startedAt
  ) {
    return { accounted: false, ignored: true };
  }
  const existing = await db
    .prepare("SELECT * FROM slot_room_rounds WHERE request_id = ?")
    .bind(requestId)
    .first();
  if (existing) {
    const distribution = await processSlotRoomDistribution(db, requestId);
    return { accounted: true, duplicate: true, cycleId: existing.cycle_id, distribution };
  }

  for (let attempt = 0; attempt < 6; attempt += 1) {
    const cycle = await ensureSlotRoomCycle(db);
    if (!cycle) continue;
    if (cycle.status === "distributing") {
      const distribution = await processSlotRoomDistribution(db, requestId);
      if (distribution?.status === "completed") continue;
      return { accounted: false, pending: true, distribution };
    }
    const claimId = randomId("slot-room-account-");
    const now = Date.now();
    await db.batch([
      db
        .prepare(
          `INSERT INTO slot_room_rounds
            (request_id, cycle_id, user_id, game, bet_cents, payout_cents, accounting_claim_id, created_at)
           SELECT gr.request_id, c.id, gr.user_id, gr.game, gr.bet_cents, gr.win_cents, ?, ?
           FROM game_rounds gr
           JOIN slot_room_cycles c ON c.open_key = 1 AND c.status = 'active'
           WHERE gr.request_id = ? AND gr.applied = 1
             AND gr.game IN ('nr', 'mj', 'mf', 'nr-buy', 'mf-buy') AND gr.created_at >= ?
           ON CONFLICT(request_id) DO NOTHING`,
        )
        .bind(claimId, now, requestId, startedAt),
      db
        .prepare(
          `INSERT INTO slot_room_entries
            (cycle_id, user_id, bet_cents, payout_cents, rounds, updated_at)
           SELECT cycle_id, user_id, bet_cents, payout_cents, 1, ?
           FROM slot_room_rounds
           WHERE request_id = ? AND accounting_claim_id = ?
           ON CONFLICT(cycle_id, user_id) DO UPDATE SET
             bet_cents = slot_room_entries.bet_cents + excluded.bet_cents,
             payout_cents = slot_room_entries.payout_cents + excluded.payout_cents,
             rounds = slot_room_entries.rounds + 1,
             updated_at = excluded.updated_at`,
        )
        .bind(now, requestId, claimId),
      db
        .prepare(
          `UPDATE slot_room_cycles
           SET total_bet_cents = total_bet_cents + COALESCE((
                 SELECT bet_cents FROM slot_room_rounds
                 WHERE request_id = ? AND accounting_claim_id = ?
               ), 0),
               total_payout_cents = total_payout_cents + COALESCE((
                 SELECT payout_cents FROM slot_room_rounds
                 WHERE request_id = ? AND accounting_claim_id = ?
               ), 0),
               total_rounds = total_rounds + CASE WHEN EXISTS (
                 SELECT 1 FROM slot_room_rounds
                 WHERE request_id = ? AND accounting_claim_id = ?
               ) THEN 1 ELSE 0 END,
               updated_at = ?
           WHERE id = (SELECT cycle_id FROM slot_room_rounds WHERE request_id = ?)
             AND EXISTS (
               SELECT 1 FROM slot_room_rounds
               WHERE request_id = ? AND accounting_claim_id = ?
             )`,
        )
        .bind(requestId, claimId, requestId, claimId, requestId, claimId, now, requestId, requestId, claimId),
    ]);
    const inserted = await db
      .prepare("SELECT * FROM slot_room_rounds WHERE request_id = ?")
      .bind(requestId)
      .first();
    if (inserted) {
      const distribution = await processSlotRoomDistribution(db, requestId);
      return {
        accounted: true,
        duplicate: inserted.accounting_claim_id !== claimId,
        cycleId: inserted.cycle_id,
        distribution,
      };
    }
    const distribution = await processSlotRoomDistribution(db, requestId);
    if (distribution && distribution.status !== "completed") {
      return { accounted: false, pending: true, distribution };
    }
  }
  return { accounted: false, pending: true };
}

export async function accountSlotRoomRound(db, requestId) {
  return accountSlotRoomRoundInternal(db, requestId);
}

export async function reconcileSlotRoomRounds(db, limit = 100) {
  await ensureSchema(db);
  const startedAt = await slotRoomStartedAt(db);
  const rowsResult = await db
    .prepare(
      `SELECT gr.request_id
       FROM game_rounds gr
       LEFT JOIN slot_room_rounds srr ON srr.request_id = gr.request_id
       WHERE gr.applied = 1 AND gr.game IN ('nr', 'mj', 'mf', 'nr-buy', 'mf-buy')
         AND gr.created_at >= ? AND srr.request_id IS NULL
       ORDER BY gr.created_at ASC, gr.request_id ASC
       LIMIT ?`,
    )
    .bind(startedAt, Math.max(1, Math.min(500, Number(limit) || 100)))
    .all();
  const distributions = [];
  let accounted = 0;
  for (const row of rowsResult?.results || []) {
    const result = await accountSlotRoomRoundInternal(db, row.request_id);
    if (result.accounted) accounted += 1;
    if (result.distribution?.status === "completed") distributions.push(result.distribution);
    if (result.pending) break;
  }
  return { checked: (rowsResult?.results || []).length, accounted, distributions };
}

let lastMaintainSlotRoomAt = 0;
export async function maintainSlotRoom(db, nowMs = Date.now(), force = false) {
  // D1 读优化：对账/瓜分/补偿扫描每 isolate 最多每60秒跑一次；
  // 老虎机结算本身走 accountSlotRoomRound 即时入账+瓜分判定，不受节流影响。
  if (!force && nowMs - lastMaintainSlotRoomAt < 60000) return { skipped: "throttled" };
  lastMaintainSlotRoomAt = nowMs;
  const reconciled = await reconcileSlotRoomRounds(db, 100);
  const distribution = await processSlotRoomDistribution(db, null, nowMs);
  const compensationQueues = await reconcileSlotLossCompensationQueues(db);
  return { ...reconciled, distribution, compensationQueues };
}

// ================= 老虎机输额补偿 =================
// 补偿本身不计入共享房间的玩家累计净输，也不抵扣个人累计净输里程碑；
// 里程碑只按老虎机有效投注与游戏派彩计算，避免同一 ¥5,000 被反复触发。
function cryptoUnit() {
  return crypto.getRandomValues(new Uint32Array(1))[0] / 4294967296;
}

export function rollSlotLossCompensation(jackpotRoll = cryptoUnit(), amountRoll = cryptoUnit()) {
  const jackpot = Number(jackpotRoll) < SLOT_LOSS_COMPENSATION_JACKPOT_BPS / 10000;
  const min = jackpot ? SLOT_LOSS_COMPENSATION_JACKPOT_MIN_CENTS : SLOT_LOSS_COMPENSATION_MIN_CENTS;
  const max = jackpot ? SLOT_LOSS_COMPENSATION_JACKPOT_MAX_CENTS : SLOT_LOSS_COMPENSATION_MAX_CENTS;
  const unit = Math.max(0, Math.min(0.999999999, Number(amountRoll) || 0));
  return {
    amountCents: min + Math.floor(unit * (max - min + 1)),
    jackpot,
  };
}

async function queueSlotLossCompensations(db, cycleId, userId, netLossCents, triggerRequestId = null) {
  const milestoneCount = Math.floor(Math.max(0, Number(netLossCents || 0)) / SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS);
  if (milestoneCount <= 0) return 0;
  const existing = await db
    .prepare(
      `SELECT COALESCE(MAX(milestone_no), 0) AS max_milestone
       FROM slot_loss_compensations WHERE cycle_id = ? AND user_id = ?`,
    )
    .bind(cycleId, userId)
    .first();
  const start = Number(existing?.max_milestone || 0) + 1;
  if (start > milestoneCount) return 0;
  const now = Date.now();
  const statements = [];
  for (let milestoneNo = start; milestoneNo <= milestoneCount; milestoneNo += 1) {
    statements.push(
      db
        .prepare(
          `INSERT INTO slot_loss_compensations
            (id, cycle_id, user_id, milestone_no, threshold_cents, trigger_request_id,
             status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)
           ON CONFLICT(cycle_id, user_id, milestone_no) DO NOTHING`,
        )
        .bind(
          `slot-loss-comp:${cycleId}:${userId}:${milestoneNo}`,
          cycleId,
          userId,
          milestoneNo,
          SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS,
          triggerRequestId || null,
          now,
          now,
        ),
    );
  }
  await db.batch(statements);
  return milestoneCount - start + 1;
}

export async function reconcileSlotLossCompensationQueues(db) {
  await ensureSchema(db);
  const rowsResult = await db
    .prepare(
      `SELECT e.cycle_id, e.user_id, e.bet_cents - e.payout_cents AS net_loss_cents,
              COALESCE(MAX(c.milestone_no), 0) AS max_milestone
       FROM slot_room_entries e
       LEFT JOIN slot_loss_compensations c
         ON c.cycle_id = e.cycle_id AND c.user_id = e.user_id
       WHERE e.bet_cents - e.payout_cents >= ?
       GROUP BY e.cycle_id, e.user_id, e.bet_cents, e.payout_cents
       HAVING CAST((e.bet_cents - e.payout_cents) / ? AS INTEGER) > COALESCE(MAX(c.milestone_no), 0)
       LIMIT 500`,
    )
    .bind(SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS, SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS)
    .all();
  let queued = 0;
  for (const row of rowsResult?.results || []) {
    queued += await queueSlotLossCompensations(db, row.cycle_id, row.user_id, Number(row.net_loss_cents || 0), null);
  }
  return { candidates: (rowsResult?.results || []).length, queued };
}

function publicSlotLossCompensation(row) {
  if (!row) return null;
  return {
    id: row.id,
    cycleId: row.cycle_id,
    cycleNo: row.cycle_no ?? null,
    milestoneNo: Number(row.milestone_no || 0),
    thresholdCents: Number(row.threshold_cents || SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS),
    amountCents: row.amount_cents === null || row.amount_cents === undefined ? null : Number(row.amount_cents || 0),
    jackpot: Boolean(row.jackpot),
    status: row.status,
    balanceAfterCents: row.balance_after_cents === null || row.balance_after_cents === undefined
      ? null
      : Number(row.balance_after_cents || 0),
    createdAt: row.created_at ? new Date(Number(row.created_at)).toISOString() : null,
    paidAt: row.paid_at ? new Date(Number(row.paid_at)).toISOString() : null,
  };
}

async function slotLossCompensationById(db, id) {
  if (!id) return null;
  return db
    .prepare(
      `SELECT c.*, cy.cycle_no
       FROM slot_loss_compensations c
       LEFT JOIN slot_room_cycles cy ON cy.id = c.cycle_id
       WHERE c.id = ?`,
    )
    .bind(id)
    .first();
}

export async function processSlotLossCompensationForRound(db, requestId) {
  await ensureSchema(db);
  const slotRound = await db
    .prepare("SELECT * FROM slot_room_rounds WHERE request_id = ?")
    .bind(requestId)
    .first();
  if (!slotRound) return null;
  const entry = await db
    .prepare("SELECT * FROM slot_room_entries WHERE cycle_id = ? AND user_id = ?")
    .bind(slotRound.cycle_id, slotRound.user_id)
    .first();
  const netAfterCents = Number(entry?.bet_cents || 0) - Number(entry?.payout_cents || 0);

  // 免费旋转不是付费投注，不发放补偿；但仍补记此前已达到的里程碑。
  if (Number(slotRound.bet_cents || 0) <= 0) {
    await queueSlotLossCompensations(db, slotRound.cycle_id, slotRound.user_id, netAfterCents, requestId);
    return null;
  }

  const existingEvent = await db
    .prepare("SELECT * FROM slot_loss_compensation_events WHERE request_id = ?")
    .bind(requestId)
    .first();
  if (existingEvent) {
    const existingCompensation = await slotLossCompensationById(db, existingEvent.compensation_id);
    return existingCompensation?.paid_request_id === requestId
      ? publicSlotLossCompensation(existingCompensation)
      : null;
  }

  // 先补记本局之前已经达到、但可能因中断尚未排队的里程碑，确保本局作为“下一次投注”可以发放。
  const currentNetCents = Number(slotRound.bet_cents || 0) - Number(slotRound.payout_cents || 0);
  const netBeforeCents = netAfterCents - currentNetCents;
  await queueSlotLossCompensations(db, slotRound.cycle_id, slotRound.user_id, netBeforeCents, null);

  const pending = await db
    .prepare(
      `SELECT c.*, cy.cycle_no
       FROM slot_loss_compensations c
       LEFT JOIN slot_room_cycles cy ON cy.id = c.cycle_id
       WHERE c.user_id = ? AND c.status = 'pending'
         AND COALESCE(c.trigger_request_id, '') <> ?
       ORDER BY c.created_at ASC, c.cycle_id ASC, c.milestone_no ASC
       LIMIT 1`,
    )
    .bind(slotRound.user_id, requestId)
    .first();

  const now = Date.now();
  const claimId = randomId("slot-loss-comp-claim-");
  if (!pending) {
    await db
      .prepare(
        `INSERT INTO slot_loss_compensation_events
          (request_id, user_id, cycle_id, compensation_id, claim_id, created_at, updated_at)
         VALUES (?, ?, ?, NULL, ?, ?, ?)
         ON CONFLICT(request_id) DO NOTHING`,
      )
      .bind(requestId, slotRound.user_id, slotRound.cycle_id, claimId, now, now)
      .run();
    await queueSlotLossCompensations(db, slotRound.cycle_id, slotRound.user_id, netAfterCents, requestId);
    const event = await db
      .prepare("SELECT * FROM slot_loss_compensation_events WHERE request_id = ?")
      .bind(requestId)
      .first();
    const eventCompensation = await slotLossCompensationById(db, event?.compensation_id);
    return eventCompensation?.paid_request_id === requestId
      ? publicSlotLossCompensation(eventCompensation)
      : null;
  }

  const rolled = rollSlotLossCompensation();
  const ledgerId = pending.id;
  const metadata = JSON.stringify({
    note: `老虎机输额补偿：第 ${pending.cycle_no ?? pending.cycle_id} 周期累计净输满 ¥5,000（第 ${pending.milestone_no} 次）${rolled.jackpot ? "，触发小概率高额补偿" : ""}`,
    cycleId: pending.cycle_id,
    cycleNo: pending.cycle_no ?? null,
    milestoneNo: pending.milestone_no,
    thresholdCents: SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS,
    jackpot: rolled.jackpot,
    paidRequestId: requestId,
    venue: "cjb",
  });
  await db.batch([
    db
      .prepare("INSERT OR IGNORE INTO venue_wallets (user_id, venue, balance_cents, updated_at) VALUES (?, 'cjb', 0, ?)")
      .bind(slotRound.user_id, now),
    db
      .prepare(
        `INSERT INTO slot_loss_compensation_events
          (request_id, user_id, cycle_id, compensation_id, claim_id, amount_cents, jackpot, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(request_id) DO NOTHING`,
      )
      .bind(
        requestId,
        slotRound.user_id,
        slotRound.cycle_id,
        pending.id,
        claimId,
        rolled.amountCents,
        rolled.jackpot ? 1 : 0,
        now,
        now,
      ),
    db
      .prepare(
        `UPDATE slot_loss_compensations
         SET status = 'paid', amount_cents = ?, jackpot = ?, paid_request_id = ?,
             claim_id = ?, paid_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'
           AND EXISTS (
             SELECT 1 FROM slot_loss_compensation_events
             WHERE request_id = ? AND compensation_id = ? AND claim_id = ?
           )`,
      )
      .bind(rolled.amountCents, rolled.jackpot ? 1 : 0, requestId, claimId, now, now, pending.id, requestId, pending.id, claimId),
    db
      .prepare(
        `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE user_id = ? AND venue = 'cjb' AND EXISTS (
           SELECT 1 FROM slot_loss_compensations
           WHERE id = ? AND status = 'paid' AND claim_id = ? AND paid_request_id = ?
         )`,
      )
      .bind(rolled.amountCents, now, slotRound.user_id, pending.id, claimId, requestId),
    db
      .prepare(
        `INSERT INTO ledger
          (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, user_id, 'slot_loss_compensation', ?, balance_cents, ?, ?, ?
         FROM venue_wallets
         WHERE user_id = ? AND venue = 'cjb' AND EXISTS (
           SELECT 1 FROM slot_loss_compensations
           WHERE id = ? AND status = 'paid' AND claim_id = ? AND paid_request_id = ?
         )
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(ledgerId, rolled.amountCents, requestId, metadata, now, slotRound.user_id, pending.id, claimId, requestId),
    db
      .prepare(
        `UPDATE slot_loss_compensations
         SET balance_after_cents = (SELECT balance_cents FROM venue_wallets WHERE user_id = ? AND venue = 'cjb'), updated_at = ?
         WHERE id = ? AND claim_id = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(slotRound.user_id, now, pending.id, claimId, ledgerId),
    db
      .prepare(
        `UPDATE slot_loss_compensation_events
         SET balance_after_cents = (SELECT balance_cents FROM venue_wallets WHERE user_id = ? AND venue = 'cjb'), updated_at = ?
         WHERE request_id = ? AND claim_id = ? AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(slotRound.user_id, now, requestId, claimId, ledgerId),
  ]);

  const paidCompensation = await slotLossCompensationById(db, pending.id);
  if (paidCompensation?.paid_request_id !== requestId) {
    // 并发付费投注中只有一笔能领取同一补偿；未领取的事件清空补偿引用，避免误报到账。
    await db
      .prepare(
        `UPDATE slot_loss_compensation_events
         SET compensation_id = NULL, amount_cents = NULL, jackpot = 0, updated_at = ?
         WHERE request_id = ? AND claim_id = ?`,
      )
      .bind(Date.now(), requestId, claimId)
      .run();
  }
  await queueSlotLossCompensations(db, slotRound.cycle_id, slotRound.user_id, netAfterCents, requestId);
  const event = await db
    .prepare("SELECT * FROM slot_loss_compensation_events WHERE request_id = ?")
    .bind(requestId)
    .first();
  const eventCompensation = await slotLossCompensationById(db, event?.compensation_id);
  return eventCompensation?.paid_request_id === requestId
    ? publicSlotLossCompensation(eventCompensation)
    : null;
}

async function slotLossCompensationState(db, userId, cycle, entry) {
  const base = {
    thresholdCents: SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS,
    minCents: SLOT_LOSS_COMPENSATION_MIN_CENTS,
    maxCents: SLOT_LOSS_COMPENSATION_MAX_CENTS,
    jackpotMinCents: SLOT_LOSS_COMPENSATION_JACKPOT_MIN_CENTS,
    jackpotMaxCents: SLOT_LOSS_COMPENSATION_JACKPOT_MAX_CENTS,
    jackpotBps: SLOT_LOSS_COMPENSATION_JACKPOT_BPS,
    pendingCount: 0,
    nextMilestoneNo: 1,
    nextMilestoneNetLossCents: SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS,
    remainingToNextCents: SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS,
    lastPaid: null,
  };
  if (!userId || !cycle) return base;
  const [pendingRow, maxRow, lastPaidRow] = await Promise.all([
    db
      .prepare("SELECT COUNT(*) AS n FROM slot_loss_compensations WHERE user_id = ? AND status = 'pending'")
      .bind(userId)
      .first(),
    db
      .prepare(
        `SELECT COALESCE(MAX(milestone_no), 0) AS max_milestone
         FROM slot_loss_compensations WHERE cycle_id = ? AND user_id = ?`,
      )
      .bind(cycle.id, userId)
      .first(),
    db
      .prepare(
        `SELECT c.*, cy.cycle_no
         FROM slot_loss_compensations c
         LEFT JOIN slot_room_cycles cy ON cy.id = c.cycle_id
         WHERE c.user_id = ? AND c.status = 'paid'
         ORDER BY c.paid_at DESC, c.id DESC LIMIT 1`,
      )
      .bind(userId)
      .first(),
  ]);
  const myNetLossCents = Number(entry?.bet_cents || 0) - Number(entry?.payout_cents || 0);
  const nextMilestoneNo = Number(maxRow?.max_milestone || 0) + 1;
  const nextMilestoneNetLossCents = nextMilestoneNo * SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS;
  return {
    ...base,
    pendingCount: Number(pendingRow?.n || 0),
    nextMilestoneNo,
    nextMilestoneNetLossCents,
    remainingToNextCents: Math.max(0, nextMilestoneNetLossCents - myNetLossCents),
    lastPaid: publicSlotLossCompensation(lastPaidRow),
  };
}

function publicSlotRoomCycle(cycle, entry = null, playerCount = 0) {
  if (!cycle) return null;
  const realBetCents = Number(cycle.total_bet_cents || 0);
  const realPayoutCents = Number(cycle.total_payout_cents || 0);
  const botBetCents = Number(cycle.bot_bet_cents || 0);
  const botPayoutCents = Number(cycle.bot_payout_cents || 0);
  const totalBetCents = realBetCents + botBetCents;
  const totalPayoutCents = realPayoutCents + botPayoutCents;
  const realNetLossCents = realBetCents - realPayoutCents;
  const botNetLossCents = botBetCents - botPayoutCents;
  const thresholdCents = Number(cycle.threshold_cents || SLOT_ROOM_THRESHOLD_CENTS);
  const prizeCents = Number(cycle.prize_cents || SLOT_ROOM_PRIZE_CENTS);
  // 显示/触发口径钳制 [0, 门槛]；原始净输与自愈偏移仅后台展示。
  const rawNetLossCents = realNetLossCents + botNetLossCents;
  const netLossOffsetCents = Math.max(0, Number(cycle.net_loss_offset_cents || 0));
  const playerNetLossCents = Math.max(0, Math.min(thresholdCents, rawNetLossCents + netLossOffsetCents));
  const myBetCents = Number(entry?.bet_cents || 0);
  const estimatedPrizeCents = Math.max(0, Math.min(prizeCents,
    totalBetCents > 0 && myBetCents > 0
      ? Number((BigInt(prizeCents) * BigInt(Math.min(myBetCents, totalBetCents))) / BigInt(totalBetCents))
      : 0));
  const botPlayerCount = Number(cycle.bot_participants || 0);
  return {
    cycleId: cycle.id,
    cycleNo: cycle.cycle_no,
    status: cycle.status,
    thresholdCents,
    prizeCents,
    totalBetCents,
    totalPayoutCents,
    realBetCents,
    realPayoutCents,
    botBetCents,
    botPayoutCents,
    realNetLossCents,
    botNetLossCents,
    rawNetLossCents,
    netLossOffsetCents,
    playerNetLossCents,
    remainingCents: Math.max(0, thresholdCents - playerNetLossCents),
    progressBps: Math.max(0, Math.min(10000, Math.floor((Math.max(0, playerNetLossCents) * 10000) / thresholdCents))),
    totalRounds: Number(cycle.total_rounds || 0),
    realPlayerCount: Number(playerCount || 0),
    botPlayerCount,
    playerCount: Number(playerCount || 0) + botPlayerCount,
    botPrizeCents: Number(cycle.bot_prize_cents || 0),
    realPrizeCents: Number(cycle.real_prize_cents || 0),
    myBetCents,
    myPayoutCents: Number(entry?.payout_cents || 0),
    myNetLossCents: myBetCents - Number(entry?.payout_cents || 0),
    myRounds: Number(entry?.rounds || 0),
    estimatedPrizeCents,
    startedAt: cycle.started_at ? new Date(Number(cycle.started_at)).toISOString() : null,
    completedAt: cycle.completed_at ? new Date(Number(cycle.completed_at)).toISOString() : null,
  };
}

// 玩家端奖池状态：只下发合并口径，不下发模拟/真实拆分与自愈字段。
function playerSlotRoomCycle(cycle, entry = null, playerCount = 0) {
  const pub = publicSlotRoomCycle(cycle, entry, playerCount);
  if (!pub) return pub;
  const { realBetCents, realPayoutCents, botBetCents, botPayoutCents, realNetLossCents,
    botNetLossCents, rawNetLossCents, netLossOffsetCents, realPlayerCount, botPlayerCount,
    botPrizeCents, realPrizeCents, ...rest } = pub;
  return rest;
}

export async function slotRoomState(db, userId = null, options = {}) {
  await ensureSchema(db);
  if (options.maintain !== false) await maintainSlotRoom(db, options.nowMs || Date.now());
  const cycle = await ensureSlotRoomCycle(db);
  const [entry, countRow, lastCycle] = await Promise.all([
    userId
      ? db.prepare("SELECT * FROM slot_room_entries WHERE cycle_id = ? AND user_id = ?").bind(cycle.id, userId).first()
      : Promise.resolve(null),
    db
      .prepare("SELECT COUNT(*) AS n FROM slot_room_entries WHERE cycle_id = ? AND bet_cents > 0")
      .bind(cycle.id)
      .first(),
    db
      .prepare("SELECT * FROM slot_room_cycles WHERE status = 'completed' ORDER BY cycle_no DESC LIMIT 1")
      .first(),
  ]);
  let last = null;
  if (lastCycle) {
    const [lastEntry, lastCount, lastPayout] = await Promise.all([
      userId
        ? db.prepare("SELECT * FROM slot_room_entries WHERE cycle_id = ? AND user_id = ?").bind(lastCycle.id, userId).first()
        : Promise.resolve(null),
      db
        .prepare("SELECT COUNT(*) AS n FROM slot_room_entries WHERE cycle_id = ? AND bet_cents > 0")
        .bind(lastCycle.id)
        .first(),
      userId
        ? db.prepare("SELECT * FROM slot_room_payouts WHERE cycle_id = ? AND user_id = ?").bind(lastCycle.id, userId).first()
        : Promise.resolve(null),
    ]);
    last = {
      ...playerSlotRoomCycle(lastCycle, lastEntry, Number(lastCount?.n || 0)),
      myPrizeCents: Number(lastPayout?.amount_cents || 0),
    };
  }
  return {
    ...playerSlotRoomCycle(cycle, entry, Number(countRow?.n || 0)),
    compensation: await slotLossCompensationState(db, userId, cycle, entry),
    lastCycle: last,
  };
}

export async function slotRoomAdminData(db) {
  await ensureSchema(db);
  const cycle = await healSlotRoomCycle(db, await ensureSlotRoomCycle(db));
  const startedAt = await slotRoomStartedAt(db);
  const [entriesResult, cyclesResult, payoutsResult, countRow, unaccountedRow, compensationSummaryRow, compensationsResult] = await db.batch([
    db
      .prepare(
        `SELECT e.*, u.username, u.cg_address
         FROM slot_room_entries e JOIN users u ON u.id = e.user_id
         WHERE e.cycle_id = ?
         ORDER BY e.bet_cents DESC, e.updated_at DESC
         LIMIT 100`,
      )
      .bind(cycle.id),
    db.prepare("SELECT * FROM slot_room_cycles ORDER BY cycle_no DESC LIMIT 20"),
    db
      .prepare(
        `SELECT p.*, c.cycle_no, u.username, u.cg_address
         FROM slot_room_payouts p
         JOIN slot_room_cycles c ON c.id = p.cycle_id
         JOIN users u ON u.id = p.user_id
         ORDER BY p.created_at DESC, p.id DESC
         LIMIT 100`,
      ),
    db
      .prepare("SELECT COUNT(*) AS n FROM slot_room_entries WHERE cycle_id = ? AND bet_cents > 0")
      .bind(cycle.id),
    db
      .prepare(
        `SELECT COUNT(*) AS n
         FROM game_rounds gr
         LEFT JOIN slot_room_rounds srr ON srr.request_id = gr.request_id
         WHERE gr.applied = 1 AND gr.game IN ('nr', 'mj', 'mf', 'nr-buy', 'mf-buy')
           AND gr.created_at >= ? AND srr.request_id IS NULL`,
      )
      .bind(startedAt),
    db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END), 0) AS pending_count,
         COALESCE(SUM(CASE WHEN status = 'paid' THEN 1 ELSE 0 END), 0) AS paid_count,
         COALESCE(SUM(CASE WHEN status = 'paid' THEN amount_cents ELSE 0 END), 0) AS paid_cents,
         COALESCE(SUM(CASE WHEN status = 'paid' AND jackpot = 1 THEN 1 ELSE 0 END), 0) AS jackpot_count
       FROM slot_loss_compensations`,
    ),
    db.prepare(
      `SELECT c.*, cy.cycle_no, u.username, u.cg_address
       FROM slot_loss_compensations c
       LEFT JOIN slot_room_cycles cy ON cy.id = c.cycle_id
       JOIN users u ON u.id = c.user_id
       ORDER BY CASE WHEN c.status = 'pending' THEN 0 ELSE 1 END, c.created_at DESC, c.id DESC
       LIMIT 100`,
    ),
  ]);
  const totalBetCents = Number(cycle.total_bet_cents || 0) + Number(cycle.bot_bet_cents || 0);
  const entries = (entriesResult?.results || []).map((row) => ({
    username: row.username,
    cgAddress: row.cg_address || null,
    betCents: Number(row.bet_cents || 0),
    payoutCents: Number(row.payout_cents || 0),
    netLossCents: Number(row.bet_cents || 0) - Number(row.payout_cents || 0),
    rounds: Number(row.rounds || 0),
    shareBps: totalBetCents > 0 ? Math.floor((Number(row.bet_cents || 0) * 10000) / totalBetCents) : 0,
    estimatedPrizeCents:
      totalBetCents > 0 && Number(row.bet_cents || 0) > 0
        ? Number((BigInt(SLOT_ROOM_PRIZE_CENTS) * BigInt(Number(row.bet_cents || 0))) / BigInt(totalBetCents))
        : 0,
    updatedAt: row.updated_at ? new Date(Number(row.updated_at)).toISOString() : null,
  }));
  return {
    current: publicSlotRoomCycle(cycle, null, Number(countRow?.n || 0)),
    entries,
    cycles: (cyclesResult?.results || []).map((row) => publicSlotRoomCycle(row)),
    payouts: (payoutsResult?.results || []).map((row) => ({
      id: row.id,
      cycleId: row.cycle_id,
      cycleNo: row.cycle_no,
      username: row.username,
      cgAddress: row.cg_address || null,
      amountCents: Number(row.amount_cents || 0),
      betCents: Number(row.bet_cents || 0),
      totalBetCents: Number(row.total_bet_cents || 0),
      status: row.status,
      balanceAfterCents: row.balance_after_cents === null ? null : Number(row.balance_after_cents || 0),
      createdAt: row.created_at ? new Date(Number(row.created_at)).toISOString() : null,
      paidAt: row.paid_at ? new Date(Number(row.paid_at)).toISOString() : null,
    })),
    unaccountedRounds: Number(unaccountedRow?.results?.[0]?.n || 0),
    compensation: {
      thresholdCents: SLOT_LOSS_COMPENSATION_THRESHOLD_CENTS,
      minCents: SLOT_LOSS_COMPENSATION_MIN_CENTS,
      maxCents: SLOT_LOSS_COMPENSATION_MAX_CENTS,
      jackpotMinCents: SLOT_LOSS_COMPENSATION_JACKPOT_MIN_CENTS,
      jackpotMaxCents: SLOT_LOSS_COMPENSATION_JACKPOT_MAX_CENTS,
      jackpotBps: SLOT_LOSS_COMPENSATION_JACKPOT_BPS,
      pendingCount: Number(compensationSummaryRow?.results?.[0]?.pending_count || 0),
      paidCount: Number(compensationSummaryRow?.results?.[0]?.paid_count || 0),
      paidCents: Number(compensationSummaryRow?.results?.[0]?.paid_cents || 0),
      jackpotCount: Number(compensationSummaryRow?.results?.[0]?.jackpot_count || 0),
      recent: (compensationsResult?.results || []).map((row) => ({
        ...publicSlotLossCompensation(row),
        username: row.username,
        cgAddress: row.cg_address || null,
      })),
    },
  };
}

// ================= UID / 下级 / 58 扶持 / 返水 =================
export function randomUid() {
  const bytes = randomBytes(4);
  const n = ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  return String(100000 + (n % 900000));
}

export async function allocateUid(db, excludeUid = null) {
  for (let i = 0; i < 100; i += 1) {
    const uid = randomUid();
    if (uid === excludeUid) continue;
    const row = await db.prepare("SELECT id FROM users WHERE uid = ?").bind(uid).first();
    if (!row) return uid;
  }
  throw new Error("UID allocation failed");
}

async function backfillUids(db) {
  // 每 invocation 最多补 12 个（约 24 query），避免缺 uid 用户多时
  // 撞 50 query 上限且 catch 吞错狂重试；未补完返回 false 不写标记，
  // 后续 invocation 继续补，请求本身不阻断。
  const CAP = 12;
  const missing = await db
    .prepare(`SELECT id FROM users WHERE uid IS NULL OR uid = '' ORDER BY created_at ASC LIMIT ${CAP + 1}`)
    .all();
  const rows = missing?.results || [];
  for (const row of rows.slice(0, CAP)) {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        const uid = await allocateUid(db);
        await db
          .prepare("UPDATE users SET uid = ? WHERE id = ? AND (uid IS NULL OR uid = '')")
          .bind(uid, row.id)
          .run();
        break; // 已补发或已被其他实例补发
      } catch (error) {
        if (/too many/i.test(String(error?.message || error))) throw error;
        // UID 唯一冲突时换一个重试。
      }
    }
  }
  return rows.length <= CAP;
}

export function shanghaiDateKey(timestamp) {
  const d = new Date(Number(timestamp) + SHANGHAI_OFFSET_MS);
  const pad = (v) => String(v).padStart(2, "0");
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

export function shanghaiDateBounds(dateKey) {
  const [y, m, d] = String(dateKey).split("-").map(Number);
  const start = Date.UTC(y, m - 1, d) - SHANGHAI_OFFSET_MS;
  return { start, end: start + 24 * 60 * 60 * 1000 };
}

function shiftDateKey(dateKey, days) {
  const { start } = shanghaiDateBounds(dateKey);
  return shanghaiDateKey(start + days * 24 * 60 * 60 * 1000 + SHANGHAI_OFFSET_MS);
}

export async function userTurnoverCents(db, userId, start = null, end = null) {
  let sql = "SELECT COALESCE(SUM(bet_cents),0) AS n FROM game_rounds WHERE user_id = ? AND applied = 1";
  const params = [userId];
  if (start !== null) { sql += " AND created_at >= ?"; params.push(start); }
  if (end !== null) { sql += " AND created_at < ?"; params.push(end); }
  const row = await db.prepare(sql).bind(...params).first();
  return Number(row?.n || 0);
}

async function downlineTurnoverCents(db, parentId, start, end) {
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(r.bet_cents),0) AS n
       FROM game_rounds r JOIN users u ON u.id = r.user_id
       WHERE u.parent_id = ? AND r.applied = 1 AND r.created_at >= ? AND r.created_at < ?`,
    )
    .bind(parentId, start, end)
    .first();
  return Number(row?.n || 0);
}

async function settleRebateOne(db, userId, dateKey, type, turnoverCents, bps, forfeit = false) {
  // 封禁期间返水记零额结算（防解封后补发）；流水口径仍记录。
  const amountCents = forfeit ? 0 : Math.floor((turnoverCents * bps) / 10000);
  const claimId = randomId("rebate_");
  const now = Date.now();
  const ledgerId = `rebate:${userId}:${dateKey}:${type}`;
  const metadata = JSON.stringify({
    note: type === "rebate_self" ? `每日返水（本人流水 0.9%）${dateKey}` : `下级返水（下级流水 0.4%）${dateKey}`,
    dateKey,
    turnoverCents,
  });
  await db.batch([
    db
      .prepare(
        `INSERT INTO rebate_settlements (user_id, date_key, type, turnover_cents, amount_cents, claim_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, date_key, type) DO NOTHING`,
      )
      .bind(userId, dateKey, type, turnoverCents, amountCents, claimId, now),
    db
      .prepare(
        `UPDATE users SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE id = ? AND ? > 0 AND EXISTS (
           SELECT 1 FROM rebate_settlements
           WHERE user_id = ? AND date_key = ? AND type = ? AND claim_id = ?
         ) AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(amountCents, now, userId, amountCents, userId, dateKey, type, claimId, ledgerId),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, ?, ?, balance_cents, ?, ?, ? FROM users
         WHERE id = ? AND ? > 0 AND EXISTS (
           SELECT 1 FROM rebate_settlements
           WHERE user_id = ? AND date_key = ? AND type = ? AND claim_id = ?
         )
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(ledgerId, userId, type, amountCents, dateKey, metadata, now, userId, amountCents, userId, dateKey, type, claimId),
  ]);
  return amountCents;
}

/** 懒结算已结束日期的返水：本人 0.9% + 下级 0.4%，并顺带结算上级的下级返水。 */
export async function settleRebates(db, user, depth = 0) {
  if (!user?.id) return;
  let startedAt = ttlGet("referral_started_at");
  if (startedAt === undefined) {
    const startedRow = await db
      .prepare("SELECT value FROM app_settings WHERE key = 'referral_started_at'")
      .first();
    startedAt = ttlSet("referral_started_at",
      Number(startedRow?.value || 0) || Date.now(), 10 * 60 * 1000);
  }
  const firstKey = shanghaiDateKey(Math.max(startedAt, Number(user.created_at || 0)));
  const yesterdayKey = shiftDateKey(shanghaiDateKey(Date.now()), -1);
  // 已确认昨日双返水结清的用户，今日内不再重复查（isolate 缓存）。
  if (ttlGet(`rebate_done:${user.id}`) === yesterdayKey) {
    if (depth === 0 && user.parent_id) {
      const parent = await getUserById(db, user.parent_id);
      if (parent) await settleRebates(db, parent, 1);
    }
    return;
  }
  if (firstKey <= yesterdayKey) {
    const done = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM rebate_settlements
         WHERE user_id = ? AND date_key = ?`,
      )
      .bind(user.id, yesterdayKey)
      .first();
    if (Number(done?.n || 0) < 2) {
      let key = firstKey;
      for (let i = 0; i < 400 && key <= yesterdayKey; i += 1) {
        const existing = await db
          .prepare("SELECT type FROM rebate_settlements WHERE user_id = ? AND date_key = ?")
          .bind(user.id, key)
          .all();
        const types = new Set((existing?.results || []).map((r) => r.type));
        if (types.size < 2) {
          const { start, end } = shanghaiDateBounds(key);
          if (!types.has("rebate_self")) {
            const turnover = await userTurnoverCents(db, user.id, start, end);
            await settleRebateOne(db, user.id, key, "rebate_self", turnover, REBATE_SELF_BPS, isBanned(user));
          }
          if (!types.has("rebate_downline")) {
            const turnover = await downlineTurnoverCents(db, user.id, start, end);
            await settleRebateOne(db, user.id, key, "rebate_downline", turnover, REBATE_DOWNLINE_BPS, isBanned(user));
          }
        }
        key = shiftDateKey(key, 1);
      }
    }
    ttlSet(`rebate_done:${user.id}`, yesterdayKey, 6 * 3600 * 1000);
  }
  if (depth === 0 && user.parent_id) {
    const parent = await getUserById(db, user.parent_id);
    if (parent) await settleRebates(db, parent, 1);
  }
}

/** 自动奖励：下级累计充值满 ¥600 且自身流水 > ¥3,000 → 288 余额 + 20 名额，只发一次。 */
export async function checkReferralAutoReward(db, userId) {
  if (!userId) return false;
  const cachedReward = ttlGet(`auto_reward:${userId}`);
  if (cachedReward !== undefined) return cachedReward;
  const rewardUser = await getUserById(db, userId);
  if (isBanned(rewardUser)) return false; // 封禁期间不发自动奖励
  const existing = await db
    .prepare("SELECT user_id FROM referral_auto_rewards WHERE user_id = ?")
    .bind(userId)
    .first();
  if (existing) return ttlSet(`auto_reward:${userId}`, false, 3600 * 1000);
  const rechargeRow = await db
    .prepare(
      `SELECT COALESCE(SUM(l.amount_cents),0) AS n
       FROM ledger l JOIN users u ON u.id = l.user_id
       WHERE u.parent_id = ? AND l.type = 'redeem'`,
    )
    .bind(userId)
    .first();
  const downlineRecharge = Number(rechargeRow?.n || 0);
  if (downlineRecharge < REFERRAL_AUTO_DOWNLINE_RECHARGE_CENTS)
    return ttlSet(`auto_reward:${userId}`, false, 5 * 60 * 1000);
  const turnover = await userTurnoverCents(db, userId);
  if (turnover <= REFERRAL_AUTO_TURNOVER_CENTS)
    return ttlSet(`auto_reward:${userId}`, false, 5 * 60 * 1000);

  const claimId = randomId("auto_");
  const now = Date.now();
  const ledgerId = `referral-auto:${userId}`;
  const quotaGrantId = `referral-auto-quota:${userId}`;
  const metadata = JSON.stringify({
    note: "下级充值满600且流水大于3000自动奖励",
    downlineRechargeCents: downlineRecharge,
    turnoverCents: turnover,
    quota: REFERRAL_AUTO_QUOTA,
  });
  await db.batch([
    db
      .prepare(
        `INSERT INTO referral_auto_rewards
          (user_id, balance_cents, quota, downline_recharge_cents, turnover_cents, claim_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO NOTHING`,
      )
      .bind(userId, REFERRAL_AUTO_REWARD_CENTS, REFERRAL_AUTO_QUOTA, downlineRecharge, turnover, claimId, now),
    db
      .prepare(
        `UPDATE users
         SET balance_cents = balance_cents + ?, support_quota = support_quota + ?, updated_at = ?
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM referral_auto_rewards WHERE user_id = ? AND claim_id = ?
         ) AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(REFERRAL_AUTO_REWARD_CENTS, REFERRAL_AUTO_QUOTA, now, userId, userId, claimId, ledgerId),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'referral_auto_reward', ?, balance_cents, ?, ?, ? FROM users
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM referral_auto_rewards WHERE user_id = ? AND claim_id = ?
         )
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(ledgerId, userId, REFERRAL_AUTO_REWARD_CENTS, quotaGrantId, metadata, now, userId, userId, claimId),
    db
      .prepare(
        `INSERT INTO support_quota_grants (id, user_id, quota, source, note, claim_id, created_at)
         SELECT ?, ?, ?, 'auto', '下级充值满600且流水大于3000自动奖励', ?, ?
         WHERE EXISTS (SELECT 1 FROM referral_auto_rewards WHERE user_id = ? AND claim_id = ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(quotaGrantId, userId, REFERRAL_AUTO_QUOTA, claimId, now, userId, claimId),
  ]);
  const granted = await db
    .prepare("SELECT claim_id FROM referral_auto_rewards WHERE user_id = ?")
    .bind(userId)
    .first();
  ttlSet(`auto_reward:${userId}`, false, 3600 * 1000);
  return granted?.claim_id === claimId;
}

/** 后台/系统赠送扶持名额，requestId 幂等。 */
export async function grantSupportQuota(db, userId, quota, source, requestId, note = "") {
  const existing = await db
    .prepare("SELECT * FROM support_quota_grants WHERE id = ?")
    .bind(requestId)
    .first();
  if (existing) {
    if (existing.user_id !== userId || Number(existing.quota) !== quota) {
      return { conflict: true };
    }
    return { duplicate: true };
  }
  const claimId = randomId("quota_");
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `INSERT INTO support_quota_grants (id, user_id, quota, source, note, claim_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      )
      .bind(requestId, userId, quota, source, note || null, claimId, now),
    db
      .prepare(
        `UPDATE users SET support_quota = support_quota + ?, updated_at = ?
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM support_quota_grants WHERE id = ? AND claim_id = ?
         )`,
      )
      .bind(quota, now, userId, requestId, claimId),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'support_quota_grant', 0, balance_cents, ?, ?, ? FROM users
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM support_quota_grants WHERE id = ? AND claim_id = ?
         )
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        `support-quota:${requestId}`,
        userId,
        requestId,
        JSON.stringify({ note: note || "扶持名额赠送", quota, source }),
        now,
        userId,
        requestId,
        claimId,
      ),
  ]);
  const row = await db
    .prepare("SELECT claim_id FROM support_quota_grants WHERE id = ?")
    .bind(requestId)
    .first();
  return { duplicate: row?.claim_id !== claimId };
}

/** 上级赠送 58 扶持给直属下级：扣 1 名额，下级 +58，requestId 幂等。 */
export async function giftSupport58(db, fromUser, toUid, requestId) {
  const toUser = await db.prepare("SELECT * FROM users WHERE uid = ?").bind(String(toUid)).first();
  if (!toUser) return { error: apiError("USER_NOT_FOUND", "找不到这个 UID", 404) };
  if (toUser.id === fromUser.id) return { error: apiError("SELF_GIFT", "不能给自己赠送扶持", 400) };
  if (toUser.parent_id !== fromUser.id) {
    return { error: apiError("NOT_DOWNLINE", "只能给自己的直属下级赠送扶持", 403) };
  }
  if (isBanned(toUser)) {
    return { error: apiError("BANNED", "该下级账号已被封禁，不能赠送扶持", 403) };
  }
  const existing = await db
    .prepare("SELECT * FROM support_grants WHERE id = ?")
    .bind(requestId)
    .first();
  if (existing) {
    if (existing.from_user_id !== fromUser.id || existing.to_user_id !== toUser.id) {
      return { error: apiError("REQUEST_CONFLICT", "请求编号冲突，请刷新后重试", 409) };
    }
    return { duplicate: true, toUser };
  }
  // 图1口径：每个直属下级只能被赠送一次 58 扶持（含历史记录）。
  const already = await db
    .prepare("SELECT id FROM support_grants WHERE from_user_id = ? AND to_user_id = ? LIMIT 1")
    .bind(fromUser.id, toUser.id)
    .first();
  if (already) {
    return { error: apiError("ALREADY_GIFTED", "该下级已赠送过 58 扶持，不能重复赠送", 409) };
  }
  const claimId = randomId("support_");
  const now = Date.now();
  const marker = `support58:${requestId}`;
  await db.batch([
    // 先条件扣名额（名额不足或请求已处理时不扣），再凭标记写赠送记录。
    db
      .prepare(
        `UPDATE users
         SET support_quota = support_quota - 1, last_round_id = ?, updated_at = ?
         WHERE id = ? AND support_quota >= 1
           AND NOT EXISTS (SELECT 1 FROM support_grants WHERE id = ?)
           AND NOT EXISTS (SELECT 1 FROM support_grants WHERE from_user_id = ? AND to_user_id = ?)`,
      )
      .bind(marker, now, fromUser.id, requestId, fromUser.id, toUser.id),
    db
      .prepare(
        `INSERT INTO support_grants (id, from_user_id, to_user_id, amount_cents, claim_id, created_at)
         SELECT ?, ?, ?, ?, ?, ? FROM users
         WHERE id = ? AND last_round_id = ?
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(requestId, fromUser.id, toUser.id, SUPPORT58_CENTS, claimId, now, fromUser.id, marker),
    db
      .prepare(
        `UPDATE users SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM support_grants WHERE id = ? AND claim_id = ?
         ) AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(SUPPORT58_CENTS, now, toUser.id, requestId, claimId, `support58-in:${requestId}`),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'support58', ?, balance_cents, ?, ?, ? FROM users
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM support_grants WHERE id = ? AND claim_id = ?
         )
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        `support58-in:${requestId}`,
        toUser.id,
        SUPPORT58_CENTS,
        requestId,
        JSON.stringify({ note: "上级58扶持", fromUid: fromUser.uid || null }),
        now,
        toUser.id,
        requestId,
        claimId,
      ),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'support58_quota', 0, balance_cents, ?, ?, ? FROM users
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM support_grants WHERE id = ? AND claim_id = ?
         )
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        `support58-out:${requestId}`,
        fromUser.id,
        requestId,
        JSON.stringify({ note: "赠送58扶持消耗1个名额", toUid: toUser.uid || null, quotaDelta: -1 }),
        now,
        fromUser.id,
        requestId,
        claimId,
      ),
  ]);
  const grant = await db
    .prepare("SELECT claim_id FROM support_grants WHERE id = ?")
    .bind(requestId)
    .first();
  if (!grant) {
    const raced = await db
      .prepare("SELECT id FROM support_grants WHERE from_user_id = ? AND to_user_id = ? LIMIT 1")
      .bind(fromUser.id, toUser.id)
      .first();
    if (raced) return { error: apiError("ALREADY_GIFTED", "该下级已赠送过 58 扶持，不能重复赠送", 409) };
    return { error: apiError("NO_QUOTA", "扶持名额不足，请联系管理员赠送名额", 402) };
  }
  return { duplicate: grant.claim_id !== claimId, toUser };
}

/** 扶持兑换门槛：收到过 58 扶持者累计流水满 ¥500 才可兑换。 */
export async function supportExchangeGate(db, userId) {
  const received = await db
    .prepare("SELECT COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS total FROM support_grants WHERE to_user_id = ?")
    .bind(userId)
    .first();
  const receivedCount = Number(received?.n || 0);
  const turnoverCents = await userTurnoverCents(db, userId);
  const blocked = receivedCount > 0 && turnoverCents < SUPPORT_EXCHANGE_TURNOVER_CENTS;
  return {
    receivedCount,
    receivedCents: Number(received?.total || 0),
    turnoverCents,
    requiredTurnoverCents: SUPPORT_EXCHANGE_TURNOVER_CENTS,
    remainingTurnoverCents: Math.max(0, SUPPORT_EXCHANGE_TURNOVER_CENTS - turnoverCents),
    blocked,
  };
}

export async function referralState(db, user) {
  const fresh = (await getUserById(db, user.id)) || user;
  const parent = fresh.parent_id ? await getUserById(db, fresh.parent_id) : null;
  const downlinesResult = await db
    .prepare(
      `SELECT u.uid, u.username, u.display_name, u.avatar_data, u.created_at,
              COALESCE((SELECT SUM(amount_cents) FROM ledger WHERE user_id = u.id AND type = 'redeem'),0) AS recharge_cents,
              COALESCE((SELECT SUM(bet_cents) FROM game_rounds WHERE user_id = u.id AND applied = 1),0) AS turnover_cents,
              (SELECT COUNT(*) FROM support_grants WHERE to_user_id = u.id AND from_user_id = ?) AS support_count
       FROM users u WHERE u.parent_id = ?
       ORDER BY u.created_at ASC LIMIT 200`,
    )
    .bind(user.id, user.id)
    .all();
  const [givenResult, receivedResult, quotaResult, rebateResult, autoRow] = await db.batch([
    db
      .prepare(
        `SELECT g.amount_cents, g.created_at, u.uid AS to_uid, u.username AS to_username
         FROM support_grants g JOIN users u ON u.id = g.to_user_id
         WHERE g.from_user_id = ? ORDER BY g.created_at DESC LIMIT 30`,
      )
      .bind(user.id),
    db
      .prepare(
        `SELECT g.amount_cents, g.created_at, u.uid AS from_uid, u.username AS from_username
         FROM support_grants g JOIN users u ON u.id = g.from_user_id
         WHERE g.to_user_id = ? ORDER BY g.created_at DESC LIMIT 30`,
      )
      .bind(user.id),
    db
      .prepare(
        `SELECT quota, source, note, created_at FROM support_quota_grants
         WHERE user_id = ? ORDER BY created_at DESC LIMIT 30`,
      )
      .bind(user.id),
    db
      .prepare(
        `SELECT date_key, type, turnover_cents, amount_cents, created_at
         FROM rebate_settlements WHERE user_id = ? AND amount_cents > 0
         ORDER BY date_key DESC, type ASC LIMIT 30`,
      )
      .bind(user.id),
    db.prepare("SELECT * FROM referral_auto_rewards WHERE user_id = ?").bind(user.id),
  ]);
  const todayKey = shanghaiDateKey(Date.now());
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const today = shanghaiDateBounds(todayKey);
  const yesterday = shanghaiDateBounds(yesterdayKey);
  const [todayTurnover, yesterdayTurnover, yesterdayDownlineTurnover, gate, downlineRechargeRow] =
    await Promise.all([
      userTurnoverCents(db, user.id, today.start, today.end),
      userTurnoverCents(db, user.id, yesterday.start, yesterday.end),
      downlineTurnoverCents(db, user.id, yesterday.start, yesterday.end),
      supportExchangeGate(db, user.id),
      db
        .prepare(
          `SELECT COALESCE(SUM(l.amount_cents),0) AS n
           FROM ledger l JOIN users u ON u.id = l.user_id
           WHERE u.parent_id = ? AND l.type = 'redeem'`,
        )
        .bind(user.id)
        .first(),
    ]);
  const iso = (ts) => new Date(Number(ts)).toISOString();
  return {
    uid: fresh.uid || null,
    inviteCode: fresh.uid || null,
    inviteLink: fresh.uid ? `https://sss-game.pages.dev/?ref=${fresh.uid}` : null,
    parent: parent ? { uid: parent.uid || null, username: parent.username } : null,
    supportQuota: Number(fresh.support_quota || 0),
    downlineCount: (downlinesResult?.results || []).length,
    downlines: (downlinesResult?.results || []).map((row) => ({
      uid: row.uid,
      username: row.username,
      rechargeCents: Number(row.recharge_cents || 0),
      turnoverCents: Number(row.turnover_cents || 0),
      supportCount: Number(row.support_count || 0),
      createdAt: iso(row.created_at),
    })),
    supportGiven: (givenResult?.results || []).map((row) => ({
      toUid: row.to_uid,
      toUsername: row.to_username,
      amountCents: Number(row.amount_cents || 0),
      createdAt: iso(row.created_at),
    })),
    supportReceived: (receivedResult?.results || []).map((row) => ({
      fromUid: row.from_uid,
      fromUsername: row.from_username,
      amountCents: Number(row.amount_cents || 0),
      createdAt: iso(row.created_at),
    })),
    quotaGrants: (quotaResult?.results || []).map((row) => ({
      quota: Number(row.quota || 0),
      source: row.source,
      note: row.note || "",
      createdAt: iso(row.created_at),
    })),
    autoReward: {
      claimed: Boolean(autoRow?.results?.[0]),
      claimedAt: autoRow?.results?.[0] ? iso(autoRow.results[0].created_at) : null,
      downlineRechargeCents: Number(downlineRechargeRow?.n || 0),
      downlineRechargeRequiredCents: REFERRAL_AUTO_DOWNLINE_RECHARGE_CENTS,
      turnoverCents: gate.turnoverCents,
      turnoverRequiredCents: REFERRAL_AUTO_TURNOVER_CENTS,
      rewardCents: REFERRAL_AUTO_REWARD_CENTS,
      quota: REFERRAL_AUTO_QUOTA,
    },
    supportExchange: gate,
    rebate: {
      todayTurnoverCents: todayTurnover,
      yesterdayTurnoverCents: yesterdayTurnover,
      yesterdayDownlineTurnoverCents: yesterdayDownlineTurnover,
      yesterdayEstimatedCents:
        Math.floor((yesterdayTurnover * REBATE_SELF_BPS) / 10000) +
        Math.floor((yesterdayDownlineTurnover * REBATE_DOWNLINE_BPS) / 10000),
      records: (rebateResult?.results || []).map((row) => ({
        dateKey: row.date_key,
        type: row.type,
        turnoverCents: Number(row.turnover_cents || 0),
        amountCents: Number(row.amount_cents || 0),
        createdAt: iso(row.created_at),
      })),
    },
  };
}


/* ---------- 独立扶持页 + 合营模式（2027-01-01 参考图口径） ----------
   扶持：总获得 = 已赠送 + 当前剩余（名额来源为后台赠送与自动奖励 20 个，
   均记 support_quota_grants；grantedTotal 为审计合计供核对）。
   每名直属下级只能被赠送一次 58（giftSupport58 服务端校验）。
   合营：全部=全部下级、直属=直接下级、团队=间接下级（递归、防环、限深 20）。
   存款=卡密充值到账（ledger type='redeem'）；活跃=有游戏流水（game_rounds）；
   有效会员=本月新增且累计充值>0。时间按 Asia/Shanghai 自然日/月。 */
export async function supportSummary(db, user) {
  const fresh = (await getUserById(db, user.id)) || user;
  const [givenRow, grantedRow] = await db.batch([
    db.prepare("SELECT COUNT(*) AS n FROM support_grants WHERE from_user_id = ?").bind(user.id),
    db.prepare("SELECT COALESCE(SUM(quota),0) AS n FROM support_quota_grants WHERE user_id = ?").bind(user.id),
  ]);
  const given = Number(givenRow?.results?.[0]?.n || 0);
  const remaining = Number(fresh.support_quota || 0);
  return {
    given,
    remaining,
    total: given + remaining,
    grantedTotal: Number(grantedRow?.results?.[0]?.n || 0),
  };
}

export async function supportPageState(db, user, opts = {}) {
  const query = String(opts.query || "").trim().toLowerCase();
  const offset = Math.max(0, Math.min(100000, Number(opts.offset || 0) | 0));
  const limit = Math.max(1, Math.min(100, Number(opts.limit || 20) | 0));
  const recOffset = Math.max(0, Math.min(100000, Number(opts.recordsOffset || 0) | 0));
  const summary = await supportSummary(db, user);
  const like = `%${query.replace(/[%_\\]/g, "")}%`;
  const where = query
    ? "u.parent_id = ? AND (LOWER(u.username) LIKE ? OR u.uid LIKE ?)"
    : "u.parent_id = ?";
  const whereParams = query ? [user.id, like, like] : [user.id];
  const countRow = await db
    .prepare(`SELECT COUNT(*) AS n FROM users u WHERE ${where}`)
    .bind(...whereParams)
    .first();
  const rows = await db
    .prepare(
      `SELECT u.uid, u.username, u.created_at,
              EXISTS (SELECT 1 FROM support_grants g WHERE g.from_user_id = ? AND g.to_user_id = u.id) AS gifted
       FROM users u WHERE ${where}
       ORDER BY u.created_at DESC LIMIT ? OFFSET ?`,
    )
    .bind(user.id, ...whereParams, limit, offset)
    .all();
  // 赠送记录 + 每笔后剩余名额：按时间线合并名额获得与赠送推导。
  const [giftRows, quotaRows] = await db.batch([
    db
      .prepare(
        `SELECT g.amount_cents, g.created_at, u.uid AS to_uid, u.username AS to_username
         FROM support_grants g JOIN users u ON u.id = g.to_user_id
         WHERE g.from_user_id = ? ORDER BY g.created_at ASC, g.id ASC`,
      )
      .bind(user.id),
    db
      .prepare("SELECT quota, created_at FROM support_quota_grants WHERE user_id = ? ORDER BY created_at ASC")
      .bind(user.id),
  ]);
  const gifts = giftRows?.results || [];
  const quotas = quotaRows?.results || [];
  let qi = 0;
  let balance = 0;
  const recordsAsc = gifts.map((g) => {
    while (qi < quotas.length && Number(quotas[qi].created_at) <= Number(g.created_at)) {
      balance += Number(quotas[qi].quota || 0);
      qi += 1;
    }
    balance -= 1;
    return {
      toUid: g.to_uid,
      toUsername: g.to_username,
      amountCents: Number(g.amount_cents || 0),
      createdAt: new Date(Number(g.created_at)).toISOString(),
      remainingAfter: Math.max(0, balance),
    };
  });
  const recordsDesc = recordsAsc.reverse();
  return {
    summary,
    members: (rows?.results || []).map((r) => ({
      uid: r.uid,
      username: r.display_name || r.username,
      avatar: r.avatar_data || null,
      createdAt: new Date(Number(r.created_at)).toISOString(),
      gifted: Number(r.gifted || 0) === 1,
    })),
    total: Number(countRow?.n || 0),
    offset,
    limit,
    records: recordsDesc.slice(recOffset, recOffset + 20),
    recordsTotal: recordsDesc.length,
    recordsOffset: recOffset,
  };
}

/** 递归收集全部下级（BFS、防环、限深 20、总量上限 5000）。 */
export async function collectDownlines(db, userId) {
  const seen = new Set([userId]);
  const out = [];
  let frontier = [userId];
  for (let depth = 1; depth <= 20 && frontier.length && out.length < 5000; depth += 1) {
    const next = [];
    for (let i = 0; i < frontier.length; i += 200) {
      const chunk = frontier.slice(i, i + 200);
      const marks = chunk.map(() => "?").join(",");
      const rows = await db
        .prepare(
          `SELECT id, uid, username, display_name, avatar_data, parent_id, balance_cents, created_at
           FROM users WHERE parent_id IN (${marks}) ORDER BY created_at ASC`,
        )
        .bind(...chunk)
        .all();
      for (const r of rows?.results || []) {
        if (seen.has(r.id)) continue;
        seen.add(r.id);
        out.push({ ...r, depth });
        next.push(r.id);
        if (out.length >= 5000) break;
      }
    }
    frontier = next;
  }
  return out;
}

async function downlineAggregates(db, ids, bounds) {
  const agg = new Map();
  const blank = () => ({
    rechargeCents: 0, rechargeTodayCents: 0, rechargeMonthCents: 0,
    turnoverCents: 0, turnoverTodayCents: 0, turnoverMonthCents: 0,
    lastActiveAt: null,
  });
  for (const id of ids) agg.set(id, blank());
  for (let i = 0; i < ids.length; i += 300) {
    const chunk = ids.slice(i, i + 300);
    const marks = chunk.map(() => "?").join(",");
    const [recharge, rounds] = await db.batch([
      db
        .prepare(
          `SELECT user_id,
                  COALESCE(SUM(amount_cents),0) AS total,
                  COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN amount_cents ELSE 0 END),0) AS today,
                  COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN amount_cents ELSE 0 END),0) AS month
           FROM ledger WHERE type = 'redeem' AND user_id IN (${marks}) GROUP BY user_id`,
        )
        .bind(bounds.todayStart, bounds.todayEnd, bounds.monthStart, bounds.monthEnd, ...chunk),
      db
        .prepare(
          `SELECT user_id,
                  COALESCE(SUM(bet_cents),0) AS total,
                  COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN bet_cents ELSE 0 END),0) AS today,
                  COALESCE(SUM(CASE WHEN created_at >= ? AND created_at < ? THEN bet_cents ELSE 0 END),0) AS month,
                  MAX(created_at) AS last_active
           FROM game_rounds WHERE applied = 1 AND user_id IN (${marks}) GROUP BY user_id`,
        )
        .bind(bounds.todayStart, bounds.todayEnd, bounds.monthStart, bounds.monthEnd, ...chunk),
    ]);
    for (const r of recharge?.results || []) {
      const a = agg.get(r.user_id);
      if (a) {
        a.rechargeCents = Number(r.total || 0);
        a.rechargeTodayCents = Number(r.today || 0);
        a.rechargeMonthCents = Number(r.month || 0);
      }
    }
    for (const r of rounds?.results || []) {
      const a = agg.get(r.user_id);
      if (a) {
        a.turnoverCents = Number(r.total || 0);
        a.turnoverTodayCents = Number(r.today || 0);
        a.turnoverMonthCents = Number(r.month || 0);
        a.lastActiveAt = r.last_active ? Number(r.last_active) : null;
      }
    }
  }
  return agg;
}

export async function partnerState(db, user, opts = {}) {
  const scope = ["all", "direct", "team"].includes(opts.scope) ? opts.scope : "all";
  const query = String(opts.query || "").trim().toLowerCase();
  const sort = ["created", "turnover", "recharge"].includes(opts.sort) ? opts.sort : "created";
  const offset = Math.max(0, Math.min(100000, Number(opts.offset || 0) | 0));
  const limit = Math.max(1, Math.min(100, Number(opts.limit || 20) | 0));
  const fresh = (await getUserById(db, user.id)) || user;
  const now = Date.now();
  const todayKey = shanghaiDateKey(now);
  const today = shanghaiDateBounds(todayKey);
  const monthStartKey = `${todayKey.slice(0, 8)}01`;
  const month = shanghaiDateBounds(monthStartKey);
  const monthEnd = (() => {
    const [y, m] = monthStartKey.split("-").map(Number);
    return Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 1) - SHANGHAI_OFFSET_MS;
  })();
  const bounds = {
    todayStart: today.start, todayEnd: today.end,
    monthStart: month.start, monthEnd,
  };
  const all = await collectDownlines(db, user.id);
  const scoped = all.filter((m) =>
    scope === "direct" ? m.depth === 1 : scope === "team" ? m.depth >= 2 : true,
  );
  const agg = await downlineAggregates(db, scoped.map((m) => m.id), bounds);
  const members = scoped.map((m) => {
    const a = agg.get(m.id);
    return {
      uid: m.uid,
      username: m.display_name || m.username,
      avatar: m.avatar_data || null,
      depth: m.depth,
      levelLabel: m.depth === 1 ? "直属" : `团队第${m.depth}级`,
      createdAt: new Date(Number(m.created_at)).toISOString(),
      createdAtMs: Number(m.created_at),
      balanceCents: Number(m.balance_cents || 0),
      ...a,
      lastActiveAt: a.lastActiveAt ? new Date(a.lastActiveAt).toISOString() : null,
    };
  });
  const inMonth = (ms) => ms >= bounds.monthStart && ms < bounds.monthEnd;
  const inToday = (ms) => ms >= bounds.todayStart && ms < bounds.todayEnd;
  const overview = {
    memberCount: members.length,
    monthRegistered: members.filter((m) => inMonth(m.createdAtMs)).length,
    monthActive: members.filter((m) => m.turnoverMonthCents > 0).length,
    monthNewEffective: members.filter((m) => inMonth(m.createdAtMs) && m.rechargeCents > 0).length,
    todayRegistered: members.filter((m) => inToday(m.createdAtMs)).length,
    todayActive: members.filter((m) => m.turnoverTodayCents > 0).length,
    monthDepositCents: members.reduce((n, m) => n + m.rechargeMonthCents, 0),
    todayDepositCents: members.reduce((n, m) => n + m.rechargeTodayCents, 0),
    totalTurnoverCents: members.reduce((n, m) => n + m.turnoverCents, 0),
    todayTurnoverCents: members.reduce((n, m) => n + m.turnoverTodayCents, 0),
    monthTurnoverCents: members.reduce((n, m) => n + m.turnoverMonthCents, 0),
    totalRechargeCents: members.reduce((n, m) => n + m.rechargeCents, 0),
  };
  let list = members;
  if (query) {
    list = list.filter(
      (m) => m.username.toLowerCase().includes(query) || String(m.display_name || "").toLowerCase().includes(query) || String(m.uid || "").includes(query),
    );
  }
  const sorters = {
    created: (a, b) => b.createdAtMs - a.createdAtMs,
    turnover: (a, b) => b.turnoverCents - a.turnoverCents,
    recharge: (a, b) => b.rechargeCents - a.rechargeCents,
  };
  list = [...list].sort(sorters[sort]);
  // 财务：返水结算汇总（date_key 为结算对应日期）+ 今日预估。
  const yesterdayKey = shiftDateKey(todayKey, -1);
  const rebateRows = await db
    .prepare(
      `SELECT date_key, type, COALESCE(SUM(amount_cents),0) AS amount,
              COALESCE(SUM(turnover_cents),0) AS turnover
       FROM rebate_settlements WHERE user_id = ? GROUP BY date_key, type`,
    )
    .bind(user.id)
    .all();
  const finance = {
    totalCents: 0, selfTotalCents: 0, downlineTotalCents: 0,
    todaySettledCents: 0, yesterdaySettledCents: 0,
    todayEstimatedCents: 0, records: [],
  };
  for (const r of rebateRows?.results || []) {
    const amount = Number(r.amount || 0);
    finance.totalCents += amount;
    if (r.type === "rebate_self") finance.selfTotalCents += amount;
    else finance.downlineTotalCents += amount;
    if (r.date_key === todayKey) finance.todaySettledCents += amount;
    if (r.date_key === yesterdayKey) finance.yesterdaySettledCents += amount;
    if (amount > 0) {
      finance.records.push({
        dateKey: r.date_key, type: r.type,
        turnoverCents: Number(r.turnover || 0), amountCents: amount,
      });
    }
  }
  finance.records.sort((a, b) => (a.dateKey < b.dateKey ? 1 : -1));
  finance.records = finance.records.slice(0, 30);
  const [myTodayTurnover, directTodayTurnover] = await Promise.all([
    userTurnoverCents(db, user.id, today.start, today.end),
    downlineTurnoverCents(db, user.id, today.start, today.end),
  ]);
  finance.todayEstimatedCents =
    Math.floor((myTodayTurnover * REBATE_SELF_BPS) / 10000) +
    Math.floor((directTodayTurnover * REBATE_DOWNLINE_BPS) / 10000);
  // 直属下级返水贡献估算（累计流水 × 0.4%）。
  const directAgg = scope === "direct" ? agg : await downlineAggregates(
    db, all.filter((m) => m.depth === 1).map((m) => m.id), bounds,
  );
  finance.downlineContributions = all
    .filter((m) => m.depth === 1)
    .map((m) => {
      const a = directAgg.get(m.id);
      const turnover = a ? a.turnoverCents : 0;
      return {
        uid: m.uid, username: m.username, turnoverCents: turnover,
        estimatedCents: Math.floor((turnover * REBATE_DOWNLINE_BPS) / 10000),
      };
    })
    .sort((a, b) => b.estimatedCents - a.estimatedCents)
    .slice(0, 20);
  return {
    scope,
    overview,
    members: list.slice(offset, offset + limit).map(({ createdAtMs, ...rest }) => rest),
    total: list.length,
    offset,
    limit,
    finance,
    promo: {
      uid: fresh.uid || null,
      inviteCode: fresh.uid || null,
      inviteLink: fresh.uid ? `https://sss-game.pages.dev/?ref=${fresh.uid}` : null,
      directCount: all.filter((m) => m.depth === 1).length,
      teamCount: all.filter((m) => m.depth >= 2).length,
      totalCount: all.length,
    },
    support: await supportSummary(db, user),
  };
}

// 轻量状态：供玩家页面每几秒轮询余额，只返回用户与余额相关字段，
// 不带订单/历史/兑换/下级等大字段。仍做返水、自动奖励与共享房间瓜分的
// 懒结算（均幂等），保证外部到账能被轮询及时发现。
/** lite 轮询专用签到红点：只查今日签到行+今日充值/流水（覆盖索引），
 *  不跑 promoState 全量（历史签到/首充门槛聚合）。口径与 promoState.signin.canClaim 一致。 */
export async function signinCanClaimLight(db, user, now = Date.now()) {
  if (!user || isBanned(user)) return false;
  const config = await getPromoConfig(db);
  if (!config.signinEnabled) return false;
  const todayKey = shanghaiDateKey(now);
  const today = shanghaiDateBounds(todayKey);
  const [claimed, todayRecharge, todayTurnover] = await Promise.all([
    db.prepare("SELECT user_id FROM promo_signins WHERE user_id = ? AND date_key = ?")
      .bind(user.id, todayKey).first(),
    userRechargeCentsBetween(db, user.id, today.start, today.end),
    userTurnoverCents(db, user.id, today.start, today.end),
  ]);
  return !claimed
    && todayRecharge >= PROMO_SIGNIN_RECHARGE_CENTS
    && todayTurnover >= PROMO_SIGNIN_TURNOVER_CENTS;
}

export async function liteStateForUser(db, user) {
  if (!user) {
    return { ok: true, lite: true, authenticated: false, user: null, serverNow: Date.now(),
      lively: botOnlineCounts(Date.now(), await getBotControl(db)) };
  }
  await ensureSchema(db);
  await maintainSlotRoom(db);
  await settleRebates(db, user);
  await checkReferralAutoReward(db, user.id);
  if (user.parent_id) await checkReferralAutoReward(db, user.parent_id);
  const freshUser = (await getUserById(db, user.id)) || user;
  const wallets = await getWallets(db, freshUser);
  return {
    ok: true,
    lite: true,
    authenticated: true,
    user: { ...publicUser(freshUser), wallets },
    wallets,
    supportUnread: await supportUnreadForUser(db, user.id),
    signinCanClaim: await signinCanClaimLight(db, freshUser),
    vip: await vipSummary(db, freshUser),
    lively: botOnlineCounts(Date.now(), await getBotControl(db)),
    serverNow: Date.now(),
  };
}

export async function stateForUser(db, user) {
  const slotRoom = await slotRoomState(db, user?.id || null);
  if (!user) {
    return {
      ok: true,
      authenticated: false,
      user: null,
      orders: [],
      g28History: [],
      cardGameHistory: {},
      exchangeRequests: [],
      slotRoom,
      referral: null,
      wallets: null,
      lively: botOnlineCounts(Date.now(), await getBotControl(db)),
    };
  }
  // 懒结算返水与自动奖励（幂等），确保打开游戏/结算后最终发放。
  await settleRebates(db, user);
  await checkReferralAutoReward(db, user.id);
  if (user.parent_id) await checkReferralAutoReward(db, user.parent_id);
  // 房间奖金可能在本次状态读取时完成补记/瓜分，余额必须重新读取。
  const freshUser = (await getUserById(db, user.id)) || user;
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

  const wallets = await getWallets(db, freshUser);
  return {
    ok: true,
    authenticated: true,
    user: { ...publicUser(freshUser), wallets },
    wallets,
    orders,
    g28History,
    cardGameHistory,
    exchangeRequests: (exchangeResult?.results || []).map(publicExchangeRequest),
    slotRoom,
    referral: await referralState(db, freshUser),
    supportUnread: await supportUnreadForUser(db, user.id),
    vip: await vipSummary(db, freshUser),
    lively: botOnlineCounts(Date.now(), await getBotControl(db)),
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
    newFreeLeft,
    newFreeBetCents,
    newFreeWinCents,
    expectedMjFreeLeft = null,
    expectedMjFreeBetCents = null,
    newMjFreeLeft,
    newMjFreeBetCents,
    newMjFreeWinCents,
    expectedMfFreeLeft = null,
    expectedMfFreeBetCents = null,
    newMfFreeLeft,
    newMfFreeBetCents,
    newMfFreeWinCents,
    ledgerType,
    metadata = {},
    venue = null,
  } = options;
  const venueKey = venue && isVenue(venue) ? venue : null;
  const now = Date.now();
  const resultJson = JSON.stringify(result);

  const existing = await getRound(db, requestId);
  if (existing) {
    if (existing.user_id !== user.id) return { conflict: true };
    if (Number(existing.applied) === 1) return { duplicate: true, round: existing };
    if (existing.status === "rejected") return { rejected: true, round: existing };
  }

  // 只更新调用方明确传入的免费旋转列：NEON 与麻将夺宝状态互不覆盖。
  const freeSets = [];
  const freeSetBind = [];
  if (newFreeLeft !== undefined) {
    freeSets.push("free_left = ?", "free_bet_cents = ?", "free_win_cents = ?");
    freeSetBind.push(
      newFreeLeft,
      newFreeBetCents ?? Number(user.free_bet_cents || 0),
      newFreeWinCents ?? Number(user.free_win_cents || 0),
    );
  }
  if (newMjFreeLeft !== undefined) {
    freeSets.push("mj_free_left = ?", "mj_free_bet_cents = ?", "mj_free_win_cents = ?");
    freeSetBind.push(
      newMjFreeLeft,
      newMjFreeBetCents ?? Number(user.mj_free_bet_cents || 0),
      newMjFreeWinCents ?? Number(user.mj_free_win_cents || 0),
    );
  }
  if (newMfFreeLeft !== undefined) {
    freeSets.push("mf_free_left = ?", "mf_free_bet_cents = ?", "mf_free_win_cents = ?");
    freeSetBind.push(
      newMfFreeLeft,
      newMfFreeBetCents ?? Number(user.mf_free_bet_cents || 0),
      newMfFreeWinCents ?? Number(user.mf_free_win_cents || 0),
    );
  }
  let freeGuard = "";
  const freeGuardBind = [];
  if (expectedFreeLeft !== null) {
    freeGuard += " AND free_left = ? AND free_bet_cents = ?";
    freeGuardBind.push(expectedFreeLeft, expectedFreeBetCents ?? Number(user.free_bet_cents || 0));
  }
  if (expectedMjFreeLeft !== null) {
    freeGuard += " AND mj_free_left = ? AND mj_free_bet_cents = ?";
    freeGuardBind.push(
      expectedMjFreeLeft,
      expectedMjFreeBetCents ?? Number(user.mj_free_bet_cents || 0),
    );
  }
  if (expectedMfFreeLeft !== null) {
    freeGuard += " AND mf_free_left = ? AND mf_free_bet_cents = ?";
    freeGuardBind.push(
      expectedMfFreeLeft,
      expectedMfFreeBetCents ?? Number(user.mf_free_bet_cents || 0),
    );
  }
  const ledgerMetadata = JSON.stringify(venueKey ? { ...metadata, venue: venueKey } : metadata);
  const statements = [
    db
      .prepare(
        `INSERT INTO game_rounds
          (request_id, user_id, game, bet_cents, win_cents, delta_cents,
           balance_after_cents, status, applied, result_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, 'pending', 0, ?, ?, ?)
         ON CONFLICT(request_id) DO NOTHING`,
      )
      .bind(requestId, user.id, game, betCents, winCents, deltaCents, resultJson, now, now),
  ];
  if (venueKey) {
    // 场馆局：delta 只动场馆钱包；users 只写免费旋转状态 + last_round_id 认领标记。
    // requireBalanceCents 守卫场馆余额；game_rounds/ledger 的 balance_after 为场馆后余额。
    statements.push(
      db
        .prepare("INSERT OR IGNORE INTO venue_wallets (user_id, venue, balance_cents, updated_at) VALUES (?, ?, 0, ?)")
        .bind(user.id, venueKey, now),
      db
        .prepare(
          `UPDATE users
           SET ${freeSets.length ? `${freeSets.join(", ")},` : ""}
               last_round_id = ?,
               updated_at = ?
           WHERE id = ?
             AND EXISTS (SELECT 1 FROM venue_wallets WHERE user_id = users.id AND venue = ? AND balance_cents >= ?)
             AND EXISTS (
               SELECT 1 FROM game_rounds
               WHERE request_id = ? AND user_id = users.id AND applied = 0 AND status = 'pending'
             )${freeGuard}`,
        )
        .bind(...freeSetBind, requestId, now, user.id, venueKey, requireBalanceCents, requestId, ...freeGuardBind),
      db
        .prepare(
          `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
           WHERE user_id = ? AND venue = ? AND balance_cents >= ?
             AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
             AND EXISTS (
               SELECT 1 FROM game_rounds
               WHERE request_id = ? AND user_id = ? AND applied = 0 AND status = 'pending'
             )`,
        )
        .bind(deltaCents, now, user.id, venueKey, requireBalanceCents, user.id, requestId, requestId, user.id),
      db
        .prepare(
          `UPDATE game_rounds
           SET applied = 1, status = 'applied',
               balance_after_cents = (SELECT balance_cents FROM venue_wallets WHERE user_id = ? AND venue = ?),
               updated_at = ?
           WHERE request_id = ? AND user_id = ? AND applied = 0 AND status = 'pending'
             AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)`,
        )
        .bind(user.id, venueKey, now, requestId, user.id, user.id, requestId),
      db
        .prepare(
          `INSERT INTO ledger
            (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
           SELECT ?, user_id, ?, ?, balance_cents, ?, ?, ?
           FROM venue_wallets
           WHERE user_id = ? AND venue = ?
             AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
             AND EXISTS (
               SELECT 1 FROM game_rounds
               WHERE request_id = ? AND user_id = ? AND applied = 1
             )
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(requestId, ledgerType, deltaCents, requestId, ledgerMetadata, now,
          user.id, venueKey, user.id, requestId, requestId, user.id),
    );
  } else {
    statements.push(
      db
        .prepare(
          `UPDATE users
           SET balance_cents = balance_cents + ?,
               ${freeSets.length ? `${freeSets.join(", ")},` : ""}
               last_round_id = ?,
               updated_at = ?
           WHERE id = ? AND balance_cents >= ?
             AND EXISTS (
               SELECT 1 FROM game_rounds
               WHERE request_id = ? AND user_id = users.id AND applied = 0 AND status = 'pending'
             )${freeGuard}`,
        )
        .bind(deltaCents, ...freeSetBind, requestId, now, user.id, requireBalanceCents, requestId, ...freeGuardBind),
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
        .bind(requestId, user.id, ledgerType, deltaCents, requestId, ledgerMetadata, now,
          user.id, requestId, requestId, user.id),
    );
  }
  await db.batch(statements);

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

// ================= 大舞台 + 爆奖公告（2027-01-01 Xin 确认） =================
// 大舞台：朋友圈式晒截图+文字，发布需累计流水 >= ¥3,000（game_rounds 有效投注累计，
// 与返水/扶持同一口径 userTurnoverCents）；看/点赞/评论/打赏不限流水。
// 打赏：玩家间转账，全额到作者、不抽成；不写 game_rounds，因此不计游戏流水
// （不能靠互打赏刷 3000 发布门槛或返水），只写双方 ledger 明细。
// 爆奖公告：game_rounds 单局派彩 win_cents >= ¥1,000，玩家名打码。
export const STAGE_POST_TURNOVER_CENTS = 300000; // 发布门槛：累计流水 ¥3,000
export const STAGE_TEXT_MAX = 500;
export const STAGE_COMMENT_MAX = 200;
export const STAGE_IMAGE_MAX_CHARS = 350 * 1024; // data URL 字符数上限（约 350KB）
export const STAGE_TIP_MAX_CENTS = 1000000; // 单次打赏上限 ¥10,000
export const BIG_WIN_MIN_CENTS = 100000; // 爆奖公告：单局派彩 >= ¥1,000

const STAGE_GAME_NAMES = {
  nr: "NEON REELS", "nr-buy": "NEON REELS 购买免费旋转",
  mj: "麻将夺宝", mf: "黑帮风云", "mf-buy": "黑帮风云 购买免费旋转",
  g28: "大小单双 28", dragonTiger: "龙虎斗", baccarat: "百家乐",
  niuniu: "牛牛", sicbo: "骰宝", pilot: "CG飞行员", shannxi28: "shannxi28",
  zhajinhua: "炸金花", holdem: "德州扑克",
  "mahjong-tuidaohu": "麻将 · 推倒胡", "mahjong-hongzhong": "麻将 · 红中麻将",
  "mahjong-xuezhan": "麻将 · 血战到底",
};

export function maskStageName(username) {
  const name = String(username || "").trim();
  if (!name) return "***";
  const chars = [...name];
  if (chars.length === 1) return chars[0] + "***";
  if (chars.length === 2) return chars[0] + "***";
  return chars[0] + "***" + chars[chars.length - 1];
}

/* ---------- 人机展示记录（只展示，不入账） ----------
   服务器按局号/期号确定性生成，所有玩家看到一致；仅用于营造人气。
   绝不写入 users/ledger/game_rounds，不进流水/返水/庄家输赢/爆奖统计/敞口风控，
   不影响真人派彩与限额。后台庄家数据保持真人口径。 */
export function displayBotRng(seedKey) {
  let h = 2166136261 >>> 0;
  const str = String(seedKey);
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let state = h >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
export function displayBotName(rng) {
  // 随机英文字母+数字名：6-8 位、首位字母、至少含 1 个数字（如 k7x2p9）。
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const chars = letters + "0123456789";
  const len = 6 + Math.floor(rng() * 3);
  let name = letters[Math.floor(rng() * letters.length)];
  for (let i = 1; i < len; i += 1) name += chars[Math.floor(rng() * chars.length)];
  if (!/[0-9]/.test(name)) {
    const pos = 1 + Math.floor(rng() * (len - 1));
    name = name.slice(0, pos) + String(Math.floor(rng() * 10)) + name.slice(pos + 1);
  }
  return name;
}
/** 金额分布贴近真人：多小额、少大额（整元，单位分）。 */
export function displayBotAmountCents(rng) {
  const table = [100,100,200,500,500,1000,1000,1000,2000,2000,5000,5000,10000,10000,20000,50000];
  const base = table[Math.floor(rng() * table.length)];
  if (rng() < 0.04) return 100000; // 偶尔 ¥1,000
  return base;
}
export function displayBotCount(rng, min, max) {
  return min + Math.floor(rng() * (max - min + 1));
}
/** 主页/大舞台近期获奖动态（展示数据）：按小时桶确定性生成，时间分布在近 2 小时。 */
export function displayActivity(nowMs, limit = 12, activityScale = 1) {
  limit = Math.max(0, Math.min(40, Math.round(limit * Math.max(0, Number(activityScale ?? 1)))));
  const bucket = Math.floor(Number(nowMs) / 900000);
  const rng = displayBotRng(`display-activity:${bucket}`);
  const games = [
    ["pilot", "CG飞行员"], ["shannxi28", "shannxi28"], ["dragonTiger", "龙虎斗"],
    ["nr", "NEON REELS"], ["mj", "麻将夺宝"], ["mf", "黑帮风云"],
    ["g28", "大小单双 28"], ["baccarat", "百家乐"], ["sicbo", "骰宝"],
  ];
  const items = [];
  for (let i = 0; i < limit; i += 1) {
    const [game, gameName] = games[Math.floor(rng() * games.length)];
    // 爆奖人机与 VIP 对应：VIP>=2、注额在单注层内、派彩>=1000（botBigWinSpec）。
    const { profile, betCents, payoutCents } = botBigWinSpec(rng);
    items.push({
      player: profile.name.slice(0, 2) + "***" + profile.name.slice(-2),
      avatar: profile.avatar, vip: profile.vip,
      game, gameName, betCents, payoutCents,
      createdAt: new Date(Number(nowMs) - Math.floor(rng() * 1800000)).toISOString(),
      display: true,
    });
  }
  return items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}


/* ---------- 人机控制（bot-lively 后台面板） ----------
   总开关/数量倍率0-500%/活跃度0-500%/分游戏开关，存 app_settings.bot_control_v1，
   内存缓存3秒避免每请求查库（保存时本实例立即更新，其他实例≤3秒生效）；
   玩家端不下发控制值（只下发在玩人数/展示注）。审计写 stage_admin_audit。 */
export const BOT_CONTROL_GAMES = ["dragonTiger", "baccarat", "pilot", "shannxi28", "stage"];
export const BOT_CONTROL_DEFAULT = {
  enabled: true, countPct: 100, activityPct: 100, poolPct: 100,
  games: { dragonTiger: true, baccarat: true, pilot: true, shannxi28: true, stage: true },
};
export function normalizeBotControl(input = {}) {
  const pct = (v, dflt) => {
    const n = Number(v ?? dflt);
    if (!Number.isFinite(n)) return dflt;
    return Math.max(0, Math.min(500, Math.round(n)));
  };
  const games = {};
  for (const g of BOT_CONTROL_GAMES) games[g] = input.games?.[g] !== false;
  const countPct = pct(input.countPct, 100);
  const activityPct = pct(input.activityPct, 100);
  const poolPct = pct(input.poolPct, 100);
  return {
    enabled: input.enabled !== false, countPct, activityPct, poolPct, games,
    countScale: countPct / 100, activityScale: activityPct / 100, poolScale: poolPct / 100,
  };
}
let botControlCache = { value: null, expiresAt: 0 };
export async function getBotControl(db) {
  const now = Date.now();
  if (botControlCache.value && botControlCache.expiresAt > now) return botControlCache.value;
  let value = normalizeBotControl(BOT_CONTROL_DEFAULT);
  try {
    const row = await db.prepare("SELECT value FROM app_settings WHERE key = 'bot_control_v1'").first();
    if (row?.value) value = normalizeBotControl(JSON.parse(row.value));
    else {
      // 兼容旧大舞台开关：曾关闭则大舞台人机默认关。
      const legacy = await db.prepare("SELECT value FROM app_settings WHERE key = 'bot_stage_v1'").first();
      if (legacy?.value && JSON.parse(legacy.value).enabled === false) {
        value = normalizeBotControl({ ...BOT_CONTROL_DEFAULT, games: { ...BOT_CONTROL_DEFAULT.games, stage: false } });
      }
    }
  } catch { /* 表未建时用默认 */ }
  botControlCache = { value, expiresAt: now + 30000 };
  return value;
}
export async function setBotControl(db, input, requestId, now = Date.now()) {
  await ensureSchema(db);
  const before = await getBotControl(db);
  const next = normalizeBotControl({ ...before, ...input, games: { ...before.games, ...(input?.games || {}) } });
  const stored = { enabled: next.enabled, countPct: next.countPct, activityPct: next.activityPct, poolPct: next.poolPct, games: next.games };
  await db.batch([
    db.prepare(`INSERT INTO app_settings (key, value) VALUES ('bot_control_v1', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(stored)),
    db.prepare(`INSERT OR IGNORE INTO stage_admin_audit (id, action, target_id, detail, created_at)
      VALUES (?, 'bot_control', 'bot_control', ?, ?)`)
      .bind(`stage-admin:${requestId}`, JSON.stringify({ before: { enabled: before.enabled, countPct: before.countPct, activityPct: before.activityPct, poolPct: before.poolPct, games: before.games }, after: stored }), now),
  ]);
  botControlCache = { value: next, expiresAt: now + 30000 };
  return next;
}
/** 后台预览：各游戏晚间/凌晨人数区间（随数量倍率）。 */
export function botControlPreview(control) {
  const c = normalizeBotControl(control);
  const out = {};
  for (const g of ["dragonTiger", "baccarat", "pilot", "shannxi28"]) {
    const on = c.enabled && c.games[g];
    out[g] = {
      evening: on ? botCountRange(g, 21, c.countScale) : [0, 0],
      night: on ? botCountRange(g, 3, c.countScale) : [0, 0],
    };
  }
  const poolRate = botSlotPoolRate(Date.UTC(2027, 0, 2, 13), c); // 晚间21点样本
  out.slotPool = { eveningParticipants: poolRate.participants,
    netLossPerDayCents: poolRate.netLossCentsPerHour * 14 };
  const slotMin = c.activityPct > 0 ? Math.round(20 / c.activityScale) : null;
  out.stage = { postEveryMin: slotMin, dailyCap: Math.round(BOT_STAGE_DAILY_CAP * c.activityScale) };
  return out;
}

export async function getBotStageEnabled(db) {
  const c = await getBotControl(db);
  return c.enabled && c.games.stage;
}
export async function setBotStageEnabled(db, enabled, requestId, now = Date.now()) {
  const next = await setBotControl(db, enabled
    ? { enabled: true, games: { stage: true } } : { games: { stage: false } }, requestId, now);
  return { enabled: next.enabled && next.games.stage };
}

/* ---------- 人机种子言论（bot-seed-speech 后台控制） ----------
   配置存 app_settings.bot_speech_v1（seeds/bannedWords/slang）；旧 custom 迁移为种子，
   旧 mode/分类占比/内置 override 忽略清除。无种子不自动发帖/评论。
   审计写 stage_admin_audit(action='bot_speech')；玩家端不下发种子库。 */
let botSpeechCache = { value: null, expiresAt: 0 };
export async function getBotSpeechConfig(db) {
  const now = Date.now();
  if (botSpeechCache.value && botSpeechCache.expiresAt > now) return botSpeechCache.value;
  let value = botSpeechDefaultConfig();
  try {
    const row = await db.prepare("SELECT value FROM app_settings WHERE key = 'bot_speech_v1'").first();
    if (row?.value) value = normalizeBotSpeechConfig(JSON.parse(row.value));
  } catch { /* 表未建时用默认 */ }
  botSpeechCache = { value, expiresAt: now + 30000 };
  return value;
}
async function saveBotSpeechConfig(db, config, requestId, detail, now = Date.now()) {
  await ensureSchema(db);
  const stored = normalizeBotSpeechConfig(config);
  await db.batch([
    db.prepare(`INSERT INTO app_settings (key, value) VALUES ('bot_speech_v1', ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value`).bind(JSON.stringify(stored)),
    db.prepare(`INSERT OR IGNORE INTO stage_admin_audit (id, action, target_id, detail, created_at)
      VALUES (?, 'bot_speech', 'bot_speech', ?, ?)`)
      .bind(`stage-admin:${requestId}`, JSON.stringify(detail || {}), now),
  ]);
  botSpeechCache = { value: stored, expiresAt: now + 30000 };
  return stored;
}
/** 后台种子言论数据：种子列表 + 禁词 + 网络用语润色设置/词库。 */
export async function botSpeechAdminData(db) {
  const config = await getBotSpeechConfig(db);
  const seeds = botSpeechSeeds(config);
  return {
    seeds,
    bannedWords: config.bannedWords,
    slang: config.slang,
    slangLexicon: botSlangLexicon(config),
    slangBuiltinWords: BOT_SLANG_WORDS,
    kindNames: BOT_SEED_KIND_NAMES,
    placeholders: BOT_SPEECH_PLACEHOLDERS,
    counts: {
      seeds: seeds.length,
      enabled: seeds.filter((t) => t.enabled && t.weight > 0 && !t.bannedHit).length,
      banned: seeds.filter((t) => t.bannedHit).length,
      byKind: Object.fromEntries(["post", "comment", "reply", "all"]
        .map((k) => [k, seeds.filter((t) => t.kind === k && t.enabled && t.weight > 0 && !t.bannedHit).length])),
    },
    emptyHint: seeds.some((t) => t.enabled && t.weight > 0 && !t.bannedHit)
      ? null : "还没有可用种子信息：先添加种子信息，人机才会发帖/评论（点赞打赏不受影响）",
  };
}
/** 保存禁词 + 网络用语润色（开关/强度/自定义词/停用词）；新禁词命中的种子自动停用。 */
export async function setBotSpeechSettings(db, input = {}, requestId, now = Date.now()) {
  const before = await getBotSpeechConfig(db);
  const next = normalizeBotSpeechConfig({
    ...before,
    ...(input.bannedWords !== undefined ? { bannedWords: input.bannedWords } : {}),
    ...(input.slang !== undefined ? { slang: { ...before.slang, ...input.slang } } : {}),
  });
  const autoDisabled = [];
  for (const t of botSpeechSeeds(next)) {
    if (!t.bannedHit || !t.enabled) continue;
    autoDisabled.push({ id: t.id, text: t.text, bannedHit: t.bannedHit });
    next.seeds = next.seeds.map((c) => (c.id === t.id ? { ...c, enabled: false } : c));
  }
  const saved = await saveBotSpeechConfig(db, next, requestId, {
    op: "settings", bannedWords: next.bannedWords, slang: next.slang,
    autoDisabled: autoDisabled.map((x) => x.id),
  }, now);
  return { config: saved, autoDisabled, speech: await botSpeechAdminData(db) };
}
/** 新增/编辑种子；bulkTexts 逐行批量添加（原句/话题/关键词）。禁词命中自动停用+提示。 */
export async function saveBotSpeechTemplates(db, input = {}, requestId, now = Date.now()) {
  const config = normalizeBotSpeechConfig(await getBotSpeechConfig(db));
  const kind = ["post", "comment", "reply", "all"].includes(input.kind) ? input.kind : "post";
  const weight = Math.max(0, Math.min(10, Math.round(Number(input.weight ?? 5)) || 0));
  const enabled = input.enabled !== false;
  const warnings = [];
  const savedIds = [];
  const bulkLines = typeof input.bulkTexts === "string"
    ? input.bulkTexts.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)
    : (Array.isArray(input.bulkTexts) ? input.bulkTexts.map((x) => String(x || "").trim()).filter(Boolean) : null);
  if (input.id && !bulkLines) {
    const checked = validateBotSpeechTemplate(input.text, config.bannedWords);
    if (!checked.ok) return { error: apiError("BAD_TEMPLATE", checked.error, 400) };
    const finalEnabled = enabled && !checked.bannedHit;
    if (checked.bannedHit) warnings.push(`命中禁词「${checked.bannedHit}」，已自动停用`);
    const idx = config.seeds.findIndex((t) => t.id === input.id);
    if (idx < 0) return { error: apiError("TEMPLATE_NOT_FOUND", "种子不存在", 404) };
    config.seeds[idx] = {
      ...config.seeds[idx], kind, text: checked.text,
      game: input.game || config.seeds[idx].game || null,
      shot: input.shot === true, weight, enabled: finalEnabled,
    };
    savedIds.push(input.id);
  } else {
    const lines = bulkLines || [String(input.text || "").trim()].filter(Boolean);
    if (!lines.length) return { error: apiError("BAD_TEMPLATE", "种子信息不能为空（逐行一条）", 400) };
    if (lines.length > 100) return { error: apiError("BAD_TEMPLATE", "一次最多批量添加 100 条", 400) };
    for (const line of lines) {
      const checked = validateBotSpeechTemplate(line, config.bannedWords);
      if (!checked.ok) return { error: apiError("BAD_TEMPLATE", `「${line.slice(0, 30)}」${checked.error}`, 400) };
    }
    lines.forEach((line, i) => {
      const checked = validateBotSpeechTemplate(line, config.bannedWords);
      const id = `seed:${now.toString(36)}:${i}:${Math.floor(Math.random() * 1e6).toString(36)}`;
      const finalEnabled = enabled && !checked.bannedHit;
      if (checked.bannedHit) warnings.push(`「${line.slice(0, 20)}」命中禁词「${checked.bannedHit}」，已自动停用`);
      config.seeds.push({
        id, kind, game: input.game || null, text: checked.text,
        shot: input.shot === true, weight, enabled: finalEnabled,
      });
      savedIds.push(id);
    });
  }
  await saveBotSpeechConfig(db, config, requestId, {
    op: input.id && !bulkLines ? "seed_edit" : "seed_add", ids: savedIds, kind,
  }, now);
  return { savedIds, warnings, speech: await botSpeechAdminData(db) };
}
/** 删除种子。 */
export async function deleteBotSpeechTemplate(db, templateId, requestId, now = Date.now()) {
  const config = normalizeBotSpeechConfig(await getBotSpeechConfig(db));
  const before = config.seeds.length;
  config.seeds = config.seeds.filter((t) => t.id !== templateId);
  if (config.seeds.length === before) return { error: apiError("TEMPLATE_NOT_FOUND", "种子不存在", 404) };
  await saveBotSpeechConfig(db, config, requestId, { op: "seed_delete", id: templateId }, now);
  return { deleted: true, speech: await botSpeechAdminData(db) };
}
/** 预览 5 条种子变体示例（不写库）；无种子明确提示先添加。 */
export async function previewBotSpeech(db, input = {}) {
  const config = await getBotSpeechConfig(db);
  const kind = ["post", "comment", "reply"].includes(input.kind) ? input.kind : "post";
  const examples = botSpeechPreview(config, kind, 5, input.seed || String(Date.now()));
  if (!examples.length) {
    return { error: apiError("NO_SEED", "还没有可用种子信息，先添加种子信息（检查类型/启停/权重/禁词）", 400) };
  }
  return { examples };
}
/**
 * 立即以人机身份发一条：发大舞台帖，或评论到指定帖（postId）。
 * 可指定 botId/种子，或传预览确认的 exact text；requestId 幂等，审计标记。
 */
export async function publishBotSpeechNow(db, input = {}, now = Date.now()) {
  await ensureSchema(db);
  const requestId = String(input.requestId || "").trim();
  if (!validRequestId(requestId)) return { error: apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400) };
  const config = await getBotSpeechConfig(db);
  const rng = botRng(`bot-speech-publish:${requestId}`);
  const bot = input.botId ? botById(input.botId) : botPoolSample(rng, 1)[0];
  if (!bot) return { error: apiError("BOT_NOT_FOUND", "人机不存在（botId 形如 bot:01 或 bot:v123）", 404) };
  const isComment = Boolean(input.postId);
  const kind = isComment
    ? (input.kind === "reply" ? "reply" : "comment")
    : "post";
  let text = String(input.text || "").trim();
  let image = null; let amountYuan = null; let seedId = input.seedId || input.templateId || null;
  if (text) {
    const checked = validateBotSpeechTemplate(text, config.bannedWords);
    if (!checked.ok) return { error: apiError("BAD_TEMPLATE", checked.error, 400) };
    if (checked.bannedHit) {
      return { error: apiError("BANNED_WORD", `内容命中禁词「${checked.bannedHit}」，已拦截未发布`, 400) };
    }
    const rendered = renderBotSpeech({ text, game: input.game || null }, bot, rng);
    text = rendered.text; amountYuan = rendered.amountYuan;
    if (input.shot === true && !isComment) {
      const [, tierHi] = botStakeTierYuan(bot);
      amountYuan = Math.min(tierHi * 7, Math.max(10, Math.round(Number(input.amountYuan) || amountYuan)));
      image = botShotImage(rendered.game, amountYuan, rng);
    }
  } else {
    const seed = seedId
      ? botSpeechSeeds(config).find((t) => t.id === seedId && t.enabled && !t.bannedHit)
      : pickBotSeed(rng, config, kind);
    if (!seed) return { error: apiError("NO_SEED", "还没有可用种子信息，先添加种子信息", 400) };
    seedId = seed.id;
    const rendered = botSpeechVariant(seed, bot, rng, config);
    text = rendered.text; amountYuan = rendered.amountYuan;
    if (seed.shot && !isComment) image = botShotImage(rendered.game, amountYuan, rng);
  }
  if (isComment) {
    const post = await stagePostRow(db, input.postId);
    if (!post || post.status !== "active") return { error: apiError("POST_NOT_FOUND", "帖子不存在或已删除", 404) };
    const commentId = `botcomment:manual:${requestId}`;
    const existing = await db.prepare("SELECT id FROM stage_comments WHERE id = ?").bind(commentId).first();
    if (existing) return { duplicate: true, commentId, botId: bot.id, botName: bot.name, text };
    await db.batch([
      db.prepare(`INSERT OR IGNORE INTO stage_comments (id, post_id, user_id, text, status, is_bot, is_boost, created_at)
        VALUES (?, ?, ?, ?, 'active', 1, 1, ?)`).bind(commentId, post.id, bot.id, text, now),
      db.prepare(`INSERT OR IGNORE INTO stage_admin_audit (id, action, target_id, detail, created_at)
        VALUES (?, 'bot_speech_publish', ?, ?, ?)`)
        .bind(`stage-admin:${requestId}`, post.id, JSON.stringify({
          kind, botId: bot.id, seedId, commentId, manual: true,
        }), now),
    ]);
    return { duplicate: false, commentId, postId: post.id, botId: bot.id, botName: bot.name, vip: bot.vip, text };
  }
  const postId = `botpost:manual:${requestId}`;
  const existing = await db.prepare("SELECT id FROM stage_posts WHERE id = ?").bind(postId).first();
  if (existing) return { duplicate: true, postId, botId: bot.id, botName: bot.name, text };
  await db.batch([
    db.prepare(`INSERT OR IGNORE INTO stage_posts (id, user_id, text, image_data, status, is_bot, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'active', 1, ?, ?)`).bind(postId, bot.id, text, image, now, now),
    db.prepare(`INSERT OR IGNORE INTO stage_admin_audit (id, action, target_id, detail, created_at)
      VALUES (?, 'bot_speech_publish', ?, ?, ?)`)
      .bind(`stage-admin:${requestId}`, postId, JSON.stringify({
        kind, botId: bot.id, seedId, amountYuan, manual: true,
      }), now),
  ]);
  return { duplicate: false, postId, botId: bot.id, botName: bot.name, vip: bot.vip, amountYuan, text };
}

let lastBotStageActivityAt = 0;
export async function ensureBotStageActivity(db, now = Date.now()) {
  // D1 读优化：懒生成扫描每 isolate 最多每45秒一次（发帖槽位以分钟计，不受影响）。
  if (now - lastBotStageActivityAt < 45000) return { skipped: "throttled" };
  lastBotStageActivityAt = now;
  const control = await getBotControl(db);
  if (!control.enabled || !control.games.stage || control.activityScale <= 0) return { skipped: "disabled" };
  const statements = [];
  let postsAdded = 0;
  // 发帖间隔随活跃度：100%=30分钟一槽，200%=15分钟，30%=100分钟。
  const hour = new Date(now + 8 * 3600000).getUTCHours();
  const eveningFactor = hour >= 18 || hour < 1 ? 0.7 : hour >= 2 && hour < 7 ? 1.5 : 1;
  const slotMs = Math.max(4 * 60000, Math.round(BOT_STAGE_SLOT_MS * eveningFactor / control.activityScale));
  const slot = Math.floor(now / slotMs);
  const speech = await getBotSpeechConfig(db);
  const spec = botStageSpec(slot, slotMs, speech);
  const day = shanghaiDateBounds(shanghaiDateKey(now));
  const dailyCap = Math.max(1, Math.round(BOT_STAGE_DAILY_CAP * control.activityScale));
  const todayBot = await db.prepare(
    "SELECT COUNT(*) AS n FROM stage_posts WHERE is_bot = 1 AND created_at >= ? AND created_at < ?",
  ).bind(day.start, day.end).first();
  const anyBot = await db.prepare("SELECT COUNT(*) AS n FROM stage_posts WHERE is_bot = 1").first();
  const firstSeed = Number(anyBot?.n || 0) === 0;
  if (spec && (now >= spec.scheduledAt || firstSeed) && Number(todayBot?.n || 0) < dailyCap) {
    const createdAt = firstSeed && now < spec.scheduledAt ? now - 37 * 60000 : spec.scheduledAt;
    statements.push(db.prepare(
      `INSERT OR IGNORE INTO stage_posts (id, user_id, text, image_data, status, is_bot, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', 1, ?, ?)`,
    ).bind(spec.postId, spec.author.id, spec.text, spec.image, createdAt, createdAt));
    postsAdded = 1;
  }
  // 点赞/评论：近48小时帖子按计划补齐已到点互动（幂等；已有数达标则跳过，
  // 单次语句上限防拖慢信息流，剩余下次补）。
  const recent = await db.prepare(
    `SELECT id, user_id, created_at,
       (SELECT COUNT(*) FROM stage_likes l WHERE l.post_id = stage_posts.id AND l.user_id LIKE 'bot:%') AS bot_likes,
       (SELECT COUNT(*) FROM stage_comments c WHERE c.post_id = stage_posts.id AND c.id LIKE 'botcomment:%') AS bot_comments
     FROM stage_posts
     WHERE status = 'active' AND created_at >= ? ORDER BY created_at DESC LIMIT 12`,
  ).bind(now - 48 * 3600000).all();
  let likesAdded = 0; let commentsAdded = 0;
  for (const post of recent?.results || []) {
    if (statements.length > 500) break;
    const plan = botEngagementPlan(post.id, post.user_id, control.activityScale, speech);
    const dueLikes = plan.likes.filter((l) => Number(post.created_at) + l.delayMs <= now);
    if (Number(post.bot_likes || 0) < dueLikes.length) {
      for (const like of dueLikes) {
        statements.push(db.prepare(
          "INSERT OR IGNORE INTO stage_likes (post_id, user_id, created_at) VALUES (?, ?, ?)",
        ).bind(post.id, like.bot.id, Number(post.created_at) + like.delayMs));
        likesAdded += 1;
      }
    }
    const dueComments = plan.comments
      .map((c, idx) => ({ ...c, idx }))
      .filter((c) => Number(post.created_at) + c.delayMs <= now);
    if (Number(post.bot_comments || 0) < dueComments.length) {
      for (const comment of dueComments) {
        statements.push(db.prepare(
          `INSERT OR IGNORE INTO stage_comments (id, post_id, user_id, text, status, is_bot, created_at)
           VALUES (?, ?, ?, ?, 'active', 1, ?)`,
        ).bind(`botcomment:${post.id}:${comment.idx}`, post.id, comment.bot.id, comment.text,
          Number(post.created_at) + comment.delayMs));
        commentsAdded += 1;
      }
    }
  }
  if (statements.length) await db.batch(statements);
  return { postsAdded, likesAdded, commentsAdded };
}

export function validateStageImage(image) {
  if (image === undefined || image === null || image === "") return { ok: true, image: null };
  if (typeof image !== "string") return { ok: false, message: "截图格式不正确" };
  if (image.length > STAGE_IMAGE_MAX_CHARS) {
    return { ok: false, message: "截图太大了，请换一张或裁剪后再发（压缩后需小于约 350KB）" };
  }
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) {
    return { ok: false, message: "只支持 JPG / PNG / WebP 截图" };
  }
  return { ok: true, image };
}

export async function stageMe(db, user) {
  if (!user) {
    return {
      authenticated: false, turnoverCents: 0,
      requiredTurnoverCents: STAGE_POST_TURNOVER_CENTS,
      remainingTurnoverCents: STAGE_POST_TURNOVER_CENTS, canPost: false,
    };
  }
  let turnoverCents = ttlGet(`stage_turnover:${user.id}`);
  if (turnoverCents === undefined) {
    turnoverCents = ttlSet(`stage_turnover:${user.id}`,
      await userTurnoverCents(db, user.id), 60000);
  }
  return {
    authenticated: true,
    username: user.username,
    uid: user.uid || null,
    balanceCents: Number(user.balance_cents || 0),
    turnoverCents,
    requiredTurnoverCents: STAGE_POST_TURNOVER_CENTS,
    remainingTurnoverCents: Math.max(0, STAGE_POST_TURNOVER_CENTS - turnoverCents),
    canPost: !isBanned(user) && turnoverCents >= STAGE_POST_TURNOVER_CENTS,
    banned: isBanned(user),
  };
}

export async function bigWins(db, limit = 30) {
  const capped = Math.min(50, Math.max(1, Math.floor(Number(limit) || 30)));
  const cachedWins = ttlGet(`big_wins:${capped}`);
  if (cachedWins !== undefined) return cachedWins;
  const rows = await db
    .prepare(
      `SELECT r.game, r.bet_cents, r.win_cents, r.created_at, u.username, u.display_name
       FROM game_rounds r JOIN users u ON u.id = r.user_id
       WHERE r.applied = 1 AND r.win_cents >= ?
       ORDER BY r.created_at DESC LIMIT ?`,
    )
    .bind(BIG_WIN_MIN_CENTS, capped)
    .all();
  const wins = (rows?.results || []).map((row) => ({
    player: maskStageName(row.display_name || row.username), // 爆奖保持打码、不跳转主页
    game: row.game,
    gameName: STAGE_GAME_NAMES[row.game] || row.game,
    betCents: Number(row.bet_cents || 0),
    payoutCents: Number(row.win_cents || 0),
    createdAt: new Date(Number(row.created_at)).toISOString(),
  }));
  return wins.length ? ttlSet(`big_wins:${capped}`, wins, 30000) : wins;
}

function publicStagePost(row, userId, comments, recentTips) {
  const bot = isBotId(row.user_id) ? botById(row.user_id) : null;
  return {
    id: row.id,
    username: bot ? bot.name : (row.display_name || row.username),
    authorKey: bot ? bot.id : (row.uid || null),
    avatar: bot ? bot.avatar : (row.avatar_data || null),
    avatarColor: bot ? bot.color : null,
    vip: bot ? bot.vip : null,
    uidTail: row.uid ? String(row.uid).slice(-3) : null,
    mine: Boolean(userId) && row.user_id === userId,
    text: row.text || "",
    image: row.image_data || null,
    likeCount: Number(row.like_count || 0),
    liked: Boolean(Number(row.liked || 0)),
    commentCount: Number(row.comment_count || 0),
    tipTotalCents: Number(row.tip_total_cents || 0),
    tipCount: Number(row.tip_count || 0),
    comments: comments || [],
    recentTips: recentTips || [],
    tipRecords: recentTips || [], // 评论区置顶打赏榜（金额降序，主页打赏 post_id 为空不进帖子）
    pinned: Boolean(row.pinned_at),
    hot: Number(row.like_count || 0) + Number(row.comment_count || 0) * 3 >= 30,
    pinnedAt: row.pinned_at ? new Date(Number(row.pinned_at)).toISOString() : null,
    createdAt: new Date(Number(row.created_at)).toISOString(),
  };
}

export async function stageFeed(db, user, limit = 10, offset = 0) {
  const cappedLimit = Math.min(20, Math.max(1, Math.floor(Number(limit) || 10)));
  const cappedOffset = Math.min(100000, Math.max(0, Math.floor(Number(offset) || 0)));
  const userId = user?.id || "";
  const [rows, countRow] = await Promise.all([
    db
      .prepare(
        `SELECT p.id, p.user_id, p.text, p.image_data, p.created_at, p.pinned_at, u.username, u.display_name, u.avatar_data, u.uid,
           (SELECT COUNT(*) FROM stage_likes l WHERE l.post_id = p.id) AS like_count,
           (SELECT COUNT(*) FROM stage_likes l WHERE l.post_id = p.id AND l.user_id = ?) AS liked,
           (SELECT COUNT(*) FROM stage_comments c WHERE c.post_id = p.id AND c.status = 'active') AS comment_count,
           (SELECT COALESCE(SUM(amount_cents),0) FROM stage_tips t WHERE t.post_id = p.id)
             + (SELECT COALESCE(SUM(amount_cents),0) FROM gift_tips g WHERE g.post_id = p.id) AS tip_total_cents,
           (SELECT COUNT(*) FROM stage_tips t WHERE t.post_id = p.id)
             + (SELECT COUNT(*) FROM gift_tips g WHERE g.post_id = p.id) AS tip_count
         FROM stage_posts p LEFT JOIN users u ON u.id = p.user_id
         WHERE p.status = 'active'
         ORDER BY (p.pinned_at IS NOT NULL) DESC, p.pinned_at DESC,
           (p.is_bot = 0 AND p.created_at >= ?) DESC, p.created_at DESC, p.id DESC LIMIT ? OFFSET ?`,
      )
      .bind(userId, Date.now() - 24 * 3600000, cappedLimit, cappedOffset)
      .all(),
    db.prepare("SELECT COUNT(*) AS n FROM stage_posts WHERE status = 'active'").first(),
  ]);
  const posts = rows?.results || [];
  const commentsByPost = new Map();
  const tipsByPost = new Map();
  if (posts.length) {
    const ids = posts.map((p) => p.id);
    const marks = ids.map(() => "?").join(",");
    const [commentRows, tipRows] = await Promise.all([
      db
        .prepare(
          `SELECT c.id, c.post_id, c.user_id, c.text, c.created_at, u.username, u.display_name, u.avatar_data, u.uid
           FROM stage_comments c LEFT JOIN users u ON u.id = c.user_id
           WHERE c.status = 'active' AND c.post_id IN (${marks})
           ORDER BY c.created_at ASC, c.id ASC`,
        )
        .bind(...ids)
        .all(),
      db
        .prepare(
          `SELECT post_id, amount_cents, created_at, username, display_name, avatar_data, uid,
                  gift_id, gift_name, qty, from_user_id FROM (
             SELECT t.post_id, t.amount_cents, t.created_at, u.username, u.display_name,
                    u.avatar_data, u.uid, NULL AS gift_id, NULL AS gift_name, 1 AS qty, t.from_user_id
             FROM stage_tips t LEFT JOIN users u ON u.id = t.from_user_id
             WHERE t.post_id IN (${marks})
             UNION ALL
             SELECT g.post_id, g.amount_cents, g.created_at, u.username, u.display_name,
                    u.avatar_data, u.uid, g.gift_id, g.gift_name, g.qty, g.from_user_id
             FROM gift_tips g LEFT JOIN users u ON u.id = g.from_user_id
             WHERE g.post_id IN (${marks})
           ) ORDER BY amount_cents DESC, created_at DESC LIMIT 200`,
        )
        .bind(...ids, ...ids)
        .all(),
    ]);
    for (const c of commentRows?.results || []) {
      const list = commentsByPost.get(c.post_id) || [];
      const cBot = isBotId(c.user_id) ? botById(c.user_id) : null;
      list.push({
        id: c.id, username: cBot ? cBot.name : (c.display_name || c.username),
        authorKey: cBot ? cBot.id : (c.uid || null),
        avatar: cBot ? cBot.avatar : (c.avatar_data || null), vip: cBot ? cBot.vip : null,
        uidTail: c.uid ? String(c.uid).slice(-3) : null,
        mine: Boolean(userId) && c.user_id === userId,
        text: c.text, createdAt: new Date(Number(c.created_at)).toISOString(),
      });
      commentsByPost.set(c.post_id, list);
    }
    for (const t of tipRows?.results || []) {
      const list = tipsByPost.get(t.post_id) || [];
      if (list.length < 20) {
        const tBot = isBotId(t.from_user_id) ? botById(t.from_user_id) : null;
        list.push({
          username: tBot ? tBot.name : (t.display_name || t.username),
          avatar: tBot ? tBot.avatar : (t.avatar_data || null),
          avatarColor: tBot ? tBot.color : null,
          vip: tBot ? tBot.vip : null,
          authorKey: tBot ? tBot.id : (t.uid || null),
          giftId: t.gift_id || null,
          giftIcon: GIFTS.find((g) => g.id === t.gift_id)?.icon || "🧧",
          giftName: t.gift_name || null,
          qty: Number(t.qty || 1),
          amountCents: Number(t.amount_cents || 0),
          createdAt: new Date(Number(t.created_at)).toISOString(),
        });
      }
      tipsByPost.set(t.post_id, list);
    }
  }
  const total = Number(countRow?.n || 0);
  return {
    posts: posts.map((row) =>
      publicStagePost(row, userId, commentsByPost.get(row.id) || [], tipsByPost.get(row.id) || [])),
    total,
    hasMore: cappedOffset + posts.length < total,
    nextOffset: cappedOffset + posts.length,
  };
}

export async function createStagePost(db, user, text, image) {
  const turnoverCents = await userTurnoverCents(db, user.id);
  if (turnoverCents < STAGE_POST_TURNOVER_CENTS) {
    const remaining = STAGE_POST_TURNOVER_CENTS - turnoverCents;
    return {
      error: apiError(
        "STAGE_TURNOVER",
        `累计流水满 ¥3,000 才能在大舞台发布，你还差 ¥${(remaining / 100).toFixed(2)} 流水`,
        403,
      ),
      turnoverCents, remainingTurnoverCents: remaining,
    };
  }
  const cleanText = String(text || "").trim();
  if ([...cleanText].length > STAGE_TEXT_MAX) {
    return { error: apiError("TEXT_TOO_LONG", `文字最多 ${STAGE_TEXT_MAX} 字`, 400) };
  }
  const checked = validateStageImage(image);
  if (!checked.ok) return { error: apiError("BAD_IMAGE", checked.message, 400) };
  if (!cleanText && !checked.image) {
    return { error: apiError("EMPTY_POST", "写点文字或加一张截图再发布", 400) };
  }
  const now = Date.now();
  const day = shanghaiDateBounds(shanghaiDateKey(now));
  const recent = await db
    .prepare(
      `SELECT COUNT(*) AS n, MAX(created_at) AS last_at FROM stage_posts
       WHERE user_id = ? AND created_at >= ?`,
    )
    .bind(user.id, day.start)
    .first();
  if (Number(recent?.n || 0) >= 20) {
    return { error: apiError("RATE_LIMIT", "今天发布太多了，明天再晒吧（每天最多 20 帖）", 429) };
  }
  if (recent?.last_at && now - Number(recent.last_at) < 30000) {
    return { error: apiError("RATE_LIMIT", "发布太频繁，稍等半分钟再发", 429) };
  }
  const id = randomId("stage_");
  await db
    .prepare(
      "INSERT INTO stage_posts (id, user_id, text, image_data, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'active', ?, ?)",
    )
    .bind(id, user.id, cleanText, checked.image, now, now)
    .run();
  return { postId: id };
}

async function stagePostRow(db, postId) {
  return db.prepare("SELECT * FROM stage_posts WHERE id = ?").bind(String(postId || "")).first();
}

export async function deleteStagePost(db, user, postId) {
  const post = await stagePostRow(db, postId);
  if (!post || post.status !== "active") return { error: apiError("POST_NOT_FOUND", "帖子不存在或已删除", 404) };
  if (post.user_id !== user.id) return { error: apiError("FORBIDDEN", "只能删除自己的帖子", 403) };
  await db
    .prepare("UPDATE stage_posts SET status = 'deleted', deleted_by = ?, updated_at = ? WHERE id = ? AND status = 'active'")
    .bind(user.id, Date.now(), post.id)
    .run();
  return { ok: true };
}

export async function toggleStageLike(db, user, postId) {
  const post = await stagePostRow(db, postId);
  if (!post || post.status !== "active") return { error: apiError("POST_NOT_FOUND", "帖子不存在或已删除", 404) };
  const existing = await db
    .prepare("SELECT post_id FROM stage_likes WHERE post_id = ? AND user_id = ?")
    .bind(post.id, user.id)
    .first();
  if (existing) {
    await db.prepare("DELETE FROM stage_likes WHERE post_id = ? AND user_id = ?").bind(post.id, user.id).run();
  } else {
    await db
      .prepare("INSERT OR IGNORE INTO stage_likes (post_id, user_id, created_at) VALUES (?, ?, ?)")
      .bind(post.id, user.id, Date.now())
      .run();
  }
  const count = await db
    .prepare("SELECT COUNT(*) AS n FROM stage_likes WHERE post_id = ?")
    .bind(post.id)
    .first();
  return { liked: !existing, likeCount: Number(count?.n || 0) };
}

export async function addStageComment(db, user, postId, text) {
  const post = await stagePostRow(db, postId);
  if (!post || post.status !== "active") return { error: apiError("POST_NOT_FOUND", "帖子不存在或已删除", 404) };
  const cleanText = String(text || "").trim();
  if (!cleanText) return { error: apiError("EMPTY_COMMENT", "评论不能为空", 400) };
  if ([...cleanText].length > STAGE_COMMENT_MAX) {
    return { error: apiError("TEXT_TOO_LONG", `评论最多 ${STAGE_COMMENT_MAX} 字`, 400) };
  }
  const now = Date.now();
  const recent = await db
    .prepare("SELECT COUNT(*) AS n FROM stage_comments WHERE user_id = ? AND created_at >= ?")
    .bind(user.id, now - 60 * 1000)
    .first();
  if (Number(recent?.n || 0) >= 10) {
    return { error: apiError("RATE_LIMIT", "评论太频繁，稍后再试", 429) };
  }
  const id = randomId("stagec_");
  await db
    .prepare("INSERT INTO stage_comments (id, post_id, user_id, text, status, created_at) VALUES (?, ?, ?, ?, 'active', ?)")
    .bind(id, post.id, user.id, cleanText, now)
    .run();
  return { commentId: id };
}

export async function deleteStageComment(db, user, commentId) {
  const comment = await db
    .prepare("SELECT * FROM stage_comments WHERE id = ?")
    .bind(String(commentId || ""))
    .first();
  if (!comment || comment.status !== "active") {
    return { error: apiError("COMMENT_NOT_FOUND", "评论不存在或已删除", 404) };
  }
  const post = await stagePostRow(db, comment.post_id);
  if (comment.user_id !== user.id && post?.user_id !== user.id) {
    return { error: apiError("FORBIDDEN", "只能删除自己的评论，或自己帖子下的评论", 403) };
  }
  await db
    .prepare("UPDATE stage_comments SET status = 'deleted', deleted_by = ? WHERE id = ? AND status = 'active'")
    .bind(user.id, comment.id)
    .run();
  return { ok: true };
}

export async function tipStagePost(db, fromUser, postId, amountCents, requestId) {
  const amount = Number(amountCents);
  if (!Number.isInteger(amount) || amount < 100 || amount > STAGE_TIP_MAX_CENTS || amount % 100 !== 0) {
    return { error: apiError("BAD_AMOUNT", "打赏金额需为 ¥1~¥10,000 的整元", 400) };
  }
  const post = await stagePostRow(db, postId);
  if (!post || post.status !== "active") return { error: apiError("POST_NOT_FOUND", "帖子不存在或已删除", 404) };
  if (post.user_id === fromUser.id) return { error: apiError("SELF_TIP", "不能打赏自己的帖子", 400) };
  if (isBotId(post.user_id) || Number(post.is_bot || 0) === 1) {
    return { error: apiError("TIP_UNAVAILABLE", "该玩家暂未开通打赏", 400) };
  }
  const existing = await db.prepare("SELECT * FROM stage_tips WHERE id = ?").bind(requestId).first();
  if (existing) {
    if (
      existing.from_user_id !== fromUser.id ||
      existing.post_id !== post.id ||
      Number(existing.amount_cents) !== amount
    ) {
      return { error: apiError("REQUEST_CONFLICT", "请求编号冲突，请刷新后重试", 409) };
    }
    return { duplicate: true, amountCents: amount };
  }
  const author = await getUserById(db, post.user_id);
  if (!author) return { error: apiError("POST_NOT_FOUND", "帖子作者不存在", 404) };
  if (isBanned(author)) return { error: apiError("BANNED", "帖子作者账号已被封禁，不能打赏", 403) };
  const claimId = randomId("stagetip_");
  const marker = `stage-tip:${requestId}`;
  const now = Date.now();
  await db.batch([
    // 条件扣款：余额足且该 requestId 未处理才扣，防负余额与重复扣款。
    db
      .prepare(
        `UPDATE users SET balance_cents = balance_cents - ?, last_round_id = ?, updated_at = ?
         WHERE id = ? AND balance_cents >= ?
           AND NOT EXISTS (SELECT 1 FROM stage_tips WHERE id = ?)`,
      )
      .bind(amount, marker, now, fromUser.id, amount, requestId),
    db
      .prepare(
        `INSERT INTO stage_tips (id, post_id, from_user_id, to_user_id, amount_cents, claim_id, created_at)
         SELECT ?, ?, ?, ?, ?, ?, ? FROM users
         WHERE id = ? AND last_round_id = ?
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(requestId, post.id, fromUser.id, author.id, amount, claimId, now, fromUser.id, marker),
    // 全额进作者余额（不抽成），凭 claim 标记只入一次。
    db
      .prepare(
        `UPDATE users SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE id = ? AND EXISTS (SELECT 1 FROM stage_tips WHERE id = ? AND claim_id = ?)
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(amount, now, author.id, requestId, claimId, `stage-tip-in:${requestId}`),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'stage_tip', ?, balance_cents, ?, ?, ? FROM users
         WHERE id = ? AND EXISTS (SELECT 1 FROM stage_tips WHERE id = ? AND claim_id = ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        `stage-tip-out:${requestId}`, fromUser.id, -amount, post.id,
        JSON.stringify({ note: "大舞台打赏", toUsername: author.username, postId: post.id }),
        now, fromUser.id, requestId, claimId,
      ),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'stage_tip_received', ?, balance_cents, ?, ?, ? FROM users
         WHERE id = ? AND EXISTS (SELECT 1 FROM stage_tips WHERE id = ? AND claim_id = ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        `stage-tip-in:${requestId}`, author.id, amount, post.id,
        JSON.stringify({ note: "大舞台收到打赏", fromUsername: fromUser.username, postId: post.id }),
        now, author.id, requestId, claimId,
      ),
  ]);
  const tip = await db.prepare("SELECT claim_id FROM stage_tips WHERE id = ?").bind(requestId).first();
  if (!tip) return { error: apiError("INSUFFICIENT_BALANCE", "余额不足，打赏失败", 402) };
  return { duplicate: tip.claim_id !== claimId, amountCents: amount, authorUsername: author.username };
}

export function normalizeStageAdminFilter(input = {}) {
  const o = (input && typeof input === "object") ? input : { limit: input };
  const authorType = ["real", "bot"].includes(o.authorType) ? o.authorType : "all";
  const commentType = ["real", "bot"].includes(o.commentType) ? o.commentType : "all";
  return {
    limit: Math.min(50, Math.max(1, Math.floor(Number(o.limit) || 30))),
    offset: Math.min(10000, Math.max(0, Math.floor(Number(o.offset) || 0))),
    authorType, commentType,
    q: String(o.q || "").trim().slice(0, 60),
    pinnedOnly: o.pinnedOnly === true || o.pinnedOnly === 1 || o.pinnedOnly === "1",
    hasImageOnly: o.hasImageOnly === true || o.hasImageOnly === 1 || o.hasImageOnly === "1",
  };
}
function likePattern(q) {
  return "%" + q.replace(/[\\%_]/g, (c) => "\\" + c) + "%";
}
export async function stageAdminList(db, input = 30) {
  const f = normalizeStageAdminFilter(input);
  // 搜索条件（不含 authorType，用于分类计数）；全部参数绑定 + LIKE 转义防注入/通配
  const conds = [], binds = [];
  if (f.pinnedOnly) conds.push("p.pinned_at IS NOT NULL");
  if (f.hasImageOnly) conds.push("p.image_data IS NOT NULL");
  if (f.q) {
    const like = likePattern(f.q);
    const parts = [
      "p.text LIKE ? ESCAPE '\\'", "p.user_id LIKE ? ESCAPE '\\'", "p.id LIKE ? ESCAPE '\\'",
      "u.username LIKE ? ESCAPE '\\'", "u.display_name LIKE ? ESCAPE '\\'",
      "CAST(u.uid AS TEXT) LIKE ? ESCAPE '\\'",
    ];
    binds.push(like, like, like, like, like, like);
    // 人机昵称不在 DB：固定档案按名匹配后以 user_id 精确加入（虚拟人机可搜 bot:v 形式 ID）
    const ql = f.q.toLowerCase();
    const botIds = BOT_PROFILES.filter((b) => String(b.name || "").toLowerCase().includes(ql)).map((b) => b.id);
    if (botIds.length) {
      parts.push(`p.user_id IN (${botIds.map(() => "?").join(",")})`);
      binds.push(...botIds);
    }
    conds.push("(" + parts.join(" OR ") + ")");
  }
  const whereBase = conds.length ? " WHERE " + conds.join(" AND ") : "";
  const isBotExpr = "(p.is_bot = 1 OR p.user_id LIKE 'bot:%')";
  const countRow = await db.prepare(
    `SELECT COUNT(*) AS total,
       SUM(CASE WHEN ${isBotExpr} THEN 1 ELSE 0 END) AS bot_total,
       SUM(CASE WHEN ${isBotExpr} THEN 0 ELSE 1 END) AS real_total
     FROM stage_posts p LEFT JOIN users u ON u.id = p.user_id${whereBase}`,
  ).bind(...binds).first();
  const counts = {
    total: Number(countRow?.total || 0),
    real: Number(countRow?.real_total || 0),
    bot: Number(countRow?.bot_total || 0),
  };
  const typeCond = f.authorType === "bot" ? ` AND ${isBotExpr}`
    : f.authorType === "real" ? ` AND NOT ${isBotExpr}` : "";
  const filteredTotal = f.authorType === "bot" ? counts.bot
    : f.authorType === "real" ? counts.real : counts.total;
  const rows = await db
    .prepare(
      `SELECT p.id, p.text, p.status, p.created_at, p.pinned_at, p.user_id, p.is_bot, (p.image_data IS NOT NULL) AS has_image,
         u.username, u.display_name, u.uid,
         (SELECT COUNT(*) FROM stage_likes l WHERE l.post_id = p.id) AS like_count,
         (SELECT COUNT(*) FROM stage_likes l WHERE l.post_id = p.id AND l.is_boost = 1) AS boost_like_count,
         (SELECT COUNT(*) FROM stage_comments c WHERE c.post_id = p.id AND c.status = 'active') AS comment_count,
         (SELECT COUNT(*) FROM stage_comments c WHERE c.post_id = p.id AND c.status = 'active'
            AND (c.is_bot = 1 OR c.user_id LIKE 'bot:%')) AS bot_comment_count,
         (SELECT COALESCE(SUM(amount_cents),0) FROM stage_tips t WHERE t.post_id = p.id)
           + (SELECT COALESCE(SUM(amount_cents),0) FROM gift_tips g WHERE g.post_id = p.id) AS tip_total_cents
       FROM stage_posts p LEFT JOIN users u ON u.id = p.user_id${whereBase}${whereBase ? typeCond : (typeCond ? " WHERE" + typeCond.slice(4) : "")}
       ORDER BY (p.pinned_at IS NOT NULL) DESC, p.pinned_at DESC, p.created_at DESC LIMIT ? OFFSET ?`,
    )
    .bind(...binds, f.limit, f.offset)
    .all();
  const commentTypeCond = f.commentType === "bot"
    ? " AND (c.is_bot = 1 OR c.user_id LIKE 'bot:%')"
    : f.commentType === "real" ? " AND NOT (c.is_bot = 1 OR c.user_id LIKE 'bot:%')" : "";
  const posts = [];
  for (const row of rows?.results || []) {
    const comments = await db
      .prepare(
        `SELECT c.id, c.text, c.created_at, c.user_id, c.is_bot, c.is_boost, u.username, u.display_name, u.uid
         FROM stage_comments c LEFT JOIN users u ON u.id = c.user_id
         WHERE c.post_id = ? AND c.status = 'active'${commentTypeCond}
         ORDER BY c.created_at DESC LIMIT 20`,
      )
      .bind(row.id)
      .all();
    const rowBot = isBotId(row.user_id) ? botById(row.user_id) : null;
    const planRows = await db.prepare(
      "SELECT id FROM bot_boost_plans WHERE post_id = ? ORDER BY created_at DESC LIMIT 5",
    ).bind(row.id).all();
    const boostPlans = [];
    for (const pr of planRows?.results || []) boostPlans.push(await botBoostPlanSummary(db, pr.id));
    const isBot = Boolean(rowBot) || Number(row.is_bot || 0) === 1 || isBotId(row.user_id);
    posts.push({
      id: row.id, username: rowBot ? rowBot.name : (row.display_name || row.username),
      account: rowBot ? row.user_id : row.username,
      authorId: row.user_id, uid: row.uid || null,
      isBot, authorType: isBot ? "bot" : "real",
      pinned: Boolean(row.pinned_at),
      hot: Number(row.like_count || 0) + Number(row.comment_count || 0) * 3 >= 30,
      pinnedAt: row.pinned_at ? new Date(Number(row.pinned_at)).toISOString() : null,
      boostLikeCount: Number(row.boost_like_count || 0),
      boostPlans,
      text: String(row.text || "").slice(0, 200), hasImage: Boolean(Number(row.has_image || 0)),
      status: row.status, likeCount: Number(row.like_count || 0),
      commentCount: Number(row.comment_count || 0),
      botCommentCount: Number(row.bot_comment_count || 0),
      realCommentCount: Math.max(0, Number(row.comment_count || 0) - Number(row.bot_comment_count || 0)),
      tipTotalCents: Number(row.tip_total_cents || 0),
      createdAt: new Date(Number(row.created_at)).toISOString(),
      comments: (comments?.results || []).map((c) => {
        const cBot = isBotId(c.user_id) || Number(c.is_bot || 0) === 1;
        return {
          id: c.id,
          username: isBotId(c.user_id) ? (botById(c.user_id)?.name || c.user_id) : (c.display_name || c.username),
          account: isBotId(c.user_id) ? c.user_id : c.username,
          authorId: c.user_id, uid: c.uid || null,
          isBot: cBot, authorType: cBot ? "bot" : "real",
          isBoost: Number(c.is_boost || 0) === 1,
          text: String(c.text || "").slice(0, 200),
          createdAt: new Date(Number(c.created_at)).toISOString(),
        };
      }),
    });
  }
  return {
    posts, counts, filteredTotal,
    filter: { authorType: f.authorType, commentType: f.commentType, q: f.q,
      pinnedOnly: f.pinnedOnly, hasImageOnly: f.hasImageOnly },
    limit: f.limit, offset: f.offset,
    hasMore: f.offset + posts.length < filteredTotal,
  };
}

export async function stageAdminDelete(db, kind, targetId, requestId) {
  const now = Date.now();
  const auditId = `stage-admin:${requestId}`;
  if (kind === "post") {
    const post = await stagePostRow(db, targetId);
    if (!post) return { error: apiError("POST_NOT_FOUND", "帖子不存在", 404) };
    await db.batch([
      db.prepare("UPDATE stage_posts SET status = 'deleted', deleted_by = 'admin', updated_at = ? WHERE id = ?")
        .bind(now, post.id),
      db.prepare("INSERT OR IGNORE INTO stage_admin_audit (id, action, target_id, detail, created_at) VALUES (?, 'delete_post', ?, ?, ?)")
        .bind(auditId, post.id, JSON.stringify({ authorId: post.user_id }), now),
    ]);
    return { ok: true };
  }
  if (kind === "comment") {
    const comment = await db.prepare("SELECT * FROM stage_comments WHERE id = ?").bind(String(targetId || "")).first();
    if (!comment) return { error: apiError("COMMENT_NOT_FOUND", "评论不存在", 404) };
    await db.batch([
      db.prepare("UPDATE stage_comments SET status = 'deleted', deleted_by = 'admin' WHERE id = ?").bind(comment.id),
      db.prepare("INSERT OR IGNORE INTO stage_admin_audit (id, action, target_id, detail, created_at) VALUES (?, 'delete_comment', ?, ?, ?)")
        .bind(auditId, comment.id, JSON.stringify({ authorId: comment.user_id, postId: comment.post_id }), now),
    ]);
    return { ok: true };
  }
  return { error: apiError("BAD_ACTION", "请求类型不正确", 400) };
}


// ================= 自有卡密（替代 T3） =================
// 卡号 SSS-面额-XXXX-XXXX-XXXX-XXXX，随机段 16 位高熵（去易混字符），
// 服务器只存 SHA256(规范化卡号)；充值 ledger type='redeem'，与原充值同口径
// （进合营存款/累计充值/自动奖励统计）。手动上分同样记 redeem（见 admin.js）。
const OWN_CARD_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export function normalizeOwnCardCode(code) {
  return String(code || "").toUpperCase().replace(/[\s-]/g, "");
}
function ownCardRandomSegment() {
  const bytes = randomBytes(16);
  let out = "";
  for (let i = 0; i < 16; i++) out += OWN_CARD_ALPHABET[bytes[i] % OWN_CARD_ALPHABET.length];
  return out;
}
export async function generateOwnCards(db, { amountYuan, uses, count, note, requestId }) {
  const amount = Number(amountYuan);
  const useCount = Number(uses);
  const n = Number(count);
  if (!Number.isInteger(amount) || amount < 1 || amount > 100000) {
    return { error: apiError("BAD_AMOUNT", "面额需为 1~100000 的整数元", 400) };
  }
  if (!Number.isInteger(useCount) || useCount < 1 || useCount > 100) {
    return { error: apiError("BAD_USES", "每卡次数需为 1~100 的整数", 400) };
  }
  if (!Number.isInteger(n) || n < 1 || n > 1000) {
    return { error: apiError("BAD_COUNT", "生成数量需为 1~1000 的整数", 400) };
  }
  if (!validRequestId(requestId)) {
    return { error: apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400) };
  }
  const cleanNote = String(note || "").trim().slice(0, 80);
  const now = Date.now();
  const batchId = "B" + new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10).replace(/-/g, "")
    + "-" + Array.from(randomBytes(3), (b) => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  const auditId = `own-card-gen:${requestId}`;
  const existing = await db.prepare("SELECT id FROM own_card_audit WHERE id = ?").bind(auditId).first();
  if (existing) {
    return { error: apiError("DUPLICATE_GENERATE", "这批卡已生成过，卡密明文只显示一次、无法找回；如未保存请作废该批后重新生成", 409) };
  }
  const cards = [];
  const seen = new Set();
  while (cards.length < n) {
    const seg = ownCardRandomSegment();
    const code = `SSS-${amount}-${seg.slice(0, 4)}-${seg.slice(4, 8)}-${seg.slice(8, 12)}-${seg.slice(12, 16)}`;
    const hash = await sha256Hex(normalizeOwnCardCode(code));
    if (seen.has(hash)) continue;
    seen.add(hash);
    cards.push({ code, hash, tail: seg.slice(12, 16) });
  }
  const statements = [
    db.prepare("INSERT INTO own_card_audit (id, action, batch_id, detail_json, created_at) VALUES (?, 'generate', ?, ?, ?)")
      .bind(auditId, batchId, JSON.stringify({ amountYuan: amount, uses: useCount, count: n, note: cleanNote }), now),
  ];
  for (const c of cards) {
    statements.push(
      db.prepare(`INSERT INTO own_cards
        (id, code_hash, tail, amount_cents, total_uses, remaining_uses, status, batch_id, note, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`)
        .bind(`card:${c.hash.slice(0, 24)}`, c.hash, c.tail, amount * 100, useCount, useCount, batchId, cleanNote, now),
    );
  }
  await db.batch(statements);
  return {
    ok: true, batchId, amountYuan: amount, uses: useCount, count: n, note: cleanNote,
    codes: cards.map((c) => c.code),
  };
}

export async function ownCardsAdminData(db, opts = {}) {
  const page = Math.max(1, Math.min(10000, Math.floor(Number(opts.page) || 1)));
  const pageSize = 50;
  const status = ["active", "used", "void"].includes(opts.status) ? opts.status : "";
  const batchId = String(opts.batchId || "").trim().slice(0, 40);
  const amountYuan = Number(opts.amountYuan);
  const where = [];
  const binds = [];
  if (status === "active") where.push("status = 'active' AND remaining_uses > 0");
  if (status === "used") where.push("status = 'active' AND remaining_uses = 0");
  if (status === "void") where.push("status = 'void'");
  if (batchId) { where.push("batch_id = ?"); binds.push(batchId); }
  if (Number.isInteger(amountYuan) && amountYuan > 0) { where.push("amount_cents = ?"); binds.push(amountYuan * 100); }
  const whereSql = where.length ? "WHERE " + where.join(" AND ") : "";
  const [stats, totalRow, list, batches, records] = await db.batch([
    db.prepare(`SELECT
      SUM(CASE WHEN status='active' AND remaining_uses>0 THEN 1 ELSE 0 END) AS unused_count,
      SUM(CASE WHEN status='active' AND remaining_uses=0 THEN 1 ELSE 0 END) AS used_count,
      SUM(CASE WHEN status='void' THEN 1 ELSE 0 END) AS void_count,
      COALESCE(SUM(CASE WHEN status='active' THEN remaining_uses*amount_cents ELSE 0 END),0) AS remaining_value_cents,
      COUNT(*) AS total_count
      FROM own_cards`),
    db.prepare(`SELECT COUNT(*) AS n FROM own_cards ${whereSql}`).bind(...binds),
    db.prepare(`SELECT id, tail, amount_cents, total_uses, remaining_uses, status, batch_id, note, created_at, voided_at
      FROM own_cards ${whereSql} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
      .bind(...binds, pageSize, (page - 1) * pageSize),
    db.prepare(`SELECT batch_id, note, amount_cents, total_uses, COUNT(*) AS count,
      SUM(CASE WHEN status='active' THEN remaining_uses ELSE 0 END) AS remaining_uses,
      SUM(CASE WHEN status='void' THEN 1 ELSE 0 END) AS void_count, MAX(created_at) AS created_at
      FROM own_cards GROUP BY batch_id, note, amount_cents, total_uses
      ORDER BY created_at DESC LIMIT 50`),
    db.prepare(`SELECT r.amount_cents, r.remaining_after, r.created_at,
      u.username, u.uid, c.tail, c.batch_id
      FROM own_card_redemptions r
      JOIN users u ON u.id = r.user_id
      JOIN own_cards c ON c.id = r.card_id
      ORDER BY r.created_at DESC LIMIT 50`),
  ]);
  const st = stats?.results?.[0] || {};
  const total = Number(totalRow?.results?.[0]?.n || 0);
  return {
    stats: {
      unusedCount: Number(st.unused_count || 0),
      usedCount: Number(st.used_count || 0),
      voidCount: Number(st.void_count || 0),
      totalCount: Number(st.total_count || 0),
      remainingValueCents: Number(st.remaining_value_cents || 0),
    },
    page, pageSize, total, pages: Math.max(1, Math.ceil(total / pageSize)),
    cards: (list?.results || []).map((r) => ({
      id: r.id, tail: r.tail, amountCents: Number(r.amount_cents),
      totalUses: Number(r.total_uses), remainingUses: Number(r.remaining_uses),
      status: r.status === "void" ? "void" : Number(r.remaining_uses) > 0 ? "active" : "used",
      batchId: r.batch_id, note: r.note || "", createdAt: Number(r.created_at),
      voidedAt: r.voided_at ? Number(r.voided_at) : null,
    })),
    batches: (batches?.results || []).map((r) => ({
      batchId: r.batch_id, note: r.note || "", amountCents: Number(r.amount_cents),
      totalUses: Number(r.total_uses), count: Number(r.count),
      remainingUses: Number(r.remaining_uses || 0), voidCount: Number(r.void_count || 0),
      createdAt: Number(r.created_at),
    })),
    records: (records?.results || []).map((r) => ({
      username: r.username, uid: r.uid, tail: r.tail, batchId: r.batch_id,
      amountCents: Number(r.amount_cents), remainingAfter: Number(r.remaining_after),
      createdAt: Number(r.created_at),
    })),
  };
}

export async function voidOwnCards(db, { cardId, batchId, requestId }) {
  if (!validRequestId(requestId)) {
    return { error: apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400) };
  }
  const now = Date.now();
  const auditId = `own-card-void:${requestId}`;
  let update;
  if (cardId) {
    update = db.prepare("UPDATE own_cards SET status='void', voided_at=? WHERE id=? AND status='active'")
      .bind(now, String(cardId).slice(0, 80));
  } else if (batchId) {
    update = db.prepare("UPDATE own_cards SET status='void', voided_at=? WHERE batch_id=? AND status='active'")
      .bind(now, String(batchId).slice(0, 40));
  } else {
    return { error: apiError("BAD_TARGET", "请选择要作废的卡或批次", 400) };
  }
  const results = await db.batch([
    update,
    db.prepare("INSERT OR IGNORE INTO own_card_audit (id, action, batch_id, detail_json, created_at) VALUES (?, 'void', ?, ?, ?)")
      .bind(auditId, batchId ? String(batchId).slice(0, 40) : null,
        JSON.stringify({ cardId: cardId || null, batchId: batchId || null }), now),
  ]);
  const changed = Number(results?.[0]?.meta?.changes || 0);
  if (!changed) return { error: apiError("NOT_FOUND", "没有可作废的卡（可能已作废或不存在）", 404) };
  return { ok: true, voided: changed };
}

// 原子扣次+到账：整批 batch 为一个事务；并发同卡靠 remaining_uses>0 守卫不超扣，
// requestId 幂等靠 own_card_redemptions 主键 + ledger 唯一 id。
export async function redeemOwnCard(db, user, code, requestId) {
  const normalized = normalizeOwnCardCode(code);
  const hash = await sha256Hex(normalized);
  const now = Date.now();
  const prior = await db.prepare("SELECT * FROM own_card_redemptions WHERE id = ?").bind(requestId).first();
  if (prior) {
    if (prior.user_id !== user.id) {
      return { error: apiError("REQUEST_CONFLICT", "请求编号冲突，请刷新后重试", 409) };
    }
    const fresh = await getUserById(db, user.id);
    return {
      ok: true, duplicate: true, amountCents: Number(prior.amount_cents),
      remainingUses: Number(prior.remaining_after), user: fresh,
    };
  }
  const metadata = JSON.stringify({ source: "own_card", cardMask: "****" + normalized.slice(-4) });
  await db.batch([
    db.prepare(`UPDATE own_cards
      SET remaining_uses = remaining_uses - 1, last_request_id = ?
      WHERE code_hash = ? AND status = 'active' AND remaining_uses > 0
        AND NOT EXISTS (SELECT 1 FROM own_card_redemptions WHERE id = ?)`)
      .bind(requestId, hash, requestId),
    db.prepare(`INSERT INTO own_card_redemptions (id, card_id, user_id, amount_cents, remaining_after, created_at)
      SELECT ?, id, ?, amount_cents, remaining_uses, ? FROM own_cards
      WHERE code_hash = ? AND last_request_id = ?
      ON CONFLICT(id) DO NOTHING`)
      .bind(requestId, user.id, now, hash, requestId),
    db.prepare(`UPDATE users
      SET balance_cents = balance_cents + (SELECT amount_cents FROM own_card_redemptions WHERE id = ?),
          last_round_id = ?, updated_at = ?
      WHERE id = ?
        AND EXISTS (SELECT 1 FROM own_card_redemptions WHERE id = ? AND user_id = ?)
        AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`)
      .bind(requestId, requestId, now, user.id, requestId, user.id, `owncard:${requestId}`),
    db.prepare(`INSERT INTO ledger
        (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
      SELECT ?, ?, 'redeem', r.amount_cents, u.balance_cents, ?, ?, ?
      FROM own_card_redemptions r JOIN users u ON u.id = r.user_id
      WHERE r.id = ? AND u.last_round_id = ?
      ON CONFLICT(id) DO NOTHING`)
      .bind(`owncard:${requestId}`, user.id, requestId, metadata, now, requestId, requestId),
  ]);
  const redemption = await db.prepare("SELECT * FROM own_card_redemptions WHERE id = ?").bind(requestId).first();
  if (!redemption) {
    const card = await db.prepare("SELECT status, remaining_uses FROM own_cards WHERE code_hash = ?").bind(hash).first();
    if (card && card.status === "void") return { error: apiError("CARD_VOID", "这张卡密已作废，请联系发卡方", 400) };
    if (card && Number(card.remaining_uses) <= 0) return { error: apiError("CARD_USED", "这张卡密次数已用完", 400) };
    return { error: apiError("INVALID_CARD", "卡密无效，请检查后重试", 400) };
  }
  const fresh = await getUserById(db, user.id);
  return {
    ok: true, duplicate: false, amountCents: Number(redemption.amount_cents),
    remainingUses: Number(redemption.remaining_after), user: fresh,
  };
}

/* ================= 客服系统（2027-01-01） =================
   玩家端聊天 + Xin 专用客服站 support-admin.html 共用 /api/support。
   每玩家一条会话；封禁账号也可联系客服申诉（requireNotBanned 的例外，
   本模块不做封禁拦截）。消息 id = requestId 幂等；图片同大舞台限长校验；
   文本原样存储、前端 esc() 转义渲染防 XSS。 */
export const SUPPORT_TEXT_MAX = 1000;
export const SUPPORT_DEFAULT_CONFIG = {
  online: true,
  welcome: "您好，这里是 SSS娱乐客服 👋 请描述您的问题（充值/兑换/账号/游戏），也可以发截图，我们会尽快回复。客服在线时间：每天 10:00–24:00，离线留言也会在上线后第一时间处理。",
  quickReplies: [
    "您好，已收到您的问题，正在为您核查，请稍等。",
    "请提供您的账号用户名和 UID，我帮您查一下记录。",
    "已处理完成，请刷新游戏查看余额，如还有问题随时联系我们。",
    "兑换申请已收到，发放后状态会更新，请留意兑换记录。",
    "卡密充值请确认卡密完整无误，每次充值消耗 1 次、到账卡面额。",
  ],
};

export async function getSupportConfig(db) {
  const cached = ttlGet("support_config");
  if (cached !== undefined) return cached;
  await ensureSchema(db);
  const row = await db.prepare("SELECT value FROM app_settings WHERE key = 'support_config_v1'").first();
  if (!row?.value) return ttlSet("support_config",
    { ...SUPPORT_DEFAULT_CONFIG, quickReplies: [...SUPPORT_DEFAULT_CONFIG.quickReplies] }, 30000);
  try {
    const parsed = JSON.parse(row.value);
    return ttlSet("support_config", {
      online: parsed.online !== false,
      welcome: String(parsed.welcome || SUPPORT_DEFAULT_CONFIG.welcome).slice(0, 1000),
      quickReplies: Array.isArray(parsed.quickReplies)
        ? parsed.quickReplies.map((s) => String(s).slice(0, 500)).filter(Boolean).slice(0, 20)
        : [...SUPPORT_DEFAULT_CONFIG.quickReplies],
    }, 30000);
  } catch {
    return ttlSet("support_config",
      { ...SUPPORT_DEFAULT_CONFIG, quickReplies: [...SUPPORT_DEFAULT_CONFIG.quickReplies] }, 30000);
  }
}

export async function setSupportConfig(db, patch) {
  await ensureSchema(db);
  const current = await getSupportConfig(db);
  const next = {
    online: patch?.online === undefined ? current.online : Boolean(patch.online),
    welcome: patch?.welcome === undefined ? current.welcome : String(patch.welcome || "").trim().slice(0, 1000),
    quickReplies: patch?.quickReplies === undefined
      ? current.quickReplies
      : (Array.isArray(patch.quickReplies)
        ? patch.quickReplies.map((s) => String(s).trim().slice(0, 500)).filter(Boolean).slice(0, 20)
        : current.quickReplies),
  };
  if (!next.welcome) return { error: apiError("BAD_WELCOME", "欢迎语不能为空", 400) };
  await db.prepare(
    "INSERT INTO app_settings (key, value) VALUES ('support_config_v1', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).bind(JSON.stringify(next)).run();
  ttlSet("support_config", next, 30000);
  return { config: next };
}

function publicSupportMessage(row) {
  return {
    id: row.id,
    sender: row.sender,
    text: row.text || "",
    image: row.image_data || null,
    createdAt: new Date(Number(row.created_at)).toISOString(),
  };
}

async function supportThreadForUser(db, user, create = true) {
  await ensureSchema(db);
  let thread = await db.prepare("SELECT * FROM support_threads WHERE user_id = ?").bind(user.id).first();
  if (thread || !create) return thread || null;
  const now = Date.now();
  const config = await getSupportConfig(db);
  const threadId = `support:${user.id}`;
  await db.batch([
    db.prepare(
      `INSERT INTO support_threads (id, user_id, status, user_unread, admin_unread, last_sender, last_message_at, created_at, updated_at)
       VALUES (?, ?, 'open', 0, 0, 'system', ?, ?, ?) ON CONFLICT(user_id) DO NOTHING`,
    ).bind(threadId, user.id, now, now, now),
    db.prepare(
      `INSERT INTO support_messages (id, thread_id, sender, text, image_data, created_at)
       SELECT ?, id, 'system', ?, NULL, ? FROM support_threads WHERE user_id = ?
       ON CONFLICT(id) DO NOTHING`,
    ).bind(`support-welcome:${user.id}`, config.welcome, now, user.id),
  ]);
  thread = await db.prepare("SELECT * FROM support_threads WHERE user_id = ?").bind(user.id).first();
  return thread;
}

export async function supportUnreadForUser(db, userId) {
  if (!userId) return 0;
  await ensureSchema(db);
  const row = await db.prepare("SELECT user_unread FROM support_threads WHERE user_id = ?").bind(userId).first();
  return Number(row?.user_unread || 0);
}

export async function supportAdminUnread(db) {
  await ensureSchema(db);
  const row = await db.prepare(
    "SELECT COALESCE(SUM(admin_unread),0) AS total, SUM(CASE WHEN admin_unread > 0 THEN 1 ELSE 0 END) AS threads FROM support_threads",
  ).first();
  return { unread: Number(row?.total || 0), unreadThreads: Number(row?.threads || 0) };
}

/** 玩家打开客服：返回配置+会话+最近100条，并把客服消息标已读。
 *  sinceMs>0 时只返回该时刻之后的新消息（轮询增量，省读行）。 */
export async function supportPlayerState(db, user, sinceMs = 0) {
  const config = await getSupportConfig(db);
  const thread = await supportThreadForUser(db, user, true);
  const rows = sinceMs > 0
    ? await db.prepare(
        "SELECT * FROM support_messages WHERE thread_id = ? AND created_at > ? ORDER BY created_at ASC, id ASC LIMIT 100",
      ).bind(thread.id, sinceMs).all()
    : await db.prepare(
        "SELECT * FROM support_messages WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT 100",
      ).bind(thread.id).all();
  const messages = (sinceMs > 0 ? (rows?.results || []) : (rows?.results || []).reverse())
    .map(publicSupportMessage);
  if (Number(thread.user_unread || 0) > 0) {
    await db.prepare("UPDATE support_threads SET user_unread = 0, updated_at = ? WHERE id = ?")
      .bind(Date.now(), thread.id).run();
  }
  return {
    online: config.online,
    welcome: config.welcome,
    status: thread.status,
    unread: 0,
    incremental: sinceMs > 0,
    messages,
  };
}

function validateSupportPayload(text, image) {
  const cleanText = String(text || "").trim();
  if (cleanText.length > SUPPORT_TEXT_MAX) {
    return { error: apiError("TEXT_TOO_LONG", `消息最多 ${SUPPORT_TEXT_MAX} 字`, 400) };
  }
  const checked = validateStageImage(image);
  if (!checked.ok) return { error: apiError("BAD_IMAGE", checked.message, 400) };
  if (!cleanText && !checked.image) {
    return { error: apiError("EMPTY_MESSAGE", "请输入消息或选择一张截图", 400) };
  }
  return { text: cleanText, image: checked.image };
}

/** 玩家发消息（封禁可申诉，不查封禁/CG）。requestId 幂等；已解决会话自动重开。 */
export async function sendSupportMessage(db, user, payload) {
  const requestId = String(payload?.requestId || "").trim();
  if (!validRequestId(requestId)) return { error: apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400) };
  const checked = validateSupportPayload(payload?.text, payload?.image);
  if (checked.error) return checked;
  const thread = await supportThreadForUser(db, user, true);
  const existing = await db.prepare("SELECT * FROM support_messages WHERE id = ?").bind(requestId).first();
  if (existing) {
    if (existing.thread_id !== thread.id || existing.sender !== "user") {
      return { error: apiError("REQUEST_CONFLICT", "请求编号冲突，请重试", 409) };
    }
    return { duplicate: true, message: publicSupportMessage(existing), status: thread.status };
  }
  const now = Date.now();
  const inserted = await db.prepare(
    "INSERT INTO support_messages (id, thread_id, sender, text, image_data, created_at) VALUES (?, ?, 'user', ?, ?, ?) ON CONFLICT(id) DO NOTHING",
  ).bind(requestId, thread.id, checked.text, checked.image, now).run();
  if (Number(inserted?.meta?.changes || 0) > 0) {
    await db.prepare(
      `UPDATE support_threads SET status = 'open', resolved_at = NULL,
         admin_unread = admin_unread + 1, last_sender = 'user',
         last_message_at = ?, updated_at = ? WHERE id = ?`,
    ).bind(now, now, thread.id).run();
  }
  const row = await db.prepare("SELECT * FROM support_messages WHERE id = ?").bind(requestId).first();
  return { duplicate: Number(inserted?.meta?.changes || 0) === 0, message: publicSupportMessage(row), status: "open" };
}

/** 客服站会话列表：未读优先、其次最后消息时间；可搜用户名/UID、按状态筛选。 */
export async function supportAdminList(db, opts = {}) {
  await ensureSchema(db);
  const query = String(opts.query || "").trim().slice(0, 64);
  const status = ["open", "resolved"].includes(opts.status) ? opts.status : "";
  const like = `%${query.replace(/[%_\\]/g, "\\$&")}%`;
  const rows = await db.prepare(
    `SELECT t.*, u.username, u.uid, u.balance_cents, u.banned_at,
       (SELECT text FROM support_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_text,
       (SELECT image_data IS NOT NULL FROM support_messages m WHERE m.thread_id = t.id ORDER BY m.created_at DESC, m.id DESC LIMIT 1) AS last_has_image
     FROM support_threads t JOIN users u ON u.id = t.user_id
     WHERE (? = '' OR t.status = ?)
       AND (? = '' OR u.username LIKE ? ESCAPE '\\' OR u.uid LIKE ? ESCAPE '\\')
     ORDER BY (t.admin_unread > 0) DESC, t.last_message_at DESC
     LIMIT 100`,
  ).bind(status, status, query, like, like).all();
  const threads = (rows?.results || []).map((row) => ({
    threadId: row.id,
    username: row.username,
    uid: row.uid || null,
    balanceCents: Number(row.balance_cents || 0),
    banned: Boolean(row.banned_at),
    status: row.status,
    adminUnread: Number(row.admin_unread || 0),
    lastSender: row.last_sender || null,
    lastText: String(row.last_text || "").slice(0, 120),
    lastHasImage: Boolean(row.last_has_image),
    lastMessageAt: new Date(Number(row.last_message_at)).toISOString(),
    createdAt: new Date(Number(row.created_at)).toISOString(),
  }));
  const totals = await supportAdminUnread(db);
  return { threads, ...totals };
}

/** 客服打开会话：返回玩家信息+最近100条，并标已读。 */
export async function supportAdminThread(db, threadId) {
  await ensureSchema(db);
  const thread = await db.prepare(
    `SELECT t.*, u.username, u.uid, u.balance_cents, u.banned_at, u.ban_reason, u.cg_address, u.created_at AS user_created_at
     FROM support_threads t JOIN users u ON u.id = t.user_id WHERE t.id = ?`,
  ).bind(String(threadId || "")).first();
  if (!thread) return { error: apiError("NOT_FOUND", "会话不存在", 404) };
  const rows = await db.prepare(
    "SELECT * FROM support_messages WHERE thread_id = ? ORDER BY created_at DESC, id DESC LIMIT 100",
  ).bind(thread.id).all();
  if (Number(thread.admin_unread || 0) > 0) {
    await db.prepare("UPDATE support_threads SET admin_unread = 0, updated_at = ? WHERE id = ?")
      .bind(Date.now(), thread.id).run();
  }
  return {
    thread: {
      threadId: thread.id,
      username: thread.username,
      uid: thread.uid || null,
      balanceCents: Number(thread.balance_cents || 0),
      banned: Boolean(thread.banned_at),
      banReason: thread.banned_at ? (thread.ban_reason || "") : "",
      cgAddress: thread.cg_address || null,
      status: thread.status,
      userCreatedAt: new Date(Number(thread.user_created_at)).toISOString(),
    },
    messages: (rows?.results || []).reverse().map(publicSupportMessage),
  };
}

/** 客服回复：requestId 幂等，玩家未读+1；回复已解决会话自动重开。 */
export async function supportAdminReply(db, threadId, payload) {
  const requestId = String(payload?.requestId || "").trim();
  if (!validRequestId(requestId)) return { error: apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400) };
  const checked = validateSupportPayload(payload?.text, payload?.image);
  if (checked.error) return checked;
  await ensureSchema(db);
  const thread = await db.prepare("SELECT * FROM support_threads WHERE id = ?").bind(String(threadId || "")).first();
  if (!thread) return { error: apiError("NOT_FOUND", "会话不存在", 404) };
  const existing = await db.prepare("SELECT * FROM support_messages WHERE id = ?").bind(requestId).first();
  if (existing) {
    if (existing.thread_id !== thread.id || existing.sender !== "admin") {
      return { error: apiError("REQUEST_CONFLICT", "请求编号冲突，请重试", 409) };
    }
    return { duplicate: true, message: publicSupportMessage(existing) };
  }
  const now = Date.now();
  const inserted = await db.prepare(
    "INSERT INTO support_messages (id, thread_id, sender, text, image_data, created_at) VALUES (?, ?, 'admin', ?, ?, ?) ON CONFLICT(id) DO NOTHING",
  ).bind(requestId, thread.id, checked.text, checked.image, now).run();
  if (Number(inserted?.meta?.changes || 0) > 0) {
    await db.prepare(
      `UPDATE support_threads SET status = 'open', resolved_at = NULL,
         user_unread = user_unread + 1, last_sender = 'admin',
         last_message_at = ?, updated_at = ? WHERE id = ?`,
    ).bind(now, now, thread.id).run();
  }
  const row = await db.prepare("SELECT * FROM support_messages WHERE id = ?").bind(requestId).first();
  return { duplicate: Number(inserted?.meta?.changes || 0) === 0, message: publicSupportMessage(row) };
}

/** 标记已解决 / 重新打开（天然幂等）。 */
export async function supportAdminSetStatus(db, threadId, status) {
  if (!["open", "resolved"].includes(status)) {
    return { error: apiError("BAD_STATUS", "状态不正确", 400) };
  }
  await ensureSchema(db);
  const thread = await db.prepare("SELECT * FROM support_threads WHERE id = ?").bind(String(threadId || "")).first();
  if (!thread) return { error: apiError("NOT_FOUND", "会话不存在", 404) };
  const now = Date.now();
  await db.prepare(
    "UPDATE support_threads SET status = ?, resolved_at = ?, updated_at = ? WHERE id = ?",
  ).bind(status, status === "resolved" ? now : null, now, thread.id).run();
  return { threadId: thread.id, status };
}

/* ================= VIP 机制 =================
   等级按累计充值（ledger type='redeem'，含自有卡密+手动上分）与
   累计流水（game_rounds applied 投注，与返水口径一致）双达标判定。
   晋级奖每级手动领一次；月礼仅每月 8 日、18 日当天可领（过期不补），
   且领取前 7 天流水（上海自然日，含当天共 7 天）须 ≥ 本级 VIP
   晋级流水门槛全额，金额按领取时等级。
   ledger type='vip_reward'：不计充值（只认 redeem）、不计流水
   （game_rounds 口径），庄家综合成本单列 VIP 奖励成本。 */
// 门槛表 Xin 定版（2027-01-01 调高版）：改表只改这一处常量，
// 前端等级表/后台等级判定自动跟随；金额单位分。
export const VIP_LEVELS = [
  { level: 1, rechargeCents: 30000, turnoverCents: 500000, rewardCents: 1800 },
  { level: 2, rechargeCents: 100000, turnoverCents: 2000000, rewardCents: 2800 },
  { level: 3, rechargeCents: 300000, turnoverCents: 5000000, rewardCents: 3800 },
  { level: 4, rechargeCents: 500000, turnoverCents: 10000000, rewardCents: 5800 },
  { level: 5, rechargeCents: 1000000, turnoverCents: 20000000, rewardCents: 8800 },
  { level: 6, rechargeCents: 3000000, turnoverCents: 50000000, rewardCents: 12800 },
  { level: 7, rechargeCents: 5000000, turnoverCents: 100000000, rewardCents: 18800 },
  { level: 8, rechargeCents: 10000000, turnoverCents: 200000000, rewardCents: 28800 },
  { level: 9, rechargeCents: 30000000, turnoverCents: 500000000, rewardCents: 38800 },
  { level: 10, rechargeCents: 50000000, turnoverCents: 1000000000, rewardCents: 58800 },
];

export function vipLevelFor(rechargeCents, turnoverCents) {
  let level = 0;
  for (const def of VIP_LEVELS) {
    if (Number(rechargeCents || 0) >= def.rechargeCents
      && Number(turnoverCents || 0) >= def.turnoverCents) level = def.level;
  }
  return level;
}

function vipDef(level) {
  return VIP_LEVELS.find((d) => d.level === level) || null;
}

/**
 * 上海时间月礼期号与前 7 天流水窗口。
 * 月礼仅每月 8 日、18 日当天可领；前 7 天 = 上海自然日含当天共 7 天
 * （今天往前数 6 天 00:00 至明天 00:00，上海时间）。
 */
export function vipMonthlyPeriod(now = Date.now()) {
  const key = shanghaiDateKey(now); // YYYY-MM-DD（上海）
  const [y, m, d] = key.split("-").map(Number);
  const isClaimDay = d === 8 || d === 18;
  const periodKey = isClaimDay ? key : null;
  const todayStart = shanghaiDateBounds(key).start;
  const windowStart = todayStart - 6 * 24 * 60 * 60 * 1000;
  const windowEnd = todayStart + 24 * 60 * 60 * 1000;
  const pad = (v) => String(v).padStart(2, "0");
  let nextClaimDateKey;
  if (d < 8) nextClaimDateKey = `${y}-${pad(m)}-08`;
  else if (d < 18) nextClaimDateKey = `${y}-${pad(m)}-18`;
  else {
    const ny = m === 12 ? y + 1 : y;
    const nm = m === 12 ? 1 : m + 1;
    nextClaimDateKey = `${ny}-${pad(nm)}-08`;
  }
  // 今天是领取日时，下个领取日就是今天（已领则由调用方改指下一期）
  if (isClaimDay) nextClaimDateKey = key;
  return { dateKey: key, day: d, isClaimDay, periodKey, windowStart, windowEnd, nextClaimDateKey };
}

async function vipTotals(db, userId, windowStart, windowEnd) {
  const [rechargeRow, turnoverRow, windowRow, claimsRes] = await db.batch([
    db.prepare(
      "SELECT COALESCE(SUM(amount_cents),0) AS n FROM ledger WHERE user_id = ? AND type = 'redeem'",
    ).bind(userId),
    db.prepare(
      "SELECT COALESCE(SUM(bet_cents),0) AS n FROM game_rounds WHERE user_id = ? AND applied = 1",
    ).bind(userId),
    db.prepare(
      `SELECT COALESCE(SUM(bet_cents),0) AS n FROM game_rounds
       WHERE user_id = ? AND applied = 1 AND created_at >= ? AND created_at < ?`,
    ).bind(userId, windowStart, windowEnd),
    db.prepare(
      "SELECT * FROM vip_claims WHERE user_id = ? ORDER BY created_at DESC LIMIT 100",
    ).bind(userId),
  ]);
  return {
    rechargeCents: Number(rechargeRow?.results?.[0]?.n || 0),
    turnoverCents: Number(turnoverRow?.results?.[0]?.n || 0),
    last7TurnoverCents: Number(windowRow?.results?.[0]?.n || 0),
    claims: claimsRes?.results || [],
  };
}

export async function vipState(db, user, now = Date.now()) {
  await ensureSchema(db);
  const period = vipMonthlyPeriod(now);
  const totals = await vipTotals(db, user.id, period.windowStart, period.windowEnd);
  const level = vipLevelFor(totals.rechargeCents, totals.turnoverCents);
  const claimedUpgrade = new Set(
    totals.claims.filter((c) => c.kind === "upgrade").map((c) => Number(c.level)),
  );
  const claimableUpgrades = VIP_LEVELS
    .filter((d) => d.level <= level && !claimedUpgrade.has(d.level))
    .map((d) => ({ level: d.level, rewardCents: d.rewardCents }));
  const def = vipDef(level);
  const monthlyThresholdCents = def ? def.turnoverCents : 0; // 前7天流水须达本级晋级流水全额
  const monthlyClaimed = period.periodKey
    ? totals.claims.some((c) => c.kind === "monthly" && c.period_key === period.periodKey)
    : false;
  // 已领完今天这期时，下个领取日指向再下一期
  let nextClaimDateKey = period.nextClaimDateKey;
  if (period.isClaimDay && monthlyClaimed) {
    const [y, m] = period.dateKey.split("-").map(Number);
    const pad = (v) => String(v).padStart(2, "0");
    if (period.day === 8) nextClaimDateKey = `${y}-${pad(m)}-18`;
    else {
      const ny = m === 12 ? y + 1 : y;
      const nm = m === 12 ? 1 : m + 1;
      nextClaimDateKey = `${ny}-${pad(nm)}-08`;
    }
  }
  const monthly = {
    periodKey: period.periodKey,
    day: period.day,
    isClaimDay: period.isClaimDay,
    dateKey: period.dateKey,
    nextClaimDateKey,
    rewardCents: def ? def.rewardCents : 0,
    last7TurnoverCents: totals.last7TurnoverCents,
    thresholdCents: monthlyThresholdCents,
    claimed: monthlyClaimed,
    claimable: Boolean(def && period.isClaimDay && !monthlyClaimed
      && totals.last7TurnoverCents >= monthlyThresholdCents && !isBanned(user)),
    nextHint: !def
      ? "达到 VIP1 后可领月礼（每月 8 日、18 日当天）"
      : monthlyClaimed
        ? `本期月礼已领取，下个领取日 ${nextClaimDateKey}`
        : !period.isClaimDay
          ? `月礼仅每月 8 日、18 日当天可领，下个领取日 ${nextClaimDateKey}`
          : totals.last7TurnoverCents >= monthlyThresholdCents
            ? "今天是领取日，前 7 天流水已达标，可领取"
            : "今天是领取日，但前 7 天流水未达本级晋级流水门槛",
  };
  const next = vipDef(level + 1);
  return {
    level,
    rechargeCents: totals.rechargeCents,
    turnoverCents: totals.turnoverCents,
    last7TurnoverCents: totals.last7TurnoverCents,
    banned: isBanned(user),
    levels: VIP_LEVELS.map((d) => ({
      ...d,
      reached: d.level <= level,
      upgradeClaimed: claimedUpgrade.has(d.level),
      upgradeClaimable: d.level <= level && !claimedUpgrade.has(d.level) && !isBanned(user),
    })),
    claimableUpgrades,
    claimableUpgradeCents: claimableUpgrades.reduce((s, c) => s + c.rewardCents, 0),
    monthly,
    nextLevel: next ? {
      level: next.level,
      rechargeCents: next.rechargeCents,
      turnoverCents: next.turnoverCents,
      rechargeRemainingCents: Math.max(0, next.rechargeCents - totals.rechargeCents),
      turnoverRemainingCents: Math.max(0, next.turnoverCents - totals.turnoverCents),
      rewardCents: next.rewardCents,
    } : null,
    claims: totals.claims.map((c) => ({
      kind: c.kind,
      level: Number(c.level),
      periodKey: c.period_key || "",
      amountCents: Number(c.amount_cents || 0),
      createdAt: new Date(Number(c.created_at)).toISOString(),
    })),
  };
}

/** 轻量摘要（state 用）：等级 + 可领总额，供「我的」徽章与红点。 */
export async function vipSummary(db, user, now = Date.now()) {
  // D1 读优化：lite 轮询的 VIP 摘要缓存5分钟（全量累计充值/流水聚合不再每轮扫）；
  // VIP 页与领奖走 vipState 直读，领奖后失效缓存。
  const cacheKey = `vip_summary:${user.id}:${shanghaiDateKey(now)}`;
  const cached = ttlGet(cacheKey, now);
  if (cached !== undefined) return cached;
  const state = await vipState(db, user, now);
  return ttlSet(cacheKey, {
    level: state.level,
    claimableCents: (state.banned ? 0 : state.claimableUpgradeCents)
      + (state.monthly.claimable ? state.monthly.rewardCents : 0),
  }, 300000, now); // 5分钟摊销全历史聚合；领奖直读并失效
}

async function applyVipClaim(db, user, { claimId, kind, level, periodKey, amountCents, requestId, note }) {
  const now = Date.now();
  const ledgerId = `vip-reward:${claimId}`;
  const metadata = JSON.stringify({ note, kind, level, periodKey: periodKey || null });
  await db.batch([
    db.prepare(
      `INSERT INTO vip_claims (id, user_id, kind, level, period_key, amount_cents, claim_token, created_at)
       SELECT ?, id, ?, ?, ?, ?, ?, ? FROM users WHERE id = ? AND banned_at IS NULL
       ON CONFLICT(id) DO NOTHING`,
    ).bind(claimId, kind, level, periodKey || "", amountCents, requestId, now, user.id),
    db.prepare(
      `UPDATE users SET balance_cents = balance_cents + ?, updated_at = ?
       WHERE id = ? AND EXISTS (
         SELECT 1 FROM vip_claims WHERE id = ? AND user_id = ? AND claim_token = ?
       ) AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(amountCents, now, user.id, claimId, user.id, requestId, ledgerId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, ?, 'vip_reward', ?, balance_cents, ?, ?, ? FROM users
       WHERE id = ? AND EXISTS (
         SELECT 1 FROM vip_claims WHERE id = ? AND user_id = ? AND claim_token = ?
       )
       ON CONFLICT(id) DO NOTHING`,
    ).bind(ledgerId, user.id, amountCents, claimId, metadata, now, user.id, claimId, user.id, requestId),
  ]);
  const claim = await db.prepare("SELECT * FROM vip_claims WHERE id = ?").bind(claimId).first();
  return { claim, duplicate: !claim || claim.claim_token !== requestId };
}

/**
 * 领取 VIP 奖励。kind: 'upgrade'（可带 level 逐级领，不带则一键全领）
 * 或 'monthly'（当期月礼）。封禁不可领；重复领幂等返回 duplicate。
 */
export async function claimVipReward(db, user, payload = {}, now = Date.now()) {
  ttlDel(`vip_summary:${user.id}:${shanghaiDateKey(now)}`);
  await ensureSchema(db);
  const bannedError = requireNotBanned(user);
  if (bannedError) return { error: bannedError };
  const requestId = String(payload?.requestId || "");
  if (!validRequestId(requestId)) {
    return { error: apiError("BAD_REQUEST_ID", "请求编号不正确，请重试", 400) };
  }
  const kind = String(payload?.kind || "");
  const state = await vipState(db, user, now);
  if (kind === "upgrade") {
    const wanted = payload?.level == null ? null : Number(payload.level);
    const targets = wanted == null
      ? state.claimableUpgrades
      : state.claimableUpgrades.filter((c) => c.level === wanted);
    if (!targets.length) {
      const already = wanted != null && state.levels.some((d) => d.level === wanted && d.upgradeClaimed);
      return {
        error: apiError(
          already ? "ALREADY_CLAIMED" : "NOT_CLAIMABLE",
          already ? `VIP${wanted} 晋级奖励已领取` : "暂无可领取的晋级奖励",
          409,
        ),
      };
    }
    let totalCents = 0;
    const claimed = [];
    for (const target of targets) {
      const { duplicate } = await applyVipClaim(db, user, {
        claimId: `${user.id}:vip-up:${target.level}`,
        kind: "upgrade",
        level: target.level,
        periodKey: "",
        amountCents: target.rewardCents,
        requestId: `${requestId}:${target.level}`,
        note: `VIP${target.level} 晋级奖励`,
      });
      if (!duplicate) {
        totalCents += target.rewardCents;
        claimed.push(target.level);
      }
    }
    const fresh = await getUserById(db, user.id);
    return {
      kind, claimedLevels: claimed, amountCents: totalCents,
      duplicate: claimed.length === 0,
      balanceCents: Number(fresh?.balance_cents || 0),
      vip: await vipState(db, fresh || user, now),
    };
  }
  if (kind === "monthly") {
    const m = state.monthly;
    if (!m.periodKey) {
      return { error: apiError("NOT_CLAIMABLE", `月礼仅每月 8 日和 18 日当天可领，下个领取日 ${m.nextClaimDateKey}`, 409) };
    }
    if (m.claimed) {
      return { error: apiError("ALREADY_CLAIMED", "本期月礼已领取", 409) };
    }
    if (state.level < 1) {
      return { error: apiError("NOT_CLAIMABLE", "达到 VIP1 后可领月礼", 409) };
    }
    if (m.last7TurnoverCents < m.thresholdCents) {
      return {
        error: apiError(
          "NOT_CLAIMABLE",
          `领取前 7 天流水未达本级 VIP 晋级流水门槛（需 ¥${(m.thresholdCents / 100).toLocaleString("zh-CN")}，前 7 天 ¥${(m.last7TurnoverCents / 100).toLocaleString("zh-CN")}）`,
          409,
        ),
      };
    }
    const { duplicate } = await applyVipClaim(db, user, {
      claimId: `${user.id}:vip-mo:${m.periodKey}`,
      kind: "monthly",
      level: state.level,
      periodKey: m.periodKey,
      amountCents: m.rewardCents,
      requestId,
      note: `VIP${state.level} 月礼（${m.periodKey}）`,
    });
    const fresh = await getUserById(db, user.id);
    return {
      kind, periodKey: m.periodKey, level: state.level,
      amountCents: duplicate ? 0 : m.rewardCents, duplicate,
      balanceCents: Number(fresh?.balance_cents || 0),
      vip: await vipState(db, fresh || user, now),
    };
  }
  return { error: apiError("BAD_ACTION", "请求类型不正确", 400) };
}

/* ================= 用户主页 + 头像审核 + 礼物打赏（20270102-profile-gifts） =================
   昵称 display_name 可重复、非账号名；头像提交后 pending 人工审核（后台队列），
   通过才替换 avatar_data，旧头像审核期间继续显示；前端 BarcodeDetector 可用时
   先扫二维码/条码拦截，无此能力的浏览器靠人工审核兜底（不宣称自动识别网址文字）。
   礼物：扣打赏者主余额，全额到对方主余额不抽成；打赏人机则金额进庄家
   house_banker 待结算（detail botGift 单独标注，后台可查可随庄家结算清零），
   不给任何真人入账。礼物不写 game_rounds，不计流水/充值/VIP/返水。 */
export const GIFTS = [
  { id: "betel1", icon: "🌰", name: "槟榔一颗", priceCents: 50 },
  { id: "furong1", icon: "🚬", name: "芙蓉王一根", priceCents: 100 },
  { id: "zhonghua1", icon: "🚬", name: "中华一根", priceCents: 200 },
  { id: "yuxiPack", icon: "🚬", name: "玉溪一包", priceCents: 2300 },
  { id: "xuanheBox", icon: "🚬", name: "炫赫门一盒", priceCents: 2000 },
  { id: "furongBox", icon: "🚬", name: "芙蓉王一盒", priceCents: 2500 },
  { id: "zhonghuaBox", icon: "🚬", name: "中华一盒", priceCents: 4500 },
  { id: "betelPack", icon: "🌰", name: "槟榔一包", priceCents: 5000 },
];
export const GIFT_CUSTOM_MIN_CENTS = 50; // 自定义 ¥0.5 起
export const GIFT_CUSTOM_MAX_CENTS = 1000000; // 自定义单价上限 ¥10,000
export const GIFT_TOTAL_MAX_CENTS = 1000000; // 单次打赏总价上限 ¥10,000
export const AVATAR_MAX_BYTES = 60 * 1024;
export const DISPLAY_NAME_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 改名每天 1 次，首次免费

export function displayNameOf(row) {
  return row?.display_name || row?.username || "***";
}

const DISPLAY_NAME_BANNED = [
  "管理员", "客服", "官方", "系统通知", "sss娱乐官方", "平台",
  "赌博", "博彩", "色情", "代充", "刷流水", "返利群",
];
export function validateDisplayName(value) {
  const name = String(value ?? "").trim().replace(/\s+/g, " ");
  const chars = [...name];
  if (chars.length < 1 || chars.length > 12) {
    return { ok: false, message: "昵称需为 1~12 个字" };
  }
  // 禁网址/联系方式：域名、http、www、邮箱、长数字串（手机号/QQ）、微信/QQ 字样。
  const lower = name.toLowerCase();
  if (/https?:|www\.|\.(com|cn|net|org|io|xyz|top|vip|cc|me|site|online)\b/.test(lower)
    || /@/.test(name) || /\d{6,}/.test(name.replace(/[\s-]/g, ""))
    || /(微信|vx|v信|qq|扣扣|telegram|tg群|加我|联系我|扫码|二维码)/i.test(name)) {
    return { ok: false, message: "昵称不能包含网址、二维码或联系方式（微信/QQ/手机号等）" };
  }
  if (DISPLAY_NAME_BANNED.some((w) => lower.includes(w))) {
    return { ok: false, message: "昵称包含敏感词，请换一个" };
  }
  if (/[<>"'&\\\/]/.test(name)) return { ok: false, message: "昵称不能包含特殊符号 < > \" ' & \\ /" };
  return { ok: true, name };
}

export async function setDisplayName(db, user, value, now = Date.now()) {
  await ensureSchema(db);
  const checked = validateDisplayName(value);
  if (!checked.ok) return { error: apiError("BAD_NAME", checked.message, 400) };
  const fresh = (await getUserById(db, user.id)) || user;
  if (fresh.display_name === checked.name) return { displayName: checked.name, unchanged: true };
  const last = Number(fresh.display_name_changed_at || 0);
  // 首次设置免费；之后每天最多改 1 次防滥用。
  if (fresh.display_name && last && now - last < DISPLAY_NAME_COOLDOWN_MS) {
    const hours = Math.ceil((DISPLAY_NAME_COOLDOWN_MS - (now - last)) / 3600000);
    return { error: apiError("NAME_COOLDOWN", `昵称每天只能改 1 次，请约 ${hours} 小时后再改`, 429) };
  }
  await db.prepare(
    "UPDATE users SET display_name = ?, display_name_changed_at = ?, updated_at = ? WHERE id = ?",
  ).bind(checked.name, now, now, user.id).run();
  return { displayName: checked.name };
}

/** 解析图片尺寸（PNG/JPEG/WebP 头），校验格式真实性；前端 canvas 重编码已剥离元数据。 */
export function avatarImageInfo(bytes) {
  const b = bytes;
  if (b.length >= 24 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) {
    const w = (b[16] << 24) | (b[17] << 16) | (b[18] << 8) | b[19];
    const h = (b[20] << 24) | (b[21] << 16) | (b[22] << 8) | b[23];
    return { format: "png", width: w >>> 0, height: h >>> 0 };
  }
  if (b.length >= 4 && b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i += 1; continue; }
      const marker = b[i + 1];
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { format: "jpeg", height: (b[i + 5] << 8) | b[i + 6], width: (b[i + 7] << 8) | b[i + 8] };
      }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (len < 2) break;
      i += 2 + len;
    }
    return { format: "jpeg", width: 0, height: 0 };
  }
  if (b.length >= 30 && String.fromCharCode(...b.slice(0, 4)) === "RIFF"
    && String.fromCharCode(...b.slice(8, 12)) === "WEBP") {
    const kind = String.fromCharCode(...b.slice(12, 16));
    if (kind === "VP8X") {
      const w = 1 + (b[24] | (b[25] << 8) | (b[26] << 16));
      const h = 1 + (b[27] | (b[28] << 8) | (b[29] << 16));
      return { format: "webp", width: w, height: h };
    }
    if (kind === "VP8L" && b.length >= 25) {
      const bits = b[21] | (b[22] << 8) | (b[23] << 16) | (b[24] << 24);
      return { format: "webp", width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
    }
    if (kind === "VP8 " && b.length >= 30) {
      const w = (b[26] | (b[27] << 8)) & 0x3fff;
      const h = (b[28] | (b[29] << 8)) & 0x3fff;
      return { format: "webp", width: w, height: h };
    }
    return { format: "webp", width: 0, height: 0 };
  }
  return null;
}

export function validateAvatarImage(image) {
  if (typeof image !== "string" || !image) return { ok: false, message: "请选择头像图片" };
  const m = image.match(/^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/);
  if (!m) return { ok: false, message: "只支持 JPG / PNG / WebP 头像" };
  let binary;
  try { binary = atob(m[2]); } catch { return { ok: false, message: "头像图片数据不正确" }; }
  if (binary.length > AVATAR_MAX_BYTES) {
    return { ok: false, message: "头像太大了，压缩后需小于 60KB" };
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  const info = avatarImageInfo(bytes);
  if (!info || info.format !== m[1]) return { ok: false, message: "头像图片格式不正确" };
  if (!info.width || !info.height || info.width < 64 || info.height < 64
    || info.width > 512 || info.height > 512) {
    return { ok: false, message: "头像尺寸需在 64~512 像素之间" };
  }
  const ratio = info.width / info.height;
  if (ratio < 0.8 || ratio > 1.25) return { ok: false, message: "头像需为接近正方形，请裁剪后再上传" };
  return { ok: true, image, info, bytes: binary.length };
}

/** 提交头像进审核队列：pending 期间旧头像继续显示；新提交取代旧 pending。 */
export async function submitAvatar(db, user, image, now = Date.now()) {
  await ensureSchema(db);
  const checked = validateAvatarImage(image);
  if (!checked.ok) return { error: apiError("BAD_AVATAR", checked.message, 400) };
  const id = randomId("avatar_");
  await db.batch([
    db.prepare(
      "UPDATE avatar_reviews SET status = 'superseded', reviewed_at = ? WHERE user_id = ? AND status = 'pending'",
    ).bind(now, user.id),
    db.prepare(
      `INSERT INTO avatar_reviews (id, user_id, image_data, status, created_at)
       VALUES (?, ?, ?, 'pending', ?)`,
    ).bind(id, user.id, checked.image, now),
    db.prepare(
      "UPDATE users SET avatar_review_status = 'pending', avatar_review_reason = NULL, updated_at = ? WHERE id = ?",
    ).bind(now, user.id),
  ]);
  return { reviewId: id, status: "pending" };
}

export async function avatarReviewQueue(db, limit = 30) {
  await ensureSchema(db);
  const capped = Math.min(50, Math.max(1, Math.floor(Number(limit) || 30)));
  const rows = await db.prepare(
    `SELECT r.id, r.user_id, r.image_data, r.status, r.reason, r.created_at, r.reviewed_at,
            u.username, u.uid, u.display_name, u.avatar_data
     FROM avatar_reviews r LEFT JOIN users u ON u.id = r.user_id
     ORDER BY CASE WHEN r.status = 'pending' THEN 0 ELSE 1 END, r.created_at DESC LIMIT ?`,
  ).bind(capped).all();
  return {
    pendingCount: (rows?.results || []).filter((r) => r.status === "pending").length,
    reviews: (rows?.results || []).map((r) => ({
      id: r.id, status: r.status, reason: r.reason || "",
      username: r.username, uid: r.uid || null, displayName: r.display_name || r.username,
      image: r.image_data, currentAvatar: r.avatar_data || null,
      createdAt: new Date(Number(r.created_at)).toISOString(),
      reviewedAt: r.reviewed_at ? new Date(Number(r.reviewed_at)).toISOString() : null,
    })),
  };
}

/** 人工审核：通过才生效（替换 avatar_data）；拒绝写原因通知玩家；全程留审计行。 */
export async function reviewAvatar(db, reviewId, decision, reason, now = Date.now()) {
  await ensureSchema(db);
  if (!["approved", "rejected"].includes(decision)) {
    return { error: apiError("BAD_DECISION", "审核决定不正确", 400) };
  }
  const row = await db.prepare("SELECT * FROM avatar_reviews WHERE id = ?")
    .bind(String(reviewId || "")).first();
  if (!row) return { error: apiError("NOT_FOUND", "审核记录不存在", 404) };
  if (row.status !== "pending") return { duplicate: true, status: row.status };
  const cleanReason = String(reason || "").trim().slice(0, 120)
    || (decision === "rejected" ? "头像不符合规范（不得含网址/二维码/联系方式）" : "");
  const statements = [
    db.prepare(
      "UPDATE avatar_reviews SET status = ?, reason = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'",
    ).bind(decision, cleanReason, now, row.id),
  ];
  if (decision === "approved") {
    statements.push(db.prepare(
      `UPDATE users SET avatar_data = ?, avatar_review_status = 'approved',
         avatar_review_reason = NULL, updated_at = ?
       WHERE id = ? AND EXISTS (SELECT 1 FROM avatar_reviews WHERE id = ? AND status = 'approved')`,
    ).bind(row.image_data, now, row.user_id, row.id));
  } else {
    statements.push(db.prepare(
      `UPDATE users SET avatar_review_status = 'rejected', avatar_review_reason = ?, updated_at = ?
       WHERE id = ? AND EXISTS (SELECT 1 FROM avatar_reviews WHERE id = ? AND status = 'rejected')`,
    ).bind(cleanReason, now, row.user_id, row.id));
  }
  await db.batch(statements);
  return { status: decision, reason: cleanReason };
}

export async function setProfilePublic(db, user, isPublic) {
  await ensureSchema(db);
  await db.prepare("UPDATE users SET profile_public = ?, updated_at = ? WHERE id = ?")
    .bind(isPublic ? 1 : 0, Date.now(), user.id).run();
  return { profilePublic: Boolean(isPublic) };
}

async function giftWall(db, toUserId) {
  const [agg, recent] = await db.batch([
    db.prepare(
      `SELECT gift_id, gift_name, SUM(qty) AS qty, SUM(amount_cents) AS amount
       FROM gift_tips WHERE to_user_id = ? GROUP BY gift_id, gift_name ORDER BY amount DESC`,
    ).bind(toUserId),
    db.prepare(
      `SELECT g.gift_name, g.qty, g.amount_cents, g.created_at, g.from_user_id, u.username, u.display_name
       FROM gift_tips g LEFT JOIN users u ON u.id = g.from_user_id
       WHERE g.to_user_id = ? ORDER BY g.created_at DESC LIMIT 10`,
    ).bind(toUserId),
  ]);
  const iconOf = (id) => GIFTS.find((g) => g.id === id)?.icon || "🧧";
  return {
    items: (agg?.results || []).map((r) => ({
      giftId: r.gift_id, icon: iconOf(r.gift_id), giftName: r.gift_name,
      qty: Number(r.qty || 0), amountCents: Number(r.amount || 0),
    })),
    totalCents: (agg?.results || []).reduce((s, r) => s + Number(r.amount || 0), 0),
    recent: (recent?.results || []).map((r) => ({
      fromName: isBotId(r.from_user_id) ? (botById(r.from_user_id)?.name || r.from_user_id) : displayNameOf(r),
      giftName: r.gift_name, qty: Number(r.qty || 1),
      amountCents: Number(r.amount_cents || 0),
      createdAt: new Date(Number(r.created_at)).toISOString(),
    })),
  };
}

/** 人机主页近期投注（展示记录，确定性生成；盈利=派彩-投注展示口径）。 */
export function botProfileBets(profile, now = Date.now()) {
  const games = [
    ["dragonTiger", "龙虎斗"], ["baccarat", "百家乐"], ["pilot", "CG飞行员"],
    ["shannxi28", "shannxi28"], ["mj", "麻将夺宝"], ["nr", "NEON REELS"], ["mf", "黑帮风云"],
  ];
  const dayBucket = Math.floor(now / 86400000);
  const rng = botRng(`bot-profile:${profile.id}:${dayBucket}`);
  const bets = [];
  let at = now - Math.floor(rng() * 3600000);
  for (let i = 0; i < 20; i += 1) {
    const fav = profile.games[Math.floor(rng() * profile.games.length)];
    const [game, gameName] = games.find(([k]) => k === fav) || games[Math.floor(rng() * games.length)];
    const betCents = botStakeCents(rng, profile); // 与 VIP 单注层一致
    const roll = rng();
    const winCents = roll < 0.52 ? 0
      : Math.round(betCents * [1.95, 2, 2.5, 3.6, 4.2, 8][Math.floor(rng() * 6)] / 100) * 100;
    bets.push({
      game, gameName, betCents, winCents, netCents: winCents - betCents,
      createdAt: new Date(at).toISOString(),
    });
    at -= Math.floor((0.4 + rng() * 5) * 3600000);
  }
  return bets;
}

/**
 * 用户主页。key = 真人 UID 或 bot:xx；viewer 可为 null。
 * 隐私：本人设置隐藏后，他人只见基本信息（仍可打赏）；本人/后台口径全量。
 * 总盈利口径：game_rounds applied 派彩合计 - 投注合计。
 */
export async function userProfile(db, viewer, key, now = Date.now()) {
  await ensureSchema(db);
  const targetKey = String(key || "").trim();
  if (isBotId(targetKey)) {
    const bot = botById(targetKey);
    if (!bot) return { error: apiError("NOT_FOUND", "用户不存在", 404) };
    const bets = botProfileBets(bot, now);
    const postRows = await db.prepare(
      `SELECT id, text, image_data, created_at,
         (SELECT COUNT(*) FROM stage_likes l WHERE l.post_id = stage_posts.id) AS like_count,
         (SELECT COUNT(*) FROM stage_comments c WHERE c.post_id = stage_posts.id AND c.status = 'active') AS comment_count
       FROM stage_posts WHERE user_id = ? AND status = 'active'
       ORDER BY created_at DESC LIMIT 10`,
    ).bind(bot.id).all();
    return {
      profile: {
        key: bot.id, isBot: true, isSelf: false,
        displayName: bot.name, avatar: bot.avatar, avatarColor: bot.color,
        vip: bot.vip, joinedDays: botJoinedDays(bot, now), uid: null, accountMasked: null,
        profilePublic: true, canTip: true, tipToHouse: true,
        profit: (() => {
          const implied = botImpliedStats(bot, now);
          return {
            betCents: implied.betCents, winCents: implied.winCents, netCents: implied.netCents,
            rechargeCents: implied.rechargeCents, turnoverCents: implied.turnoverCents,
            note: "累计派彩-累计投注",
          };
        })(),
        recentBets: bets,
        posts: (postRows?.results || []).map((r) => ({
          id: r.id, text: r.text || "", image: r.image_data || null,
          likeCount: Number(r.like_count || 0), commentCount: Number(r.comment_count || 0),
          createdAt: new Date(Number(r.created_at)).toISOString(),
        })),
        giftWall: await giftWall(db, bot.id),
      },
      gifts: GIFTS,
    };
  }
  const target = await db.prepare("SELECT * FROM users WHERE uid = ?").bind(targetKey).first();
  if (!target) return { error: apiError("NOT_FOUND", "用户不存在", 404) };
  const isSelf = Boolean(viewer) && viewer.id === target.id;
  const isPublic = Number(target.profile_public ?? 1) !== 0;
  const joinedDays = Math.max(0, Math.floor((now - Number(target.created_at || now)) / 86400000));
  const base = {
    key: target.uid, isBot: false, isSelf,
    displayName: displayNameOf(target), avatar: target.avatar_data || null,
    joinedDays, uid: target.uid,
    accountMasked: maskStageName(target.username), // 防冒充：账号打码对照
    profilePublic: isPublic,
    canTip: !isSelf && !isBanned(target),
    tipToHouse: false,
    banned: isBanned(target),
  };
  if (!isPublic && !isSelf) {
    return {
      profile: { ...base, vip: null, profit: null, recentBets: [], posts: [], giftWall: null, hidden: true },
      gifts: GIFTS,
    };
  }
  const [totals, recharge, rounds, postRows] = await db.batch([
    db.prepare(
      `SELECT COALESCE(SUM(bet_cents),0) AS bet, COALESCE(SUM(win_cents),0) AS win
       FROM game_rounds WHERE user_id = ? AND applied = 1`,
    ).bind(target.id),
    db.prepare(
      "SELECT COALESCE(SUM(amount_cents),0) AS n FROM ledger WHERE user_id = ? AND type = 'redeem'",
    ).bind(target.id),
    db.prepare(
      `SELECT game, bet_cents, win_cents, created_at FROM game_rounds
       WHERE user_id = ? AND applied = 1 ORDER BY created_at DESC LIMIT 20`,
    ).bind(target.id),
    db.prepare(
      `SELECT id, text, image_data, created_at,
         (SELECT COUNT(*) FROM stage_likes l WHERE l.post_id = stage_posts.id) AS like_count,
         (SELECT COUNT(*) FROM stage_comments c WHERE c.post_id = stage_posts.id AND c.status = 'active') AS comment_count
       FROM stage_posts WHERE user_id = ? AND status = 'active'
       ORDER BY created_at DESC LIMIT 10`,
    ).bind(target.id),
  ]);
  const betCents = Number(totals?.results?.[0]?.bet || 0);
  const winCents = Number(totals?.results?.[0]?.win || 0);
  return {
    profile: {
      ...base,
      vip: vipLevelFor(Number(recharge?.results?.[0]?.n || 0), betCents),
      profit: { betCents, winCents, netCents: winCents - betCents, note: "累计派彩-累计投注" },
      recentBets: (rounds?.results || []).map((r) => ({
        game: r.game, gameName: STAGE_GAME_NAMES[r.game] || r.game,
        betCents: Number(r.bet_cents || 0), winCents: Number(r.win_cents || 0),
        netCents: Number(r.win_cents || 0) - Number(r.bet_cents || 0),
        createdAt: new Date(Number(r.created_at)).toISOString(),
      })),
      posts: (postRows?.results || []).map((r) => ({
        id: r.id, text: r.text || "", image: r.image_data || null,
        likeCount: Number(r.like_count || 0), commentCount: Number(r.comment_count || 0),
        createdAt: new Date(Number(r.created_at)).toISOString(),
      })),
      giftWall: await giftWall(db, target.id),
    },
    gifts: GIFTS,
  };
}

/**
 * 礼物打赏（主页/大舞台帖子共用）。
 * toKey=UID/bot:xx 或 postId 二选一；giftId 为 GIFTS 之一或 custom（customAmountCents
 * ¥0.5~¥10,000、步进 ¥0.5）；qty 1~99，总价 ≤¥10,000。
 * 真人收款全额入主余额；人机收款进庄家 house_banker 待结算（botGift 标注）。
 */
export async function sendGift(db, fromUser, opts = {}) {
  await ensureSchema(db);
  const requestId = String(opts.requestId || "").trim();
  if (!validRequestId(requestId)) {
    return { error: apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400) };
  }
  const qty = Number(opts.qty ?? 1);
  if (!Number.isInteger(qty) || qty < 1 || qty > 99) {
    return { error: apiError("BAD_QTY", "数量需为 1~99", 400) };
  }
  let giftId; let giftName; let unitCents;
  if (opts.giftId === "custom") {
    giftId = "custom"; giftName = "自定义打赏";
    unitCents = Number(opts.customAmountCents);
    if (!Number.isInteger(unitCents) || unitCents < GIFT_CUSTOM_MIN_CENTS
      || unitCents > GIFT_CUSTOM_MAX_CENTS || unitCents % 50 !== 0) {
      return { error: apiError("BAD_AMOUNT", "自定义打赏需为 ¥0.5~¥10,000（步进 ¥0.5）", 400) };
    }
  } else {
    const gift = GIFTS.find((g) => g.id === opts.giftId);
    if (!gift) return { error: apiError("BAD_GIFT", "礼物不正确", 400) };
    giftId = gift.id; giftName = gift.name; unitCents = gift.priceCents;
  }
  const amount = unitCents * qty;
  if (amount > GIFT_TOTAL_MAX_CENTS) {
    return { error: apiError("BAD_AMOUNT", "单次打赏总价不能超过 ¥10,000", 400) };
  }
  // 解析收款方
  let post = null; let toUserId = null; let toBot = null; let toUser = null;
  if (opts.postId) {
    post = await stagePostRow(db, opts.postId);
    if (!post || post.status !== "active") return { error: apiError("POST_NOT_FOUND", "帖子不存在或已删除", 404) };
    toUserId = post.user_id;
  } else if (opts.toKey) {
    const key = String(opts.toKey).trim();
    if (isBotId(key)) { toBot = botById(key); toUserId = toBot?.id || null; }
    else {
      toUser = await db.prepare("SELECT * FROM users WHERE uid = ?").bind(key).first();
      toUserId = toUser?.id || null;
    }
    if (!toUserId) return { error: apiError("NOT_FOUND", "打赏对象不存在", 404) };
  } else {
    return { error: apiError("BAD_REQUEST", "缺少打赏对象", 400) };
  }
  if (isBotId(toUserId)) toBot = toBot || botById(toUserId);
  if (toUserId === fromUser.id) return { error: apiError("SELF_TIP", "不能打赏自己", 400) };
  if (!toBot && !toUser) toUser = await getUserById(db, toUserId);
  if (!toBot && !toUser) return { error: apiError("NOT_FOUND", "打赏对象不存在", 404) };
  if (toUser && isBanned(toUser)) {
    return { error: apiError("BANNED", "对方账号已被封禁，不能打赏", 403) };
  }
  const existing = await db.prepare("SELECT * FROM gift_tips WHERE id = ?").bind(requestId).first();
  if (existing) {
    if (existing.from_user_id !== fromUser.id || existing.to_user_id !== toUserId
      || Number(existing.amount_cents) !== amount || existing.gift_id !== giftId
      || Number(existing.qty) !== qty) {
      return { error: apiError("REQUEST_CONFLICT", "请求编号冲突，请刷新后重试", 409) };
    }
    return { duplicate: true, amountCents: amount, giftName, qty, toHouse: Boolean(toBot) };
  }
  const claimId = randomId("gift_");
  const marker = `gift-tip:${requestId}`;
  const now = Date.now();
  const toName = toBot ? toBot.name : displayNameOf(toUser);
  const statements = [
    db.prepare(
      `UPDATE users SET balance_cents = balance_cents - ?, last_round_id = ?, updated_at = ?
       WHERE id = ? AND balance_cents >= ? AND banned_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM gift_tips WHERE id = ?)`,
    ).bind(amount, marker, now, fromUser.id, amount, requestId),
    db.prepare(
      `INSERT INTO gift_tips (id, from_user_id, to_user_id, post_id, gift_id, gift_name,
         unit_cents, qty, amount_cents, claim_id, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? FROM users
       WHERE id = ? AND last_round_id = ?
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, fromUser.id, toUserId, post?.id || null, giftId, giftName,
      unitCents, qty, amount, claimId, now, fromUser.id, marker),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, ?, 'gift_tip', ?, balance_cents, ?, ?, ? FROM users
       WHERE id = ? AND EXISTS (SELECT 1 FROM gift_tips WHERE id = ? AND claim_id = ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(`gift-out:${requestId}`, fromUser.id, -amount, post?.id || toUserId,
      JSON.stringify({
        note: `打赏${giftName}${qty > 1 ? ` x${qty}` : ""}`,
        giftId, giftName, qty, toName, toBot: Boolean(toBot), postId: post?.id || null,
      }),
      now, fromUser.id, requestId, claimId),
  ];
  if (toBot) {
    // 人机打赏进庄家待结算：house_banker 余额+收入同增，ledger 单独标注 botGift，
    // 后台庄家卡可见、随「标记已结算」清零；不给任何真人账号入账。
    const houseLedgerId = `house:botgift:${requestId}`;
    statements.push(
      db.prepare(
        `UPDATE house_banker
         SET balance_cents = balance_cents + ?,
             total_income_cents = total_income_cents + ?, updated_at = ?
         WHERE id = 1 AND NOT EXISTS (SELECT 1 FROM house_banker_ledger WHERE id = ?)
           AND EXISTS (SELECT 1 FROM gift_tips WHERE id = ? AND claim_id = ?)`,
      ).bind(amount, amount, now, houseLedgerId, requestId, claimId),
      db.prepare(
        `INSERT INTO house_banker_ledger (id, room_id, hand_no, delta_cents, balance_after_cents, detail_json, created_at)
         SELECT ?, 'botgift', NULL, ?, balance_cents, ?, ? FROM house_banker
         WHERE id = 1 AND EXISTS (SELECT 1 FROM gift_tips WHERE id = ? AND claim_id = ?)
         ON CONFLICT(id) DO NOTHING`,
      ).bind(houseLedgerId, amount, JSON.stringify({
        botGift: true, note: "人机打赏收入", giftId, giftName, qty,
        botId: toBot.id, botName: toBot.name,
        fromUserId: fromUser.id, postId: post?.id || null,
        humanDeltaCents: 0, botGiftCents: amount,
      }), now, requestId, claimId),
    );
  } else {
    statements.push(
      db.prepare(
        `UPDATE users SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE id = ? AND banned_at IS NULL
           AND EXISTS (SELECT 1 FROM gift_tips WHERE id = ? AND claim_id = ?)
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      ).bind(amount, now, toUser.id, requestId, claimId, `gift-in:${requestId}`),
      db.prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'gift_tip_received', ?, balance_cents, ?, ?, ? FROM users
         WHERE id = ? AND EXISTS (SELECT 1 FROM gift_tips WHERE id = ? AND claim_id = ?)
         ON CONFLICT(id) DO NOTHING`,
      ).bind(`gift-in:${requestId}`, toUser.id, amount, post?.id || fromUser.id,
        JSON.stringify({
          note: `收到打赏${giftName}${qty > 1 ? ` x${qty}` : ""}`,
          giftId, giftName, qty, fromName: displayNameOf(fromUser), postId: post?.id || null,
        }),
        now, toUser.id, requestId, claimId),
    );
  }
  await db.batch(statements);
  const tip = await db.prepare("SELECT claim_id FROM gift_tips WHERE id = ?").bind(requestId).first();
  if (!tip) return { error: apiError("INSUFFICIENT_BALANCE", "主余额不足，打赏失败", 402) };
  return {
    duplicate: tip.claim_id !== claimId, amountCents: amount, giftId, giftName, qty,
    toName, toHouse: Boolean(toBot),
  };
}

/* ================= 后台人机运营置顶帖（20270102-bot-boost） =================
   置顶：多帖可置顶、按置顶时间排序，官方公告仍在最上（前端独立区块）。
   运营：后台指定帖子的人机点赞(0-500 不重复，无限池)/评论(0-50 模板或自定义)/打赏
   （固定礼物种类+总数量 / 🎲随机礼物总金额+总数量系统自由配置 / 自定义总金额，拆分到多个人机不规则），立即或未来
   N 小时内不规则陆续到达（懒生成到点生效，可撤销未到达计划）。
   资金：人机打赏真人帖=庄家出资入作者主余额，house_banker 待结算扣减、
   detail botBoostCost 单独标注「人机运营打赏成本」；打赏人机帖=进庄家
   （左手倒右手，标注 botBoostToHouse）。不计流水/充值/VIP。
   玩家端与自然人机一致（不下发 is_boost），后台标记 🤖运营。 */
export const BOT_BOOST_TIP_MAX_CENTS = 500000; // 单次运营打赏总额上限 ¥5,000
export const BOT_BOOST_MAX_LIKES = 500;
export const BOT_BOOST_MAX_COMMENTS = 50;
export const BOT_BOOST_MAX_TIP_BOTS = 200;
export const BOT_BOOST_MAX_DELAY_HOURS = 72;
export const BOT_BOOST_RANDOM_GIFT_ID = "random"; // 礼物种类选「🎲随机礼物」

/** 参与人机数留 0 时系统自动：约每人 1~2 件，封顶 100 人。 */
export function autoBoostTipBotCount(qty) {
  const q = Math.max(1, Math.floor(Number(qty) || 1));
  return q <= 3 ? q : Math.min(100, Math.ceil(q / 2));
}

const RANDOM_GIFT_UNIT = 50; // 礼物价均为 ¥0.5 的倍数，以 50 分为 1 单位
/** Q 件礼物可凑出的总单位数集合（BigInt 位集，bit u = 可凑 u 单位）。 */
function randomGiftAchievable(qty, maxUnits) {
  const prices = GIFTS.map((g) => g.priceCents / RANDOM_GIFT_UNIT);
  const mask = (1n << BigInt(maxUnits + 1)) - 1n;
  const dp = [1n];
  for (let k = 1; k <= qty; k += 1) {
    let bits = 0n;
    for (const price of prices) bits |= dp[k - 1] << BigInt(price);
    dp.push(bits & mask);
  }
  return dp;
}
export function randomGiftFeasible(totalCents, qty) {
  if (!Number.isInteger(totalCents) || totalCents % RANDOM_GIFT_UNIT !== 0) return false;
  const units = totalCents / RANDOM_GIFT_UNIT;
  if (units < qty || units > qty * 100) return false;
  const dp = randomGiftAchievable(qty, units);
  return ((dp[qty] >> BigInt(units)) & 1n) === 1n;
}
/** 同数量下离目标总价最近的可凑总价（分），供校验提示。 */
export function nearestRandomGiftTotals(totalCents, qty) {
  const maxUnits = qty * 100;
  const dp = randomGiftAchievable(qty, maxUnits);
  const target = Math.round(totalCents / RANDOM_GIFT_UNIT);
  let below = null; let above = null;
  for (let u = Math.min(target, maxUnits); u >= qty; u -= 1) {
    if (((dp[qty] >> BigInt(u)) & 1n) === 1n) { below = u * RANDOM_GIFT_UNIT; break; }
  }
  for (let u = Math.max(target, qty); u <= maxUnits; u += 1) {
    if (((dp[qty] >> BigInt(u)) & 1n) === 1n) { above = u * RANDOM_GIFT_UNIT; break; }
  }
  return { below, above };
}
/**
 * 随机礼物自由配置：总件数=qty、总价精确=totalCents，种类/件数随机搭配
 * （偏向接近均价的礼物并鼓励多样）。不可精确凑齐时返回 null。
 * 返回 { gifts:[礼物对象...]（长度 qty）, breakdown:[{giftId,giftName,icon,unitCents,qty,amountCents}] }
 */
export function planRandomBoostGifts(rng, totalCents, qty) {
  if (!randomGiftFeasible(totalCents, qty)) return null;
  const units = totalCents / RANDOM_GIFT_UNIT;
  const avgUnits = units / qty;
  const dp = randomGiftAchievable(qty, units);
  const counts = new Map();
  const gifts = [];
  let remainUnits = units;
  for (let rem = qty; rem >= 1; rem -= 1) {
    const candidates = GIFTS.filter((g) => {
      const price = g.priceCents / RANDOM_GIFT_UNIT;
      const rest = remainUnits - price;
      return rest >= 0 && ((dp[rem - 1] >> BigInt(rest)) & 1n) === 1n;
    });
    if (!candidates.length) return null;
    const weights = candidates.map((g) => {
      const price = g.priceCents / RANDOM_GIFT_UNIT;
      const closeness = Math.exp(-Math.abs(Math.log(price / avgUnits)) * 2.6);
      const diversity = 1 / (1 + (counts.get(g.id) || 0) * 0.18);
      // 选完后剩余均价别偏离目标均价太远，避免先抽大礼物后全是便宜货凑数。
      const remAvg = rem > 1 ? (remainUnits - price) / (rem - 1) : avgUnits;
      const balance = remAvg > 0
        ? Math.exp(-Math.abs(Math.log(remAvg / avgUnits)) * Math.min(rem, 24) * 0.55) : 0;
      return 0.0005 + closeness * diversity * balance;
    });
    let pick = candidates[candidates.length - 1];
    let roll = rng() * weights.reduce((a, b) => a + b, 0);
    for (let i = 0; i < candidates.length; i += 1) {
      roll -= weights[i];
      if (roll <= 0) { pick = candidates[i]; break; }
    }
    gifts.push(pick);
    counts.set(pick.id, (counts.get(pick.id) || 0) + 1);
    remainUnits -= pick.priceCents / RANDOM_GIFT_UNIT;
  }
  if (remainUnits !== 0 || gifts.length !== qty) return null;
  const breakdown = GIFTS.filter((g) => counts.has(g.id)).map((g) => ({
    giftId: g.id, giftName: g.name, icon: g.icon, unitCents: g.priceCents,
    qty: counts.get(g.id), amountCents: g.priceCents * counts.get(g.id),
  })).sort((a, b) => b.amountCents - a.amountCents);
  return { gifts, breakdown };
}
function boostTipBreakdown(spec, rng) {
  if (spec.tip.mode === "random") {
    return planRandomBoostGifts(rng, spec.tip.totalCents, spec.tip.qty)?.breakdown || [];
  }
  if (spec.tip.mode === "gift") {
    const gift = GIFTS.find((g) => g.id === spec.tip.giftId);
    return [{ giftId: gift.id, giftName: gift.name, icon: gift.icon,
      unitCents: gift.priceCents, qty: spec.tip.qty, amountCents: spec.tip.totalCents }];
  }
  if (spec.tip.mode === "custom") {
    return [{ giftId: "custom", giftName: "自定义打赏", icon: "🧧",
      unitCents: spec.tip.totalCents, qty: 1, amountCents: spec.tip.totalCents }];
  }
  return [];
}

export async function setStagePostPinned(db, postId, pinned, requestId, now = Date.now()) {
  await ensureSchema(db);
  const post = await stagePostRow(db, postId);
  if (!post || post.status !== "active") return { error: apiError("POST_NOT_FOUND", "帖子不存在或已删除", 404) };
  const wasPinned = Boolean(post.pinned_at);
  if (wasPinned === Boolean(pinned)) return { pinned: wasPinned, duplicate: true, postId: post.id };
  await db.batch([
    db.prepare("UPDATE stage_posts SET pinned_at = ?, updated_at = ? WHERE id = ?")
      .bind(pinned ? now : null, now, post.id),
    db.prepare(`INSERT OR IGNORE INTO stage_admin_audit (id, action, target_id, detail, created_at)
      VALUES (?, ?, ?, ?, ?)`)
      .bind(`stage-admin:${requestId}`, pinned ? "pin_post" : "unpin_post", post.id,
        JSON.stringify({ authorId: post.user_id, pinned: Boolean(pinned) }), now),
  ]);
  return { pinned: Boolean(pinned), duplicate: false, postId: post.id };
}

function boostInt(value, min, max, label) {
  const n = Number(value ?? 0);
  if (!Number.isInteger(n) || n < min || n > max) {
    return { error: apiError("BAD_BOOST", `${label}需为 ${min}~${max} 的整数`, 400) };
  }
  return { value: n };
}

/** 校验并规范化运营参数（不写库）；返回规范化规格或 error。 */
export function normalizeBotBoostOpts(opts = {}) {
  const likes = boostInt(opts.likeCount, 0, BOT_BOOST_MAX_LIKES, "人机点赞数");
  if (likes.error) return likes;
  const comments = boostInt(opts.commentCount, 0, BOT_BOOST_MAX_COMMENTS, "人机评论数");
  if (comments.error) return comments;
  const tipBots = boostInt(opts.tipBotCount, 0, BOT_BOOST_MAX_TIP_BOTS, "打赏人机数");
  if (tipBots.error) return tipBots;
  const delayHours = Number(opts.delayHours ?? 0);
  if (!Number.isFinite(delayHours) || delayHours < 0 || delayHours > BOT_BOOST_MAX_DELAY_HOURS) {
    return { error: apiError("BAD_BOOST", `到达时限需为 0~${BOT_BOOST_MAX_DELAY_HOURS} 小时（0=立即）`, 400) };
  }
  // 自定义评论：数组或逐行文本；每条 ≤200 字，最多 50 条。
  let customComments = [];
  if (Array.isArray(opts.customComments)) customComments = opts.customComments.map((x) => String(x || "").trim()).filter(Boolean);
  else if (typeof opts.customComments === "string") {
    customComments = opts.customComments.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  }
  if (customComments.length > BOT_BOOST_MAX_COMMENTS) {
    return { error: apiError("BAD_BOOST", `自定义评论最多 ${BOT_BOOST_MAX_COMMENTS} 条`, 400) };
  }
  if (customComments.some((x) => [...x].length > 200)) {
    return { error: apiError("BAD_BOOST", "每条自定义评论最多 200 字", 400) };
  }
  // 打赏：none / gift（固定种类+总数量，可填总金额反推校验）/
  // gift+giftId=random（随机礼物：总金额+总数量，系统自由配置）/
  // custom（自定义总金额，步进 ¥0.5）。参与人机数填 0 = 系统按数量自动。
  const tipMode = String(opts.tipMode || (tipBots.value > 0 ? "gift" : "none"));
  let tip = { mode: "none", giftId: null, giftName: null, unitCents: 0, qty: 0, totalCents: 0, botCount: 0 };
  const botCountFor = (qty) => (tipBots.value > 0
    ? Math.min(tipBots.value, qty) : autoBoostTipBotCount(qty));
  const enteredTotal = Number(opts.tipTotalAmountCents ?? opts.tipCustomAmountCents ?? 0);
  if (tipMode === "gift" || tipMode === "custom" || tipMode === "random") {
    if (tipMode === "custom") {
      const total = enteredTotal;
      if (!Number.isInteger(total) || total < 50 || total % 50 !== 0) {
        return { error: apiError("BAD_AMOUNT", "自定义打赏总额需为 ¥0.5 的整数倍", 400) };
      }
      tip = {
        mode: "custom", giftId: "custom", giftName: "自定义打赏",
        unitCents: 50, qty: total / 50, totalCents: total,
        botCount: botCountFor(total / 50),
      };
    } else {
      const qty = boostInt(opts.tipQty, 1, 999, "礼物总数量");
      if (qty.error) return qty;
      if (tipMode === "random" || opts.giftId === BOT_BOOST_RANDOM_GIFT_ID) {
        const total = enteredTotal;
        if (!Number.isInteger(total) || total <= 0 || total % 50 !== 0) {
          return { error: apiError("BAD_AMOUNT", "随机礼物总金额需为 ¥0.5 的整数倍", 400) };
        }
        const minTotal = qty.value * 50;
        const maxTotal = Math.min(BOT_BOOST_TIP_MAX_CENTS, qty.value * 5000);
        if (total < minTotal || total > qty.value * 5000) {
          return { error: apiError("BAD_AMOUNT",
            `随机礼物均价需在 ¥0.5~50 之间：共 ${qty.value} 件时总金额需在 ¥${(minTotal / 100).toFixed(2)}~¥${(maxTotal / 100).toFixed(2)} 之间`, 400) };
        }
        if (!randomGiftFeasible(total, qty.value)) {
          const near = nearestRandomGiftTotals(total, qty.value);
          const hints = [near.below, near.above].filter((x) => x !== null && x !== total)
            .map((x) => `¥${(x / 100).toFixed(2)}`).join(" 或 ");
          return { error: apiError("BAD_AMOUNT",
            `总金额 ¥${(total / 100).toFixed(2)}、共 ${qty.value} 件无法用现有礼物价（¥0.5/1/2/20/23/25/45/50）精确凑齐${hints ? `，可改总金额为 ${hints}` : "，请调整总金额或总数量"}`, 400) };
        }
        tip = {
          mode: "random", giftId: BOT_BOOST_RANDOM_GIFT_ID, giftName: "随机礼物",
          unitCents: 0, qty: qty.value, totalCents: total,
          botCount: botCountFor(qty.value),
        };
      } else {
        const gift = GIFTS.find((g) => g.id === opts.giftId);
        if (!gift) return { error: apiError("BAD_GIFT", "礼物不正确", 400) };
        const totalCents = gift.priceCents * qty.value;
        if (enteredTotal > 0 && enteredTotal !== totalCents) {
          return { error: apiError("BAD_AMOUNT",
            `固定礼物总金额对不上：${gift.name} ¥${(gift.priceCents / 100).toFixed(2)} x ${qty.value} 件 = ¥${(totalCents / 100).toFixed(2)}，填的总金额需与此一致（或留 0 自动算）`, 400) };
        }
        tip = {
          mode: "gift", giftId: gift.id, giftName: gift.name,
          unitCents: gift.priceCents, qty: qty.value, totalCents,
          botCount: botCountFor(qty.value),
        };
      }
    }
    if (tip.totalCents > BOT_BOOST_TIP_MAX_CENTS) {
      return { error: apiError("BAD_AMOUNT",
        `单次人机运营打赏总额不能超过 ¥${(BOT_BOOST_TIP_MAX_CENTS / 100).toFixed(0)}`, 400) };
    }
  } else if (tipMode !== "none") {
    return { error: apiError("BAD_BOOST", "打赏方式不正确", 400) };
  }
  if (likes.value === 0 && comments.value === 0 && tip.mode === "none") {
    return { error: apiError("BAD_BOOST", "点赞、评论、打赏至少设置一项", 400) };
  }
  return {
    likeCount: likes.value, commentCount: comments.value, customComments,
    delayHours, tip,
  };
}

function shuffledBots(rng, excludeId, count = 600) {
  return botPoolSample(rng, count, excludeId);
}

/** 把总单位数不规则拆到 n 个人机（每人至少 1 单位，总和精确）。 */
export function splitBoostUnits(rng, totalUnits, n) {
  if (n <= 1) return [totalUnits];
  const weights = Array.from({ length: n }, () => 0.25 + Math.pow(rng(), 1.6) * 2.2);
  const rest = totalUnits - n;
  const sumW = weights.reduce((a, b) => a + b, 0);
  const raw = weights.map((w) => (rest * w) / sumW);
  const parts = raw.map((x) => 1 + Math.floor(x));
  let left = totalUnits - parts.reduce((a, b) => a + b, 0);
  const order = raw.map((x, i) => [x - Math.floor(x), i]).sort((a, b) => b[0] - a[0]);
  for (let k = 0; left > 0; k += 1) { parts[order[k % n][1]] += 1; left -= 1; }
  return parts;
}

async function boostTakenLikers(db, post) {
  const [liked, planned] = await db.batch([
    db.prepare("SELECT user_id FROM stage_likes WHERE post_id = ?").bind(post.id),
    db.prepare(`SELECT bot_id FROM bot_boost_items
      WHERE post_id = ? AND kind = 'like' AND status = 'pending'`).bind(post.id),
  ]);
  return new Set([
    ...(liked?.results || []).map((r) => r.user_id),
    ...(planned?.results || []).map((r) => r.bot_id),
    post.user_id,
  ]);
}

/** 预览（不写库）：实际可点赞人数、打赏总成本、收款口径。 */
export async function previewBotBoost(db, opts = {}) {
  await ensureSchema(db);
  const post = await stagePostRow(db, opts.postId);
  if (!post || post.status !== "active") return { error: apiError("POST_NOT_FOUND", "帖子不存在或已删除", 404) };
  const spec = normalizeBotBoostOpts(opts);
  if (spec.error) return spec;
  await boostTakenLikers(db, post); // 无限池：可点赞人数不设上限
  const authorIsBot = isBotId(post.user_id) || Number(post.is_bot || 0) === 1;
  // 随机配置用 tipSeed 播种：预览与执行传同一种子，配置明细完全一致。
  const tipRng = botRng(`bot-boost-tip:${opts.tipSeed || opts.requestId || "preview"}:${post.id}:${spec.tip.totalCents}:${spec.tip.qty}`);
  return {
    postId: post.id, authorIsBot,
    likeCount: spec.likeCount,
    likeRequested: spec.likeCount, likeAvailable: null,
    commentCount: spec.commentCount,
    tipMode: spec.tip.mode,
    tipBotCount: spec.tip.botCount, tipTotalCents: spec.tip.totalCents,
    tipGiftName: spec.tip.giftName,
    tipQty: spec.tip.mode === "gift" || spec.tip.mode === "random" ? spec.tip.qty : 0,
    tipBreakdown: boostTipBreakdown(spec, tipRng),
    delayHours: spec.delayHours,
    costNote: spec.tip.totalCents === 0 ? "无打赏成本"
      : authorIsBot ? "打赏人机帖：金额进庄家（左手倒右手）"
        : "打赏真人帖：庄家出资，入作者主余额",
  };
}

/**
 * 执行人机运营计划：plan id=requestId 幂等（重复提交不重复执行）。
 * 明细逐条排期；立即项当场应用，延迟项由 ensureBotBoostDue 懒生成。
 */
export async function createBotBoostPlan(db, opts = {}, now = Date.now()) {
  await ensureSchema(db);
  const requestId = String(opts.requestId || "").trim();
  if (!validRequestId(requestId)) return { error: apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400) };
  const existing = await db.prepare("SELECT * FROM bot_boost_plans WHERE id = ?").bind(requestId).first();
  if (existing) {
    await ensureBotBoostDue(db, now, true);
    return { duplicate: true, plan: await botBoostPlanSummary(db, requestId) };
  }
  const post = await stagePostRow(db, opts.postId);
  if (!post || post.status !== "active") return { error: apiError("POST_NOT_FOUND", "帖子不存在或已删除", 404) };
  const spec = normalizeBotBoostOpts(opts);
  if (spec.error) return spec;
  const authorIsBot = isBotId(post.user_id) || Number(post.is_bot || 0) === 1;
  if (spec.tip.mode !== "none" && !authorIsBot) {
    const author = await getUserById(db, post.user_id);
    if (!author) return { error: apiError("POST_NOT_FOUND", "帖子作者不存在", 404) };
    if (isBanned(author)) return { error: apiError("BANNED", "帖子作者账号已被封禁，不能打赏", 403) };
  }
  const rng = botRng(`bot-boost:${requestId}:${post.id}`);
  const windowMs = Math.round(spec.delayHours * 3600000);
  const scheduledAt = () => (windowMs <= 0
    ? now
    : now + Math.min(windowMs, 60000 + Math.floor(Math.pow(rng(), 1.35) * windowMs)));
  const items = [];
  // 点赞：不同人机、排除已点赞与已计划未到达者（与自然人机不重复）。
  const taken = await boostTakenLikers(db, post);
  const likeBots = botPoolSample(rng, spec.likeCount + taken.size + 20, post.user_id)
    .filter((p) => !taken.has(p.id)).slice(0, spec.likeCount);
  likeBots.forEach((bot, i) => items.push({
    id: `${requestId}:like:${i}`, botId: bot.id, kind: "like", scheduledAt: scheduledAt(),
  }));
  // 评论：人机随机分配；自定义逐条优先，不足用种子变体补（无种子不发）。
  const speechConfig = await getBotSpeechConfig(db);
  const commentBots = shuffledBots(rng, post.user_id, Math.max(1, spec.commentCount));
  const boostSeen = new Set();
  commentBots.forEach((bot, i) => {
    const text = spec.customComments[i]
      || botCommentText(rng, speechConfig, bot, { avoid: boostSeen });
    if (!text) return; // 无种子且无自定义评论：不发评论（点赞/打赏不受影响）
    boostSeen.add(text);
    items.push({
      id: `${requestId}:comment:${i}`, botId: bot.id, kind: "comment",
      text, scheduledAt: scheduledAt(),
    });
  });
  // 打赏：拆分到多个人机不规则（礼物按件拆、自定义按 ¥0.5 单位拆；
  // 随机礼物先按总金额+总件数自由配置，再把每件分给人机，同人同礼物合并一笔）。
  let tipBreakdown = [];
  if (spec.tip.mode !== "none") {
    const tipBots = shuffledBots(rng, post.user_id, Math.max(1, spec.tip.botCount));
    const parts = splitBoostUnits(rng, spec.tip.qty, tipBots.length);
    if (spec.tip.mode === "random") {
      const tipRng = botRng(`bot-boost-tip:${opts.tipSeed || requestId}:${post.id}:${spec.tip.totalCents}:${spec.tip.qty}`);
      const planned = planRandomBoostGifts(tipRng, spec.tip.totalCents, spec.tip.qty);
      tipBreakdown = planned.breakdown;
      const shuffled = [...planned.gifts];
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(tipRng() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      let cursor = 0;
      tipBots.forEach((bot, i) => {
        const mine = shuffled.slice(cursor, cursor + parts[i]);
        cursor += parts[i];
        const at = scheduledAt();
        const byGift = new Map();
        for (const gift of mine) byGift.set(gift.id, (byGift.get(gift.id) || 0) + 1);
        for (const [giftId, count] of byGift) {
          const gift = GIFTS.find((g) => g.id === giftId);
          items.push({
            id: `${requestId}:tip:${i}:${giftId}`, botId: bot.id, kind: "tip",
            giftId, giftName: gift.name, unitCents: gift.priceCents, qty: count,
            amountCents: gift.priceCents * count, scheduledAt: at,
          });
        }
      });
    } else {
      tipBreakdown = boostTipBreakdown(spec, rng);
      tipBots.forEach((bot, i) => items.push({
        id: `${requestId}:tip:${i}`, botId: bot.id, kind: "tip",
        giftId: spec.tip.giftId, giftName: spec.tip.giftName,
        // 礼物按件拆（qty=件数）；自定义按金额拆（每人一笔，qty=1）。
        unitCents: spec.tip.mode === "custom" ? spec.tip.unitCents * parts[i] : spec.tip.unitCents,
        qty: spec.tip.mode === "custom" ? 1 : parts[i],
        amountCents: spec.tip.unitCents * parts[i], scheduledAt: scheduledAt(),
      }));
    }
  }
  const statements = [
    db.prepare(`INSERT INTO bot_boost_plans
      (id, post_id, status, like_count, comment_count, tip_bot_count, tip_total_cents,
       delay_hours, detail_json, created_at, updated_at)
      VALUES (?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`)
      .bind(requestId, post.id, likeBots.length, commentBots.length,
        spec.tip.botCount, spec.tip.totalCents, spec.delayHours,
        JSON.stringify({
          likeRequested: spec.likeCount, authorIsBot,
          tipMode: spec.tip.mode, giftId: spec.tip.giftId, giftName: spec.tip.giftName,
          tipQty: spec.tip.qty, tipBreakdown, customCommentCount: spec.customComments.length,
        }), now, now),
    ...items.map((it) => db.prepare(`INSERT OR IGNORE INTO bot_boost_items
      (id, plan_id, post_id, bot_id, kind, text, gift_id, gift_name, unit_cents, qty,
       amount_cents, scheduled_at, status, created_at)
      SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?
      WHERE EXISTS (SELECT 1 FROM bot_boost_plans WHERE id = ?)`)
      .bind(it.id, requestId, post.id, it.botId, it.kind, it.text || null,
        it.giftId || null, it.giftName || null, it.unitCents || 0, it.qty || 0,
        it.amountCents || 0, it.scheduledAt, now, requestId)),
    db.prepare(`INSERT OR IGNORE INTO stage_admin_audit (id, action, target_id, detail, created_at)
      VALUES (?, 'bot_boost', ?, ?, ?)`)
      .bind(`stage-admin:${requestId}`, post.id, JSON.stringify({
        planId: requestId, likeCount: likeBots.length, commentCount: commentBots.length,
        tipBotCount: spec.tip.botCount, tipTotalCents: spec.tip.totalCents,
        tipMode: spec.tip.mode, tipQty: spec.tip.qty, tipBreakdown,
        delayHours: spec.delayHours, authorIsBot,
      }), now),
  ];
  await db.batch(statements);
  const applied = await ensureBotBoostDue(db, now, true);
  return { duplicate: false, applied, plan: await botBoostPlanSummary(db, requestId) };
}

export async function botBoostPlanSummary(db, planId) {
  const plan = await db.prepare("SELECT * FROM bot_boost_plans WHERE id = ?").bind(String(planId || "")).first();
  if (!plan) return null;
  const counts = await db.prepare(
    `SELECT kind, status, COUNT(*) AS n, COALESCE(SUM(amount_cents),0) AS amount
     FROM bot_boost_items WHERE plan_id = ? GROUP BY kind, status`,
  ).bind(plan.id).all();
  const byKind = {};
  for (const r of counts?.results || []) {
    byKind[r.kind] = byKind[r.kind] || {};
    byKind[r.kind][r.status] = { count: Number(r.n || 0), amountCents: Number(r.amount || 0) };
  }
  const detail = (() => { try { return JSON.parse(plan.detail_json || "{}"); } catch { return {}; } })();
  return {
    id: plan.id, postId: plan.post_id, status: plan.status,
    likeCount: Number(plan.like_count || 0), commentCount: Number(plan.comment_count || 0),
    tipBotCount: Number(plan.tip_bot_count || 0), tipTotalCents: Number(plan.tip_total_cents || 0),
    delayHours: Number(plan.delay_hours || 0), detail, items: byKind,
    pendingCount: Object.values(byKind).reduce((s, k) => s + (k.pending?.count || 0), 0),
    appliedCount: Object.values(byKind).reduce((s, k) => s + (k.applied?.count || 0), 0),
    createdAt: new Date(Number(plan.created_at)).toISOString(),
    cancelledAt: plan.cancelled_at ? new Date(Number(plan.cancelled_at)).toISOString() : null,
  };
}

async function applyBotBoostItem(db, item, now) {
  const claimId = randomId("boost_");
  const at = Math.min(Number(item.scheduled_at), now);
  const guard = "EXISTS (SELECT 1 FROM bot_boost_items WHERE id = ? AND claim_id = ?)";
  const statements = [
    db.prepare(`UPDATE bot_boost_items SET status = 'applied', claim_id = ?, applied_at = ?
      WHERE id = ? AND status = 'pending'`).bind(claimId, at, item.id),
  ];
  if (item.kind === "like") {
    statements.push(db.prepare(
      `INSERT OR IGNORE INTO stage_likes (post_id, user_id, created_at, is_boost)
       SELECT ?, ?, ?, 1 WHERE ${guard}`,
    ).bind(item.post_id, item.bot_id, at, item.id, claimId));
  } else if (item.kind === "comment") {
    statements.push(db.prepare(
      `INSERT OR IGNORE INTO stage_comments (id, post_id, user_id, text, status, is_bot, is_boost, created_at)
       SELECT ?, ?, ?, ?, 'active', 1, 1, ? WHERE ${guard}`,
    ).bind(`boostcomment:${item.id}`, item.post_id, item.bot_id, item.text || "", at, item.id, claimId));
  } else if (item.kind === "tip") {
    const post = await stagePostRow(db, item.post_id);
    if (!post) return false;
    const amount = Number(item.amount_cents || 0);
    const bot = botById(item.bot_id);
    const authorIsBot = isBotId(post.user_id) || Number(post.is_bot || 0) === 1;
    const giftTipId = `boosttip:${item.id}`;
    statements.push(db.prepare(
      `INSERT INTO gift_tips (id, from_user_id, to_user_id, post_id, gift_id, gift_name,
         unit_cents, qty, amount_cents, claim_id, is_boost, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ? WHERE ${guard}
       ON CONFLICT(id) DO NOTHING`,
    ).bind(giftTipId, item.bot_id, post.user_id, item.post_id, item.gift_id, item.gift_name,
      item.unit_cents, item.qty, amount, claimId, at, item.id, claimId));
    const houseLedgerId = `house:botboost:${item.id}`;
    if (authorIsBot) {
      // 打赏人机帖进庄家（左手倒右手，单独标注）。
      statements.push(
        db.prepare(`UPDATE house_banker
          SET balance_cents = balance_cents + ?, total_income_cents = total_income_cents + ?, updated_at = ?
          WHERE id = 1 AND ${guard}
            AND NOT EXISTS (SELECT 1 FROM house_banker_ledger WHERE id = ?)`)
          .bind(amount, amount, at, item.id, claimId, houseLedgerId),
        db.prepare(`INSERT INTO house_banker_ledger
          (id, room_id, hand_no, delta_cents, balance_after_cents, detail_json, created_at)
          SELECT ?, 'botboost', NULL, ?, balance_cents, ?, ? FROM house_banker
          WHERE id = 1 AND ${guard} ON CONFLICT(id) DO NOTHING`)
          .bind(houseLedgerId, amount, JSON.stringify({
            botBoost: true, botBoostToHouse: true,
            note: "人机运营打赏人机帖收入（左手倒右手）",
            planId: item.plan_id, postId: item.post_id, botId: item.bot_id,
            giftId: item.gift_id, giftName: item.gift_name, qty: item.qty,
            humanDeltaCents: 0, botBoostCents: amount,
          }), at, item.id, claimId),
      );
    } else {
      // 庄家出资入作者主余额；house_banker 待结算扣减并标注运营成本。
      statements.push(
        db.prepare(`UPDATE users SET balance_cents = balance_cents + ?, updated_at = ?
          WHERE id = ? AND ${guard}
            AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`)
          .bind(amount, at, post.user_id, item.id, claimId, `boost-in:${item.id}`),
        db.prepare(`INSERT INTO ledger
          (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
          SELECT ?, ?, 'gift_tip_received', ?, balance_cents, ?, ?, ? FROM users
          WHERE id = ? AND ${guard} ON CONFLICT(id) DO NOTHING`)
          .bind(`boost-in:${item.id}`, post.user_id, amount, item.post_id, JSON.stringify({
            note: `收到打赏${item.gift_name}${item.qty > 1 ? ` x${item.qty}` : ""}`,
            giftId: item.gift_id, giftName: item.gift_name, qty: item.qty,
            fromName: bot?.name || item.bot_id, fromBot: true, botBoost: true, postId: item.post_id,
          }), at, post.user_id, item.id, claimId),
        db.prepare(`UPDATE house_banker
          SET balance_cents = balance_cents - ?, total_payout_cents = total_payout_cents + ?, updated_at = ?
          WHERE id = 1 AND ${guard}
            AND NOT EXISTS (SELECT 1 FROM house_banker_ledger WHERE id = ?)`)
          .bind(amount, amount, at, item.id, claimId, houseLedgerId),
        db.prepare(`INSERT INTO house_banker_ledger
          (id, room_id, hand_no, delta_cents, balance_after_cents, detail_json, created_at)
          SELECT ?, 'botboost', NULL, ?, balance_cents, ?, ? FROM house_banker
          WHERE id = 1 AND ${guard} ON CONFLICT(id) DO NOTHING`)
          .bind(houseLedgerId, -amount, JSON.stringify({
            botBoost: true, botBoostCost: true, note: "人机运营打赏成本",
            planId: item.plan_id, postId: item.post_id, botId: item.bot_id,
            authorId: post.user_id, giftId: item.gift_id, giftName: item.gift_name, qty: item.qty,
            humanDeltaCents: 0, botBoostCostCents: amount,
          }), at, item.id, claimId),
      );
    }
  }
  await db.batch(statements);
  const row = await db.prepare("SELECT status, claim_id FROM bot_boost_items WHERE id = ?").bind(item.id).first();
  return row?.status === "applied" && row?.claim_id === claimId;
}

/** 懒生成：应用所有已到点的运营明细（打开大舞台/后台列表时触发）。 */
let lastBotBoostDueAt = 0;
export async function ensureBotBoostDue(db, now = Date.now(), force = false) {
  if (!force && now - lastBotBoostDueAt < 45000) return { applied: 0, skipped: "throttled" };
  lastBotBoostDueAt = now;
  await ensureSchema(db);
  const due = await db.prepare(
    `SELECT i.* FROM bot_boost_items i JOIN bot_boost_plans p ON p.id = i.plan_id
     WHERE i.status = 'pending' AND i.scheduled_at <= ? AND p.status = 'pending'
     ORDER BY i.scheduled_at ASC LIMIT 300`,
  ).bind(now).all();
  let applied = 0;
  for (const item of due?.results || []) {
    // 帖子已删除则跳过该明细（不打赏、不评论），计划照常收尾。
    const post = await stagePostRow(db, item.post_id);
    if (!post || post.status !== "active") {
      await db.prepare("UPDATE bot_boost_items SET status = 'skipped' WHERE id = ? AND status = 'pending'")
        .bind(item.id).run();
      continue;
    }
    if (await applyBotBoostItem(db, item, now)) applied += 1;
  }
  await db.prepare(
    `UPDATE bot_boost_plans SET status = 'done', updated_at = ?
     WHERE status = 'pending'
       AND NOT EXISTS (SELECT 1 FROM bot_boost_items WHERE plan_id = bot_boost_plans.id AND status = 'pending')`,
  ).bind(now).run();
  return { applied };
}

/** 撤销未到达计划：已到达的点赞/评论/打赏保留，未到达明细取消。 */
export async function cancelBotBoostPlan(db, planId, requestId, now = Date.now()) {
  await ensureSchema(db);
  const plan = await db.prepare("SELECT * FROM bot_boost_plans WHERE id = ?").bind(String(planId || "")).first();
  if (!plan) return { error: apiError("NOT_FOUND", "运营计划不存在", 404) };
  if (plan.status !== "pending") {
    return { duplicate: true, plan: await botBoostPlanSummary(db, plan.id) };
  }
  await db.batch([
    db.prepare(`UPDATE bot_boost_items SET status = 'cancelled'
      WHERE plan_id = ? AND status = 'pending'`).bind(plan.id),
    db.prepare(`UPDATE bot_boost_plans SET status = 'cancelled', cancelled_at = ?, updated_at = ?
      WHERE id = ? AND status = 'pending'`).bind(now, now, plan.id),
    db.prepare(`INSERT OR IGNORE INTO stage_admin_audit (id, action, target_id, detail, created_at)
      VALUES (?, 'bot_boost_cancel', ?, ?, ?)`)
      .bind(`stage-admin:${requestId}`, plan.post_id,
        JSON.stringify({ planId: plan.id }), now),
  ]);
  return { duplicate: false, plan: await botBoostPlanSummary(db, plan.id) };
}


/* ================= 开业活动（2027-01-11 开业） =================
   新人首充：注册 7 天内首次充值每满 ¥100 送 ¥18，封顶 ¥888，每账号一次；
   赠送入主余额 ledger promo_first_recharge（不计充值/VIP 充值口径，只认 redeem）；
   累计流水达到赠送额 x5 前锁定 CG 兑换，防多开套现。
   签到（Xin 定版常驻）：无日期期限长期开放（后台开关可关），每 7 天一周期，
   双达标才可签：当日充值 >= ¥50（ledger redeem，卡密+手动上分）且当日流水 >= ¥200；
   奖励阶梯第1-6天递增随机、第7天固定 ¥18.8 最丰厚；断签重置回第1天，
   第7天签完次日进入新周期第1天（原连签7天额外 ¥8.8 已并入第7天）。
   活动开关存 app_settings.promo_config_v1，后台可控并写 promo_audit。 */
export const OPENING_AT_MS = Date.UTC(2027, 0, 11) - 8 * 3600000; // 2027-01-11 00:00 上海
export const OPENING_END_MS = Date.UTC(2027, 0, 19) - 8 * 3600000; // 庆典至 1.18 全天
export const PROMO_FIRST_WINDOW_MS = 7 * 24 * 3600000;
export const PROMO_FIRST_UNIT_CENTS = 10000; // 每满 ¥100
export const PROMO_FIRST_BONUS_PER_UNIT_CENTS = 1800; // 送 ¥18
export const PROMO_FIRST_BONUS_CAP_CENTS = 88800; // 封顶 ¥888
export const PROMO_FIRST_TURNOVER_MULT = 5; // 流水达赠送额 x5 解锁兑换
export const PROMO_SIGNIN_TURNOVER_CENTS = 20000; // 当日流水 >= ¥200
export const PROMO_SIGNIN_RECHARGE_CENTS = 5000; // 当日充值 >= ¥50
export const PROMO_SIGNIN_CYCLE_DAYS = 7;
// 周期奖励阶梯（分）：第1-6天区间随机，第7天固定 ¥18.8
export const PROMO_SIGNIN_CYCLE_REWARDS = [
  { minCents: 180, maxCents: 380 },
  { minCents: 280, maxCents: 480 },
  { minCents: 380, maxCents: 580 },
  { minCents: 480, maxCents: 680 },
  { minCents: 580, maxCents: 780 },
  { minCents: 680, maxCents: 880 },
  { minCents: 1880, maxCents: 1880 },
];

export function promoFirstBonusCents(rechargeCents) {
  const units = Math.floor(Math.max(0, Number(rechargeCents || 0)) / PROMO_FIRST_UNIT_CENTS);
  return Math.min(PROMO_FIRST_BONUS_CAP_CENTS, units * PROMO_FIRST_BONUS_PER_UNIT_CENTS);
}

export async function getPromoConfig(db) {
  const cached = ttlGet("promo_config");
  if (cached !== undefined) return cached;
  await ensureSchema(db);
  const row = await db.prepare("SELECT value FROM app_settings WHERE key = 'promo_config_v1'").first();
  let parsed = {};
  try { parsed = JSON.parse(row?.value || "{}"); } catch { parsed = {}; }
  return ttlSet("promo_config", {
    firstRechargeEnabled: parsed.firstRechargeEnabled !== false,
    signinEnabled: parsed.signinEnabled !== false,
  }, 30000);
}

export async function setPromoConfig(db, patch = {}, requestId, now = Date.now()) {
  await ensureSchema(db);
  const current = await getPromoConfig(db);
  const next = {
    firstRechargeEnabled: patch.firstRechargeEnabled === undefined
      ? current.firstRechargeEnabled : patch.firstRechargeEnabled === true,
    signinEnabled: patch.signinEnabled === undefined
      ? current.signinEnabled : patch.signinEnabled === true,
  };
  const id = validRequestId(requestId) ? requestId : randomId("promo-");
  await db.batch([
    db.prepare(
      `INSERT INTO app_settings (key, value) VALUES ('promo_config_v1', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    ).bind(JSON.stringify(next)),
    db.prepare(
      "INSERT INTO promo_audit (id, action, detail_json, created_at) VALUES (?, 'config', ?, ?) ON CONFLICT(id) DO NOTHING",
    ).bind(id, JSON.stringify(next), now),
  ]);
  ttlSet("promo_config", next, 30000);
  return next;
}

/**
 * 首充赠送判定（卡密兑换/手动上分到账后调用）。
 * priorRedeemCount 排除本次到账的 ledger 行；>0 说明不是首充，直接返回 null。
 * promo_first_recharge 以 user_id 为主键原子占位：并发/重复调用只发一次；
 * 首充不满 ¥100、超 7 天、活动关闭、后台勾选不赠、封禁均写 0 元标记，
 * 该账号首充资格就此用掉，不会因第二次充值补发。
 */
export async function maybeFirstRechargeBonus(db, userId, rechargeCents, source, requestId, now = Date.now(), opts = {}) {
  await ensureSchema(db);
  const user = await getUserById(db, userId);
  if (!user) return null;
  const existing = await db.prepare("SELECT * FROM promo_first_recharge WHERE user_id = ?").bind(userId).first();
  if (existing) {
    return { duplicate: true, bonusCents: Number(existing.bonus_cents || 0), reason: existing.reason || "" };
  }
  const excludeIds = (opts.excludeLedgerIds || []).filter(Boolean);
  let priorSql = "SELECT COUNT(*) AS n FROM ledger WHERE user_id = ? AND type = 'redeem'";
  const priorParams = [userId];
  if (excludeIds.length) {
    priorSql += ` AND id NOT IN (${excludeIds.map(() => "?").join(",")})`;
    priorParams.push(...excludeIds);
  }
  const prior = await db.prepare(priorSql).bind(...priorParams).first();
  if (Number(prior?.n || 0) > 0) return null; // 不是首充（活动上线前已充值过的老账号同样不补）
  const config = await getPromoConfig(db);
  const withinWindow = now - Number(user.created_at || 0) <= PROMO_FIRST_WINDOW_MS
    && now >= Number(user.created_at || 0);
  let bonus = promoFirstBonusCents(rechargeCents);
  let reason = "granted";
  if (isBanned(user)) { bonus = 0; reason = "banned"; }
  else if (opts.skip) { bonus = 0; reason = "admin_skip"; }
  else if (!config.firstRechargeEnabled) { bonus = 0; reason = "disabled"; }
  else if (!withinWindow) { bonus = 0; reason = "expired"; }
  else if (bonus <= 0) { reason = "below_unit"; }
  const metadata = JSON.stringify({
    note: "新人首充赠送（注册7天内首充每满100送18）",
    rechargeCents: Number(rechargeCents || 0), source: String(source || ""),
  });
  await db.batch([
    db.prepare(
      `INSERT INTO promo_first_recharge
         (user_id, recharge_cents, bonus_cents, source, reason, request_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(user_id) DO NOTHING`,
    ).bind(userId, Number(rechargeCents || 0), bonus, String(source || ""), reason, String(requestId || ""), now),
    db.prepare(
      `UPDATE users SET balance_cents = balance_cents + ?, updated_at = ?
       WHERE id = ? AND ? > 0
         AND EXISTS (SELECT 1 FROM promo_first_recharge WHERE user_id = ? AND request_id = ? AND bonus_cents = ?)`,
    ).bind(bonus, now, userId, bonus, userId, String(requestId || ""), bonus),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, id, 'promo_first_recharge', ?, balance_cents, ?, ?, ? FROM users
       WHERE id = ? AND ? > 0
         AND EXISTS (SELECT 1 FROM promo_first_recharge WHERE user_id = ? AND request_id = ? AND bonus_cents = ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(`promo-first:${userId}`, bonus, String(requestId || ""), metadata, now, userId, bonus, userId, String(requestId || ""), bonus),
  ]);
  const claim = await db.prepare("SELECT * FROM promo_first_recharge WHERE user_id = ?").bind(userId).first();
  if (!claim) return null;
  return {
    duplicate: claim.request_id !== String(requestId || ""),
    bonusCents: Number(claim.bonus_cents || 0),
    reason: claim.reason || "",
  };
}

/** 首充赠送兑换锁定：累计流水 < 赠送额 x5 时不可兑换 CG。 */
export async function promoExchangeGate(db, userId) {
  await ensureSchema(db);
  const claim = await db.prepare("SELECT * FROM promo_first_recharge WHERE user_id = ?").bind(userId).first();
  const bonusCents = Number(claim?.bonus_cents || 0);
  const requiredTurnoverCents = bonusCents * PROMO_FIRST_TURNOVER_MULT;
  const turnoverCents = bonusCents > 0 ? await userTurnoverCents(db, userId) : 0;
  return {
    bonusCents,
    requiredTurnoverCents,
    turnoverCents,
    remainingTurnoverCents: Math.max(0, requiredTurnoverCents - turnoverCents),
    blocked: bonusCents > 0 && turnoverCents < requiredTurnoverCents,
  };
}

function promoSigninStreak(dateKeys, todayKey) {
  const set = new Set(dateKeys);
  let cursor = set.has(todayKey) ? todayKey : null;
  if (!cursor) {
    const prev = new Date(Date.parse(todayKey + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);
    if (set.has(prev)) cursor = prev; else return 0;
  }
  let streak = 0;
  while (set.has(cursor)) {
    streak += 1;
    cursor = new Date(Date.parse(cursor + "T00:00:00Z") - 86400000).toISOString().slice(0, 10);
  }
  return streak;
}
function promoSigninShiftKey(dateKey, days) {
  return new Date(Date.parse(dateKey + "T00:00:00Z") + days * 86400000).toISOString().slice(0, 10);
}
/**
 * 7 天周期定位：rows 为全部签到记录（date_key/amount_cents/cycle_day）。
 * 旧记录 cycle_day=0 时按连续日期顺序推导；断签（漏一天）重置第1天，
 * 第7天次日新周期第1天。返回今日周期天数与 7 格状态。
 */
export function promoSigninCycle(rows, todayKey) {
  const sorted = [...(rows || [])].sort((a, b) => String(a.date_key).localeCompare(String(b.date_key)));
  const eff = new Map(); // dateKey -> cycleDay
  let prevKey = null, prevCycle = 0;
  for (const r of sorted) {
    const key = String(r.date_key);
    const stored = Number(r.cycle_day || 0);
    let cycle;
    if (stored >= 1 && stored <= PROMO_SIGNIN_CYCLE_DAYS) cycle = stored;
    else if (prevKey && promoSigninShiftKey(prevKey, 1) === key) cycle = prevCycle % PROMO_SIGNIN_CYCLE_DAYS + 1;
    else cycle = 1;
    eff.set(key, cycle);
    prevKey = key; prevCycle = cycle;
  }
  const claimedToday = eff.has(todayKey);
  const yesterdayKey = promoSigninShiftKey(todayKey, -1);
  const todayCycleDay = claimedToday
    ? eff.get(todayKey)
    : (eff.has(yesterdayKey) ? eff.get(yesterdayKey) % PROMO_SIGNIN_CYCLE_DAYS + 1 : 1);
  const signedInCycle = claimedToday ? todayCycleDay : todayCycleDay - 1;
  const amountByDate = new Map(sorted.map((r) => [String(r.date_key), Number(r.amount_cents || 0)]));
  const cycleDays = PROMO_SIGNIN_CYCLE_REWARDS.map((tier, i) => {
    const day = i + 1;
    const dateKey = promoSigninShiftKey(todayKey, day - todayCycleDay);
    return {
      day,
      minCents: tier.minCents,
      maxCents: tier.maxCents,
      status: day < todayCycleDay || (day === todayCycleDay && claimedToday)
        ? "signed" : day === todayCycleDay ? "today" : "upcoming",
      amountCents: amountByDate.get(dateKey) || 0,
    };
  });
  return { todayCycleDay, signedInCycle, claimedToday, cycleDays };
}
async function userRechargeCentsBetween(db, userId, start, end) {
  const row = await db.prepare(
    `SELECT COALESCE(SUM(amount_cents),0) AS n FROM ledger
     WHERE user_id = ? AND type = 'redeem' AND created_at >= ? AND created_at < ?`,
  ).bind(userId, start, end).first();
  return Number(row?.n || 0);
}

export async function promoState(db, user, now = Date.now()) {
  await ensureSchema(db);
  const config = await getPromoConfig(db);
  const fresh = user ? ((await getUserById(db, user.id)) || user) : null;
  const todayKey = shanghaiDateKey(now);
  const today = shanghaiDateBounds(todayKey);
  let first = null;
  let signin = null;
  if (fresh) {
    const [claim, priorRedeem, todayTurnover, todayRecharge, signinRows] = await Promise.all([
      db.prepare("SELECT * FROM promo_first_recharge WHERE user_id = ?").bind(fresh.id).first(),
      db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE user_id = ? AND type = 'redeem'").bind(fresh.id).first(),
      userTurnoverCents(db, fresh.id, today.start, today.end),
      userRechargeCentsBetween(db, fresh.id, today.start, today.end),
      db.prepare("SELECT date_key, amount_cents, cycle_day FROM promo_signins WHERE user_id = ? ORDER BY date_key").bind(fresh.id).all(),
    ]);
    const deadlineMs = Number(fresh.created_at || 0) + PROMO_FIRST_WINDOW_MS;
    const gate = await promoExchangeGate(db, fresh.id);
    first = {
      enabled: config.firstRechargeEnabled,
      claimed: Boolean(claim),
      bonusCents: Number(claim?.bonus_cents || 0),
      rechargeCents: Number(claim?.recharge_cents || 0),
      reason: claim?.reason || "",
      hasRecharged: Number(priorRedeem?.n || 0) > 0,
      eligible: !claim && Number(priorRedeem?.n || 0) === 0 && now <= deadlineMs && !isBanned(fresh),
      deadlineMs,
      remainingMs: Math.max(0, deadlineMs - now),
      unitCents: PROMO_FIRST_UNIT_CENTS,
      bonusPerUnitCents: PROMO_FIRST_BONUS_PER_UNIT_CENTS,
      capCents: PROMO_FIRST_BONUS_CAP_CENTS,
      turnoverRequiredCents: gate.requiredTurnoverCents,
      turnoverCents: gate.turnoverCents,
      turnoverRemainingCents: gate.remainingTurnoverCents,
      exchangeLocked: gate.blocked,
    };
    const claimedDates = (signinRows?.results || []).map((r) => ({
      dateKey: r.date_key, amountCents: Number(r.amount_cents || 0),
      cycleDay: Number(r.cycle_day || 0),
    }));
    const cycle = promoSigninCycle(signinRows?.results || [], todayKey);
    const claimedToday = cycle.claimedToday;
    signin = {
      enabled: config.signinEnabled,
      permanent: true,
      todayKey,
      todayTurnoverCents: todayTurnover,
      turnoverRequiredCents: PROMO_SIGNIN_TURNOVER_CENTS,
      todayRechargeCents: todayRecharge,
      rechargeRequiredCents: PROMO_SIGNIN_RECHARGE_CENTS,
      canClaim: config.signinEnabled && !claimedToday && !isBanned(fresh)
        && todayRecharge >= PROMO_SIGNIN_RECHARGE_CENTS
        && todayTurnover >= PROMO_SIGNIN_TURNOVER_CENTS,
      claimedToday,
      todayAmountCents: claimedDates.find((r) => r.dateKey === todayKey)?.amountCents || 0,
      claimedDates,
      totalCents: claimedDates.reduce((n, r) => n + r.amountCents, 0),
      streakDays: promoSigninStreak(claimedDates.map((r) => r.dateKey), todayKey),
      cycleDay: cycle.todayCycleDay,
      signedInCycle: cycle.signedInCycle,
      cycleDays: cycle.cycleDays,
      cycleRewards: PROMO_SIGNIN_CYCLE_REWARDS,
    };
  }
  return {
    openingAtMs: OPENING_AT_MS,
    openingEndMs: OPENING_END_MS,
    serverNowMs: now,
    phase: now < OPENING_AT_MS ? "countdown" : now < OPENING_END_MS ? "celebration" : "ended",
    config,
    firstRecharge: first,
    signin,
  };
}

export async function claimPromoSignin(db, user, now = Date.now(), rollCents = null) {
  await ensureSchema(db);
  const fresh = (await getUserById(db, user.id)) || user;
  if (isBanned(fresh)) return { error: requireNotBanned(fresh) };
  const config = await getPromoConfig(db);
  if (!config.signinEnabled) return { error: apiError("PROMO_DISABLED", "签到活动暂未开启", 403) };
  const dateKey = shanghaiDateKey(now); // 常驻活动，无日期期限
  const existing = await db
    .prepare("SELECT * FROM promo_signins WHERE user_id = ? AND date_key = ?")
    .bind(fresh.id, dateKey).first();
  if (existing) {
    const rows = await db.prepare("SELECT date_key, amount_cents, cycle_day FROM promo_signins WHERE user_id = ?").bind(fresh.id).all();
    return {
      duplicate: true, amountCents: Number(existing.amount_cents || 0), dateKey,
      cycleDay: promoSigninCycle(rows?.results || [], dateKey).todayCycleDay,
      streakBonusCents: 0,
    };
  }
  const bounds = shanghaiDateBounds(dateKey);
  const [turnoverCents, rechargeCents] = await Promise.all([
    userTurnoverCents(db, fresh.id, bounds.start, bounds.end),
    userRechargeCentsBetween(db, fresh.id, bounds.start, bounds.end),
  ]);
  if (rechargeCents < PROMO_SIGNIN_RECHARGE_CENTS || turnoverCents < PROMO_SIGNIN_TURNOVER_CENTS) {
    const parts = [];
    if (rechargeCents < PROMO_SIGNIN_RECHARGE_CENTS)
      parts.push(`今日充值还差 ¥${((PROMO_SIGNIN_RECHARGE_CENTS - rechargeCents) / 100).toFixed(2)}（需满 ¥50）`);
    if (turnoverCents < PROMO_SIGNIN_TURNOVER_CENTS)
      parts.push(`今日流水还差 ¥${((PROMO_SIGNIN_TURNOVER_CENTS - turnoverCents) / 100).toFixed(2)}（需满 ¥200）`);
    return { error: apiError("PROMO_SIGNIN_GATE", `签到需双达标：${parts.join("；")}`, 403) };
  }
  const priorRows = await db.prepare("SELECT date_key, amount_cents, cycle_day FROM promo_signins WHERE user_id = ?").bind(fresh.id).all();
  const cycleDay = promoSigninCycle(priorRows?.results || [], dateKey).todayCycleDay;
  const tier = PROMO_SIGNIN_CYCLE_REWARDS[cycleDay - 1];
  const amountCents = rollCents === null || rollCents === undefined
    ? tier.minCents + Math.floor(cryptoUnit() * (tier.maxCents - tier.minCents + 1))
    : Math.max(tier.minCents, Math.min(tier.maxCents, Math.round(Number(rollCents) || 0)));
  const metadata = JSON.stringify({ note: `每日签到第${cycleDay}天 ${dateKey}`, dateKey, cycleDay });
  await db.batch([
    db.prepare(
      `INSERT INTO promo_signins (user_id, date_key, amount_cents, turnover_cents, cycle_day, created_at)
       VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, date_key) DO NOTHING`,
    ).bind(fresh.id, dateKey, amountCents, turnoverCents, cycleDay, now),
    db.prepare(
      `UPDATE users SET balance_cents = balance_cents + ?, updated_at = ?
       WHERE id = ? AND EXISTS (
         SELECT 1 FROM promo_signins WHERE user_id = ? AND date_key = ? AND amount_cents = ?)`,
    ).bind(amountCents, now, fresh.id, fresh.id, dateKey, amountCents),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, id, 'promo_signin', ?, balance_cents, ?, ?, ? FROM users
       WHERE id = ? AND EXISTS (
         SELECT 1 FROM promo_signins WHERE user_id = ? AND date_key = ? AND amount_cents = ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(`promo-signin:${fresh.id}:${dateKey}`, amountCents, dateKey, metadata, now, fresh.id, fresh.id, dateKey, amountCents),
  ]);
  const claim = await db
    .prepare("SELECT * FROM promo_signins WHERE user_id = ? AND date_key = ?")
    .bind(fresh.id, dateKey).first();
  return {
    duplicate: Number(claim?.amount_cents || 0) !== amountCents,
    amountCents: Number(claim?.amount_cents || 0),
    dateKey,
    cycleDay: Number(claim?.cycle_day || cycleDay),
    streakBonusCents: 0,
  };
}

export async function promoAdminData(db) {
  await ensureSchema(db);
  const [config, first, signin, streak, signinByDay] = await Promise.all([
    getPromoConfig(db),
    db.prepare(
      `SELECT COUNT(*) AS claims,
              COALESCE(SUM(CASE WHEN bonus_cents > 0 THEN 1 ELSE 0 END),0) AS granted_users,
              COALESCE(SUM(bonus_cents),0) AS bonus_cents,
              COALESCE(SUM(recharge_cents),0) AS recharge_cents
       FROM promo_first_recharge`,
    ).first(),
    db.prepare(
      "SELECT COUNT(*) AS claims, COALESCE(SUM(amount_cents),0) AS amount_cents, COUNT(DISTINCT user_id) AS users FROM promo_signins",
    ).first(),
    db.prepare(
      "SELECT COUNT(*) AS claims, COALESCE(SUM(amount_cents),0) AS amount_cents FROM promo_signin_streak_bonus",
    ).first(),
    db.prepare(
      `SELECT cycle_day, COUNT(*) AS claims, COALESCE(SUM(amount_cents),0) AS amount_cents
       FROM promo_signins GROUP BY cycle_day ORDER BY cycle_day`,
    ).all(),
  ]);
  const byCycleDay = Array.from({ length: PROMO_SIGNIN_CYCLE_DAYS }, (_, i) => ({
    day: i + 1, claims: 0, amountCents: 0,
    minCents: PROMO_SIGNIN_CYCLE_REWARDS[i].minCents,
    maxCents: PROMO_SIGNIN_CYCLE_REWARDS[i].maxCents,
  }));
  let legacyClaims = 0, legacyAmountCents = 0;
  for (const row of signinByDay?.results || []) {
    const day = Number(row.cycle_day || 0);
    if (day >= 1 && day <= PROMO_SIGNIN_CYCLE_DAYS) {
      byCycleDay[day - 1].claims = Number(row.claims || 0);
      byCycleDay[day - 1].amountCents = Number(row.amount_cents || 0);
    } else {
      legacyClaims += Number(row.claims || 0);
      legacyAmountCents += Number(row.amount_cents || 0);
    }
  }
  return {
    config,
    openingAtMs: OPENING_AT_MS,
    firstRecharge: {
      claims: Number(first?.claims || 0),
      grantedUsers: Number(first?.granted_users || 0),
      bonusCents: Number(first?.bonus_cents || 0),
      rechargeCents: Number(first?.recharge_cents || 0),
    },
    signin: {
      claims: Number(signin?.claims || 0),
      users: Number(signin?.users || 0),
      amountCents: Number(signin?.amount_cents || 0),
      streakClaims: Number(streak?.claims || 0),
      streakAmountCents: Number(streak?.amount_cents || 0),
      byCycleDay,
      legacyClaims,
      legacyAmountCents,
    },
    totalCostCents: Number(first?.bonus_cents || 0) + Number(signin?.amount_cents || 0)
      + Number(streak?.amount_cents || 0),
  };
}

/** 我的钱包数据：各场馆余额/今日盈亏、最近资产变动、待处理兑换、首充进度。 */
export async function walletState(db, user, now = Date.now()) {
  await ensureSchema(db);
  const fresh = (await getUserById(db, user.id)) || user;
  const wallets = await getWallets(db, fresh);
  const todayKey = shanghaiDateKey(now);
  const today = shanghaiDateBounds(todayKey);
  const [rounds, ledgerRows, exchangeRows, promo] = await Promise.all([
    db.prepare(
      `SELECT game, COALESCE(SUM(bet_cents),0) AS bet_cents, COALESCE(SUM(win_cents),0) AS win_cents
       FROM game_rounds WHERE user_id = ? AND applied = 1 AND created_at >= ? AND created_at < ?
       GROUP BY game`,
    ).bind(fresh.id, today.start, today.end).all(),
    db.prepare(
      `SELECT id, type, amount_cents, balance_after_cents, metadata_json, created_at
       FROM ledger WHERE user_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 10`,
    ).bind(fresh.id).all(),
    db.prepare(
      "SELECT * FROM exchange_requests WHERE user_id = ? ORDER BY created_at DESC LIMIT 10",
    ).bind(fresh.id).all(),
    promoState(db, fresh, now),
  ]);
  const venueToday = {};
  for (const key of Object.keys(VENUES)) venueToday[key] = { betCents: 0, winCents: 0, netCents: 0 };
  for (const row of rounds?.results || []) {
    const venue = GAME_VENUE[row.game];
    if (!venue || !venueToday[venue]) continue;
    venueToday[venue].betCents += Number(row.bet_cents || 0);
    venueToday[venue].winCents += Number(row.win_cents || 0);
    venueToday[venue].netCents = venueToday[venue].winCents - venueToday[venue].betCents;
  }
  const recentLedger = (ledgerRows?.results || []).map((row) => {
    let metadata = {};
    try { metadata = JSON.parse(row.metadata_json || "{}"); } catch { metadata = {}; }
    return {
      id: row.id,
      type: row.type,
      amountCents: Number(row.amount_cents || 0),
      balanceAfterCents: Number(row.balance_after_cents || 0),
      note: String(metadata.note || ""),
      createdAt: Number(row.created_at || 0),
    };
  });
  const exchanges = (exchangeRows?.results || []).map(publicExchangeRequest);
  return {
    wallets,
    venueToday,
    recentLedger,
    exchangeRequests: exchanges,
    pendingExchangeCount: exchanges.filter((r) => r.status === "pending").length,
    firstRecharge: promo.firstRecharge,
    serverNowMs: now,
  };
}
