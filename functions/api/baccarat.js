// SSS娱乐百家乐 24 小时直播桌：服务器时钟循环（30 秒一局），全桌同局、无限人数。
// 周期：下注 15s(0-15) → 发牌开牌 10s(15-25) → 结算展示 5s(25-30)，与龙虎直播桌同节奏。
// 牌面预定落库；下注截止(15s)后按每张翻牌时刻提前800ms渐进下发该张牌面（客户端翻牌前已填好，杜绝白牌），
// 结果/点数/对子 offset<24.2s 不下发。下注已截止，渐进下发不影响投注公平。
// 结算懒触发（任何 state/bet 请求先结算到期局），玩家离线也自动派彩入 live 场馆钱包。
// 赔率（含本金，与旧独立版一致）：庄 1.95、闲 2.00、和 8.00、闲对/庄对 11.00；
// 开和时庄/闲注全额退回（旧口径，非退一半）。不按注改牌：只用单人/全桌/敞口限额风控
// （复用 dtRiskTier，任一结果庄家净输超敞口上限拒注）。
// 核心函数 handleBaccarat(db, user, payload, now, randomInt) 可注入时钟/随机供测试。
import {
  apiError,
  changes,
  checkRateLimit,
  displayBotAmountCents,
  displayBotCount,
  displayBotName,
  displayBotRng,
  edgeCacheGet,
  edgeCacheKey,
  edgeCachePut,
  publicApiGuard,
  publicJson,
  publicStatePart,
  dtRiskTier,
  ensureSchema,
  ensureVenueWallet,
  getBotControl,
  getUserById,
  getWallets,
  json,
  parseJsonBody,
  publicUser,
  randomId,
  requireCgBound,
  requireNotBanned,
  requireSameOrigin,
  requireUser,
  shanghaiDateBounds,
  shanghaiDateKey,
  validRequestId,
  venueBalance,
  venueInsufficientMessage,
} from "../_lib/shared.js";
import { settleBaccarat, shuffledDeck } from "../_lib/cardgames-engine.js";
import { botDisplayTop50, botPickZone, botPlacedOffsetMs, botPublic, botRng, botStakeCents, pickRoundBots } from "../_lib/bots.js";
import { secureRandomInt } from "../_lib/slot-engine.js";

// epoch 与龙虎直播桌一致：2027-01-01 00:00 Asia/Shanghai
export const BC_EPOCH_MS = Date.UTC(2026, 11, 31, 16, 0, 0);
export const BC_CYCLE_MS = 30000;
export const BC_BETTING_MS = 15000;
export const BC_REVEAL_OFFSET_MS = 19000; // 首张牌面下发（闲1翻牌19.8s前800ms）
export const BC_CARD_REVEAL_OFFSETS = { player: [19000, 20200, 21800], banker: [19600, 20800, 22800] };
export const BC_DRAW_REVEAL_OFFSETS = { player: 21200, banker: 22200 }; // 补牌与否（发第三张前800ms）
export const BC_OUTCOME_OFFSET_MS = 24200;
export const BC_SETTLE_OFFSET_MS = 25000;
export const BC_MAX_USER_ROUND_CENTS = 1000000; // 单人单局上限 ¥10,000（正常档，风险档动态）
export const BC_MAX_TABLE_ROUND_CENTS = 10000000; // 全桌单局上限 ¥100,000（正常档）
export const BC_HOUSE_DAILY_LOSS_LIMIT_CENTS = 20000000; // 庄家单日净亏 ¥200,000 暂停下注
export const BC_MIN_BET_CENTS = 100;
export const BC_MAX_BATCH_BETS = 24;
export const BC_ODDS = { banker: 1.95, player: 2, tie: 8, bankerPair: 11, playerPair: 11 };
const BC_SETTLE_BATCH_LIMIT = 20;
const BC_CLAIM_TIMEOUT_MS = 60000;
const ZONES = ["banker", "player", "tie", "bankerPair", "playerPair"];
const ZONE_NAMES = { banker: "庄", player: "闲", tie: "和", bankerPair: "庄对", playerPair: "闲对" };
const OUTCOME_NAMES = { banker: "庄胜", player: "闲胜", tie: "和局" };

const schemaPromises = new WeakMap();
export async function ensureBaccaratSchema(db) {
  await ensureSchema(db);
  let promise = schemaPromises.get(db);
  if (!promise) {
    promise = db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS baccarat_rounds (
        round_no INTEGER PRIMARY KEY,
        result_json TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('banker','player','tie')),
        player_point INTEGER NOT NULL,
        banker_point INTEGER NOT NULL,
        player_pair INTEGER NOT NULL DEFAULT 0,
        banker_pair INTEGER NOT NULL DEFAULT 0,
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
      db.prepare("CREATE INDEX IF NOT EXISTS idx_baccarat_rounds_status_settle ON baccarat_rounds(status, settle_at)"),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_baccarat_rounds_status_round ON baccarat_rounds(status, round_no DESC)"),
      db.prepare(`CREATE TABLE IF NOT EXISTS baccarat_bets (
        id TEXT PRIMARY KEY,
        round_no INTEGER NOT NULL,
        user_id TEXT NOT NULL,
        zone TEXT NOT NULL CHECK (zone IN ('banker','player','tie','bankerPair','playerPair')),
        amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
        status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','cancelled','paid','rejected')),
        payout_cents INTEGER,
        cancel_request_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )`),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_baccarat_bets_round_status ON baccarat_bets(round_no, status)"),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_baccarat_bets_user_round ON baccarat_bets(user_id, round_no)"),
      db.prepare(`CREATE TABLE IF NOT EXISTS baccarat_action_requests (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        action TEXT NOT NULL CHECK (action IN ('cancel','cancelAll')),
        target_id TEXT,
        round_no INTEGER NOT NULL,
        amount_cents INTEGER NOT NULL DEFAULT 0,
        claim_id TEXT NOT NULL,
        created_at INTEGER NOT NULL
      )`),
    ]).catch((error) => {
      schemaPromises.delete(db);
      throw error;
    });
    schemaPromises.set(db, promise);
  }
  await promise;
}

/** 纯函数：由服务器时间推导局号与阶段。 */
export function baccaratPhase(now) {
  const t = Number(now);
  const elapsed = t - BC_EPOCH_MS;
  const cycleIndex = Math.floor(elapsed / BC_CYCLE_MS);
  const offsetMs = elapsed - cycleIndex * BC_CYCLE_MS;
  const cycleStartedAt = BC_EPOCH_MS + cycleIndex * BC_CYCLE_MS;
  const phase = offsetMs < BC_BETTING_MS ? "betting" : offsetMs < BC_SETTLE_OFFSET_MS ? "opening" : "settling";
  const phaseEndsAt =
    cycleStartedAt + (phase === "betting" ? BC_BETTING_MS : phase === "opening" ? BC_SETTLE_OFFSET_MS : BC_CYCLE_MS);
  return {
    roundNo: cycleIndex + 1,
    offsetMs,
    phase,
    cycleStartedAt,
    phaseEndsAt,
    bettingEndsAt: cycleStartedAt + BC_BETTING_MS,
    revealAt: cycleStartedAt + BC_REVEAL_OFFSET_MS,
    settleAt: cycleStartedAt + BC_SETTLE_OFFSET_MS,
    cycleEndsAt: cycleStartedAt + BC_CYCLE_MS,
    revealed: offsetMs >= BC_REVEAL_OFFSET_MS,
  };
}
export function baccaratRoundStartMs(roundNo) {
  return BC_EPOCH_MS + (Number(roundNo) - 1) * BC_CYCLE_MS;
}

