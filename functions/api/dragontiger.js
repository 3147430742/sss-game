// SSS娱乐龙虎斗直播桌：24 小时服务器时钟循环（30 秒一局），全桌同局。
// 周期：下注 15s(0-15) → 发牌开牌 10s(15-25) → 结算展示 5s(25-30)。
// 牌面懒创建落库；下注截止后龙牌22.6s/虎牌23.3s渐进下发（各自翻牌前800ms，杜绝白牌），结果24.8s下发。
// 结算懒触发（任何 state/bet 请求先结算到期局），玩家离线也自动派彩。
// 核心函数 handleDragonTiger(db, user, payload, now, randomInt) 可注入时钟/随机供测试；
// 生产入口 onRequestPost 只用 Date.now() 与 Web Crypto 随机，不留改时钟/牌面后门。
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
  getBotControl,
  getUserById,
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
  ensureVenueWallet,
  getWallets,
  venueBalance,
  venueInsufficientMessage,
} from "../_lib/shared.js";
import { makeCard, shuffledDeck } from "../_lib/cardgames-engine.js";
import { botDisplayTop50, botPickZone, botPlacedOffsetMs, botPublic, botRng, botStakeCents, pickRoundBots } from "../_lib/bots.js";
import { secureRandomInt } from "../_lib/slot-engine.js";

// epoch = 2027-01-01 00:00 Asia/Shanghai = UTC 2026-12-31T16:00:00Z
export const DT_EPOCH_MS = Date.UTC(2026, 11, 31, 16, 0, 0);
export const DT_CYCLE_MS = 30000;
export const DT_BETTING_MS = 15000;
export const DT_REVEAL_OFFSET_MS = 22600; // 龙牌面下发（翻龙23.4s前800ms）
export const DT_CARD_REVEAL_OFFSETS = { dragon: 22600, tiger: 23300 };
export const DT_OUTCOME_OFFSET_MS = 24800;
export const DT_SETTLE_OFFSET_MS = 25000;
export const DT_MAX_USER_ROUND_CENTS = 1000000; // 单人单局上限 ¥10,000
export const DT_MAX_TABLE_ROUND_CENTS = 10000000; // 全桌单局上限 ¥100,000（正常档）
export const DT_HOUSE_DAILY_LOSS_LIMIT_CENTS = 20000000; // 庄家单日净亏 ¥200,000 暂停下注
export const DT_MIN_BET_CENTS = 100; // 整元下注（自定义金额同样整元）
export const DT_MAX_BATCH_BETS = 24; // 单次批量下注上限（连点合并发送）
const DT_SETTLE_BATCH_LIMIT = 20;
const DT_CLAIM_TIMEOUT_MS = 60000;
const ZONES = ["dragon", "tie", "tiger"];
const ZONE_NAMES = { dragon: "龙", tie: "和", tiger: "虎" };
const OUTCOME_NAMES = { dragon: "龙胜", tie: "和局", tiger: "虎胜" };

/** 纯函数：由服务器时间推导局号与阶段。roundNo = floor((now-epoch)/30000)+1。 */
export function dtPhase(now) {
  const t = Number(now);
  const elapsed = t - DT_EPOCH_MS;
  const cycleIndex = Math.floor(elapsed / DT_CYCLE_MS);
  const offsetMs = elapsed - cycleIndex * DT_CYCLE_MS;
  const cycleStartedAt = DT_EPOCH_MS + cycleIndex * DT_CYCLE_MS;
  const phase = offsetMs < DT_BETTING_MS ? "betting" : offsetMs < DT_SETTLE_OFFSET_MS ? "opening" : "settling";
  const phaseEndsAt =
    cycleStartedAt + (phase === "betting" ? DT_BETTING_MS : phase === "opening" ? DT_SETTLE_OFFSET_MS : DT_CYCLE_MS);
  return {
    roundNo: cycleIndex + 1,
    offsetMs,
    phase,
    cycleStartedAt,
    phaseEndsAt,
    bettingEndsAt: cycleStartedAt + DT_BETTING_MS,
    revealAt: cycleStartedAt + DT_REVEAL_OFFSET_MS,
    settleAt: cycleStartedAt + DT_SETTLE_OFFSET_MS,
    cycleEndsAt: cycleStartedAt + DT_CYCLE_MS,
    revealed: offsetMs >= DT_REVEAL_OFFSET_MS,
  };
}

export function dtRoundStartMs(roundNo) {
  return DT_EPOCH_MS + (Number(roundNo) - 1) * DT_CYCLE_MS;
}

export function dtOutcome(dragonRank, tigerRank) {
  if (Number(dragonRank) > Number(tigerRank)) return "dragon";
  if (Number(tigerRank) > Number(dragonRank)) return "tiger";
  return "tie";
}

/** 单注派彩（含本金）：龙/虎胜赔 1.95；和局 tie 赔 8、龙/虎退一半。 */
export function dtPayoutCents(zone, amountCents, outcome) {
  const amount = Number(amountCents || 0);
  if (outcome === "tie") {
    if (zone === "tie") return amount * 8;
    return Math.round(amount / 2);
  }
  if (zone === outcome) return Math.round((amount * 195) / 100);
  return 0;
}

/** 风控：三种结果下庄家净输（派彩-总注，分）。龙胜 .95D-T-Tie；虎胜 .95T-D-Tie；
    和局 -.5D-.5T+7Tie。任一结果净输不得超过当前敞口上限（基础 ¥40,000，分级动态）。 */
