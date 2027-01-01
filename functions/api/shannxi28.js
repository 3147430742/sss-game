// SSS娱乐 shannxi28（陕西28）：玩法同加拿大28，24 小时服务器时钟不间断。
// 每期 60 秒：投注 40s（最后 5s 封盘提示）→ 开奖 10s（三球依次停）
//             → 结算展示 10s（50s 懒结算派彩）。期号按 epoch 确定性推导，
//             展示期号 = 上海日期 + 当日序号（每日 1440 期）。
// 公平性：seed = SHA256(服务器主密钥 + ":shannxi28:" + 期号)，投注期公布
//   hash = SHA256(seed)；结算后公布 seed，校验：SHA256(seed)=hash，
//   第 i 个号码 = parseInt(seed.slice(i*8,(i+1)*8),16) % 10（i=0,1,2）。
// 开奖前接口绝不下发号码/seed。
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
  ensureSchema,
  getSessionUser,
  getBotControl,
  getUserById,
  json,
  parseJsonBody,
  publicUser,
  randomId,
  requireCgBound,
  requireNotBanned,
  requireSameOrigin,
  sha256Hex,
  shanghaiDateBounds,
  shanghaiDateKey,
  validRequestId,
  ensureVenueWallet,
  getWallets,
  venueBalance,
  venueInsufficientMessage,
} from "../_lib/shared.js";
import { botDisplayTop50, botPlacedOffsetMs, botPublic, botRng, botStakeCents, pickRoundBots } from "../_lib/bots.js";

export const SX_EPOCH_MS = Date.UTC(2026, 11, 31, 16, 0, 0); // 2027-01-01 00:00 上海
export const SX_CYCLE_MS = 60000;
export const SX_BETTING_MS = 40000;
export const SX_DRAW_MS = 10000;
export const SX_SETTLE_OFFSET_MS = 50000;
export const SX_MAX_USER_CENTS = 1000000; // 单人单期 ¥10,000
export const SX_MAX_TABLE_CENTS = 10000000; // 全桌单期 ¥100,000
export const SX_HOUSE_DAILY_LOSS_LIMIT_CENTS = 20000000; // 庄家单日净亏 ¥200,000 暂停
export const SX_MAX_BATCH = 24;
const CLAIM_TIMEOUT_MS = 60000;

// 和值分布计数（3 个 0-9 之和，0-27），特码赔率 = 0.95/概率 = 950/计数。
export const SX_SUM_COUNTS = [
  1, 3, 6, 10, 15, 21, 28, 36, 45, 55, 63, 69, 73, 75,
  75, 73, 69, 63, 55, 45, 36, 28, 21, 15, 10, 6, 3, 1,
];
export function sxSumOdds(sum) {
  return Math.round((950 / SX_SUM_COUNTS[sum]) * 100) / 100;
}

export const SX_ODDS = {
  big: 1.95, small: 1.95, odd: 1.95, even: 1.95,
  bigOdd: 4.2, smallEven: 4.2, bigEven: 3.6, smallOdd: 3.6,
  extremeBig: 11, extremeSmall: 11,
  leopard: 90, pair: 3.4, straight: 19,
  dragon: 1.95, tiger: 1.95, tie: 8,
  middle: 1.70, side: 2.15,
  red: 2.85, green: 2.85, blue: 2.85,
};
for (let s = 0; s <= 27; s += 1) SX_ODDS[`sum${s}`] = sxSumOdds(s);

export const SX_ZONE_NAMES = {
  big: "大", small: "小", odd: "单", even: "双",
  bigOdd: "大单", smallEven: "小双", bigEven: "大双", smallOdd: "小单",
  extremeBig: "极大", extremeSmall: "极小",
  leopard: "豹子", pair: "对子", straight: "顺子",
  dragon: "龙", tiger: "虎", tie: "和",
  middle: "中", side: "边",
  red: "红波", green: "绿波", blue: "蓝波",
};
for (let s = 0; s <= 27; s += 1) SX_ZONE_NAMES[`sum${s}`] = `和值${s}`;

/** 纯函数：三号码属性。色波：和值 mod3（0红/1绿/2蓝），0/13/14/27 无波色。 */
export function sxAttrs(digits) {
  const [a, b, c] = digits.map(Number);
  const sum = a + b + c;
  const big = sum >= 14;
  const odd = sum % 2 === 1;
  const sorted = [a, b, c].sort((x, y) => x - y);
  const leopard = a === b && b === c;
  const pair = !leopard && (a === b || b === c || a === c);
  const straight = sorted[1] - sorted[0] === 1 && sorted[2] - sorted[1] === 1;
  const dragonTiger = a > c ? "dragon" : c > a ? "tiger" : "tie";
  const color = [0, 13, 14, 27].includes(sum) ? null
    : sum % 3 === 0 ? "red" : sum % 3 === 1 ? "green" : "blue";
  return {
    digits: [a, b, c], sum, big, odd,
    size: big ? "big" : "small",
    parity: odd ? "odd" : "even",
    combo: `${big ? "big" : "small"}${odd ? "Odd" : "Even"}`,
    extremeBig: sum >= 22, extremeSmall: sum <= 5,
    leopard, pair, straight, dragonTiger,
    middle: sum >= 10 && sum <= 17,
    color,
  };
}

export function sxZoneWins(zone, attrs) {
  switch (zone) {
    case "big": return attrs.big;
    case "small": return !attrs.big;
    case "odd": return attrs.odd;
    case "even": return !attrs.odd;
    case "bigOdd": case "smallEven": case "bigEven": case "smallOdd":
      return attrs.combo === zone;
    case "extremeBig": return attrs.extremeBig;
    case "extremeSmall": return attrs.extremeSmall;
    case "leopard": return attrs.leopard;
    case "pair": return attrs.pair;
    case "straight": return attrs.straight;
    case "dragon": case "tiger": case "tie": return attrs.dragonTiger === zone;
    case "middle": return attrs.middle;
    case "side": return !attrs.middle;
    case "red": case "green": case "blue": return attrs.color === zone;
    default: {
      const m = /^sum(\d{1,2})$/.exec(zone);
      return m ? attrs.sum === Number(m[1]) : false;
    }
  }
}

/** 单注派彩（含本金）：龙/虎开和退一半，其余中奖按赔率、未中 0。 */
export function sxPayoutCents(zone, amountCents, attrs) {
  const amount = Number(amountCents || 0);
  if ((zone === "dragon" || zone === "tiger") && attrs.dragonTiger === "tie") {
    return Math.round(amount / 2);
  }
  if (!sxZoneWins(zone, attrs)) return 0;
  return Math.round(amount * SX_ODDS[zone]);
}