/** 单注派彩（含本金）：开和庄/闲全额退回；对子注命中赔 11（含本金）。 */
export function baccaratPayoutCents(zone, amountCents, result) {
  const amount = Number(amountCents || 0);
  if (zone === "bankerPair") return result?.bankerPair ? Math.round(amount * BC_ODDS.bankerPair) : 0;
  if (zone === "playerPair") return result?.playerPair ? Math.round(amount * BC_ODDS.playerPair) : 0;
  if (result?.outcome === "tie") {
    if (zone === "tie") return Math.round(amount * BC_ODDS.tie);
    return amount; // 庄/闲全额退回（旧口径）
  }
  if (zone === result?.outcome) return Math.round(amount * BC_ODDS[zone]);
  return 0;
}

/**
 * 风控敞口：三种结果下庄家净输（派彩-总注，分），对子按双对同时命中最坏情形计。
 * 庄胜 .95B-P-T+10BP+10PP；闲胜 -B+P-T+10BP+10PP；和局 7T+10BP+10PP。
 */
export function baccaratExposuresCents(totals) {
  const b = Number(totals?.banker || 0);
  const p = Number(totals?.player || 0);
  const t = Number(totals?.tie || 0);
  const pairs = 10 * (Number(totals?.bankerPair || 0) + Number(totals?.playerPair || 0));
  return {
    banker: Math.round(0.95 * b - p - t + pairs),
    player: Math.round(-b + p - t + pairs),
    tie: Math.round(7 * t + pairs),
  };
}
export function baccaratWorstExposureCents(totals) {
  const e = baccaratExposuresCents(totals);
  return Math.max(e.banker, e.player, e.tie);
}
export function baccaratZoneRemainingCents(totals, exposureCapCents) {
  const e = baccaratExposuresCents(totals);
  const cap = Number(exposureCapCents || 0);
  const worst = Math.max(e.banker, e.player, e.tie);
  const room = Math.max(0, cap - worst);
  return {
    banker: Math.max(0, Math.floor(room / 0.95)),
    player: room,
    tie: Math.max(0, Math.floor(room / 7)),
    bankerPair: Math.max(0, Math.floor(room / 10)),
    playerPair: Math.max(0, Math.floor(room / 10)),
  };
}

function err(status, code, message) {
  return { status, body: { ok: false, code, message } };
}
function ok(body) {
  return { status: 200, body: { ok: true, ...body } };
}
function publicBet(row) {
  return {
    id: row.id,
    roundNo: Number(row.round_no),
    zone: row.zone,
    zoneName: ZONE_NAMES[row.zone],
    amountCents: Number(row.amount_cents),
    status: row.status,
    payoutCents: row.payout_cents === null || row.payout_cents === undefined ? null : Number(row.payout_cents),
    createdAt: Number(row.created_at),
  };
}
function roundResultOf(row) {
  try {
    return JSON.parse(row?.result_json || "{}");
  } catch {
    return {};
  }
}

/** 懒创建当前局：洗牌后按标准补牌规则预定整局牌面落库；并发插入只有一个生效。 */
export async function ensureBaccaratRound(db, roundNo, now, randomInt = secureRandomInt) {
  await ensureBaccaratSchema(db);
  const existing = await db.prepare("SELECT * FROM baccarat_rounds WHERE round_no = ?").bind(roundNo).first();
  if (existing) return existing;
  const settled = settleBaccarat({}, shuffledDeck(randomInt));
  const result = {
    game: "baccarat",
    live: true,
    roundNo,
    playerCards: settled.playerCards,
    bankerCards: settled.bankerCards,
    playerPoint: settled.playerPoint,
    bankerPoint: settled.bankerPoint,
    playerPair: settled.playerPair,
    bankerPair: settled.bankerPair,
    natural: settled.natural,
    outcome: settled.outcome,
    outcomeName: settled.outcomeName,
    winKeys: settled.winKeys,
  };
  const start = baccaratRoundStartMs(roundNo);
  await db
    .prepare(
      `INSERT INTO baccarat_rounds
        (round_no, result_json, outcome, player_point, banker_point, player_pair, banker_pair,
         status, cycle_started_at, betting_ends_at, reveal_at, settle_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)
       ON CONFLICT(round_no) DO NOTHING`,
    )
    .bind(roundNo, JSON.stringify(result), settled.outcome, settled.playerPoint, settled.bankerPoint,
      settled.playerPair ? 1 : 0, settled.bankerPair ? 1 : 0,
      start, start + BC_BETTING_MS, start + BC_REVEAL_OFFSET_MS, start + BC_SETTLE_OFFSET_MS, now)
    .run();
  return db.prepare("SELECT * FROM baccarat_rounds WHERE round_no = ?").bind(roundNo).first();
}