export function dtExposuresCents(totals) {
  const d = Number(totals?.dragon || 0);
  const t = Number(totals?.tiger || 0);
  const tie = Number(totals?.tie || 0);
  return {
    dragon: Math.round(0.95 * d - t - tie),
    tiger: Math.round(0.95 * t - d - tie),
    tie: Math.round(-0.5 * d - 0.5 * t + 7 * tie),
  };
}
export function dtWorstExposureCents(totals) {
  const e = dtExposuresCents(totals);
  return Math.max(e.dragon, e.tiger, e.tie);
}
/** 各区按敞口推导的剩余可下额度（约数，服务端守卫为准）。 */
export function dtZoneRemainingCents(totals, exposureCapCents) {
  const e = dtExposuresCents(totals);
  const cap = Number(exposureCapCents || 0);
  return {
    dragon: Math.max(0, Math.floor((cap - e.dragon) / 0.95)),
    tiger: Math.max(0, Math.floor((cap - e.tiger) / 0.95)),
    tie: Math.max(0, Math.floor((cap - e.tie) / 7)),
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
    amountCents: Number(row.amount_cents),
    status: row.status,
    payoutCents: row.payout_cents === null || row.payout_cents === undefined ? null : Number(row.payout_cents),
    createdAt: Number(row.created_at),
  };
}

/** 懒创建当前局：Web Crypto 洗牌取两张不重复牌落库；并发插入只有一个生效。 */
export async function ensureDtRound(db, roundNo, now, randomInt = secureRandomInt) {
  const existing = await db.prepare("SELECT * FROM dt_rounds WHERE round_no = ?").bind(roundNo).first();
  if (existing) return existing;
  const deck = shuffledDeck(randomInt);
  const dragon = deck[0];
  const tiger = deck[1];
  const start = dtRoundStartMs(roundNo);
  await db
    .prepare(
      `INSERT INTO dt_rounds
        (round_no, dragon_rank, dragon_suit, tiger_rank, tiger_suit, outcome, status,
         cycle_started_at, betting_ends_at, reveal_at, settle_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)
       ON CONFLICT(round_no) DO NOTHING`,
    )
    .bind(
      roundNo,
      dragon.rank,
      dragon.suit,
      tiger.rank,
      tiger.suit,
      dtOutcome(dragon.rank, tiger.rank),
      start,
      start + DT_BETTING_MS,
      start + DT_REVEAL_OFFSET_MS,
      start + DT_SETTLE_OFFSET_MS,
      now,
    )
    .run();
  return db.prepare("SELECT * FROM dt_rounds WHERE round_no = ?").bind(roundNo).first();
}

/** 庄家当日（上海日期）净额，排除后台“标记已结算”的 settlement 明细。 */
let dtHouseNetCache = { key: "", value: 0, expiresAt: 0 };
export async function dtHouseDailyNetCents(db, now, cached = false) {
  const { start, end } = shanghaiDateBounds(shanghaiDateKey(now));
  // D1 读优化：state 轮询走20秒缓存（当日庄家账本汇总不再每轮扫）；
  // 下注/敞口判定不传 cached，仍直读最新值。
  if (cached && dtHouseNetCache.key === String(start) && dtHouseNetCache.expiresAt > now)
    return dtHouseNetCache.value;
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
  if (cached) dtHouseNetCache = { key: String(start), value: net, expiresAt: now + 20000 };
  return net;
}