/** 纯函数：服务器时间 → 期号/阶段/展示期号。 */
export function sxPhase(now) {
  const t = Number(now);
  const elapsed = t - SX_EPOCH_MS;
  const cycleIndex = Math.floor(elapsed / SX_CYCLE_MS);
  const offsetMs = elapsed - cycleIndex * SX_CYCLE_MS;
  const cycleStartedAt = SX_EPOCH_MS + cycleIndex * SX_CYCLE_MS;
  const phase = offsetMs < SX_BETTING_MS ? "betting"
    : offsetMs < SX_SETTLE_OFFSET_MS ? "drawing" : "settling";
  // 展示期号：上海日期 + 当日序号（cycleStartedAt 的上海日期）。
  const dateKey = shanghaiDateKey(cycleStartedAt);
  const { start: dayStart } = shanghaiDateBounds(dateKey);
  const seqInDay = Math.floor((cycleStartedAt - dayStart) / SX_CYCLE_MS) + 1;
  return {
    periodNo: cycleIndex + 1,
    issue: `${dateKey.replaceAll("-", "")}-${String(seqInDay).padStart(3, "0")}`,
    seqInDay,
    offsetMs,
    phase,
    cycleStartedAt,
    bettingEndsAt: cycleStartedAt + SX_BETTING_MS,
    drawEndsAt: cycleStartedAt + SX_SETTLE_OFFSET_MS,
    settleAt: cycleStartedAt + SX_SETTLE_OFFSET_MS,
    cycleEndsAt: cycleStartedAt + SX_CYCLE_MS,
    closingSoon: phase === "betting" && offsetMs >= SX_BETTING_MS - 5000,
    revealedCount: offsetMs < SX_BETTING_MS ? 0
      : offsetMs < SX_BETTING_MS + 3333 ? 1
        : offsetMs < SX_BETTING_MS + 6666 ? 2 : 3,
  };
}

export function sxPeriodStartMs(periodNo) {
  return SX_EPOCH_MS + (Number(periodNo) - 1) * SX_CYCLE_MS;
}

/** 纯函数：seed → 三号码（校验公式见文件头）。 */
export function sxDigitsFromSeed(seed) {
  return [0, 1, 2].map((i) => parseInt(String(seed).slice(i * 8, i * 8 + 8), 16) % 10);
}

function err(status, code, message) {
  return { status, body: { ok: false, code, message } };
}
function ok(body) {
  return { status: 200, body: { ok: true, ...body } };
}

const digitsCache = new Map();
async function deriveSeed(db, periodNo) {
  const row = await db.prepare("SELECT value FROM app_settings WHERE key = 'sx28_master_secret'").first();
  return sha256Hex(`${row?.value || ""}:shannxi28:${periodNo}`);
}
async function derivedDigits(db, periodNo) {
  if (digitsCache.has(periodNo)) return digitsCache.get(periodNo);
  const digits = sxDigitsFromSeed(await deriveSeed(db, periodNo));
  if (digitsCache.size > 5000) digitsCache.clear();
  digitsCache.set(periodNo, digits);
  return digits;
}

export async function ensureSxRound(db, periodNo, now) {
  const existing = await db.prepare("SELECT * FROM sx28_rounds WHERE period_no = ?").bind(periodNo).first();
  if (existing) return existing;
  const seed = await deriveSeed(db, periodNo);
  const [d1, d2, d3] = sxDigitsFromSeed(seed);
  const start = sxPeriodStartMs(periodNo);
  await db
    .prepare(
      `INSERT INTO sx28_rounds
        (period_no, seed, seed_hash, d1, d2, d3, status, cycle_started_at,
         betting_ends_at, settle_at, cycle_ends_at, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)
       ON CONFLICT(period_no) DO NOTHING`,
    )
    .bind(periodNo, seed, await sha256Hex(seed), d1, d2, d3, start,
      start + SX_BETTING_MS, start + SX_SETTLE_OFFSET_MS, start + SX_CYCLE_MS, now)
    .run();
  return db.prepare("SELECT * FROM sx28_rounds WHERE period_no = ?").bind(periodNo).first();
}