/** 庄家当日（上海日期）净额，与龙虎共用 house_banker_ledger，排除标记已结算。 */
let bacHouseNetCache = { key: "", value: 0, expiresAt: 0 };
export async function baccaratHouseDailyNetCents(db, now, cached = false) {
  const { start, end } = shanghaiDateBounds(shanghaiDateKey(now));
  if (cached && bacHouseNetCache.key === String(start) && bacHouseNetCache.expiresAt > now)
    return bacHouseNetCache.value;
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(delta_cents), 0) AS net FROM house_banker_ledger
       WHERE created_at >= ? AND created_at < ?
         AND (detail_json IS NULL OR (detail_json NOT LIKE '%"settlement":true%'
              AND detail_json NOT LIKE '%"botGift":true%'
              AND detail_json NOT LIKE '%"botBoost":true%'))`,
    )
    .bind(start, end)
    .first();
  const net = Number(row?.net || 0);
  if (cached) bacHouseNetCache = { key: String(start), value: net, expiresAt: now + 20000 };
  return net;
}

async function settleOneRound(db, round, now) {
  const roundNo = Number(round.round_no);
  const claimId = randomId("bcclaim_");
  const claimed = await db
    .prepare(
      `UPDATE baccarat_rounds SET status = 'settling', claim_id = ?, claim_at = ?
       WHERE round_no = ? AND (status = 'open' OR (status = 'settling' AND claim_at < ?))`,
    )
    .bind(claimId, now, roundNo, now - BC_CLAIM_TIMEOUT_MS)
    .run();
  if (changes(claimed) !== 1) return false;

  const result = roundResultOf(round);
  const betsResult = await db
    .prepare("SELECT * FROM baccarat_bets WHERE round_no = ? AND status IN ('active','paid') ORDER BY created_at, id")
    .bind(roundNo)
    .all();
  const bets = betsResult?.results || [];
  const byUser = new Map();
  let totalBetCents = 0;
  let totalPayoutCents = 0;
  for (const bet of bets) {
    const amount = Number(bet.amount_cents);
    const payout = baccaratPayoutCents(bet.zone, amount, result);
    totalBetCents += amount;
    totalPayoutCents += payout;
    if (!byUser.has(bet.user_id)) byUser.set(bet.user_id, { bets: [], betCents: 0, payoutCents: 0, betsCents: {} });
    const entry = byUser.get(bet.user_id);
    entry.bets.push({ ...bet, payout });
    entry.betCents += amount;
    entry.payoutCents += payout;
    entry.betsCents[bet.zone] = (entry.betsCents[bet.zone] || 0) + amount;
  }

  // 每用户一个原子 batch：game_rounds 占位 → live 场馆派彩 → applied → ledger → bets paid。
  for (const [userId, entry] of byUser) {
    const requestId = `bclive-${roundNo}-${userId}`;
    const ledgerId = `bclive-payout-${roundNo}-${userId}`;
    const roundResult = {
      ...result,
      betsCents: entry.betsCents,
      totalBetCents: entry.betCents,
      payoutCents: entry.payoutCents,
      winCents: entry.payoutCents,
    };
    const statements = [
      db.prepare(
        `INSERT INTO game_rounds
          (request_id, user_id, game, bet_cents, win_cents, delta_cents,
           balance_after_cents, status, applied, result_json, created_at, updated_at)
         VALUES (?, ?, 'baccarat', ?, ?, ?, NULL, 'pending', 0, ?, ?, ?)
         ON CONFLICT(request_id) DO NOTHING`,
      ).bind(requestId, userId, entry.betCents, entry.payoutCents, entry.payoutCents - entry.betCents,
        JSON.stringify(roundResult), now, now),
      db.prepare(
        `UPDATE users SET last_round_id = ?, updated_at = ?
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = users.id
             AND applied = 0 AND status = 'pending')`,
      ).bind(requestId, now, userId, requestId),
      db.prepare(
        `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE user_id = ? AND venue = 'live'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (
             SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = ?
               AND applied = 0 AND status = 'pending')`,
      ).bind(entry.payoutCents, now, userId, userId, requestId, requestId, userId),
      db.prepare(
        `UPDATE game_rounds SET applied = 1, status = 'applied',
           balance_after_cents = (SELECT balance_cents FROM venue_wallets WHERE user_id = ? AND venue = 'live'),
           updated_at = ?
         WHERE request_id = ? AND user_id = ? AND applied = 0 AND status = 'pending'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)`,
      ).bind(userId, now, requestId, userId, userId, requestId),
    ];
    if (entry.payoutCents > 0) {
      statements.push(
        db.prepare(
          `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
           SELECT ?, ?, 'baccarat', ?, balance_cents, ?, ?, ? FROM venue_wallets
           WHERE user_id = ? AND venue = 'live'
             AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
             AND EXISTS (SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = ? AND applied = 1)
           ON CONFLICT(id) DO NOTHING`,
        ).bind(ledgerId, userId, entry.payoutCents, requestId,
          JSON.stringify({
            live: true, venue: "live", roundNo, outcome: result.outcome, outcomeName: result.outcomeName,
            playerPoint: result.playerPoint, bankerPoint: result.bankerPoint,
            totalBetCents: entry.betCents, payoutCents: entry.payoutCents,
            note: `百家乐直播桌第${roundNo}局派彩`,
          }),
          now, userId, userId, requestId, requestId, userId),
      );
    }
    for (const bet of entry.bets) {
      statements.push(
        db.prepare(
          `UPDATE baccarat_bets SET status = 'paid', payout_cents = ?, updated_at = ?
           WHERE id = ? AND status = 'active'
             AND EXISTS (SELECT 1 FROM game_rounds WHERE request_id = ? AND applied = 1)`,
        ).bind(bet.payout, now, bet.id, requestId),
      );
    }
    await ensureVenueWallet(db, userId, "live");
    await db.batch(statements);
  }

  // 庄家待结算入 house_banker（同龙虎）+ 标记 settled 同一 batch；空局不写庄家账。
  const deltaCents = totalBetCents - totalPayoutCents;
  const houseLedgerId = `house:bclive:${roundNo}`;
  const finalStatements = [];
  if (totalBetCents > 0) {
    finalStatements.push(
      db.prepare(
        `UPDATE house_banker
         SET balance_cents = balance_cents + ?,
             total_income_cents = total_income_cents + ?,
             total_payout_cents = total_payout_cents + ?,
             updated_at = ?
         WHERE id = 1
           AND NOT EXISTS (SELECT 1 FROM house_banker_ledger WHERE id = ?)
           AND EXISTS (SELECT 1 FROM baccarat_rounds WHERE round_no = ? AND status = 'settling' AND claim_id = ?)`,
      ).bind(deltaCents, Math.max(0, deltaCents), Math.max(0, -deltaCents), now, houseLedgerId, roundNo, claimId),
      db.prepare(
        `INSERT INTO house_banker_ledger (id, room_id, hand_no, delta_cents, balance_after_cents, detail_json, created_at)
         SELECT ?, 'bclive', ?, ?, balance_cents, ?, ? FROM house_banker
         WHERE id = 1 AND EXISTS (SELECT 1 FROM baccarat_rounds WHERE round_no = ? AND status = 'settling' AND claim_id = ?)
         ON CONFLICT(id) DO NOTHING`,
      ).bind(houseLedgerId, roundNo, deltaCents,
        JSON.stringify({
          live: true, game: "baccarat", roundNo, outcome: result.outcome,
          totalBetCents, totalPayoutCents,
          humanDeltaCents: deltaCents, botDeltaCents: 0,
        }),
        now, roundNo, claimId),
    );
  }
  finalStatements.push(
    db.prepare(
      `UPDATE baccarat_rounds SET status = 'settled', settled_at = ?, total_bet_cents = ?,
         total_payout_cents = ?, claim_id = NULL, claim_at = NULL
       WHERE round_no = ? AND status = 'settling' AND claim_id = ?
         AND (? = 0 OR EXISTS (SELECT 1 FROM house_banker_ledger WHERE id = ?))`,
    ).bind(now, totalBetCents, totalPayoutCents, roundNo, claimId, totalBetCents, houseLedgerId),
  );
  await db.batch(finalStatements);
  return true;
}

export async function settleDueBaccaratRounds(db, now, limit = BC_SETTLE_BATCH_LIMIT) {
  await ensureBaccaratSchema(db);
  const due = await db
    .prepare(
      `SELECT * FROM baccarat_rounds
       WHERE status IN ('open','settling') AND settle_at <= ?
       ORDER BY round_no ASC LIMIT ?`,
    )
    .bind(now, limit)
    .all();
  let settled = 0;
  for (const round of due?.results || []) {
    if (await settleOneRound(db, round, now)) settled += 1;
  }
  return settled;
}

/** 伪真人人机展示注（只展示不入账、不进敞口/限额）：固定档案、不规则时机金额、按真实牌面结算展示。 */
export function baccaratDisplayBets(roundNo, result = null, offsetMs = Infinity, opts = {}) {
  const startMs = BC_EPOCH_MS + (Number(roundNo) - 1) * BC_CYCLE_MS;
  const picked = pickRoundBots("baccarat", roundNo, startMs, 80, 200, opts);
  const bets = [];
  picked.forEach(({ profile, stakeMult }, i) => {
    const rng = botRng(`bc-bot:${roundNo}:${profile.id}`);
    const placedOffsetMs = botPlacedOffsetMs(rng, BC_BETTING_MS);
    const zone = botPickZone(rng, profile, [
      { key: "banker", weight: 44, biasSign: 1 },
      { key: "player", weight: 42, biasSign: -1 },
      { key: "tie", weight: 6, biasSign: 0 },
      { key: "bankerPair", weight: 4, biasSign: 0 },
      { key: "playerPair", weight: 4, biasSign: 0 },
    ]);
    const amountCents = botStakeCents(rng, profile, stakeMult);
    bets.push({
      id: `display-bc-${roundNo}-${i}`, roundNo, zone,
      zoneName: ZONE_NAMES[zone], amountCents, placedOffsetMs,
      status: result ? "paid" : "active",
      payoutCents: result ? baccaratPayoutCents(zone, amountCents, result) : null,
      ...botPublic(profile), display: true,
    });
    if (rng() < 0.08) {
      const side = rng() < 0.6 ? (zone === "banker" ? "bankerPair" : "playerPair") : "tie";
      const hedge = Math.max(1000, Math.round(amountCents * 0.15 / 100) * 100);
      bets.push({
        id: `display-bc-${roundNo}-${i}h`, roundNo, zone: side,
        zoneName: ZONE_NAMES[side], amountCents: hedge,
        placedOffsetMs: Math.min(BC_BETTING_MS - 300, placedOffsetMs + 700 + Math.floor(rng() * 2400)),
        status: result ? "paid" : "active",
        payoutCents: result ? baccaratPayoutCents(side, hedge, result) : null,
        ...botPublic(profile), display: true,
      });
    }
  });
  const full = bets.filter((b) => b.placedOffsetMs <= offsetMs)
    .sort((a, b) => b.placedOffsetMs - a.placedOffsetMs);
  const top = botDisplayTop50(full); top.full = full;
  return top;
}

let bacRoadCache = { rows: null, expiresAt: 0 };
const bacLastMineCache = new Map();
async function buildState(db, user, now, roundRow) {
  const info = baccaratPhase(now);
  const roundNo = info.roundNo;
  const roadCached = bacRoadCache.rows && bacRoadCache.expiresAt > now;
  const [totalsResult, myBetsResult, roadResult, houseDailyNet, participantsResult] = await Promise.all([
    db.prepare(
      `SELECT zone, COALESCE(SUM(amount_cents),0) AS amount, COUNT(DISTINCT user_id) AS people
       FROM baccarat_bets WHERE round_no = ? AND status IN ('active','paid') GROUP BY zone`,
    ).bind(roundNo).all(),
    user ? db.prepare("SELECT * FROM baccarat_bets WHERE round_no = ? AND user_id = ? ORDER BY created_at, id")
      .bind(roundNo, user.id).all() : Promise.resolve({ results: [] }),
    roadCached ? Promise.resolve({ results: bacRoadCache.rows })
      : db.prepare(
          `SELECT round_no, outcome, player_point, banker_point, player_pair, banker_pair
           FROM baccarat_rounds WHERE status = 'settled' ORDER BY round_no DESC LIMIT 30`,
        ).all(),
    baccaratHouseDailyNetCents(db, now, true),
    db.prepare(
      "SELECT COUNT(DISTINCT user_id) AS people FROM baccarat_bets WHERE round_no = ? AND status IN ('active','paid')",
    ).bind(roundNo).first(),
  ]);

  const totals = { banker: 0, player: 0, tie: 0, bankerPair: 0, playerPair: 0 };
  const counts = { banker: 0, player: 0, tie: 0, bankerPair: 0, playerPair: 0 };
  for (const row of totalsResult?.results || []) {
    totals[row.zone] = Number(row.amount || 0);
    counts[row.zone] = Number(row.people || 0);
  }
  const myBets = (myBetsResult?.results || []).map(publicBet);
  const myTotals = { banker: 0, player: 0, tie: 0, bankerPair: 0, playerPair: 0 };
  for (const bet of myBets) {
    if (bet.status === "active" || bet.status === "paid") myTotals[bet.zone] += bet.amountCents;
  }

  if (!roadCached) bacRoadCache = { rows: roadResult?.results || [], expiresAt: now + 15000 };
  const lastResult = (roadResult?.results || [])[0] || null;
  // 路单：近 30 局已结算结果（升序），含点数与对子标记供前端画路。
  const road = (roadResult?.results || [])
    .map((row) => ({
      roundNo: Number(row.round_no),
      outcome: row.outcome,
      playerPoint: Number(row.player_point),
      bankerPoint: Number(row.banker_point),
      playerPair: Boolean(row.player_pair),
      bankerPair: Boolean(row.banker_pair),
    }))
    .reverse();

  let lastSettled = null;
  const lastMineKey = lastResult && user ? `${lastResult.round_no}:${user.id}` : "";
  if (lastResult && bacLastMineCache.has(lastMineKey)) {
    lastSettled = bacLastMineCache.get(lastMineKey);
  } else if (lastResult && user) {
    const mine = await db
      .prepare(
        `SELECT COALESCE(SUM(amount_cents),0) AS bet, COALESCE(SUM(payout_cents),0) AS payout
         FROM baccarat_bets WHERE round_no = ? AND user_id = ? AND status = 'paid'`,
      )
      .bind(Number(lastResult.round_no), user.id)
      .first();
    const mineByZone = await db
      .prepare(
        `SELECT zone, COALESCE(SUM(amount_cents),0) AS amount FROM baccarat_bets
         WHERE round_no = ? AND user_id = ? AND status = 'paid' GROUP BY zone`,
      )
      .bind(Number(lastResult.round_no), user.id)
      .all();
    const myTotalsByZone = { banker: 0, player: 0, tie: 0, bankerPair: 0, playerPair: 0 };
    for (const row of mineByZone?.results || []) myTotalsByZone[row.zone] = Number(row.amount || 0);
    lastSettled = {
      roundNo: Number(lastResult.round_no),
      outcome: lastResult.outcome,
      outcomeName: OUTCOME_NAMES[lastResult.outcome],
      myBetCents: Number(mine?.bet || 0),
      myPayoutCents: Number(mine?.payout || 0),
      myTotalsByZone,
    };
    if (bacLastMineCache.size > 500) bacLastMineCache.clear();
    bacLastMineCache.set(lastMineKey, lastSettled);
  }

  if (!lastSettled && lastResult) lastSettled = { roundNo: Number(lastResult.round_no), outcome: lastResult.outcome, outcomeName: OUTCOME_NAMES[lastResult.outcome] };
  const fullResult = roundRow ? roundResultOf(roundRow) : null;
  const outcomeRevealed = Boolean(fullResult && info.offsetMs >= BC_OUTCOME_OFFSET_MS);
  const result = outcomeRevealed ? fullResult : null;
  // 渐进下发：每张牌在各自翻牌时刻前800ms下发，客户端先填牌面再翻，慢网络也只等牌背不白牌
  const partialCards = fullResult && info.offsetMs >= BC_REVEAL_OFFSET_MS ? {
    playerCards: fullResult.playerCards.slice(0, BC_CARD_REVEAL_OFFSETS.player.filter((t) => info.offsetMs >= t).length),
    bankerCards: fullResult.bankerCards.slice(0, BC_CARD_REVEAL_OFFSETS.banker.filter((t) => info.offsetMs >= t).length),
    playerDraw: info.offsetMs >= BC_DRAW_REVEAL_OFFSETS.player ? fullResult.playerCards.length > 2 : null,
    bankerDraw: info.offsetMs >= BC_DRAW_REVEAL_OFFSETS.banker ? fullResult.bankerCards.length > 2 : null,
  } : null;
  const housePaused = houseDailyNet <= -BC_HOUSE_DAILY_LOSS_LIMIT_CENTS;
  const botControl = await getBotControl(db);
  const displayBets = baccaratDisplayBets(roundNo, result, info.offsetMs,
    { enabled: botControl.enabled && botControl.games.baccarat, countScale: botControl.countScale });
  const displayFull = displayBets.full || displayBets;
  const displayTotals = { banker: 0, player: 0, tie: 0, bankerPair: 0, playerPair: 0 };
  const displayCounts = { banker: 0, player: 0, tie: 0, bankerPair: 0, playerPair: 0 };
  const displayPeople = {};
  for (const b of displayFull) {
    displayTotals[b.zone] += b.amountCents;
    (displayPeople[b.zone] ||= new Set()).add(b.botId);
  }
  for (const z of Object.keys(displayCounts)) displayCounts[z] = displayPeople[z]?.size || 0;
  // 全桌总投注 = 真人 + 展示投注合并下发（玩家端只显示合并值，不拆分）；
  // 敞口/限额/庄家统计仍只用真人 totals 计算，不受合并显示影响。
  const tableTotals = {}, tableCounts = {};
  for (const z of Object.keys(totals)) {
    tableTotals[z] = totals[z] + displayTotals[z];
    tableCounts[z] = counts[z] + displayCounts[z];
  }
  const tableTotalCents = Object.values(tableTotals).reduce((a, b) => a + b, 0);
  const wallets = user ? await getWallets(db, user) : null;
  const risk = dtRiskTier(houseDailyNet);
  return {
    serverNow: now,
    roundNo,
    phase: info.phase,
    phaseEndsAt: info.phaseEndsAt,
    cycleStartedAt: info.cycleStartedAt,
    bettingEndsAt: info.bettingEndsAt,
    revealAt: info.revealAt,
    settleAt: info.settleAt,
    cycleEndsAt: info.cycleEndsAt,
    offsetMs: info.offsetMs,
    bettingOpen: info.phase === "betting" && !housePaused,
    totals,
    counts,
    tableTotals,
    tableCounts,
    tableTotalCents,
    displayBets,
    displayPeopleTotal: new Set(displayFull.map((b) => b.botId)).size,
    displayTotals,
    displayCounts,
    participants: {
      real: Number(participantsResult?.people || 0),
      display: new Set(displayFull.map((b) => b.botId)).size,
      total: Number(participantsResult?.people || 0) + new Set(displayFull.map((b) => b.botId)).size,
      unlimited: true,
    },
    myBets,
    myTotals,
    // 渐进下发已到翻牌前800ms的牌面；结果字段24.2s后才下发。
    cards: partialCards,
    playerPoint: result ? result.playerPoint : null,
    bankerPoint: result ? result.bankerPoint : null,
    playerPair: result ? Boolean(result.playerPair) : null,
    bankerPair: result ? Boolean(result.bankerPair) : null,
    natural: result ? Boolean(result.natural) : null,
    outcome: result ? result.outcome : null,
    outcomeName: result ? result.outcomeName : null,
    winKeys: result ? result.winKeys : null,
    road,
    lastSettled,
    user: user ? { ...publicUser(user), wallets } : null,
    wallets,
    venue: "live",
    balanceCents: wallets ? wallets.venues.live.balanceCents : 0,
    limits: {
      minBetCents: BC_MIN_BET_CENTS,
      maxUserRoundCents: risk.maxUserCents,
      maxTableRoundCents: risk.maxTableCents,
      exposureCapCents: risk.exposureCapCents,
      riskTier: risk.tier,
      riskLabel: risk.label,
      houseDailyNetCents: houseDailyNet,
      zoneRemainingCents: baccaratZoneRemainingCents(totals, risk.exposureCapCents),
      exposuresCents: baccaratExposuresCents(totals),
      houseDailyLossLimitCents: BC_HOUSE_DAILY_LOSS_LIMIT_CENTS,
      housePaused,
      odds: BC_ODDS,
      cycleMs: BC_CYCLE_MS,
      bettingMs: BC_BETTING_MS,
      revealOffsetMs: BC_REVEAL_OFFSET_MS,
      settleOffsetMs: BC_SETTLE_OFFSET_MS,
    },
  };
}

function publicCacheKey(now) {
  const info = baccaratPhase(now);
  const cuts = [19000, 19600, 20200, 20800, 21200, 21800, 22200, 22800, BC_OUTCOME_OFFSET_MS];
  const seg = info.offsetMs < BC_BETTING_MS ? `b${Math.floor(info.offsetMs / 500)}`
    : `s${cuts.filter((t) => info.offsetMs >= t).length}`;
  return `bc-public-${info.roundNo}-${seg}`;
}
async function personalState(db, user, pub) {
  const [myRes, wallets] = await Promise.all([
    db.prepare("SELECT * FROM baccarat_bets WHERE round_no = ? AND user_id = ? ORDER BY created_at, id")
      .bind(pub.roundNo, user.id).all(),
    getWallets(db, user),
  ]);
  const myBets = (myRes?.results || []).map(publicBet);
  const myTotals = { banker: 0, player: 0, tie: 0, bankerPair: 0, playerPair: 0 };
  for (const bet of myBets) if (bet.status === "active" || bet.status === "paid") myTotals[bet.zone] += bet.amountCents;
  let lastSettled = pub.lastSettled || null;
  if (lastSettled) {
    const mine = await db.prepare(
      `SELECT COALESCE(SUM(amount_cents),0) AS bet, COALESCE(SUM(payout_cents),0) AS payout
       FROM baccarat_bets WHERE round_no = ? AND user_id = ? AND status = 'paid'`)
      .bind(lastSettled.roundNo, user.id).first();
    const byZone = await db.prepare(
      "SELECT zone, COALESCE(SUM(amount_cents),0) AS amount FROM baccarat_bets WHERE round_no = ? AND user_id = ? AND status = 'paid' GROUP BY zone")
      .bind(lastSettled.roundNo, user.id).all();
    const myTotalsByZone = { banker: 0, player: 0, tie: 0, bankerPair: 0, playerPair: 0 };
    for (const row of byZone?.results || []) myTotalsByZone[row.zone] = Number(row.amount || 0);
    lastSettled = { ...lastSettled, myBetCents: Number(mine?.bet || 0), myPayoutCents: Number(mine?.payout || 0), myTotalsByZone };
  }
  return { myBets, myTotals, lastSettled, user: { ...publicUser(user), wallets }, wallets,
    venue: "live", balanceCents: wallets.venues.live.balanceCents };
}
async function cachedState(db, user, now, roundRow) {
  const key = publicCacheKey(now);
  const cached = await edgeCacheGet(key);
  if (cached && cached.roundNo === baccaratPhase(now).roundNo) {
    return { ...cached, serverNow: now, offsetMs: now - cached.cycleStartedAt,
      ...(user ? await personalState(db, user, cached) : {}) };
  }
  const full = await buildState(db, user, now, roundRow);
  await edgeCachePut(key, publicStatePart(full), 1);
  return full;
}

async function handleBet(db, user, payload, now, roundRow, opts = {}) {
  const zone = String(payload?.zone || "");
  const amountCents = Number(payload?.amountCents);
  const requestId = String(payload?.requestId || "");
  if (!ZONES.includes(zone)) return err(400, "BAD_ZONE", "投注区域不正确");
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents % 100 !== 0) {
    return err(400, "BAD_AMOUNT", "投注金额必须是整元");
  }
  if (!validRequestId(requestId)) return err(400, "BAD_REQUEST", "请求编号不正确，请刷新后重试");
  const info = baccaratPhase(now);

  const existing = await db.prepare("SELECT * FROM baccarat_bets WHERE id = ?").bind(requestId).first();
  if (existing) {
    if (
      existing.user_id !== user.id ||
      existing.zone !== zone ||
      Number(existing.amount_cents) !== amountCents ||
      Number(existing.round_no) !== info.roundNo
    ) {
      return err(409, "REQUEST_CONFLICT", "请求编号冲突，请重试");
    }
    if (existing.status === "rejected") return err(409, "STATE_CONFLICT", "上一笔下注未成功，请重新下注");
    if (opts.skipState) return ok({ bet: publicBet(existing), duplicate: true });
    const state = await buildState(db, user, now, roundRow);
    return ok({ ...state, bet: publicBet(existing), duplicate: true });
  }

  const cgError = requireCgBound(user);
  if (cgError) {
    const body = await cgError.clone().json().catch(() => ({}));
    return { status: cgError.status, body };
  }
  if (info.phase !== "betting") return err(409, "BETTING_CLOSED", "本局已停止下注");
  const risk = dtRiskTier(await baccaratHouseDailyNetCents(db, now));
  if (amountCents > risk.maxUserCents) {
    return err(400, "BET_LIMIT_USER", `当前${risk.label}，单人单局投注不能超过 ¥${risk.maxUserCents / 100}`);
  }

  const { start: dayStart, end: dayEnd } = shanghaiDateBounds(shanghaiDateKey(now));
  const ledgerId = `bclive-bet-${requestId}`;
  await ensureVenueWallet(db, user.id, "live");
  // 原子 batch：守卫（live 场馆余额/单人上限/全桌上限/三结果敞口/庄家止损/下注窗口）
  // 在写时校验，并发下注不会超限或扣成负余额；ledger 守卫保证重复提交不重复扣款。
  // 敞口系数×100：庄胜 95B-100P-100T+1000BP+1000PP；闲胜 -100B+100P-100T+1000对；
  // 和局 700T+1000对。任一 > 100×敞口上限即拒注（不改牌）。
  const zoneSum = (z) =>
    `((SELECT COALESCE(SUM(amount_cents),0) FROM baccarat_bets WHERE round_no = ? AND status = 'active' AND zone = '${z}') + (CASE WHEN ? = '${z}' THEN ? ELSE 0 END))`;
  await db.batch([
    db.prepare(
      `INSERT INTO baccarat_bets (id, round_no, user_id, zone, amount_cents, status, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, 'active', ?, ?
       WHERE EXISTS (SELECT 1 FROM venue_wallets WHERE user_id = ? AND venue = 'live' AND balance_cents >= ?)
         AND EXISTS (SELECT 1 FROM baccarat_rounds WHERE round_no = ? AND status = 'open' AND betting_ends_at > ?)
         AND (SELECT COALESCE(SUM(amount_cents),0) FROM baccarat_bets
              WHERE round_no = ? AND user_id = ? AND status = 'active') + ? <= ?
         AND (SELECT COALESCE(SUM(amount_cents),0) FROM baccarat_bets
              WHERE round_no = ? AND status = 'active') + ? <= ?
         AND 95 * ${zoneSum("banker")} - 100 * ${zoneSum("player")} - 100 * ${zoneSum("tie")}
             + 1000 * ${zoneSum("bankerPair")} + 1000 * ${zoneSum("playerPair")} <= 100 * ?
         AND -100 * ${zoneSum("banker")} + 100 * ${zoneSum("player")} - 100 * ${zoneSum("tie")}
             + 1000 * ${zoneSum("bankerPair")} + 1000 * ${zoneSum("playerPair")} <= 100 * ?
         AND 700 * ${zoneSum("tie")} + 1000 * ${zoneSum("bankerPair")} + 1000 * ${zoneSum("playerPair")} <= 100 * ?
         AND (SELECT COALESCE(SUM(delta_cents),0) FROM house_banker_ledger
              WHERE created_at >= ? AND created_at < ?
                AND (detail_json IS NULL OR detail_json NOT LIKE '%"settlement":true%')) > ?
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, info.roundNo, user.id, zone, amountCents, now, now,
      user.id, amountCents,
      info.roundNo, now,
      info.roundNo, user.id, amountCents, risk.maxUserCents,
      info.roundNo, amountCents, risk.maxTableCents,
      info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, info.roundNo, zone, amountCents,
      info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, risk.exposureCapCents,
      info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, info.roundNo, zone, amountCents,
      info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, risk.exposureCapCents,
      info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, risk.exposureCapCents,
      dayStart, dayEnd, -BC_HOUSE_DAILY_LOSS_LIMIT_CENTS),
    db.prepare(
      `UPDATE users SET last_round_id = ?, updated_at = ?
       WHERE id = ?
         AND EXISTS (SELECT 1 FROM baccarat_bets WHERE id = ? AND user_id = users.id AND status = 'active')
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(ledgerId, now, user.id, requestId, ledgerId),
    db.prepare(
      `UPDATE venue_wallets SET balance_cents = balance_cents - ?, updated_at = ?
       WHERE user_id = ? AND venue = 'live' AND balance_cents >= ?
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM baccarat_bets WHERE id = ? AND user_id = ? AND status = 'active')
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(amountCents, now, user.id, amountCents, user.id, ledgerId, requestId, user.id, ledgerId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, ?, 'baccarat', ?, balance_cents, ?, ?, ? FROM venue_wallets
       WHERE user_id = ? AND venue = 'live'
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM baccarat_bets WHERE id = ? AND user_id = ? AND status = 'active')
       ON CONFLICT(id) DO NOTHING`,
    ).bind(ledgerId, user.id, -amountCents, requestId,
      JSON.stringify({
        live: true, venue: "live", roundNo: info.roundNo, zone, zoneName: ZONE_NAMES[zone],
        note: `百家乐直播桌第${info.roundNo}局下注（${ZONE_NAMES[zone]}）`,
      }),
      now, user.id, user.id, ledgerId, requestId, user.id),
  ]);

  const bet = await db.prepare("SELECT * FROM baccarat_bets WHERE id = ?").bind(requestId).first();
  if (!bet) {
    if ((await venueBalance(db, user.id, "live")) < amountCents) {
      return err(402, "INSUFFICIENT_BALANCE", venueInsufficientMessage("live"));
    }
    if ((await baccaratHouseDailyNetCents(db, now)) <= -BC_HOUSE_DAILY_LOSS_LIMIT_CENTS) {
      return err(409, "HOUSE_PAUSED", "庄家今日已达止损额度，暂停下注");
    }
    const sums = await db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN user_id = ? THEN amount_cents ELSE 0 END),0) AS mine,
                COALESCE(SUM(amount_cents),0) AS total
         FROM baccarat_bets WHERE round_no = ? AND status = 'active'`,
      )
      .bind(user.id, info.roundNo)
      .first();
    if (Number(sums?.mine || 0) + amountCents > risk.maxUserCents) {
      return err(400, "BET_LIMIT_USER", `当前${risk.label}，单人单局投注不能超过 ¥${risk.maxUserCents / 100}`);
    }
    if (Number(sums?.total || 0) + amountCents > risk.maxTableCents) {
      return err(400, "BET_LIMIT_TABLE", `当前${risk.label}，本局全桌投注已达上限 ¥${risk.maxTableCents / 100}`);
    }
    const zoneTotalsRes = await db
      .prepare(
        `SELECT zone, COALESCE(SUM(amount_cents),0) AS amount FROM baccarat_bets
         WHERE round_no = ? AND status = 'active' GROUP BY zone`,
      )
      .bind(info.roundNo)
      .all();
    const zoneTotals = { banker: 0, player: 0, tie: 0, bankerPair: 0, playerPair: 0 };
    for (const r of zoneTotalsRes?.results || []) zoneTotals[r.zone] = Number(r.amount || 0);
    zoneTotals[zone] += amountCents;
    if (baccaratWorstExposureCents(zoneTotals) > risk.exposureCapCents) {
      return err(400, "EXPOSURE_LIMIT", `${ZONE_NAMES[zone]}区已达风控上限（单局敞口 ¥${risk.exposureCapCents / 100}），请下注其他区域或等下一局`);
    }
    return err(409, "BETTING_CLOSED", "本局已停止下注");
  }
  if (bet.user_id !== user.id || bet.zone !== zone || Number(bet.amount_cents) !== amountCents) {
    return err(409, "REQUEST_CONFLICT", "请求编号冲突，请重试");
  }
  if (opts.skipState) return ok({ bet: publicBet(bet), duplicate: false });
  const state = await buildState(db, user, now, roundRow);
  return ok({ ...state, bet: publicBet(bet), duplicate: false });
}