async function settleOneRound(db, round, now) {
  const roundNo = Number(round.round_no);
  const claimId = randomId("dtclaim_");
  const claimed = await db
    .prepare(
      `UPDATE dt_rounds SET status = 'settling', claim_id = ?, claim_at = ?
       WHERE round_no = ? AND (status = 'open' OR (status = 'settling' AND claim_at < ?))`,
    )
    .bind(claimId, now, roundNo, now - DT_CLAIM_TIMEOUT_MS)
    .run();
  if (changes(claimed) !== 1) return false; // 已被其他请求认领/结算

  const betsResult = await db
    .prepare("SELECT * FROM dt_bets WHERE round_no = ? AND status IN ('active','paid') ORDER BY created_at, id")
    .bind(roundNo)
    .all();
  const bets = betsResult?.results || [];
  const outcome = round.outcome;
  const dragonCard = makeCard(round.dragon_rank, round.dragon_suit);
  const tigerCard = makeCard(round.tiger_rank, round.tiger_suit);

  const byUser = new Map();
  let totalBetCents = 0;
  let totalPayoutCents = 0;
  for (const bet of bets) {
    const amount = Number(bet.amount_cents);
    const payout = dtPayoutCents(bet.zone, amount, outcome);
    totalBetCents += amount;
    totalPayoutCents += payout;
    if (!byUser.has(bet.user_id)) byUser.set(bet.user_id, { bets: [], betCents: 0, payoutCents: 0, betsCents: {} });
    const entry = byUser.get(bet.user_id);
    entry.bets.push({ ...bet, payout });
    entry.betCents += amount;
    entry.payoutCents += payout;
    entry.betsCents[bet.zone] = (entry.betsCents[bet.zone] || 0) + amount;
  }

  // 每用户一个原子 batch：game_rounds 占位 → 派彩 → 标记 applied → ledger → dt_bets paid。
  // request_id / ledger id 固定，claim 超时接管重跑也不会重复派彩。
  for (const [userId, entry] of byUser) {
    const requestId = `dtlive-${roundNo}-${userId}`;
    const ledgerId = `dtlive-payout-${roundNo}-${userId}`;
    const result = {
      game: "dragonTiger",
      live: true,
      roundNo,
      dragonCard,
      tigerCard,
      outcome,
      outcomeName: OUTCOME_NAMES[outcome],
      winKeys: outcome === "tie" ? ["tie"] : [outcome],
      betsCents: entry.betsCents,
      totalBetCents: entry.betCents,
      payoutCents: entry.payoutCents,
      winCents: entry.payoutCents,
    };
    const statements = [
      db
        .prepare(
          `INSERT INTO game_rounds
            (request_id, user_id, game, bet_cents, win_cents, delta_cents,
             balance_after_cents, status, applied, result_json, created_at, updated_at)
           VALUES (?, ?, 'dragonTiger', ?, ?, ?, NULL, 'pending', 0, ?, ?, ?)
           ON CONFLICT(request_id) DO NOTHING`,
        )
        .bind(requestId, userId, entry.betCents, entry.payoutCents, entry.payoutCents - entry.betCents,
          JSON.stringify(result), now, now),
      db
        .prepare(
          `UPDATE users SET last_round_id = ?, updated_at = ?
           WHERE id = ? AND EXISTS (
             SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = users.id
               AND applied = 0 AND status = 'pending')`,
        )
        .bind(requestId, now, userId, requestId),
      db
        .prepare(
          `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
           WHERE user_id = ? AND venue = 'live'
             AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
             AND EXISTS (
               SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = ?
                 AND applied = 0 AND status = 'pending')`,
        )
        .bind(entry.payoutCents, now, userId, userId, requestId, requestId, userId),
      db
        .prepare(
          `UPDATE game_rounds SET applied = 1, status = 'applied',
             balance_after_cents = (SELECT balance_cents FROM venue_wallets WHERE user_id = ? AND venue = 'live'), updated_at = ?
           WHERE request_id = ? AND user_id = ? AND applied = 0 AND status = 'pending'
             AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)`,
        )
        .bind(userId, now, requestId, userId, userId, requestId),
    ];
    if (entry.payoutCents > 0) {
      statements.push(
        db
          .prepare(
            `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
             SELECT ?, ?, 'dragonTiger', ?, balance_cents, ?, ?, ? FROM venue_wallets
             WHERE user_id = ? AND venue = 'live'
               AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
               AND EXISTS (SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = ? AND applied = 1)
             ON CONFLICT(id) DO NOTHING`,
          )
          .bind(ledgerId, userId, entry.payoutCents, requestId,
            JSON.stringify({
              live: true, venue: "live", roundNo, outcome, outcomeName: OUTCOME_NAMES[outcome],
              totalBetCents: entry.betCents, payoutCents: entry.payoutCents,
              note: `龙虎斗直播桌第${roundNo}局派彩`,
            }),
            now, userId, userId, requestId, requestId, userId),
      );
    }
    for (const bet of entry.bets) {
      statements.push(
        db
          .prepare(
            `UPDATE dt_bets SET status = 'paid', payout_cents = ?, updated_at = ?
             WHERE id = ? AND status = 'active'
               AND EXISTS (SELECT 1 FROM game_rounds WHERE request_id = ? AND applied = 1)`,
          )
          .bind(bet.payout, now, bet.id, requestId),
      );
    }
    await ensureVenueWallet(db, userId, "live");
    await db.batch(statements);
  }

  // 庄家记账 + 标记 settled 同一 batch；空局不写庄家账。
  const deltaCents = totalBetCents - totalPayoutCents;
  const houseLedgerId = `house:dtlive:${roundNo}`;
  const finalStatements = [];
  if (totalBetCents > 0) {
    finalStatements.push(
      db
        .prepare(
          `UPDATE house_banker
           SET balance_cents = balance_cents + ?,
               total_income_cents = total_income_cents + ?,
               total_payout_cents = total_payout_cents + ?,
               updated_at = ?
           WHERE id = 1
             AND NOT EXISTS (SELECT 1 FROM house_banker_ledger WHERE id = ?)
             AND EXISTS (SELECT 1 FROM dt_rounds WHERE round_no = ? AND status = 'settling' AND claim_id = ?)`,
        )
        .bind(deltaCents, Math.max(0, deltaCents), Math.max(0, -deltaCents), now, houseLedgerId, roundNo, claimId),
      db
        .prepare(
          `INSERT INTO house_banker_ledger (id, room_id, hand_no, delta_cents, balance_after_cents, detail_json, created_at)
           SELECT ?, 'dtlive', ?, ?, balance_cents, ?, ? FROM house_banker
           WHERE id = 1 AND EXISTS (SELECT 1 FROM dt_rounds WHERE round_no = ? AND status = 'settling' AND claim_id = ?)
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(houseLedgerId, roundNo, deltaCents,
          JSON.stringify({
            live: true, venue: "live", roundNo, outcome,
            totalBetCents, totalPayoutCents,
            humanDeltaCents: deltaCents, botDeltaCents: 0,
          }),
          now, roundNo, claimId),
    );
  }
  finalStatements.push(
    db
      .prepare(
        `UPDATE dt_rounds SET status = 'settled', settled_at = ?, total_bet_cents = ?,
           total_payout_cents = ?, claim_id = NULL, claim_at = NULL
         WHERE round_no = ? AND status = 'settling' AND claim_id = ?
           AND (? = 0 OR EXISTS (SELECT 1 FROM house_banker_ledger WHERE id = ?))`,
      )
      .bind(now, totalBetCents, totalPayoutCents, roundNo, claimId, totalBetCents, houseLedgerId),
  );
  await db.batch(finalStatements);
  return true;
}

/** 懒结算所有到期未结算局（当前局 offset>=25s 及更早），单次上限 20 局。 */
export async function settleDueDtRounds(db, now, limit = DT_SETTLE_BATCH_LIMIT) {
  const due = await db
    .prepare(
      `SELECT * FROM dt_rounds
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

/** 伪真人人机展示注（只展示不入账、不进敞口/限额）：固定档案、不规则时机金额、按真实结果结算展示。 */
export function dtDisplayBets(roundNo, outcome = null, offsetMs = Infinity, opts = {}) {
  const startMs = dtRoundStartMs(roundNo);
  const picked = pickRoundBots("dragonTiger", roundNo, startMs, 80, 200, opts);
  const bets = [];
  picked.forEach(({ profile, stakeMult }, i) => {
    const rng = botRng(`dt-bot:${roundNo}:${profile.id}`);
    const placedOffsetMs = botPlacedOffsetMs(rng, DT_BETTING_MS);
    const zone = botPickZone(rng, profile, [
      { key: "dragon", weight: 46, biasSign: 1 },
      { key: "tiger", weight: 46, biasSign: -1 },
      { key: "tie", weight: 8, biasSign: 0 },
    ]);
    const amountCents = botStakeCents(rng, profile, stakeMult);
    bets.push({
      id: `display-dt-${roundNo}-${i}`, roundNo, zone,
      zoneName: ZONE_NAMES[zone], amountCents, placedOffsetMs,
      status: outcome ? "paid" : "active",
      payoutCents: outcome ? dtPayoutCents(zone, amountCents, outcome) : null,
      ...botPublic(profile), display: true,
    });
    if (rng() < 0.07) {
      const other = zone === "dragon" ? "tiger" : "dragon";
      const hedge = Math.max(1000, Math.round(amountCents * 0.3 / 100) * 100);
      bets.push({
        id: `display-dt-${roundNo}-${i}h`, roundNo, zone: other,
        zoneName: ZONE_NAMES[other], amountCents: hedge,
        placedOffsetMs: Math.min(DT_BETTING_MS - 300, placedOffsetMs + 900 + Math.floor(rng() * 2600)),
        status: outcome ? "paid" : "active",
        payoutCents: outcome ? dtPayoutCents(other, hedge, outcome) : null,
        ...botPublic(profile), display: true,
      });
    }
  });
  const full = bets.filter((b) => b.placedOffsetMs <= offsetMs)
    .sort((a, b) => b.placedOffsetMs - a.placedOffsetMs);
  const top = botDisplayTop50(full); top.full = full; // 总注/人数按全量聚合，列表只下发Top50
  return top;
}

let dtRoadCache = { rows: null, expiresAt: 0 };
const dtLastMineCache = new Map();
async function buildState(db, user, now, roundRow) {
  const info = dtPhase(now);
  const roundNo = info.roundNo;
  const roadCached = dtRoadCache.rows && dtRoadCache.expiresAt > now;
  const [totalsResult, myBetsResult, roadResult, houseDailyNet, participantsResult] = await Promise.all([
    db
      .prepare(
        `SELECT zone, COALESCE(SUM(amount_cents),0) AS amount, COUNT(DISTINCT user_id) AS people
         FROM dt_bets WHERE round_no = ? AND status IN ('active','paid') GROUP BY zone`,
      )
      .bind(roundNo)
      .all(),
    user ? db
      .prepare("SELECT * FROM dt_bets WHERE round_no = ? AND user_id = ? ORDER BY created_at, id")
      .bind(roundNo, user.id)
      .all() : Promise.resolve({ results: [] }),
    roadCached ? Promise.resolve({ results: dtRoadCache.rows })
      : db.prepare(
          "SELECT round_no, outcome FROM dt_rounds WHERE status = 'settled' ORDER BY round_no DESC LIMIT 30",
        ).all(),
    dtHouseDailyNetCents(db, now, true),
    // 本局参与人数（真人去重）；龙虎斗不设参与人数上限，只保留全桌金额/敞口限额。
    db
      .prepare(
        "SELECT COUNT(DISTINCT user_id) AS people FROM dt_bets WHERE round_no = ? AND status IN ('active','paid')",
      )
      .bind(roundNo)
      .first(),
  ]);

  const totals = { dragon: 0, tie: 0, tiger: 0 };
  const counts = { dragon: 0, tie: 0, tiger: 0 };
  for (const row of totalsResult?.results || []) {
    totals[row.zone] = Number(row.amount || 0);
    counts[row.zone] = Number(row.people || 0);
  }
  const myBets = (myBetsResult?.results || []).map(publicBet);
  const myTotals = { dragon: 0, tie: 0, tiger: 0 };
  for (const bet of myBets) {
    if (bet.status === "active" || bet.status === "paid") myTotals[bet.zone] += bet.amountCents;
  }

  if (!roadCached) dtRoadCache = { rows: roadResult?.results || [], expiresAt: now + 15000 };
  const lastResult = (roadResult?.results || [])[0] || null;
  // 路单只含已落库已结算局（无人观看的局不落库，可能跳号），按局号升序。
  const road = (roadResult?.results || [])
    .map((row) => ({ roundNo: Number(row.round_no), outcome: row.outcome }))
    .reverse();

  let lastSettled = null;
  const lastMineKey = lastResult && user ? `${lastResult.round_no}:${user.id}` : "";
  if (lastResult && dtLastMineCache.has(lastMineKey)) {
    lastSettled = dtLastMineCache.get(lastMineKey);
  } else if (lastResult && user) {
    const mine = await db
      .prepare(
        `SELECT COALESCE(SUM(amount_cents),0) AS bet, COALESCE(SUM(payout_cents),0) AS payout
         FROM dt_bets WHERE round_no = ? AND user_id = ? AND status = 'paid'`,
      )
      .bind(Number(lastResult.round_no), user.id)
      .first();
    const mineByZone = await db
      .prepare(
        `SELECT zone, COALESCE(SUM(amount_cents),0) AS amount FROM dt_bets
         WHERE round_no = ? AND user_id = ? AND status = 'paid' GROUP BY zone`,
      )
      .bind(Number(lastResult.round_no), user.id)
      .all();
    const myTotalsByZone = { dragon: 0, tie: 0, tiger: 0 };
    for (const row of mineByZone?.results || []) myTotalsByZone[row.zone] = Number(row.amount || 0);
    lastSettled = {
      roundNo: Number(lastResult.round_no),
      outcome: lastResult.outcome,
      outcomeName: OUTCOME_NAMES[lastResult.outcome],
      myBetCents: Number(mine?.bet || 0),
      myPayoutCents: Number(mine?.payout || 0),
      myTotalsByZone,
    };
    if (dtLastMineCache.size > 500) dtLastMineCache.clear();
    dtLastMineCache.set(lastMineKey, lastSettled);
  }

  if (!lastSettled && lastResult) lastSettled = { roundNo: Number(lastResult.round_no), outcome: lastResult.outcome, outcomeName: OUTCOME_NAMES[lastResult.outcome] };
  const wallets = user ? await getWallets(db, user) : null;
  const outcomeRevealed = Boolean(roundRow && info.offsetMs >= DT_OUTCOME_OFFSET_MS);
  const partialCards = roundRow && info.offsetMs >= DT_REVEAL_OFFSET_MS ? {
    dragon: info.offsetMs >= DT_CARD_REVEAL_OFFSETS.dragon ? makeCard(roundRow.dragon_rank, roundRow.dragon_suit) : null,
    tiger: info.offsetMs >= DT_CARD_REVEAL_OFFSETS.tiger ? makeCard(roundRow.tiger_rank, roundRow.tiger_suit) : null,
  } : null;
  const housePaused = houseDailyNet <= -DT_HOUSE_DAILY_LOSS_LIMIT_CENTS;
  const botControl = await getBotControl(db);
  const displayBets = dtDisplayBets(roundNo, outcomeRevealed ? roundRow.outcome : null, info.offsetMs,
    { enabled: botControl.enabled && botControl.games.dragonTiger, countScale: botControl.countScale });
  const displayFull = displayBets.full || displayBets;
  const displayTotals = { dragon: 0, tie: 0, tiger: 0 };
  const displayCounts = { dragon: 0, tie: 0, tiger: 0 };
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
  const displayRecent = lastResult
    ? (dtDisplayBets(Number(lastResult.round_no), lastResult.outcome, Infinity,
        { enabled: botControl.enabled && botControl.games.dragonTiger, countScale: botControl.countScale }).full || [])
      .sort((a, b) => b.payoutCents - a.payoutCents).slice(0, 8)
    : [];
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
    // 参与人数含人机展示人数；unlimited=true 表示人数无上限（金额/敞口限额仍生效）。
    participants: {
      real: Number(participantsResult?.people || 0),
      display: new Set(displayFull.map((b) => b.botId)).size,
      total: Number(participantsResult?.people || 0) + new Set(displayFull.map((b) => b.botId)).size,
      unlimited: true,
    },
    displayRecent,
    myBets,
    myTotals,
    // 渐进下发牌面（翻牌前800ms）；结果24.8s后下发。
    cards: partialCards,
    outcome: outcomeRevealed ? roundRow.outcome : null,
    outcomeName: outcomeRevealed ? OUTCOME_NAMES[roundRow.outcome] : null,
    road,
    lastSettled,
    user: user ? { ...publicUser(user), wallets } : null,
    wallets,
    venue: "live",
    balanceCents: wallets ? wallets.venues.live.balanceCents : 0,
    limits: {
      minBetCents: DT_MIN_BET_CENTS,
      maxUserRoundCents: dtRiskTier(houseDailyNet).maxUserCents,
      maxTableRoundCents: dtRiskTier(houseDailyNet).maxTableCents,
      exposureCapCents: dtRiskTier(houseDailyNet).exposureCapCents,
      riskTier: dtRiskTier(houseDailyNet).tier,
      riskLabel: dtRiskTier(houseDailyNet).label,
      houseDailyNetCents: houseDailyNet,
      zoneRemainingCents: dtZoneRemainingCents(totals, dtRiskTier(houseDailyNet).exposureCapCents),
      exposuresCents: dtExposuresCents(totals),
      houseDailyLossLimitCents: DT_HOUSE_DAILY_LOSS_LIMIT_CENTS,
      housePaused,
      odds: { dragon: 1.95, tie: 8, tiger: 1.95 },
      cycleMs: DT_CYCLE_MS,
      bettingMs: DT_BETTING_MS,
      revealOffsetMs: DT_REVEAL_OFFSET_MS,
      settleOffsetMs: DT_SETTLE_OFFSET_MS,
    },
  };
}

// 边缘缓存命中时只直读个人部分（我的下注/上局我的结算/钱包），公开部分共享。
// 缓存键按翻牌时刻分段：下注期500ms桶，之后每段公开数据不变，牌面准时下发不延迟不提前。
function publicCacheKey(now) {
  const info = dtPhase(now);
  const seg = info.offsetMs < DT_BETTING_MS ? `b${Math.floor(info.offsetMs / 500)}`
    : info.offsetMs < DT_CARD_REVEAL_OFFSETS.dragon ? "deal"
    : info.offsetMs < DT_CARD_REVEAL_OFFSETS.tiger ? "dragon"
    : info.offsetMs < DT_OUTCOME_OFFSET_MS ? "tiger" : "result";
  return `dt-public-${info.roundNo}-${seg}`;
}
async function personalState(db, user, pub) {
  const [myRes, wallets] = await Promise.all([
    db.prepare("SELECT * FROM dt_bets WHERE round_no = ? AND user_id = ? ORDER BY created_at, id")
      .bind(pub.roundNo, user.id).all(),
    getWallets(db, user),
  ]);
  const myBets = (myRes?.results || []).map(publicBet);
  const myTotals = { dragon: 0, tie: 0, tiger: 0 };
  for (const bet of myBets) if (bet.status === "active" || bet.status === "paid") myTotals[bet.zone] += bet.amountCents;
  let lastSettled = pub.lastSettled || null;
  if (lastSettled) {
    const mine = await db.prepare(
      `SELECT COALESCE(SUM(amount_cents),0) AS bet, COALESCE(SUM(payout_cents),0) AS payout
       FROM dt_bets WHERE round_no = ? AND user_id = ? AND status = 'paid'`)
      .bind(lastSettled.roundNo, user.id).first();
    const byZone = await db.prepare(
      "SELECT zone, COALESCE(SUM(amount_cents),0) AS amount FROM dt_bets WHERE round_no = ? AND user_id = ? AND status = 'paid' GROUP BY zone")
      .bind(lastSettled.roundNo, user.id).all();
    const myTotalsByZone = { dragon: 0, tie: 0, tiger: 0 };
    for (const row of byZone?.results || []) myTotalsByZone[row.zone] = Number(row.amount || 0);
    lastSettled = { ...lastSettled, myBetCents: Number(mine?.bet || 0), myPayoutCents: Number(mine?.payout || 0), myTotalsByZone };
  }
  return { myBets, myTotals, lastSettled, user: { ...publicUser(user), wallets }, wallets,
    venue: "live", balanceCents: wallets.venues.live.balanceCents };
}
async function cachedState(db, user, now, roundRow) {
  const key = publicCacheKey(now);
  const cached = await edgeCacheGet(key);
  if (cached && cached.roundNo === dtPhase(now).roundNo) {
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
  const info = dtPhase(now);

  const existing = await db.prepare("SELECT * FROM dt_bets WHERE id = ?").bind(requestId).first();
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
  const risk = dtRiskTier(await dtHouseDailyNetCents(db, now));
  if (amountCents > risk.maxUserCents) {
    return err(400, "BET_LIMIT_USER", `当前${risk.label}，单人单局投注不能超过 ¥${risk.maxUserCents / 100}`);
  }

  const { start: dayStart, end: dayEnd } = shanghaiDateBounds(shanghaiDateKey(now));
  const ledgerId = `dtlive-bet-${requestId}`;
  await ensureVenueWallet(db, user.id, "live");
  // 原子 batch：守卫（余额/单人上限/全桌上限/庄家止损/下注窗口）在写时校验，
  // 并发下注不会超限或扣成负余额；ledger 存在性守卫保证重复提交不重复扣款。
  await db.batch([
    db
      .prepare(
        `INSERT INTO dt_bets (id, round_no, user_id, zone, amount_cents, status, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, 'active', ?, ?
         WHERE EXISTS (SELECT 1 FROM venue_wallets WHERE user_id = ? AND venue = 'live' AND balance_cents >= ?)
           AND EXISTS (SELECT 1 FROM dt_rounds WHERE round_no = ? AND status = 'open' AND betting_ends_at > ?)
           AND (SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets
                WHERE round_no = ? AND user_id = ? AND status = 'active') + ? <= ?
           AND (SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets
                WHERE round_no = ? AND status = 'active') + ? <= ?
           AND 95 * ((SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets WHERE round_no = ? AND status = 'active' AND zone = 'dragon') + (CASE WHEN ? = 'dragon' THEN ? ELSE 0 END)) - 100 * ((SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets WHERE round_no = ? AND status = 'active' AND zone = 'tiger') + (CASE WHEN ? = 'tiger' THEN ? ELSE 0 END)) - 100 * ((SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets WHERE round_no = ? AND status = 'active' AND zone = 'tie') + (CASE WHEN ? = 'tie' THEN ? ELSE 0 END)) <= 100 * ?
           AND 95 * ((SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets WHERE round_no = ? AND status = 'active' AND zone = 'tiger') + (CASE WHEN ? = 'tiger' THEN ? ELSE 0 END)) - 100 * ((SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets WHERE round_no = ? AND status = 'active' AND zone = 'dragon') + (CASE WHEN ? = 'dragon' THEN ? ELSE 0 END)) - 100 * ((SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets WHERE round_no = ? AND status = 'active' AND zone = 'tie') + (CASE WHEN ? = 'tie' THEN ? ELSE 0 END)) <= 100 * ?
           AND -50 * ((SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets WHERE round_no = ? AND status = 'active' AND zone = 'dragon') + (CASE WHEN ? = 'dragon' THEN ? ELSE 0 END)) - 50 * ((SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets WHERE round_no = ? AND status = 'active' AND zone = 'tiger') + (CASE WHEN ? = 'tiger' THEN ? ELSE 0 END)) + 700 * ((SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets WHERE round_no = ? AND status = 'active' AND zone = 'tie') + (CASE WHEN ? = 'tie' THEN ? ELSE 0 END)) <= 100 * ?
           AND (SELECT COALESCE(SUM(delta_cents),0) FROM house_banker_ledger
                WHERE created_at >= ? AND created_at < ?
                  AND (detail_json IS NULL OR detail_json NOT LIKE '%"settlement":true%')) > ?
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(requestId, info.roundNo, user.id, zone, amountCents, now, now,
        user.id, amountCents,
        info.roundNo, now,
        info.roundNo, user.id, amountCents, risk.maxUserCents,
        info.roundNo, amountCents, risk.maxTableCents,
        info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, risk.exposureCapCents,
        info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, risk.exposureCapCents,
        info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, info.roundNo, zone, amountCents, risk.exposureCapCents,
        dayStart, dayEnd, -DT_HOUSE_DAILY_LOSS_LIMIT_CENTS),
    db
      .prepare(
        `UPDATE users SET last_round_id = ?, updated_at = ?
         WHERE id = ?
           AND EXISTS (SELECT 1 FROM dt_bets WHERE id = ? AND user_id = users.id AND status = 'active')
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(ledgerId, now, user.id, requestId, ledgerId),
    db
      .prepare(
        `UPDATE venue_wallets SET balance_cents = balance_cents - ?, updated_at = ?
         WHERE user_id = ? AND venue = 'live' AND balance_cents >= ?
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM dt_bets WHERE id = ? AND user_id = ? AND status = 'active')
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(amountCents, now, user.id, amountCents, user.id, ledgerId, requestId, user.id, ledgerId),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'dragonTiger', ?, balance_cents, ?, ?, ? FROM venue_wallets
         WHERE user_id = ? AND venue = 'live'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM dt_bets WHERE id = ? AND user_id = ? AND status = 'active')
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(ledgerId, user.id, -amountCents, requestId,
        JSON.stringify({
          live: true, venue: "live", roundNo: info.roundNo, zone, zoneName: ZONE_NAMES[zone],
          note: `龙虎斗直播桌第${info.roundNo}局下注（${ZONE_NAMES[zone]}）`,
        }),
        now, user.id, user.id, ledgerId, requestId, user.id),
  ]);

  const bet = await db.prepare("SELECT * FROM dt_bets WHERE id = ?").bind(requestId).first();
  if (!bet) {
    // 守卫拦截：查明原因返回明确错误码。
    if ((await venueBalance(db, user.id, "live")) < amountCents) {
      return err(402, "INSUFFICIENT_BALANCE", venueInsufficientMessage("live"));
    }
    if ((await dtHouseDailyNetCents(db, now)) <= -DT_HOUSE_DAILY_LOSS_LIMIT_CENTS) {
      return err(409, "HOUSE_PAUSED", "庄家今日已达止损额度，暂停下注");
    }
    const sums = await db
      .prepare(
        `SELECT COALESCE(SUM(CASE WHEN user_id = ? THEN amount_cents ELSE 0 END),0) AS mine,
                COALESCE(SUM(amount_cents),0) AS total
         FROM dt_bets WHERE round_no = ? AND status = 'active'`,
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
        `SELECT zone, COALESCE(SUM(amount_cents),0) AS amount FROM dt_bets
         WHERE round_no = ? AND status = 'active' GROUP BY zone`,
      )
      .bind(info.roundNo)
      .all();
    const zoneTotals = { dragon: 0, tie: 0, tiger: 0 };
    for (const r of zoneTotalsRes?.results || []) zoneTotals[r.zone] = Number(r.amount || 0);
    zoneTotals[zone] += amountCents;
    if (dtWorstExposureCents(zoneTotals) > risk.exposureCapCents) {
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

/**
 * 批量下注：连点合并为一次请求，逐笔走与单笔相同的原子守卫与幂等
 * （requestId 即 dt_bets.id，重复提交同一批不重复扣款）。
 * 部分成功时逐笔返回 results，前端只回滚失败笔；整批只构建一次 state。
 */
async function handleBetBatch(db, user, payload, now, roundRow) {
  const bets = payload?.bets;
  if (!Array.isArray(bets) || bets.length === 0 || bets.length > DT_MAX_BATCH_BETS) {
    return err(400, "BAD_BATCH", `批量下注须为 1-${DT_MAX_BATCH_BETS} 笔`);
  }
  const seen = new Set();
  const results = [];
  let accepted = 0;
  for (const item of bets) {
    // 逐笔校验：单笔不合法只回该笔失败，不拖垮整批（部分成功）。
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
    const r = await handleBet(
      db, user,
      { zone: String(item.zone), amountCents: Number(item.amountCents), requestId: String(item.requestId) },
      now, roundRow, { skipState: true },
    );
    if (r.status === 200) {
      accepted += 1;
      results.push({ requestId: String(item.requestId), ok: true, bet: r.body.bet, duplicate: !!r.body.duplicate });
    } else {
      results.push({
        requestId: String(item.requestId), ok: false,
        code: r.body.code || "BET_FAILED", message: r.body.message || "下注失败",
      });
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
  const info = dtPhase(now);
  const priorAction = await db.prepare("SELECT * FROM dt_action_requests WHERE id = ?").bind(requestId).first();
  if (priorAction) {
    if (priorAction.user_id !== user.id || priorAction.action !== "cancel" || priorAction.target_id !== betId) {
      return err(409, "REQUEST_CONFLICT", "请求编号冲突，请重试");
    }
    const bet = await db.prepare("SELECT * FROM dt_bets WHERE id = ?").bind(betId).first();
    const state = await buildState(db, user, now, roundRow);
    return ok({ ...state, bet: bet ? publicBet(bet) : null, refundCents: Number(priorAction.amount_cents || 0), duplicate: true });
  }
  const bet = await db.prepare("SELECT * FROM dt_bets WHERE id = ?").bind(betId).first();
  if (!bet || bet.user_id !== user.id) return err(404, "BET_NOT_FOUND", "下注记录不存在");
  if (bet.status === "cancelled") {
    const state = await buildState(db, user, now, roundRow);
    return ok({ ...state, bet: publicBet(bet), refundCents: Number(bet.amount_cents), duplicate: true });
  }
  if (Number(bet.round_no) !== info.roundNo || info.phase !== "betting" || bet.status !== "active") {
    return err(409, "BETTING_CLOSED", "本局已停止下注，不能取消");
  }
  const claimId = randomId("dtcancel_");
  const ledgerId = `dtlive-cancel-${betId}`;
  await ensureVenueWallet(db, user.id, "live");
  await db.batch([
    db
      .prepare(
        `INSERT INTO dt_action_requests (id, user_id, action, target_id, round_no, amount_cents, claim_id, created_at)
         SELECT ?, ?, 'cancel', ?, ?, amount_cents, ?, ? FROM dt_bets
         WHERE id = ? AND user_id = ? AND status = 'active' AND round_no = ?
           AND EXISTS (SELECT 1 FROM dt_rounds WHERE round_no = ? AND status = 'open' AND betting_ends_at > ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(requestId, user.id, betId, info.roundNo, claimId, now, betId, user.id, info.roundNo, info.roundNo, now),
    db
      .prepare(
        `UPDATE dt_bets SET status = 'cancelled', cancel_request_id = ?, updated_at = ?
         WHERE id = ? AND user_id = ? AND status = 'active'
           AND EXISTS (SELECT 1 FROM dt_action_requests WHERE id = ? AND claim_id = ?)`,
      )
      .bind(requestId, now, betId, user.id, requestId, claimId),
    db
      .prepare(
        `UPDATE users SET last_round_id = ?, updated_at = ?
         WHERE id = ?
           AND EXISTS (SELECT 1 FROM dt_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(ledgerId, now, user.id, betId, requestId, ledgerId),
    db
      .prepare(
        `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE user_id = ? AND venue = 'live'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM dt_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(Number(bet.amount_cents), now, user.id, user.id, ledgerId, betId, requestId, ledgerId),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'dragonTiger', ?, balance_cents, ?, ?, ? FROM venue_wallets
         WHERE user_id = ? AND venue = 'live'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM dt_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(ledgerId, user.id, Number(bet.amount_cents), betId,
        JSON.stringify({
          live: true, venue: "live", roundNo: info.roundNo, zone: bet.zone, zoneName: ZONE_NAMES[bet.zone], cancelled: true,
          note: `龙虎斗直播桌第${info.roundNo}局取消下注退款（${ZONE_NAMES[bet.zone]}）`,
        }),
        now, user.id, user.id, ledgerId, betId, requestId),
  ]);
  const after = await db.prepare("SELECT * FROM dt_bets WHERE id = ?").bind(betId).first();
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
  const info = dtPhase(now);
  const priorAction = await db.prepare("SELECT * FROM dt_action_requests WHERE id = ?").bind(requestId).first();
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
  const active = await db
    .prepare("SELECT id FROM dt_bets WHERE round_no = ? AND user_id = ? AND status = 'active' ORDER BY created_at, id")
    .bind(info.roundNo, user.id)
    .all();
  const activeIds = (active?.results || []).map((row) => row.id);
  const claimId = randomId("dtcancelall_");
  const ledgerId = `dtlive-cancelall-${requestId}`;
  await ensureVenueWallet(db, user.id, "live");
  await db.batch([
    db
      .prepare(
        `INSERT INTO dt_action_requests (id, user_id, action, target_id, round_no, amount_cents, claim_id, created_at)
         SELECT ?, ?, 'cancelAll', NULL, ?,
           (SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets
            WHERE round_no = ? AND user_id = ? AND status = 'active'),
           ?, ?
         WHERE EXISTS (SELECT 1 FROM dt_rounds WHERE round_no = ? AND status = 'open' AND betting_ends_at > ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(requestId, user.id, info.roundNo, info.roundNo, user.id, claimId, now, info.roundNo, now),
    db
      .prepare(
        `UPDATE dt_bets SET status = 'cancelled', cancel_request_id = ?, updated_at = ?
         WHERE round_no = ? AND user_id = ? AND status = 'active'
           AND EXISTS (SELECT 1 FROM dt_action_requests WHERE id = ? AND claim_id = ?)`,
      )
      .bind(requestId, now, info.roundNo, user.id, requestId, claimId),
    db
      .prepare(
        `UPDATE users SET last_round_id = ?, updated_at = ?
         WHERE id = ?
           AND EXISTS (SELECT 1 FROM dt_action_requests WHERE id = ? AND claim_id = ?)
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(ledgerId, now, user.id, requestId, claimId, ledgerId),
    db
      .prepare(
        `UPDATE venue_wallets SET balance_cents = balance_cents + (
             SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets
             WHERE cancel_request_id = ? AND status = 'cancelled'),
           updated_at = ?
         WHERE user_id = ? AND venue = 'live'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM dt_action_requests WHERE id = ? AND claim_id = ?)
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(requestId, now, user.id, user.id, ledgerId, requestId, claimId, ledgerId),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'dragonTiger',
           (SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets WHERE cancel_request_id = ? AND status = 'cancelled'),
           balance_cents, ?, ?, ? FROM venue_wallets
         WHERE user_id = ? AND venue = 'live'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM dt_action_requests WHERE id = ? AND claim_id = ?)
           AND (SELECT COALESCE(SUM(amount_cents),0) FROM dt_bets
                WHERE cancel_request_id = ? AND status = 'cancelled') > 0
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(ledgerId, user.id, requestId, requestId,
        JSON.stringify({
          live: true, venue: "live", roundNo: info.roundNo, cancelled: true, cancelAll: true,
          note: `龙虎斗直播桌第${info.roundNo}局取消全部下注退款`,
        }),
        now, user.id, user.id, ledgerId, requestId, claimId, requestId),
  ]);
  const action = await db.prepare("SELECT * FROM dt_action_requests WHERE id = ?").bind(requestId).first();
  if (!action || action.claim_id !== claimId) {
    const state = await buildState(db, user, now, roundRow);
    return ok({ ...state, cancelledBetIds: [], refundCents: Number(action?.amount_cents || 0), duplicate: true });
  }
  const cancelled = await db
    .prepare("SELECT id FROM dt_bets WHERE cancel_request_id = ? AND status = 'cancelled' ORDER BY created_at, id")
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

/**
 * 核心处理函数（可注入时钟/随机供测试）。
 * user 为 users 表行；返回 { status, body }。
 */
export async function handleDragonTiger(db, user, payload, now = Date.now(), randomInt = secureRandomInt) {
  await ensureSchema(db);
  const freshUser = user?.id ? await getUserById(db, user.id) : null;
  if (!freshUser) return err(401, "UNAUTHORIZED", "请先登录账号");
  const action = String(payload?.action || "");
  if (!["state", "bet", "betBatch", "cancel", "cancelAll"].includes(action)) {
    return err(400, "BAD_ACTION", "操作类型不正确");
  }
  const info = dtPhase(now);
  // 先懒创建当前局，再懒结算到期局（含当前局 offset>=25s 与更早未结算局）。
  const roundRow = await ensureDtRound(db, info.roundNo, now, randomInt);
  await settleDueDtRounds(db, now);
  const currentRow =
    (await db.prepare("SELECT * FROM dt_rounds WHERE round_no = ?").bind(info.roundNo).first()) || roundRow;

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
    if (action === "state") { const g = publicApiGuard(request, "dragontiger-state"); if (g) return g; }
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    // state 每秒轮询不限流；下注/取消限流防刷。
    if (action === "bet" || action === "betBatch") {
      if (!(await checkRateLimit(env.DB, request, "dragontiger-bet", 120, 60 * 1000, user.id))) {
        return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
      }
    } else if (action === "cancel" || action === "cancelAll") {
      if (!(await checkRateLimit(env.DB, request, "dragontiger-cancel", 60, 60 * 1000, user.id))) {
        return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
      }
    }
    const { status, body } = await handleDragonTiger(env.DB, user, payload, Date.now());
    return json(body, status);
  } catch (caught) {
    if (caught?.code && caught?.status) return apiError(caught.code, caught.message, caught.status);
    return apiError("SERVER_ERROR", "龙虎斗直播桌暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  if (url.searchParams.get("public") !== "1") return apiError("METHOD_NOT_ALLOWED", "请求方式不正确", 405);
  const guard = publicApiGuard(request, "dragontiger-public");
  if (guard) return guard;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    const now = Date.now();
    const key = publicCacheKey(now);
    const cached = await edgeCacheGet(key);
    if (cached) return publicJson({ ok: true, ...cached, serverNow: now, offsetMs: now - cached.cycleStartedAt }, 1, true);
    await ensureSchema(env.DB);
    const info = dtPhase(now);
    const roundRow = await ensureDtRound(env.DB, info.roundNo, now);
    await settleDueDtRounds(env.DB, now);
    const currentRow = (await env.DB.prepare("SELECT * FROM dt_rounds WHERE round_no = ?").bind(info.roundNo).first()) || roundRow;
    const pub = publicStatePart(await buildState(env.DB, null, now, currentRow));
    await edgeCachePut(key, pub, 1);
    return publicJson({ ok: true, ...pub }, 1, false);
  } catch { return apiError("SERVER_ERROR", "龙虎斗直播桌暂时不可用，请稍后再试", 500); }
}