/** 庄家今日（上海）shannxi28 净额 = 已结算局流水-派彩。 */
let sxHouseNetCache = { key: "", value: 0, expiresAt: 0 };
export async function sxHouseDailyNetCents(db, now, cached = false) {
  const { start, end } = shanghaiDateBounds(shanghaiDateKey(now));
  if (cached && sxHouseNetCache.key === String(start) && sxHouseNetCache.expiresAt > now)
    return sxHouseNetCache.value;
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(bet_cents - win_cents),0) AS net FROM game_rounds
       WHERE game = 'shannxi28' AND applied = 1 AND created_at >= ? AND created_at < ?`,
    )
    .bind(start, end)
    .first();
  const net = Number(row?.net || 0);
  if (cached) sxHouseNetCache = { key: String(start), value: net, expiresAt: now + 20000 };
  return net;
}

async function settleSxRound(db, row, now) {
  const periodNo = Number(row.period_no);
  const claimId = randomId("sxclaim_");
  const claimed = await db
    .prepare(
      `UPDATE sx28_rounds SET status = 'settling', claim_id = ?, claim_at = ?
       WHERE period_no = ? AND settle_at <= ?
         AND (status = 'open' OR (status = 'settling' AND claim_at < ?))`,
    )
    .bind(claimId, now, periodNo, now, now - CLAIM_TIMEOUT_MS)
    .run();
  if (changes(claimed) !== 1) return false;
  const digits = [Number(row.d1), Number(row.d2), Number(row.d3)];
  const attrs = sxAttrs(digits);
  const betsRes = await db
    .prepare("SELECT * FROM sx28_bets WHERE period_no = ? AND status IN ('active','paid') ORDER BY created_at, id")
    .bind(periodNo)
    .all();
  const byUser = new Map();
  let totalBet = 0;
  let totalPayout = 0;
  for (const bet of betsRes?.results || []) {
    const payout = sxPayoutCents(bet.zone, bet.amount_cents, attrs);
    totalBet += Number(bet.amount_cents);
    totalPayout += payout;
    if (!byUser.has(bet.user_id)) byUser.set(bet.user_id, { bets: [], betCents: 0, payoutCents: 0, betsCents: {} });
    const entry = byUser.get(bet.user_id);
    entry.bets.push({ ...bet, payout });
    entry.betCents += Number(bet.amount_cents);
    entry.payoutCents += payout;
    entry.betsCents[bet.zone] = (entry.betsCents[bet.zone] || 0) + Number(bet.amount_cents);
  }
  for (const [userId, entry] of byUser) {
    const requestId = `sx28-${periodNo}-${userId}`;
    const ledgerId = `sx28-payout-${periodNo}-${userId}`;
    const result = {
      game: "shannxi28", venue: "lottery", periodNo, digits, sum: attrs.sum,
      combo: attrs.combo, color: attrs.color, dragonTiger: attrs.dragonTiger,
      betsCents: entry.betsCents, totalBetCents: entry.betCents,
      payoutCents: entry.payoutCents, winCents: entry.payoutCents,
    };
    const statements = [
      db.prepare(
        `INSERT INTO game_rounds
          (request_id, user_id, game, bet_cents, win_cents, delta_cents,
           balance_after_cents, status, applied, result_json, created_at, updated_at)
         VALUES (?, ?, 'shannxi28', ?, ?, ?, NULL, 'pending', 0, ?, ?, ?)
         ON CONFLICT(request_id) DO NOTHING`,
      ).bind(requestId, userId, entry.betCents, entry.payoutCents,
        entry.payoutCents - entry.betCents, JSON.stringify(result), now, now),
      db.prepare(
        `UPDATE users SET last_round_id = ?, updated_at = ?
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = users.id
             AND applied = 0 AND status = 'pending')`,
      ).bind(requestId, now, userId, requestId),
      db.prepare(
        `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE user_id = ? AND venue = 'lottery'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (
             SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = ?
               AND applied = 0 AND status = 'pending')`,
      ).bind(entry.payoutCents, now, userId, userId, requestId, requestId, userId),
      db.prepare(
        `UPDATE game_rounds SET applied = 1, status = 'applied',
           balance_after_cents = (SELECT balance_cents FROM venue_wallets WHERE user_id = ? AND venue = 'lottery'), updated_at = ?
         WHERE request_id = ? AND user_id = ? AND applied = 0 AND status = 'pending'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)`,
      ).bind(userId, now, requestId, userId, userId, requestId),
    ];
    if (entry.payoutCents > 0) {
      statements.push(db.prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'shannxi28', ?, balance_cents, ?, ?, ? FROM venue_wallets
         WHERE user_id = ? AND venue = 'lottery'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = ? AND applied = 1)
         ON CONFLICT(id) DO NOTHING`,
      ).bind(ledgerId, userId, entry.payoutCents, requestId,
        JSON.stringify({
          venue: "lottery", periodNo, digits, sum: attrs.sum,
          totalBetCents: entry.betCents, payoutCents: entry.payoutCents,
          note: `shannxi28第${periodNo}期派彩（${digits.join("+")}=${attrs.sum}）`,
        }),
        now, userId, userId, requestId, requestId, userId));
    }
    for (const bet of entry.bets) {
      statements.push(db.prepare(
        `UPDATE sx28_bets SET status = 'paid', payout_cents = ?, updated_at = ?
         WHERE id = ? AND status = 'active'
           AND EXISTS (SELECT 1 FROM game_rounds WHERE request_id = ? AND applied = 1)`,
      ).bind(bet.payout, now, bet.id, requestId));
    }
    await ensureVenueWallet(db, userId, "lottery");
    await db.batch(statements);
  }
  await db.prepare(
    `UPDATE sx28_rounds SET status = 'settled', settled_at = ?, total_bet_cents = ?,
       total_payout_cents = ?, claim_id = NULL, claim_at = NULL
     WHERE period_no = ? AND status = 'settling' AND claim_id = ?`,
  ).bind(now, totalBet, totalPayout, periodNo, claimId).run();
  return true;
}

export async function settleDueSxRounds(db, now, limit = 20) {
  const due = await db
    .prepare(
      `SELECT * FROM sx28_rounds
       WHERE status IN ('open','settling') AND settle_at <= ?
       ORDER BY period_no ASC LIMIT ?`,
    )
    .bind(now, limit)
    .all();
  let settled = 0;
  for (const row of due?.results || []) {
    if (await settleSxRound(db, row, now)) settled += 1;
  }
  return settled;
}

function publicBet(row) {
  return {
    id: row.id,
    periodNo: Number(row.period_no),
    zone: row.zone,
    zoneName: SX_ZONE_NAMES[row.zone] || row.zone,
    amountCents: Number(row.amount_cents),
    status: row.status,
    payoutCents: row.payout_cents === null || row.payout_cents === undefined ? null : Number(row.payout_cents),
    createdAt: Number(row.created_at),
  };
}

const SX_DISPLAY_ZONES = [
  "big","big","small","small","odd","odd","even","even",
  "bigOdd","smallEven","bigEven","smallOdd","middle","side",
  "dragon","tiger","red","green","blue","extremeBig","extremeSmall","pair",
];
/** 伪真人人机展示注（只展示不入账）：固定档案、选号有偏好、按真实开奖结算展示。 */
export function sxDisplayBets(periodNo, attrs = null, offsetMs = Infinity, opts = {}) {
  const picked = pickRoundBots("shannxi28", periodNo, sxPeriodStartMs(periodNo), 50, 120, opts);
  const bets = [];
  picked.forEach(({ profile, stakeMult }, i) => {
    const rng = botRng(`sx28-bot:${periodNo}:${profile.id}`);
    const placedOffsetMs = botPlacedOffsetMs(rng, SX_BETTING_MS);
    // 选号偏好：偏好边（大小/龙虎）+ 幸运和值偶尔守特码。
    let zone;
    if (rng() < 0.07) {
      zone = `sum${profile.luckyNumbers[Math.floor(rng() * 2)]}`;
      if (!(zone in SX_ODDS)) zone = "big";
    } else {
      const pool = [...SX_DISPLAY_ZONES];
      if (profile.sideBias > 0.25) pool.push("big", "dragon", "bigOdd");
      if (profile.sideBias < -0.25) pool.push("small", "tiger", "smallEven");
      zone = pool[Math.floor(rng() * pool.length)];
    }
    const amountCents = botStakeCents(rng, profile, stakeMult);
    bets.push({
      id: `display-sx28-${periodNo}-${i}`, periodNo, zone,
      zoneName: SX_ZONE_NAMES[zone] || zone, amountCents, placedOffsetMs,
      status: attrs ? "paid" : "active",
      payoutCents: attrs ? sxPayoutCents(zone, amountCents, attrs) : null,
      ...botPublic(profile), display: true,
    });
  });
  const full = bets.filter((b) => b.placedOffsetMs <= offsetMs)
    .sort((a, b) => b.placedOffsetMs - a.placedOffsetMs);
  const top = botDisplayTop50(full); top.full = full;
  return top;
}