/** 批量下注（重复/双倍前端可逐注调 bet，也可整批 betBatch）：逐笔原子守卫+幂等，部分成功逐笔结果。 */
async function handleBetBatch(db, user, payload, now, roundRow) {
  const bets = payload?.bets;
  if (!Array.isArray(bets) || bets.length === 0 || bets.length > BC_MAX_BATCH_BETS) {
    return err(400, "BAD_BATCH", `批量下注须为 1-${BC_MAX_BATCH_BETS} 笔`);
  }
  const seen = new Set();
  const results = [];
  let accepted = 0;
  for (const item of bets) {
    const zone = String(item?.zone || "");
    const amountCents = Number(item?.amountCents);
    const requestId = String(item?.requestId || "");
    let invalid = null;
    if (!ZONES.includes(zone)) invalid = ["BAD_ZONE", "投注区域不正确"];
    else if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents % 100 !== 0) invalid = ["BAD_AMOUNT", "投注金额必须是整元"];
    else if (!validRequestId(requestId)) invalid = ["BAD_REQUEST", "请求编号不正确，请刷新后重试"];
    else if (seen.has(requestId)) invalid = ["REQUEST_CONFLICT", "批量下注请求编号重复"];
    seen.add(requestId);
    if (invalid) {
      results.push({ requestId, ok: false, code: invalid[0], message: invalid[1] });
      continue;
    }
    const r = await handleBet(db, user, { zone, amountCents, requestId }, now, roundRow, { skipState: true });
    if (r.status === 200) {
      accepted += 1;
      results.push({ requestId, ok: true, bet: r.body.bet, duplicate: !!r.body.duplicate });
    } else {
      results.push({ requestId, ok: false, code: r.body.code || "BET_FAILED", message: r.body.message || "下注失败" });
    }
  }
  const state = await buildState(db, user, now, roundRow);
  return ok({ ...state, results, accepted });
}