let sxPastCache = { periodNo: -1, past: null };
async function buildState(db, user, now, row) {
  const info = sxPhase(now);
  const periodNo = info.periodNo;
  const [totalsRes, myRes, houseDailyNet] = await Promise.all([
    db.prepare(
      `SELECT zone, COALESCE(SUM(amount_cents),0) AS amount, COUNT(DISTINCT user_id) AS people
       FROM sx28_bets WHERE period_no = ? AND status IN ('active','paid') GROUP BY zone`,
    ).bind(periodNo).all(),
    user
      ? db.prepare("SELECT * FROM sx28_bets WHERE period_no = ? AND user_id = ? ORDER BY created_at, id").bind(periodNo, user.id).all()
      : Promise.resolve({ results: [] }),
    sxHouseDailyNetCents(db, now, true),
  ]);
  const totals = {};
  const counts = {};
  for (const r of totalsRes?.results || []) {
    totals[r.zone] = Number(r.amount || 0);
    counts[r.zone] = Number(r.people || 0);
  }
  const myBets = (myRes?.results || []).map(publicBet);
  const myTotals = {};
  for (const bet of myBets) {
    if (bet.status === "active" || bet.status === "paid") myTotals[bet.zone] = (myTotals[bet.zone] || 0) + bet.amountCents;
  }
  // 路单最近 30 期 + 冷热/遗漏（近 100 期）：确定性号码，行内覆盖优先。
  // D1 读优化：近100期按期号缓存（号码确定性不变），不再每轮查100行。
  const pastCached = sxPastCache.periodNo === periodNo ? sxPastCache.past : null;
  const roadNos = [];
  for (let n = periodNo - 1; n >= Math.max(1, periodNo - 100); n -= 1) roadNos.push(n);
  const rowMap = new Map();
  if (!pastCached && roadNos.length) {
    const rows = (await db.prepare(
      `SELECT period_no, d1, d2, d3 FROM sx28_rounds WHERE period_no IN (${roadNos.map(() => "?").join(",")})`,
    ).bind(...roadNos).all())?.results || [];
    for (const r of rows) rowMap.set(Number(r.period_no), [Number(r.d1), Number(r.d2), Number(r.d3)]);
  }
  const past = pastCached || [];
  if (!pastCached) {
    for (const n of roadNos) {
      const digits = rowMap.get(n) || (await derivedDigits(db, n));
      past.push({ periodNo: n, digits, attrs: sxAttrs(digits) });
    }
    sxPastCache = { periodNo, past };
  }
  const road = past.slice(0, 30).reverse().map((p) => ({
    periodNo: p.periodNo, digits: p.digits, sum: p.attrs.sum,
    size: p.attrs.size, parity: p.attrs.parity, combo: p.attrs.combo, color: p.attrs.color,
  }));
  const last = past[0] || null;
  let lastSettled = null;
  if (last) {
    let myBetCents = 0;
    let myPayoutCents = 0;
    const myTotalsByZone = {};
    if (user) {
      const mine = (await db.prepare(
        "SELECT zone, amount_cents, payout_cents FROM sx28_bets WHERE period_no = ? AND user_id = ? AND status = 'paid'",
      ).bind(last.periodNo, user.id).all())?.results || [];
      for (const b of mine) {
        myBetCents += Number(b.amount_cents);
        myPayoutCents += Number(b.payout_cents || 0);
        myTotalsByZone[b.zone] = (myTotalsByZone[b.zone] || 0) + Number(b.amount_cents);
      }
    }
    lastSettled = {
      periodNo: last.periodNo, digits: last.digits, sum: last.attrs.sum,
      size: last.attrs.size, parity: last.attrs.parity, combo: last.attrs.combo,
      color: last.attrs.color, dragonTiger: last.attrs.dragonTiger,
      myBetCents, myPayoutCents, myTotalsByZone,
    };
  }
  // 冷热：近100期和值出现次数；遗漏：距上次出现期数（大小单双）。
  const sumFreq = new Array(28).fill(0);
  for (const p of past) sumFreq[p.attrs.sum] += 1;
  const omission = {};
  for (const key of ["big", "small", "odd", "even"]) {
    const idx = past.findIndex((p) => (key === "big" || key === "small" ? p.attrs.size === key : p.attrs.parity === key));
    omission[key] = idx === -1 ? past.length : idx;
  }
  // 最近 20 期往期记录（确定性推导，无人投注的期也齐全）。
  const history20 = past.slice(0, 20).map((p) => {
    const startMs = sxPeriodStartMs(p.periodNo);
    const tags = [];
    if (p.attrs.extremeBig) tags.push("极大");
    if (p.attrs.extremeSmall) tags.push("极小");
    if (p.attrs.leopard) tags.push("豹子");
    if (p.attrs.pair) tags.push("对子");
    if (p.attrs.straight) tags.push("顺子");
    tags.push(p.attrs.dragonTiger === "dragon" ? "龙" : p.attrs.dragonTiger === "tiger" ? "虎" : "和");
    tags.push(p.attrs.middle ? "中" : "边");
    if (p.attrs.color) tags.push({ red: "红波", green: "绿波", blue: "蓝波" }[p.attrs.color]);
    return {
      periodNo: p.periodNo,
      issue: sxPhase(startMs).issue,
      startedAt: startMs,
      digits: p.digits, sum: p.attrs.sum,
      size: p.attrs.size, parity: p.attrs.parity, combo: p.attrs.combo,
      color: p.attrs.color, tags,
    };
  });
  const hotSums = sumFreq.map((count, sum) => ({ sum, count })).sort((a, b) => b.count - a.count).slice(0, 5);
  const coldSums = sumFreq.map((count, sum) => ({ sum, count })).sort((a, b) => a.count - b.count).slice(0, 5);

  const botControl = await getBotControl(db);
  const botOpts = { enabled: botControl.enabled && botControl.games.shannxi28, countScale: botControl.countScale };
  const displayBets = sxDisplayBets(periodNo,
    info.phase === "settling" ? sxAttrs([Number(row.d1), Number(row.d2), Number(row.d3)]) : null,
    info.offsetMs, botOpts);
  const displayFull = displayBets.full || displayBets;
  const displayTotals = {};
  const displayCounts = {};
  const displayPeople = {};
  for (const b of displayFull) {
    displayTotals[b.zone] = (displayTotals[b.zone] || 0) + b.amountCents;
    (displayPeople[b.zone] ||= new Set()).add(b.botId);
  }
  for (const z of Object.keys(displayPeople)) displayCounts[z] = displayPeople[z].size;
  const displayRecent = last ? (sxDisplayBets(last.periodNo, last.attrs, Infinity, botOpts).full || [])
    .sort((a, b) => b.payoutCents - a.payoutCents).slice(0, 8) : [];
  const digits = [Number(row.d1), Number(row.d2), Number(row.d3)];
  const revealedDigits = digits.map((d, i) => (i < info.revealedCount ? d : null));
  const fullyRevealed = info.phase === "settling";
  const housePaused = houseDailyNet <= -SX_HOUSE_DAILY_LOSS_LIMIT_CENTS;
  const wallets = user ? await getWallets(db, user) : null;
  return {
    serverNow: now,
    periodNo,
    issue: info.issue,
    phase: info.phase,
    closingSoon: info.closingSoon,
    offsetMs: info.offsetMs,
    cycleStartedAt: info.cycleStartedAt,
    bettingEndsAt: info.bettingEndsAt,
    drawEndsAt: info.drawEndsAt,
    cycleEndsAt: info.cycleEndsAt,
    bettingOpen: info.phase === "betting" && !housePaused,
    revealedDigits,
    result: fullyRevealed ? { digits, ...sxAttrs(digits) } : null,
    seedHash: row.seed_hash,
    seed: fullyRevealed ? row.seed : null,
    totals, counts, myBets, myTotals,
    displayBets, displayPeopleTotal: new Set(displayFull.map((b) => b.botId)).size,
    displayTotals, displayCounts, displayRecent,
    road, lastSettled, history20,
    stats: { hotSums, coldSums, omission, samplePeriods: past.length },
    authenticated: Boolean(user),
    user: user ? { ...publicUser(user), wallets } : null,
    wallets,
    venue: "lottery",
    balanceCents: wallets ? wallets.venues.lottery.balanceCents : 0,
    odds: SX_ODDS,
    zoneNames: SX_ZONE_NAMES,
    limits: {
      maxUserCents: SX_MAX_USER_CENTS,
      maxTableCents: SX_MAX_TABLE_CENTS,
      houseDailyLossLimitCents: SX_HOUSE_DAILY_LOSS_LIMIT_CENTS,
      housePaused,
      cycleMs: SX_CYCLE_MS,
      bettingMs: SX_BETTING_MS,
    },
  };
}

function publicCacheKey(now) {
  const info = sxPhase(now);
  const seg = info.phase === "betting" ? `b${Math.floor(info.offsetMs / 1000)}`
    : info.phase === "drawing" ? `d${info.revealedCount}` : "settle";
  return `sx28-public-${info.periodNo}-${seg}`;
}
async function personalState(db, user, pub) {
  if (!user) return { myBets: [], myTotals: {}, authenticated: false, user: null, wallets: null, venue: "lottery", balanceCents: 0 };
  const [myRes, wallets] = await Promise.all([
    db.prepare("SELECT * FROM sx28_bets WHERE period_no = ? AND user_id = ? ORDER BY created_at, id")
      .bind(pub.periodNo, user.id).all(),
    getWallets(db, user),
  ]);
  const myBets = (myRes?.results || []).map(publicBet);
  const myTotals = {};
  for (const bet of myBets) if (bet.status === "active" || bet.status === "paid") myTotals[bet.zone] = (myTotals[bet.zone] || 0) + bet.amountCents;
  let lastSettled = pub.lastSettled || null;
  if (lastSettled) {
    const mine = (await db.prepare(
      "SELECT zone, amount_cents, payout_cents FROM sx28_bets WHERE period_no = ? AND user_id = ? AND status = 'paid'")
      .bind(lastSettled.periodNo, user.id).all())?.results || [];
    let myBetCents = 0, myPayoutCents = 0; const myTotalsByZone = {};
    for (const b of mine) { myBetCents += Number(b.amount_cents); myPayoutCents += Number(b.payout_cents || 0);
      myTotalsByZone[b.zone] = (myTotalsByZone[b.zone] || 0) + Number(b.amount_cents); }
    lastSettled = { ...lastSettled, myBetCents, myPayoutCents, myTotalsByZone };
  }
  return { myBets, myTotals, lastSettled, authenticated: true,
    user: { ...publicUser(user), wallets }, wallets, venue: "lottery",
    balanceCents: wallets.venues.lottery.balanceCents };
}
async function cachedState(db, user, now, row) {
  const key = publicCacheKey(now);
  const cached = await edgeCacheGet(key);
  if (cached && cached.periodNo === sxPhase(now).periodNo) {
    const info = sxPhase(now);
    return { ...cached, serverNow: now, offsetMs: info.offsetMs, phase: info.phase,
      closingSoon: info.closingSoon, ...(await personalState(db, user, cached)) };
  }
  const full = await buildState(db, user, now, row);
  await edgeCachePut(key, publicStatePart(full), 1);
  return full;
}