async function handleCancel(db, user, payload, now, roundRow) {
  const betId = String(payload?.betId || "");
  const requestId = String(payload?.requestId || "");
  if (!validRequestId(betId) || !validRequestId(requestId)) {
    return err(400, "BAD_REQUEST", "请求编号不正确，请刷新后重试");
  }
  const info = baccaratPhase(now);
  const priorAction = await db.prepare("SELECT * FROM baccarat_action_requests WHERE id = ?").bind(requestId).first();
  if (priorAction) {
    if (priorAction.user_id !== user.id || priorAction.action !== "cancel" || priorAction.target_id !== betId) {
      return err(409, "REQUEST_CONFLICT", "请求编号冲突，请重试");
    }
    const bet = await db.prepare("SELECT * FROM baccarat_bets WHERE id = ?").bind(betId).first();
    const state = await buildState(db, user, now, roundRow);
    return ok({ ...state, bet: bet ? publicBet(bet) : null, refundCents: Number(priorAction.amount_cents || 0), duplicate: true });
  }
  const bet = await db.prepare("SELECT * FROM baccarat_bets WHERE id = ?").bind(betId).first();
  if (!bet || bet.user_id !== user.id) return err(404, "BET_NOT_FOUND", "下注记录不存在");
  if (bet.status === "cancelled") {
    const state = await buildState(db, user, now, roundRow);
    return ok({ ...state, bet: publicBet(bet), refundCents: Number(bet.amount_cents), duplicate: true });
  }
  if (Number(bet.round_no) !== info.roundNo || info.phase !== "betting" || bet.status !== "active") {
    return err(409, "BETTING_CLOSED", "本局已停止下注，不能取消");
  }
  const claimId = randomId("bccancel_");
  const ledgerId = `bclive-cancel-${betId}`;
  await ensureVenueWallet(db, user.id, "live");
  await db.batch([
    db.prepare(
      `INSERT INTO baccarat_action_requests (id, user_id, action, target_id, round_no, amount_cents, claim_id, created_at)
       SELECT ?, ?, 'cancel', ?, ?, amount_cents, ?, ? FROM baccarat_bets
       WHERE id = ? AND user_id = ? AND status = 'active' AND round_no = ?
         AND EXISTS (SELECT 1 FROM baccarat_rounds WHERE round_no = ? AND status = 'open' AND betting_ends_at > ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, user.id, betId, info.roundNo, claimId, now, betId, user.id, info.roundNo, info.roundNo, now),
    db.prepare(
      `UPDATE baccarat_bets SET status = 'cancelled', cancel_request_id = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND status = 'active'
         AND EXISTS (SELECT 1 FROM baccarat_action_requests WHERE id = ? AND claim_id = ?)`,
    ).bind(requestId, now, betId, user.id, requestId, claimId),
    db.prepare(
      `UPDATE users SET last_round_id = ?, updated_at = ?
       WHERE id = ?
         AND EXISTS (SELECT 1 FROM baccarat_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(ledgerId, now, user.id, betId, requestId, ledgerId),
    db.prepare(
      `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
       WHERE user_id = ? AND venue = 'live'
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM baccarat_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(Number(bet.amount_cents), now, user.id, user.id, ledgerId, betId, requestId, ledgerId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, ?, 'baccarat', ?, balance_cents, ?, ?, ? FROM venue_wallets
       WHERE user_id = ? AND venue = 'live'
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM baccarat_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(ledgerId, user.id, Number(bet.amount_cents), betId,
      JSON.stringify({
        live: true, venue: "live", roundNo: info.roundNo, zone: bet.zone, cancelled: true,
        note: `百家乐直播桌第${info.roundNo}局取消下注退款（${ZONE_NAMES[bet.zone]}）`,
      }),
      now, user.id, user.id, ledgerId, betId, requestId),
  ]);
  const after = await db.prepare("SELECT * FROM baccarat_bets WHERE id = ?").bind(betId).first();
  if (!after || after.status !== "cancelled") return err(409, "BETTING_CLOSED", "本局已停止下注，不能取消");
  const state = await buildState(db, user, now, roundRow);
  return ok({
    ...state,
    bet: publicBet(after),
    refundCents: Number(bet.amount_cents),
    duplicate: after.cancel_request_id !== requestId,
  });
}

async function handleCancelAll(db, user, payload, now, roundRow) {
  const requestId = String(payload?.requestId || "");
  if (!validRequestId(requestId)) return err(400, "BAD_REQUEST", "请求编号不正确，请刷新后重试");
  const info = baccaratPhase(now);
  const priorAction = await db.prepare("SELECT * FROM baccarat_action_requests WHERE id = ?").bind(requestId).first();
  if (priorAction) {
    if (
      priorAction.user_id !== user.id ||
      priorAction.action !== "cancelAll" ||
      Number(priorAction.round_no) !== info.roundNo
    ) {
      return err(409, "REQUEST_CONFLICT", "请求编号冲突，请重试");
    }
    const state = await buildState(db, user, now, roundRow);
    return ok({ ...state, cancelledBetIds: [], refundCents: Number(priorAction.amount_cents || 0), duplicate: true });
  }
  if (info.phase !== "betting") return err(409, "BETTING_CLOSED", "本局已停止下注，不能取消");
  const claimId = randomId("bccancelall_");
  const ledgerId = `bclive-cancelall-${requestId}`;
  await ensureVenueWallet(db, user.id, "live");
  await db.batch([
    db.prepare(
      `INSERT INTO baccarat_action_requests (id, user_id, action, target_id, round_no, amount_cents, claim_id, created_at)
       SELECT ?, ?, 'cancelAll', NULL, ?,
         (SELECT COALESCE(SUM(amount_cents),0) FROM baccarat_bets
          WHERE round_no = ? AND user_id = ? AND status = 'active'),
         ?, ?
       WHERE EXISTS (SELECT 1 FROM baccarat_rounds WHERE round_no = ? AND status = 'open' AND betting_ends_at > ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, user.id, info.roundNo, info.roundNo, user.id, claimId, now, info.roundNo, now),
    db.prepare(
      `UPDATE baccarat_bets SET status = 'cancelled', cancel_request_id = ?, updated_at = ?
       WHERE round_no = ? AND user_id = ? AND status = 'active'
         AND EXISTS (SELECT 1 FROM baccarat_action_requests WHERE id = ? AND claim_id = ?)`,
    ).bind(requestId, now, info.roundNo, user.id, requestId, claimId),
    db.prepare(
      `UPDATE users SET last_round_id = ?, updated_at = ?
       WHERE id = ?
         AND EXISTS (SELECT 1 FROM baccarat_action_requests WHERE id = ? AND claim_id = ?)
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(ledgerId, now, user.id, requestId, claimId, ledgerId),
    db.prepare(
      `UPDATE venue_wallets SET balance_cents = balance_cents + (
           SELECT COALESCE(SUM(amount_cents),0) FROM baccarat_bets
           WHERE cancel_request_id = ? AND status = 'cancelled'),
         updated_at = ?
       WHERE user_id = ? AND venue = 'live'
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM baccarat_action_requests WHERE id = ? AND claim_id = ?)
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(requestId, now, user.id, user.id, ledgerId, requestId, claimId, ledgerId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, ?, 'baccarat',
         (SELECT COALESCE(SUM(amount_cents),0) FROM baccarat_bets WHERE cancel_request_id = ? AND status = 'cancelled'),
         balance_cents, ?, ?, ? FROM venue_wallets
       WHERE user_id = ? AND venue = 'live'
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM baccarat_action_requests WHERE id = ? AND claim_id = ?)
         AND (SELECT COALESCE(SUM(amount_cents),0) FROM baccarat_bets
              WHERE cancel_request_id = ? AND status = 'cancelled') > 0
       ON CONFLICT(id) DO NOTHING`,
    ).bind(ledgerId, user.id, requestId, requestId,
      JSON.stringify({
        live: true, venue: "live", roundNo: info.roundNo, cancelled: true, cancelAll: true,
        note: `百家乐直播桌第${info.roundNo}局取消全部下注退款`,
      }),
      now, user.id, user.id, ledgerId, requestId, claimId, requestId),
  ]);
  const action = await db.prepare("SELECT * FROM baccarat_action_requests WHERE id = ?").bind(requestId).first();
  if (!action || action.claim_id !== claimId) {
    const state = await buildState(db, user, now, roundRow);
    return ok({ ...state, cancelledBetIds: [], refundCents: Number(action?.amount_cents || 0), duplicate: true });
  }
  const cancelled = await db
    .prepare("SELECT id FROM baccarat_bets WHERE cancel_request_id = ? AND status = 'cancelled' ORDER BY created_at, id")
    .bind(requestId)
    .all();
  const state = await buildState(db, user, now, roundRow);
  return ok({
    ...state,
    cancelledBetIds: (cancelled?.results || []).map((row) => row.id),
    refundCents: Number(action.amount_cents || 0),
    duplicate: false,
  });
}

/** 核心处理（可注入时钟/随机供测试）。user 为 users 表行；返回 { status, body }。 */
export async function handleBaccarat(db, user, payload, now = Date.now(), randomInt = secureRandomInt) {
  await ensureBaccaratSchema(db);
  const freshUser = user?.id ? await getUserById(db, user.id) : null;
  if (!freshUser) return err(401, "UNAUTHORIZED", "请先登录账号");
  const action = String(payload?.action || "");
  if (!["state", "bet", "betBatch", "cancel", "cancelAll"].includes(action)) {
    return err(400, "BAD_ACTION", "操作类型不正确");
  }
  const info = baccaratPhase(now);
  const roundRow = await ensureBaccaratRound(db, info.roundNo, now, randomInt);
  await settleDueBaccaratRounds(db, now);
  const currentRow =
    (await db.prepare("SELECT * FROM baccarat_rounds WHERE round_no = ?").bind(info.roundNo).first()) || roundRow;

  if ((action === "bet" || action === "betBatch") && requireNotBanned(freshUser)) {
    const e = requireNotBanned(freshUser);
    return err(403, "BANNED", JSON.parse(await e.text()).message);
  }
  if (action === "state") return ok(await cachedState(db, freshUser, now, currentRow));
  const result = action === "bet" ? await handleBet(db, freshUser, payload, now, currentRow)
    : action === "betBatch" ? await handleBetBatch(db, freshUser, payload, now, currentRow)
    : action === "cancel" ? await handleCancel(db, freshUser, payload, now, currentRow)
    : await handleCancelAll(db, freshUser, payload, now, currentRow);
  if (result?.body?.roundNo) await edgeCachePut(publicCacheKey(now), publicStatePart(result.body), 1);
  return result;
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  try {
    const payload = await parseJsonBody(request);
    const action = String(payload?.action || "");
    if (action === "state") { const g = publicApiGuard(request, "baccarat-state"); if (g) return g; }
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    if (action === "bet" || action === "betBatch") {
      if (!(await checkRateLimit(env.DB, request, "baccarat-bet", 120, 60 * 1000, user.id))) {
        return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
      }
    } else if (action === "cancel" || action === "cancelAll") {
      if (!(await checkRateLimit(env.DB, request, "baccarat-cancel", 60, 60 * 1000, user.id))) {
        return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
      }
    }
    const { status, body } = await handleBaccarat(env.DB, user, payload, Date.now());
    return json(body, status);
  } catch (caught) {
    if (caught?.code && caught?.status) return apiError(caught.code, caught.message, caught.status);
    return apiError("SERVER_ERROR", "百家乐直播桌暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  if (url.searchParams.get("public") !== "1") return apiError("METHOD_NOT_ALLOWED", "请求方式不正确", 405);
  const guard = publicApiGuard(request, "baccarat-public");
  if (guard) return guard;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    const now = Date.now();
    const key = publicCacheKey(now);
    const cached = await edgeCacheGet(key);
    if (cached) return publicJson({ ok: true, ...cached, serverNow: now, offsetMs: now - cached.cycleStartedAt }, 1, true);
    await ensureBaccaratSchema(env.DB);
    const info = baccaratPhase(now);
    const roundRow = await ensureBaccaratRound(env.DB, info.roundNo, now);
    await settleDueBaccaratRounds(env.DB, now);
    const currentRow = (await env.DB.prepare("SELECT * FROM baccarat_rounds WHERE round_no = ?").bind(info.roundNo).first()) || roundRow;
    const pub = publicStatePart(await buildState(env.DB, null, now, currentRow));
    await edgeCachePut(key, pub, 1);
    return publicJson({ ok: true, ...pub }, 1, false);
  } catch { return apiError("SERVER_ERROR", "百家乐直播桌暂时不可用，请稍后再试", 500); }
}