async function handleBet(db, user, payload, now, row, opts = {}) {
  const zone = String(payload?.zone || "");
  const amountCents = Number(payload?.amountCents);
  const requestId = String(payload?.requestId || "");
  if (!(zone in SX_ODDS)) return err(400, "BAD_ZONE", "投注区域不正确");
  if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents % 100 !== 0) {
    return err(400, "BAD_AMOUNT", "投注金额必须是整元");
  }
  if (!validRequestId(requestId)) return err(400, "BAD_REQUEST", "请求编号不正确，请刷新后重试");
  const info = sxPhase(now);
  const existing = await db.prepare("SELECT * FROM sx28_bets WHERE id = ?").bind(requestId).first();
  if (existing) {
    if (existing.user_id !== user.id || existing.zone !== zone
      || Number(existing.amount_cents) !== amountCents || Number(existing.period_no) !== info.periodNo) {
      return err(409, "REQUEST_CONFLICT", "请求编号冲突，请重试");
    }
    if (opts.skipState) return ok({ bet: publicBet(existing), duplicate: true });
    return ok({ ...(await buildState(db, user, now, row)), bet: publicBet(existing), duplicate: true });
  }
  const cgError = requireCgBound(user);
  if (cgError) {
    const body = await cgError.clone().json().catch(() => ({}));
    return { status: cgError.status, body };
  }
  if (info.phase !== "betting") return err(409, "BETTING_CLOSED", "本期已封盘，等待下一期");
  if (amountCents > SX_MAX_USER_CENTS) return err(400, "BET_LIMIT_USER", "单人单期投注不能超过 ¥10,000");
  const { start: dayStart, end: dayEnd } = shanghaiDateBounds(shanghaiDateKey(now));
  const ledgerId = `sx28-bet-${requestId}`;
  await ensureVenueWallet(db, user.id, "lottery");
  await db.batch([
    db.prepare(
      `INSERT INTO sx28_bets (id, period_no, user_id, zone, amount_cents, status, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, 'active', ?, ?
       WHERE EXISTS (SELECT 1 FROM venue_wallets WHERE user_id = ? AND venue = 'lottery' AND balance_cents >= ?)
         AND EXISTS (SELECT 1 FROM sx28_rounds WHERE period_no = ? AND status = 'open' AND betting_ends_at > ?)
         AND (SELECT COALESCE(SUM(amount_cents),0) FROM sx28_bets
              WHERE period_no = ? AND user_id = ? AND status = 'active') + ? <= ?
         AND (SELECT COALESCE(SUM(amount_cents),0) FROM sx28_bets
              WHERE period_no = ? AND status = 'active') + ? <= ?
         AND (SELECT COALESCE(SUM(bet_cents - win_cents),0) FROM game_rounds
              WHERE game = 'shannxi28' AND applied = 1 AND created_at >= ? AND created_at < ?) > ?
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, info.periodNo, user.id, zone, amountCents, now, now,
      user.id, amountCents, info.periodNo, now,
      info.periodNo, user.id, amountCents, SX_MAX_USER_CENTS,
      info.periodNo, amountCents, SX_MAX_TABLE_CENTS,
      dayStart, dayEnd, -SX_HOUSE_DAILY_LOSS_LIMIT_CENTS),
    db.prepare(
      `UPDATE users SET last_round_id = ?, updated_at = ?
       WHERE id = ?
         AND EXISTS (SELECT 1 FROM sx28_bets WHERE id = ? AND user_id = users.id AND status = 'active')
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(ledgerId, now, user.id, requestId, ledgerId),
    db.prepare(
      `UPDATE venue_wallets SET balance_cents = balance_cents - ?, updated_at = ?
       WHERE user_id = ? AND venue = 'lottery' AND balance_cents >= ?
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM sx28_bets WHERE id = ? AND user_id = ? AND status = 'active')
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(amountCents, now, user.id, amountCents, user.id, ledgerId, requestId, user.id, ledgerId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, ?, 'shannxi28', ?, balance_cents, ?, ?, ? FROM venue_wallets
       WHERE user_id = ? AND venue = 'lottery'
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM sx28_bets WHERE id = ? AND user_id = ? AND status = 'active')
       ON CONFLICT(id) DO NOTHING`,
    ).bind(ledgerId, user.id, -amountCents, requestId,
      JSON.stringify({
        venue: "lottery", periodNo: info.periodNo, issue: info.issue, zone, zoneName: SX_ZONE_NAMES[zone],
        note: `shannxi28第${info.periodNo}期下注（${SX_ZONE_NAMES[zone]}）`,
      }),
      now, user.id, user.id, ledgerId, requestId, user.id),
  ]);
  const bet = await db.prepare("SELECT * FROM sx28_bets WHERE id = ?").bind(requestId).first();
  if (!bet) {
    if ((await venueBalance(db, user.id, "lottery")) < amountCents) return err(402, "INSUFFICIENT_BALANCE", venueInsufficientMessage("lottery"));
    if ((await sxHouseDailyNetCents(db, now)) <= -SX_HOUSE_DAILY_LOSS_LIMIT_CENTS) {
      return err(409, "HOUSE_PAUSED", "庄家今日已达止损额度，暂停投注");
    }
    const sums = await db.prepare(
      `SELECT COALESCE(SUM(CASE WHEN user_id = ? THEN amount_cents ELSE 0 END),0) AS mine,
              COALESCE(SUM(amount_cents),0) AS total
       FROM sx28_bets WHERE period_no = ? AND status = 'active'`,
    ).bind(user.id, info.periodNo).first();
    if (Number(sums?.mine || 0) + amountCents > SX_MAX_USER_CENTS) {
      return err(400, "BET_LIMIT_USER", "单人单期投注不能超过 ¥10,000");
    }
    if (Number(sums?.total || 0) + amountCents > SX_MAX_TABLE_CENTS) {
      return err(400, "BET_LIMIT_TABLE", "本期全桌投注已达上限 ¥100,000");
    }
    return err(409, "BETTING_CLOSED", "本期已封盘，等待下一期");
  }
  if (opts.skipState) return ok({ bet: publicBet(bet), duplicate: false });
  return ok({ ...(await buildState(db, user, now, row)), bet: publicBet(bet), duplicate: false });
}

async function handleBetBatch(db, user, payload, now, row) {
  const bets = payload?.bets;
  if (!Array.isArray(bets) || bets.length === 0 || bets.length > SX_MAX_BATCH) {
    return err(400, "BAD_BATCH", `批量下注须为 1-${SX_MAX_BATCH} 笔`);
  }
  const seen = new Set();
  const results = [];
  let accepted = 0;
  for (const item of bets) {
    // 逐笔校验：单笔不合法只回该笔失败，不拖垮整批（部分成功）。
    const requestId = String(item?.requestId || "");
    const amountCents = Number(item?.amountCents);
    let invalid = null;
    if (!(String(item?.zone || "") in SX_ODDS)) invalid = ["BAD_ZONE", "投注区域不正确"];
    else if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents % 100 !== 0) invalid = ["BAD_AMOUNT", "投注金额必须是整元"];
    else if (!validRequestId(requestId)) invalid = ["BAD_REQUEST", "请求编号不正确，请刷新后重试"];
    else if (seen.has(requestId)) invalid = ["REQUEST_CONFLICT", "批量下注请求编号重复"];
    seen.add(requestId);
    if (invalid) {
      results.push({ requestId, ok: false, code: invalid[0], message: invalid[1] });
      continue;
    }
    const r = await handleBet(db, user,
      { zone: String(item.zone), amountCents: Number(item.amountCents), requestId: String(item.requestId) },
      now, row, { skipState: true });
    if (r.status === 200) {
      accepted += 1;
      results.push({ requestId: String(item.requestId), ok: true, bet: r.body.bet, duplicate: !!r.body.duplicate });
    } else {
      results.push({ requestId: String(item.requestId), ok: false, code: r.body.code || "BET_FAILED", message: r.body.message || "下注失败" });
    }
  }
  return ok({ ...(await buildState(db, user, now, row)), results, accepted });
}

async function handleCancel(db, user, payload, now, row) {
  const betId = String(payload?.betId || "");
  const requestId = String(payload?.requestId || "");
  if (!validRequestId(betId) || !validRequestId(requestId)) return err(400, "BAD_REQUEST", "请求编号不正确，请刷新后重试");
  const info = sxPhase(now);
  const prior = await db.prepare("SELECT * FROM sx28_action_requests WHERE id = ?").bind(requestId).first();
  if (prior) {
    if (prior.user_id !== user.id || prior.action !== "cancel" || prior.target_id !== betId) {
      return err(409, "REQUEST_CONFLICT", "请求编号冲突，请重试");
    }
    const bet = await db.prepare("SELECT * FROM sx28_bets WHERE id = ?").bind(betId).first();
    return ok({ ...(await buildState(db, user, now, row)), bet: bet ? publicBet(bet) : null, refundCents: Number(prior.amount_cents || 0), duplicate: true });
  }
  const bet = await db.prepare("SELECT * FROM sx28_bets WHERE id = ?").bind(betId).first();
  if (!bet || bet.user_id !== user.id) return err(404, "BET_NOT_FOUND", "下注记录不存在");
  if (bet.status === "cancelled") {
    return ok({ ...(await buildState(db, user, now, row)), bet: publicBet(bet), refundCents: Number(bet.amount_cents), duplicate: true });
  }
  if (Number(bet.period_no) !== info.periodNo || info.phase !== "betting" || bet.status !== "active") {
    return err(409, "BETTING_CLOSED", "本期已封盘，不能撤销");
  }
  const claimId = randomId("sxcancel_");
  const ledgerId = `sx28-cancel-${betId}`;
  await ensureVenueWallet(db, user.id, "lottery");
  await db.batch([
    db.prepare(
      `INSERT INTO sx28_action_requests (id, user_id, action, target_id, period_no, amount_cents, claim_id, created_at)
       SELECT ?, ?, 'cancel', ?, ?, amount_cents, ?, ? FROM sx28_bets
       WHERE id = ? AND user_id = ? AND status = 'active' AND period_no = ?
         AND EXISTS (SELECT 1 FROM sx28_rounds WHERE period_no = ? AND status = 'open' AND betting_ends_at > ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, user.id, betId, info.periodNo, claimId, now, betId, user.id, info.periodNo, info.periodNo, now),
    db.prepare(
      `UPDATE sx28_bets SET status = 'cancelled', cancel_request_id = ?, updated_at = ?
       WHERE id = ? AND user_id = ? AND status = 'active'
         AND EXISTS (SELECT 1 FROM sx28_action_requests WHERE id = ? AND claim_id = ?)`,
    ).bind(requestId, now, betId, user.id, requestId, claimId),
    db.prepare(
      `UPDATE users SET last_round_id = ?, updated_at = ?
       WHERE id = ?
         AND EXISTS (SELECT 1 FROM sx28_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(ledgerId, now, user.id, betId, requestId, ledgerId),
    db.prepare(
      `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
       WHERE user_id = ? AND venue = 'lottery'
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM sx28_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(Number(bet.amount_cents), now, user.id, user.id, ledgerId, betId, requestId, ledgerId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, ?, 'shannxi28', ?, balance_cents, ?, ?, ? FROM venue_wallets
       WHERE user_id = ? AND venue = 'lottery'
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM sx28_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(ledgerId, user.id, Number(bet.amount_cents), betId,
      JSON.stringify({ venue: "lottery", periodNo: info.periodNo, zone: bet.zone, cancelled: true, note: `shannxi28第${info.periodNo}期撤销下注退款（${SX_ZONE_NAMES[bet.zone]}）` }),
      now, user.id, user.id, ledgerId, betId, requestId),
  ]);
  const after = await db.prepare("SELECT * FROM sx28_bets WHERE id = ?").bind(betId).first();
  if (!after || after.status !== "cancelled") return err(409, "BETTING_CLOSED", "本期已封盘，不能撤销");
  return ok({
    ...(await buildState(db, user, now, row)),
    bet: publicBet(after), refundCents: Number(bet.amount_cents),
    duplicate: after.cancel_request_id !== requestId,
  });
}

async function handleCancelAll(db, user, payload, now, row) {
  const requestId = String(payload?.requestId || "");
  if (!validRequestId(requestId)) return err(400, "BAD_REQUEST", "请求编号不正确，请刷新后重试");
  const info = sxPhase(now);
  const prior = await db.prepare("SELECT * FROM sx28_action_requests WHERE id = ?").bind(requestId).first();
  if (prior) {
    if (prior.user_id !== user.id || prior.action !== "cancelAll" || Number(prior.period_no) !== info.periodNo) {
      return err(409, "REQUEST_CONFLICT", "请求编号冲突，请重试");
    }
    return ok({ ...(await buildState(db, user, now, row)), cancelledBetIds: [], refundCents: Number(prior.amount_cents || 0), duplicate: true });
  }
  if (info.phase !== "betting") return err(409, "BETTING_CLOSED", "本期已封盘，不能撤销");
  const claimId = randomId("sxcancelall_");
  const ledgerId = `sx28-cancelall-${requestId}`;
  await ensureVenueWallet(db, user.id, "lottery");
  await db.batch([
    db.prepare(
      `INSERT INTO sx28_action_requests (id, user_id, action, target_id, period_no, amount_cents, claim_id, created_at)
       SELECT ?, ?, 'cancelAll', NULL, ?,
         (SELECT COALESCE(SUM(amount_cents),0) FROM sx28_bets
          WHERE period_no = ? AND user_id = ? AND status = 'active'), ?, ?
       WHERE EXISTS (SELECT 1 FROM sx28_rounds WHERE period_no = ? AND status = 'open' AND betting_ends_at > ?)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(requestId, user.id, info.periodNo, info.periodNo, user.id, claimId, now, info.periodNo, now),
    db.prepare(
      `UPDATE sx28_bets SET status = 'cancelled', cancel_request_id = ?, updated_at = ?
       WHERE period_no = ? AND user_id = ? AND status = 'active'
         AND EXISTS (SELECT 1 FROM sx28_action_requests WHERE id = ? AND claim_id = ?)`,
    ).bind(requestId, now, info.periodNo, user.id, requestId, claimId),
    db.prepare(
      `UPDATE users SET last_round_id = ?, updated_at = ?
       WHERE id = ?
         AND EXISTS (SELECT 1 FROM sx28_action_requests WHERE id = ? AND claim_id = ?)
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(ledgerId, now, user.id, requestId, claimId, ledgerId),
    db.prepare(
      `UPDATE venue_wallets SET balance_cents = balance_cents + (
           SELECT COALESCE(SUM(amount_cents),0) FROM sx28_bets
           WHERE cancel_request_id = ? AND status = 'cancelled'),
         updated_at = ?
       WHERE user_id = ? AND venue = 'lottery'
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM sx28_action_requests WHERE id = ? AND claim_id = ?)
         AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
    ).bind(requestId, now, user.id, user.id, ledgerId, requestId, claimId, ledgerId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, ?, 'shannxi28',
         (SELECT COALESCE(SUM(amount_cents),0) FROM sx28_bets WHERE cancel_request_id = ? AND status = 'cancelled'),
         balance_cents, ?, ?, ? FROM venue_wallets
       WHERE user_id = ? AND venue = 'lottery'
         AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
         AND EXISTS (SELECT 1 FROM sx28_action_requests WHERE id = ? AND claim_id = ?)
         AND (SELECT COALESCE(SUM(amount_cents),0) FROM sx28_bets
              WHERE cancel_request_id = ? AND status = 'cancelled') > 0
       ON CONFLICT(id) DO NOTHING`,
    ).bind(ledgerId, user.id, requestId, requestId,
      JSON.stringify({ venue: "lottery", periodNo: info.periodNo, cancelled: true, cancelAll: true, note: `shannxi28第${info.periodNo}期撤销全部下注退款` }),
      now, user.id, user.id, ledgerId, requestId, claimId, requestId),
  ]);
  const action = await db.prepare("SELECT * FROM sx28_action_requests WHERE id = ?").bind(requestId).first();
  if (!action || action.claim_id !== claimId) {
    return ok({ ...(await buildState(db, user, now, row)), cancelledBetIds: [], refundCents: Number(action?.amount_cents || 0), duplicate: true });
  }
  const cancelled = await db.prepare(
    "SELECT id FROM sx28_bets WHERE cancel_request_id = ? AND status = 'cancelled' ORDER BY created_at, id",
  ).bind(requestId).all();
  return ok({
    ...(await buildState(db, user, now, row)),
    cancelledBetIds: (cancelled?.results || []).map((r) => r.id),
    refundCents: Number(action.amount_cents || 0),
    duplicate: false,
  });
}

/** 核心处理（可注入时钟供测试）；user 可为 null（未登录只看）。 */
export async function handleShannxi28(db, user, payload, now = Date.now()) {
  await ensureSchema(db);
  const action = String(payload?.action || "");
  if (!["state", "bet", "betBatch", "cancel", "cancelAll"].includes(action)) {
    return err(400, "BAD_ACTION", "操作类型不正确");
  }
  const freshUser = user?.id ? await getUserById(db, user.id) : null;
  if (action !== "state" && !freshUser) return err(401, "UNAUTHORIZED", "请先登录账号");
  const info = sxPhase(now);
  const row = await ensureSxRound(db, info.periodNo, now);
  await settleDueSxRounds(db, now);
  const current = (await db.prepare("SELECT * FROM sx28_rounds WHERE period_no = ?").bind(info.periodNo).first()) || row;
  if ((action === "bet" || action === "betBatch") && freshUser && requireNotBanned(freshUser)) {
    const e = requireNotBanned(freshUser);
    return err(403, "BANNED", JSON.parse(await e.text()).message);
  }
  if (action === "state") return ok(await cachedState(db, freshUser, now, current));
  const result = action === "bet" ? await handleBet(db, freshUser, payload, now, current)
    : action === "betBatch" ? await handleBetBatch(db, freshUser, payload, now, current)
    : action === "cancel" ? await handleCancel(db, freshUser, payload, now, current)
    : await handleCancelAll(db, freshUser, payload, now, current);
  if (result?.body?.periodNo) await edgeCachePut(publicCacheKey(now), publicStatePart(result.body), 1);
  return result;
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    const payload = await parseJsonBody(request);
    const action = String(payload?.action || "");
    if (action === "state") { const g = publicApiGuard(request, "shannxi28-state"); if (g) return g; }
    const user = await getSessionUser(env.DB, request);
    if (action !== "state" && !user) return apiError("UNAUTHORIZED", "请先登录账号", 401);
    if (action === "bet" || action === "betBatch") {
      if (!(await checkRateLimit(env.DB, request, "shannxi28-bet", 120, 60 * 1000, user.id))) {
        return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
      }
    } else if (action === "cancel" || action === "cancelAll") {
      if (!(await checkRateLimit(env.DB, request, "shannxi28-cancel", 60, 60 * 1000, user.id))) {
        return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
      }
    }
    const { status, body } = await handleShannxi28(env.DB, user, payload, Date.now());
    return json(body, status);
  } catch (caught) {
    if (caught?.code && caught?.status) return apiError(caught.code, caught.message, caught.status);
    return apiError("SERVER_ERROR", "shannxi28暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  if (url.searchParams.get("public") !== "1") return apiError("METHOD_NOT_ALLOWED", "请求方式不正确", 405);
  const guard = publicApiGuard(request, "shannxi28-public");
  if (guard) return guard;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    const now = Date.now();
    const key = publicCacheKey(now);
    const cached = await edgeCacheGet(key);
    if (cached) { const info = sxPhase(now);
      return publicJson({ ok: true, ...cached, serverNow: now, offsetMs: info.offsetMs, phase: info.phase, closingSoon: info.closingSoon }, 1, true); }
    await ensureSchema(env.DB);
    const info = sxPhase(now);
    const row = await ensureSxRound(env.DB, info.periodNo, now);
    await settleDueSxRounds(env.DB, now);
    const current = (await env.DB.prepare("SELECT * FROM sx28_rounds WHERE period_no = ?").bind(info.periodNo).first()) || row;
    const pub = publicStatePart(await buildState(env.DB, null, now, current));
    await edgeCachePut(key, pub, 1);
    return publicJson({ ok: true, ...pub }, 1, false);
  } catch { return apiError("SERVER_ERROR", "shannxi28暂时不可用，请稍后再试", 500); }
}
