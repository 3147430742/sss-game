// SSS娱乐 CG飞行员（Crash 类）：24 小时服务器循环，全桌同局。
// 周期：投注 8s → 飞行（倍数 m(t)=exp(k*t)，k=0.00015/ms，t 为起飞后毫秒）
//       → 坠毁展示 3s → 下一局（变长周期，局号顺序递增）。
// 爆点分布 RTP≈97%：P(爆点>x)=0.97/x（x≥1），约 3% 在 1.00 即爆，封顶 1000 倍。
// 公平性（provably fair 风格）：每局 seed = SHA256(服务器主密钥 + ":pilot:" + 局号)，
// 投注期公布承诺 hash = SHA256(seed)；坠毁后公布 seed，任何人可验：
//   1) SHA256(seed) 应等于投注期公布的 hash；
//   2) r = parseInt(seed 前 13 位十六进制,16)/2^52；
//      r<0.03 → 爆点 1.00；否则爆点 = min(1000, floor(0.97/(1-r)*10000)/10000)。
// 飞行中接口绝不下发爆点/seed；手动提现按服务器收到请求时刻的倍数结算。
import {
  apiError,
  changes,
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
  checkRateLimit,
  ensureSchema,
  getBotControl,
  getSessionUser,
  getUserById,
  json,
  maskStageName,
  parseJsonBody,
  publicUser,
  randomId,
  requireCgBound,
  requireNotBanned,
  requireSameOrigin,
  sha256Hex,
  validRequestId,
  ensureVenueWallet,
  getWallets,
  venueBalance,
  venueInsufficientMessage,
} from "../_lib/shared.js";
import { botDisplayTop50, botPlacedOffsetMs, botPublic, botRng, botStakeCents, pickRoundBots } from "../_lib/bots.js";

export const PILOT_EPOCH_MS = Date.UTC(2026, 11, 31, 16, 0, 0); // 2027-01-01 00:00 上海
export const PILOT_BETTING_MS = 8000;
export const PILOT_CRASH_DISPLAY_MS = 3000;
export const PILOT_K = 0.00015; // 倍数增长系数 /ms：2x≈4.6s，10x≈15.4s，100x≈30.7s
export const PILOT_RTP = 0.97;
export const PILOT_MAX_CRASH_X10000 = 10000000; // 1000.0000 倍
export const PILOT_MIN_BET_CENTS = 100; // ¥1
export const PILOT_MAX_BET_CENTS = 100000; // ¥1,000/注
export const PILOT_MAX_TABLE_CENTS = 5000000; // 全桌单局 ¥50,000
export const PILOT_MAX_PAYOUT_CENTS = 10000000; // 单注派彩封顶 ¥100,000
const CLAIM_TIMEOUT_MS = 60000;
const crashCache = new Map(); // roundNo -> crashX10000（确定性派生缓存）

/** 纯函数：均匀随机数 r∈[0,1) → 爆点（×10000 整数）。 */
export function pilotCrashX10000FromUnit(r) {
  const unit = Math.min(Math.max(Number(r) || 0, 0), 0.999999999999);
  if (unit < 1 - PILOT_RTP) return 10000; // 3% 在 1.00 即爆
  const crash = PILOT_RTP / (1 - unit);
  return Math.min(PILOT_MAX_CRASH_X10000, Math.floor(crash * 10000));
}

/** 纯函数：seed → 爆点（×10000）。校验方式与文件头说明一致。 */
export function pilotCrashX10000FromSeed(seed) {
  const r = parseInt(String(seed).slice(0, 13), 16) / 2 ** 52;
  return pilotCrashX10000FromUnit(r);
}

/** 纯函数：起飞后 elapsedMs 的倍数 m=exp(k*t)。 */
export function pilotMultiplierAt(elapsedMs) {
  return Math.exp(PILOT_K * Math.max(0, Number(elapsedMs) || 0));
}

/** 纯函数：爆点对应的飞行时长 ms。 */
export function pilotFlightMs(crashX10000) {
  return Math.log(Math.max(1, Number(crashX10000) / 10000)) / PILOT_K;
}

export function pilotPayoutCents(amountCents, multiplier) {
  return Math.min(PILOT_MAX_PAYOUT_CENTS, Math.floor(Number(amountCents) * Number(multiplier)));
}

function err(status, code, message) {
  return { status, body: { ok: false, code, message } };
}
function ok(body) {
  return { status: 200, body: { ok: true, ...body } };
}

async function masterSecret(db) {
  const row = await db.prepare("SELECT value FROM app_settings WHERE key = 'pilot_master_secret'").first();
  return row?.value || "";
}

export async function derivePilotSeed(db, roundNo) {
  return sha256Hex(`${await masterSecret(db)}:pilot:${roundNo}`);
}

async function derivedCrashX10000(db, roundNo) {
  if (crashCache.has(roundNo)) return crashCache.get(roundNo);
  const crash = pilotCrashX10000FromSeed(await derivePilotSeed(db, roundNo));
  if (crashCache.size > 5000) crashCache.clear();
  crashCache.set(roundNo, crash);
  return crash;
}

function roundTimes(startMs, crashX10000) {
  const flightStartedAt = startMs + PILOT_BETTING_MS;
  const crashAt = Math.round(flightStartedAt + pilotFlightMs(crashX10000));
  return {
    cycleStartedAt: startMs,
    bettingEndsAt: flightStartedAt,
    flightStartedAt,
    crashAt,
    cycleEndsAt: crashAt + PILOT_CRASH_DISPLAY_MS,
  };
}

async function createRoundRow(db, roundNo, startMs, now) {
  const seed = await derivePilotSeed(db, roundNo);
  const crashX10000 = pilotCrashX10000FromSeed(seed);
  const t = roundTimes(startMs, crashX10000);
  await db
    .prepare(
      `INSERT INTO pilot_rounds
        (round_no, seed, seed_hash, crash_x10000, status, cycle_started_at, betting_ends_at,
         flight_started_at, crash_at, cycle_ends_at, created_at)
       VALUES (?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?)
       ON CONFLICT(round_no) DO NOTHING`,
    )
    .bind(roundNo, seed, await sha256Hex(seed), crashX10000, t.cycleStartedAt, t.bettingEndsAt,
      t.flightStartedAt, t.crashAt, t.cycleEndsAt, now)
    .run();
  return db.prepare("SELECT * FROM pilot_rounds WHERE round_no = ?").bind(roundNo).first();
}

/**
 * 定位当前局：从最近一局锚点快进空局（确定性爆点算时长，不落库空局）。
 * 长时间无人在线时分批并行派生，避免逐局串行 hash。
 */
export async function ensureCurrentPilotRound(db, now) {
  const latest = await db.prepare("SELECT * FROM pilot_rounds ORDER BY round_no DESC LIMIT 1").first();
  if (latest && now < Number(latest.cycle_ends_at)) return latest;
  let roundNo = latest ? Number(latest.round_no) + 1 : 1;
  let startMs = latest ? Number(latest.cycle_ends_at) : PILOT_EPOCH_MS;
  if (now < startMs) {
    // 时钟早于锚点（测试/回拨）：直接建该局。
    return createRoundRow(db, roundNo, startMs, now);
  }
  for (;;) {
    // 预取一批爆点并行派生，再顺序累加时长找当前局。
    const batch = [];
    for (let i = 0; i < 256; i += 1) batch.push(derivedCrashX10000(db, roundNo + i));
    const crashes = await Promise.all(batch);
    let advanced = false;
    for (let i = 0; i < crashes.length; i += 1) {
      const t = roundTimes(startMs, crashes[i]);
      if (now < t.cycleEndsAt) {
        return createRoundRow(db, roundNo, startMs, now);
      }
      startMs = t.cycleEndsAt;
      roundNo += 1;
      advanced = true;
    }
    if (!advanced) return createRoundRow(db, roundNo, startMs, now);
  }
}

function phaseOf(row, now) {
  if (now < Number(row.betting_ends_at)) return "betting";
  if (now < Number(row.crash_at)) return "flying";
  return "crashed";
}

/** 单注派彩入账（手动/自动提现共用）：原子 claim + credit + ledger + game_rounds。 */
async function payCashout(db, bet, multiplierX10000, now, kind) {
  const payout = pilotPayoutCents(bet.amount_cents, multiplierX10000 / 10000);
  const claimId = randomId("pilotpay_");
  const roundRequestId = `pilot-${bet.round_no}-${bet.id}`;
  const ledgerId = `pilot-payout-${bet.id}`;
  await ensureVenueWallet(db, bet.user_id, "pilot");
  await db.batch([
    db
      .prepare(
        `UPDATE pilot_bets SET status = 'cashed', cashout_x10000 = ?, payout_cents = ?,
           cashout_request_id = COALESCE(cashout_request_id, ?), updated_at = ?
         WHERE id = ? AND status = 'active'`,
      )
      .bind(multiplierX10000, payout, claimId, now, bet.id),
    db
      .prepare(
        `INSERT INTO game_rounds
          (request_id, user_id, game, bet_cents, win_cents, delta_cents,
           balance_after_cents, status, applied, result_json, created_at, updated_at)
         SELECT ?, ?, 'pilot', ?, ?, ?, NULL, 'pending', 0, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM pilot_bets WHERE id = ? AND status = 'cashed' AND cashout_request_id = ?)
         ON CONFLICT(request_id) DO NOTHING`,
      )
      .bind(roundRequestId, bet.user_id, Number(bet.amount_cents), payout, payout - Number(bet.amount_cents),
        JSON.stringify({
          game: "pilot", roundNo: Number(bet.round_no), slot: bet.slot,
          cashoutX: multiplierX10000 / 10000, auto: kind === "auto",
          totalBetCents: Number(bet.amount_cents), payoutCents: payout, winCents: payout,
        }),
        now, now, bet.id, claimId),
    db
      .prepare(
        `UPDATE users SET last_round_id = ?, updated_at = ?
         WHERE id = ? AND EXISTS (
           SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = users.id
             AND applied = 0 AND status = 'pending')`,
      )
      .bind(roundRequestId, now, bet.user_id, roundRequestId),
    db
      .prepare(
        `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE user_id = ? AND venue = 'pilot'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (
             SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = ?
               AND applied = 0 AND status = 'pending')`,
      )
      .bind(payout, now, bet.user_id, bet.user_id, roundRequestId, roundRequestId, bet.user_id),
    db
      .prepare(
        `UPDATE game_rounds SET applied = 1, status = 'applied',
           balance_after_cents = (SELECT balance_cents FROM venue_wallets WHERE user_id = ? AND venue = 'pilot'), updated_at = ?
         WHERE request_id = ? AND user_id = ? AND applied = 0 AND status = 'pending'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)`,
      )
      .bind(bet.user_id, now, roundRequestId, bet.user_id, bet.user_id, roundRequestId),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'pilot', ?, balance_cents, ?, ?, ? FROM venue_wallets
         WHERE user_id = ? AND venue = 'pilot'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM game_rounds WHERE request_id = ? AND user_id = ? AND applied = 1)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(ledgerId, bet.user_id, payout, roundRequestId,
        JSON.stringify({
          venue: "pilot", roundNo: Number(bet.round_no), slot: bet.slot, cashoutX: multiplierX10000 / 10000,
          auto: kind === "auto",
          note: `CG飞行员第${bet.round_no}局${kind === "auto" ? "自动" : ""}跳伞提现 ${(multiplierX10000 / 10000).toFixed(2)}x`,
        }),
        now, bet.user_id, bet.user_id, roundRequestId, roundRequestId, bet.user_id),
  ]);
  const after = await db.prepare("SELECT * FROM pilot_bets WHERE id = ?").bind(bet.id).first();
  return after && after.status === "cashed" ? after : null;
}

/** 飞行中处理已达目标的自动提现（目标 < 爆点才成功）。 */
async function processAutoCashouts(db, row, now) {
  if (phaseOf(row, now) !== "flying") return 0;
  const currentX10000 = Math.floor(pilotMultiplierAt(now - Number(row.flight_started_at)) * 10000);
  const res = await db
    .prepare(
      `SELECT * FROM pilot_bets
       WHERE round_no = ? AND status = 'active' AND auto_x100 IS NOT NULL
         AND auto_x100 * 100 <= ? AND auto_x100 * 100 < ?`,
    )
    .bind(Number(row.round_no), currentX10000, Number(row.crash_x10000))
    .all();
  let paid = 0;
  for (const bet of res?.results || []) {
    if (await payCashout(db, bet, Number(bet.auto_x100) * 100, now, "auto")) paid += 1;
  }
  return paid;
}

/** 坠毁结算一局：自动提现达标派彩，其余 active 记输；幂等 claim。 */
async function settlePilotRound(db, row, now) {
  const roundNo = Number(row.round_no);
  const claimId = randomId("pilotclaim_");
  const claimed = await db
    .prepare(
      `UPDATE pilot_rounds SET status = 'settling', claim_id = ?, claim_at = ?
       WHERE round_no = ? AND crash_at <= ?
         AND (status = 'open' OR (status = 'settling' AND claim_at < ?))`,
    )
    .bind(claimId, now, roundNo, now, now - CLAIM_TIMEOUT_MS)
    .run();
  if (changes(claimed) !== 1) return false;

  const active = await db
    .prepare("SELECT * FROM pilot_bets WHERE round_no = ? AND status = 'active' ORDER BY created_at, id")
    .bind(roundNo)
    .all();
  for (const bet of active?.results || []) {
    const autoX10000 = bet.auto_x100 ? Number(bet.auto_x100) * 100 : null;
    if (autoX10000 && autoX10000 < Number(row.crash_x10000)) {
      await payCashout(db, bet, autoX10000, now, "auto");
    } else {
      // 输掉：写 game_rounds（流水/返水/庄家输赢口径），无派彩 ledger。
      const roundRequestId = `pilot-${roundNo}-${bet.id}`;
      await db.batch([
        db
          .prepare(
            `UPDATE pilot_bets SET status = 'lost', payout_cents = 0, updated_at = ?
             WHERE id = ? AND status = 'active'`,
          )
          .bind(now, bet.id),
        db
          .prepare(
            `INSERT INTO game_rounds
              (request_id, user_id, game, bet_cents, win_cents, delta_cents,
               balance_after_cents, status, applied, result_json, created_at, updated_at)
             SELECT ?, ?, 'pilot', ?, 0, ?,
                    COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = ? AND venue = 'pilot'), 0),
                    'applied', 1, ?, ?, ?
             FROM users WHERE id = ?
               AND EXISTS (SELECT 1 FROM pilot_bets WHERE id = ? AND status = 'lost')
             ON CONFLICT(request_id) DO NOTHING`,
          )
          .bind(roundRequestId, bet.user_id, Number(bet.amount_cents), -Number(bet.amount_cents),
            JSON.stringify({
              game: "pilot", roundNo, slot: bet.slot, crashX: Number(row.crash_x10000) / 10000,
              totalBetCents: Number(bet.amount_cents), payoutCents: 0, winCents: 0,
            }),
            bet.user_id, now, now, bet.user_id, bet.id),
      ]);
    }
  }
  const totals = await db
    .prepare(
      `SELECT COALESCE(SUM(amount_cents),0) AS bet, COALESCE(SUM(payout_cents),0) AS payout
       FROM pilot_bets WHERE round_no = ? AND status IN ('cashed','lost')`,
    )
    .bind(roundNo)
    .first();
  await db
    .prepare(
      `UPDATE pilot_rounds SET status = 'settled', settled_at = ?, total_bet_cents = ?,
         total_payout_cents = ?, claim_id = NULL, claim_at = NULL
       WHERE round_no = ? AND status = 'settling' AND claim_id = ?`,
    )
    .bind(now, Number(totals?.bet || 0), Number(totals?.payout || 0), roundNo, claimId)
    .run();
  return true;
}

export async function settleDuePilotRounds(db, now, limit = 20) {
  const due = await db
    .prepare(
      `SELECT * FROM pilot_rounds
       WHERE status IN ('open','settling') AND crash_at <= ?
       ORDER BY round_no ASC LIMIT ?`,
    )
    .bind(now, limit)
    .all();
  let settled = 0;
  for (const row of due?.results || []) {
    if (await settlePilotRound(db, row, now)) settled += 1;
  }
  return settled;
}

function publicBet(row, username, extra) {
  return {
    id: row.id,
    roundNo: Number(row.round_no),
    slot: row.slot,
    amountCents: Number(row.amount_cents),
    autoX: row.auto_x100 ? Number(row.auto_x100) / 100 : null,
    status: row.status,
    cashoutX: row.cashout_x10000 ? Number(row.cashout_x10000) / 10000 : null,
    payoutCents: row.payout_cents === null || row.payout_cents === undefined ? null : Number(row.payout_cents),
    player: username ? (extra?.display_name || maskStageName(username)) : undefined,
    avatar: extra?.avatar_data || undefined,
    profileKey: extra?.uid || undefined,
    createdAt: Number(row.created_at),
  };
}

/** 伪真人人机展示注（只展示不入账）：固定档案、提现目标按性格分布，偶尔爆仓。 */
export function pilotDisplayBets(row, now, opts = {}) {
  const roundNo = Number(row.round_no);
  const phase = phaseOf(row, now);
  const picked = pickRoundBots("pilot", roundNo, Number(row.cycle_started_at), 60, 150, opts);
  const currentX = phase === "flying"
    ? pilotMultiplierAt(now - Number(row.flight_started_at)) : null;
  const crashX = Number(row.crash_x10000) / 10000;
  const bets = [];
  picked.forEach(({ profile, stakeMult }, i) => {
    const rng = botRng(`pilot-bot:${roundNo}:${profile.id}`);
    const placedOffsetMs = botPlacedOffsetMs(rng, PILOT_BETTING_MS);
    if (phase === "betting" && Number(row.cycle_started_at) + placedOffsetMs > now) return;
    const amountCents = Math.min(PILOT_MAX_BET_CENTS, botStakeCents(rng, profile, stakeMult));
    const slot = rng() < 0.55 ? "A" : "B";
    // 提现目标按性格：保守低倍落袋、激进贪高倍（更易爆仓）、追路中段。
    const greed = profile.persona === "aggressive" ? 14 : profile.persona === "cautious" ? 2.2
      : profile.persona === "chaser" ? 6 : 4;
    const autoX = rng() < 0.45
      ? Math.round((1.15 + Math.pow(rng(), 1.7) * greed) * 100) / 100 : null;
    const targetX = autoX || Math.round((1.08 + Math.pow(rng(), 2.1) * greed * 1.6) * 100) / 100;
    let status = "active";
    let cashoutX = null;
    let payoutCents = null;
    if (phase === "flying" && targetX < currentX) {
      status = "cashed"; cashoutX = targetX;
      payoutCents = pilotPayoutCents(amountCents, targetX);
    } else if (phase === "crashed") {
      if (targetX < crashX) {
        status = "cashed"; cashoutX = targetX;
        payoutCents = pilotPayoutCents(amountCents, targetX);
      } else {
        status = "lost"; payoutCents = 0;
      }
    }
    bets.push({
      id: `display-pilot-${roundNo}-${i}`, roundNo, slot, amountCents, autoX,
      status, cashoutX, payoutCents, ...botPublic(profile),
      createdAt: Number(row.cycle_started_at) + placedOffsetMs,
      display: true,
    });
  });
  const top = botDisplayTop50(bets.map((b) => ({ ...b, placedOffsetMs: b.createdAt })))
    .map(({ placedOffsetMs, ...b }) => b);
  top.full = bets;
  return top;
}

let pilotBetsCache = { key: "", rows: null, expiresAt: 0 };
let pilotHistoryCache = { key: "", rows: null };
const pilotMyHistoryCache = new Map();
async function buildState(db, user, now, row) {
  const roundNo = Number(row.round_no);
  const phase = phaseOf(row, now);
  const crashed = phase === "crashed";
  // D1 读优化：全桌注单列表800ms缓存、历史爆点按局缓存、我的历史按局缓存。
  const betsKey = `${roundNo}:${phase}`;
  const betsCached = pilotBetsCache.key === betsKey && pilotBetsCache.expiresAt > now;
  const myHistKey = user ? `${roundNo}:${user.id}` : "";
  const [betsRes, myRes, myHistoryRes] = await Promise.all([
    betsCached ? Promise.resolve({ results: pilotBetsCache.rows })
      : db.prepare(
          `SELECT b.*, u.username, u.display_name, u.avatar_data, u.uid FROM pilot_bets b JOIN users u ON u.id = b.user_id
           WHERE b.round_no = ? AND b.status != 'cancelled' ORDER BY b.amount_cents DESC, b.created_at LIMIT 50`,
        ).bind(roundNo).all(),
    user
      ? db.prepare("SELECT * FROM pilot_bets WHERE round_no = ? AND user_id = ? ORDER BY slot").bind(roundNo, user.id).all()
      : Promise.resolve({ results: [] }),
    user && pilotMyHistoryCache.has(myHistKey)
      ? Promise.resolve({ results: pilotMyHistoryCache.get(myHistKey) })
      : user
        ? db.prepare(
            `SELECT b.*, r.crash_x10000 FROM pilot_bets b JOIN pilot_rounds r ON r.round_no = b.round_no
             WHERE b.user_id = ? AND b.status IN ('cashed','lost')
             ORDER BY b.round_no DESC, b.slot LIMIT 20`,
          ).bind(user.id).all()
        : Promise.resolve({ results: [] }),
  ]);
  if (!betsCached) pilotBetsCache = { key: betsKey, rows: betsRes?.results || [], expiresAt: now + 800 };
  if (user && !pilotMyHistoryCache.has(myHistKey)) {
    if (pilotMyHistoryCache.size > 500) pilotMyHistoryCache.clear();
    pilotMyHistoryCache.set(myHistKey, myHistoryRes?.results || []);
  }
  // 历史倍数条：最近 20 局爆点（行存在用行内值，空局用确定性派生）。
  const historyNos = [];
  const histStart = crashed ? roundNo : roundNo - 1;
  for (let n = histStart; n >= Math.max(1, histStart - 19); n -= 1) historyNos.push(n);
  const historyKey = historyNos.join(",");
  const historyRows = pilotHistoryCache.key === historyKey
    ? pilotHistoryCache.rows
    : historyNos.length
      ? (await db
          .prepare(`SELECT round_no, crash_x10000 FROM pilot_rounds WHERE round_no IN (${historyNos.map(() => "?").join(",")})`)
          .bind(...historyNos)
          .all())?.results || []
      : [];
  pilotHistoryCache = { key: historyKey, rows: historyRows };
  const rowCrash = new Map(historyRows.map((r) => [Number(r.round_no), Number(r.crash_x10000)]));
  const history = [];
  for (const n of historyNos) {
    history.push({ roundNo: n, crashX: (rowCrash.get(n) ?? (await derivedCrashX10000(db, n))) / 10000 });
  }
  const wallets = user ? await getWallets(db, user) : null;
  const botControl = await getBotControl(db);
  const displayBets = pilotDisplayBets(row, now,
    { enabled: botControl.enabled && botControl.games.pilot, countScale: botControl.countScale });
  const displayFull = displayBets.full || displayBets;
  const currentMultiplier =
    phase === "betting" ? 1 : crashed ? Number(row.crash_x10000) / 10000
      : pilotMultiplierAt(now - Number(row.flight_started_at));
  return {
    serverNow: now,
    roundNo,
    phase,
    cycleStartedAt: Number(row.cycle_started_at),
    bettingEndsAt: Number(row.betting_ends_at),
    flightStartedAt: Number(row.flight_started_at),
    cycleEndsAt: Number(row.cycle_ends_at),
    bettingOpen: phase === "betting",
    currentMultiplier,
    seedHash: row.seed_hash,
    // 坠毁前绝不下发爆点与 seed。
    crashX: crashed ? Number(row.crash_x10000) / 10000 : null,
    seed: crashed ? row.seed : null,
    // 真人注 + 人机展示注混排（人机不入账、不进限额/统计）
    bets: [...(betsRes?.results || []).map((b) => publicBet(b, b.username, b)),
      ...displayBets]
      .sort((a, b) => b.amountCents - a.amountCents).slice(0, 60),
    displayPeopleTotal: new Set(displayFull.map((b) => b.botId)).size,
    displayTotalCents: displayFull.reduce((sum, b) => sum + b.amountCents, 0),
    myBets: (myRes?.results || []).map((b) => publicBet(b)),
    myHistory: (myHistoryRes?.results || []).map((b) => ({
      ...publicBet(b),
      crashX: Number(b.crash_x10000) / 10000,
    })),
    history,
    authenticated: Boolean(user),
    user: user ? { ...publicUser(user), wallets } : null,
    wallets,
    venue: "pilot",
    balanceCents: wallets ? wallets.venues.pilot.balanceCents : 0,
    limits: {
      minBetCents: PILOT_MIN_BET_CENTS,
      maxBetCents: PILOT_MAX_BET_CENTS,
      maxTableCents: PILOT_MAX_TABLE_CENTS,
      maxPayoutCents: PILOT_MAX_PAYOUT_CENTS,
      bettingMs: PILOT_BETTING_MS,
      crashDisplayMs: PILOT_CRASH_DISPLAY_MS,
      k: PILOT_K,
      rtp: PILOT_RTP,
      maxCrashX: 1000,
    },
  };
}

function publicCacheKey(now, row) {
  const phase = row ? phaseOf(row, now) : "x";
  const seg = phase === "crashed" ? "crashed" : `${phase}${Math.floor(now / 500)}`;
  return `pilot-public-${row ? Number(row.round_no) : 0}-${seg}`;
}
async function personalState(db, user, pub, row, now) {
  const phase = phaseOf(row, now);
  const crashed = phase === "crashed";
  const live = { phase, bettingOpen: phase === "betting",
    currentMultiplier: phase === "betting" ? 1 : crashed ? Number(row.crash_x10000) / 10000
      : pilotMultiplierAt(now - Number(row.flight_started_at)),
    crashX: crashed ? Number(row.crash_x10000) / 10000 : null,
    seed: crashed ? row.seed : null };
  if (!user) return { ...live, myBets: [], myHistory: [], authenticated: false, user: null, wallets: null, venue: "pilot", balanceCents: 0 };
  const [myRes, histRes, wallets] = await Promise.all([
    db.prepare("SELECT * FROM pilot_bets WHERE round_no = ? AND user_id = ? ORDER BY slot")
      .bind(pub.roundNo, user.id).all(),
    db.prepare(`SELECT b.*, r.crash_x10000 FROM pilot_bets b JOIN pilot_rounds r ON r.round_no = b.round_no
       WHERE b.user_id = ? AND b.status IN ('cashed','lost') ORDER BY b.round_no DESC, b.slot LIMIT 20`)
      .bind(user.id).all(),
    getWallets(db, user),
  ]);
  return { ...live,
    myBets: (myRes?.results || []).map((b) => publicBet(b)),
    myHistory: (histRes?.results || []).map((b) => ({ ...publicBet(b), crashX: Number(b.crash_x10000) / 10000 })),
    authenticated: true, user: { ...publicUser(user), wallets }, wallets, venue: "pilot",
    balanceCents: wallets.venues.pilot.balanceCents };
}
async function cachedState(db, user, now, row) {
  const key = publicCacheKey(now, row);
  const cached = await edgeCacheGet(key);
  if (cached && cached.roundNo === Number(row.round_no)) {
    return { ...cached, serverNow: now, ...(await personalState(db, user, cached, row, now)) };
  }
  const full = await buildState(db, user, now, row);
  await edgeCachePut(key, publicStatePart(full), 1);
  return full;
}

async function handleBet(db, user, payload, now, row, opts = {}) {
  const slot = String(payload?.slot || "");
  const amountCents = Number(payload?.amountCents);
  const requestId = String(payload?.requestId || "");
  const autoRaw = payload?.autoX;
  const autoX100 = autoRaw === null || autoRaw === undefined || autoRaw === ""
    ? null : Math.round(Number(autoRaw) * 100);
  if (!["A", "B"].includes(slot)) return err(400, "BAD_SLOT", "投注面板不正确");
  if (!Number.isSafeInteger(amountCents) || amountCents < PILOT_MIN_BET_CENTS
    || amountCents > PILOT_MAX_BET_CENTS || amountCents % 100 !== 0) {
    return err(400, "BAD_AMOUNT", "投注金额须为 ¥1–¥1,000 整元");
  }
  if (autoX100 !== null && (!Number.isSafeInteger(autoX100) || autoX100 < 101 || autoX100 > 100000)) {
    return err(400, "BAD_AUTO", "自动提现倍数须在 1.01–1000 之间");
  }
  if (!validRequestId(requestId)) return err(400, "BAD_REQUEST", "请求编号不正确，请刷新后重试");
  const roundNo = Number(row.round_no);
  const existing = await db.prepare("SELECT * FROM pilot_bets WHERE id = ?").bind(requestId).first();
  if (existing) {
    if (existing.user_id !== user.id || existing.slot !== slot
      || Number(existing.amount_cents) !== amountCents || Number(existing.round_no) !== roundNo) {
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
  if (phaseOf(row, now) !== "betting") return err(409, "BETTING_CLOSED", "本局已起飞，等待下一局投注");
  const ledgerId = `pilot-bet-${requestId}`;
  await ensureVenueWallet(db, user.id, "pilot");
  await db.batch([
    db
      .prepare(
        `INSERT INTO pilot_bets (id, round_no, user_id, slot, amount_cents, auto_x100, status, created_at, updated_at)
         SELECT ?, ?, ?, ?, ?, ?, 'active', ?, ?
         WHERE EXISTS (SELECT 1 FROM venue_wallets WHERE user_id = ? AND venue = 'pilot' AND balance_cents >= ?)
           AND EXISTS (SELECT 1 FROM pilot_rounds WHERE round_no = ? AND status = 'open' AND betting_ends_at > ?)
           AND NOT EXISTS (SELECT 1 FROM pilot_bets
                WHERE round_no = ? AND user_id = ? AND slot = ? AND status = 'active')
           AND (SELECT COALESCE(SUM(amount_cents),0) FROM pilot_bets
                WHERE round_no = ? AND status = 'active') + ? <= ?
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(requestId, roundNo, user.id, slot, amountCents, autoX100, now, now,
        user.id, amountCents, roundNo, now, roundNo, user.id, slot,
        roundNo, amountCents, PILOT_MAX_TABLE_CENTS),
    db
      .prepare(
        `UPDATE users SET last_round_id = ?, updated_at = ?
         WHERE id = ?
           AND EXISTS (SELECT 1 FROM pilot_bets WHERE id = ? AND user_id = users.id AND status = 'active')
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(ledgerId, now, user.id, requestId, ledgerId),
    db
      .prepare(
        `UPDATE venue_wallets SET balance_cents = balance_cents - ?, updated_at = ?
         WHERE user_id = ? AND venue = 'pilot' AND balance_cents >= ?
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM pilot_bets WHERE id = ? AND user_id = ? AND status = 'active')
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(amountCents, now, user.id, amountCents, user.id, ledgerId, requestId, user.id, ledgerId),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'pilot', ?, balance_cents, ?, ?, ? FROM venue_wallets
         WHERE user_id = ? AND venue = 'pilot'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM pilot_bets WHERE id = ? AND user_id = ? AND status = 'active')
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(ledgerId, user.id, -amountCents, requestId,
        JSON.stringify({
          venue: "pilot", roundNo, slot, autoX: autoX100 ? autoX100 / 100 : null,
          note: `CG飞行员第${roundNo}局投注（${slot}注）`,
        }),
        now, user.id, user.id, ledgerId, requestId, user.id),
  ]);
  const bet = await db.prepare("SELECT * FROM pilot_bets WHERE id = ?").bind(requestId).first();
  if (!bet) {
    if ((await venueBalance(db, user.id, "pilot")) < amountCents) return err(402, "INSUFFICIENT_BALANCE", venueInsufficientMessage("pilot"));
    const mine = await db
      .prepare("SELECT id FROM pilot_bets WHERE round_no = ? AND user_id = ? AND slot = ? AND status = 'active'")
      .bind(roundNo, user.id, slot)
      .first();
    if (mine) return err(409, "SLOT_TAKEN", `${slot}注已投注，可用另一注或取消后重投`);
    const total = await db
      .prepare("SELECT COALESCE(SUM(amount_cents),0) AS total FROM pilot_bets WHERE round_no = ? AND status = 'active'")
      .bind(roundNo)
      .first();
    if (Number(total?.total || 0) + amountCents > PILOT_MAX_TABLE_CENTS) {
      return err(400, "BET_LIMIT_TABLE", "本局全桌投注已达上限 ¥50,000");
    }
    return err(409, "BETTING_CLOSED", "本局已起飞，等待下一局投注");
  }
  if (opts.skipState) return ok({ bet: publicBet(bet), duplicate: false });
  return ok({ ...(await buildState(db, user, now, row)), bet: publicBet(bet), duplicate: false });
}

async function handleCancel(db, user, payload, now, row, opts = {}) {
  const betId = String(payload?.betId || "");
  const requestId = String(payload?.requestId || "");
  if (!validRequestId(betId) || !validRequestId(requestId)) {
    return err(400, "BAD_REQUEST", "请求编号不正确，请刷新后重试");
  }
  const bet = await db.prepare("SELECT * FROM pilot_bets WHERE id = ?").bind(betId).first();
  if (!bet || bet.user_id !== user.id) return err(404, "BET_NOT_FOUND", "投注记录不存在");
  if (bet.status === "cancelled") {
    if (opts.skipState) return ok({ bet: publicBet(bet), refundCents: Number(bet.amount_cents), duplicate: true });
    return ok({ ...(await buildState(db, user, now, row)), bet: publicBet(bet), refundCents: Number(bet.amount_cents), duplicate: true });
  }
  if (Number(bet.round_no) !== Number(row.round_no) || phaseOf(row, now) !== "betting" || bet.status !== "active") {
    return err(409, "BETTING_CLOSED", "已起飞，不能取消投注");
  }
  const ledgerId = `pilot-cancel-${betId}`;
  await ensureVenueWallet(db, user.id, "pilot");
  await db.batch([
    db
      .prepare(
        `UPDATE pilot_bets SET status = 'cancelled', cancel_request_id = ?, updated_at = ?
         WHERE id = ? AND user_id = ? AND status = 'active'
           AND EXISTS (SELECT 1 FROM pilot_rounds WHERE round_no = ? AND status = 'open' AND betting_ends_at > ?)`,
      )
      .bind(requestId, now, betId, user.id, Number(row.round_no), now),
    db
      .prepare(
        `UPDATE users SET last_round_id = ?, updated_at = ?
         WHERE id = ?
           AND EXISTS (SELECT 1 FROM pilot_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(ledgerId, now, user.id, betId, requestId, ledgerId),
    db
      .prepare(
        `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
         WHERE user_id = ? AND venue = 'pilot'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM pilot_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(Number(bet.amount_cents), now, user.id, user.id, ledgerId, betId, requestId, ledgerId),
    db
      .prepare(
        `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'pilot', ?, balance_cents, ?, ?, ? FROM venue_wallets
         WHERE user_id = ? AND venue = 'pilot'
           AND EXISTS (SELECT 1 FROM users WHERE id = ? AND last_round_id = ?)
           AND EXISTS (SELECT 1 FROM pilot_bets WHERE id = ? AND status = 'cancelled' AND cancel_request_id = ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(ledgerId, user.id, Number(bet.amount_cents), betId,
        JSON.stringify({ venue: "pilot", roundNo: Number(bet.round_no), slot: bet.slot, cancelled: true, note: `CG飞行员第${bet.round_no}局取消投注退款（${bet.slot}注）` }),
        now, user.id, user.id, ledgerId, betId, requestId),
  ]);
  const after = await db.prepare("SELECT * FROM pilot_bets WHERE id = ?").bind(betId).first();
  if (!after || after.status !== "cancelled") return err(409, "BETTING_CLOSED", "已起飞，不能取消投注");
  if (opts.skipState) {
    return ok({ bet: publicBet(after), refundCents: Number(bet.amount_cents), duplicate: after.cancel_request_id !== requestId });
  }
  return ok({
    ...(await buildState(db, user, now, row)),
    bet: publicBet(after),
    refundCents: Number(bet.amount_cents),
    duplicate: after.cancel_request_id !== requestId,
  });
}

/** 批量投注（A/B 连点合并）：逐笔原子守卫+幂等，部分成功逐笔结果，最后只回一次全状态。 */
async function handleBetBatch(db, user, payload, now, row) {
  const bets = payload?.bets;
  if (!Array.isArray(bets) || bets.length === 0 || bets.length > 2) {
    return err(400, "BAD_BATCH", "批量投注须为 1-2 笔");
  }
  const results = [];
  let accepted = 0;
  const seen = new Set();
  for (const item of bets) {
    const requestId = String(item?.requestId || "");
    if (seen.has(requestId)) {
      results.push({ requestId, ok: false, code: "REQUEST_CONFLICT", message: "批量投注请求编号重复" });
      continue;
    }
    seen.add(requestId);
    const r = await handleBet(db, user,
      { slot: String(item?.slot || ""), amountCents: Number(item?.amountCents), autoX: item?.autoX ?? null, requestId },
      now, row, { skipState: true });
    if (r.status === 200) {
      accepted += 1;
      results.push({ requestId, ok: true, bet: r.body.bet, duplicate: !!r.body.duplicate });
    } else {
      results.push({ requestId, ok: false, code: r.body.code || "BET_FAILED", message: r.body.message || "下注失败" });
    }
  }
  return ok({ ...(await buildState(db, user, now, row)), results, accepted });
}

/** 批量取消：逐笔退款守卫+幂等，部分成功逐笔结果。 */
async function handleCancelBatch(db, user, payload, now, row) {
  const cancels = payload?.cancels;
  if (!Array.isArray(cancels) || cancels.length === 0 || cancels.length > 2) {
    return err(400, "BAD_BATCH", "批量取消须为 1-2 笔");
  }
  const results = [];
  let accepted = 0;
  for (const item of cancels) {
    const requestId = String(item?.requestId || "");
    const r = await handleCancel(db, user,
      { betId: String(item?.betId || ""), requestId }, now, row, { skipState: true });
    if (r.status === 200) {
      accepted += 1;
      results.push({ requestId, ok: true, bet: r.body.bet, refundCents: r.body.refundCents, duplicate: !!r.body.duplicate });
    } else {
      results.push({ requestId, ok: false, code: r.body.code || "CANCEL_FAILED", message: r.body.message || "取消失败" });
    }
  }
  return ok({ ...(await buildState(db, user, now, row)), results, accepted });
}

async function handleCashout(db, user, payload, now, row) {
  const betId = String(payload?.betId || "");
  const requestId = String(payload?.requestId || "");
  if (!validRequestId(betId) || !validRequestId(requestId)) {
    return err(400, "BAD_REQUEST", "请求编号不正确，请刷新后重试");
  }
  const bet = await db.prepare("SELECT * FROM pilot_bets WHERE id = ?").bind(betId).first();
  if (!bet || bet.user_id !== user.id) return err(404, "BET_NOT_FOUND", "投注记录不存在");
  if (bet.status === "cashed") {
    if (payload?.light) {
      const fresh = await getUserById(db, user.id);
      return ok({ light: true, serverNow: now, roundNo: Number(row.round_no), phase: phaseOf(row, now),
        bet: publicBet(bet), duplicate: true, user: fresh ? publicUser(fresh) : null,
        wallets: fresh ? await getWallets(db, fresh) : null, venue: "pilot",
        balanceCents: fresh ? await venueBalance(db, fresh.id, "pilot") : 0 });
    }
    return ok({ ...(await buildState(db, user, now, row)), bet: publicBet(bet), duplicate: true });
  }
  if (bet.status !== "active" || Number(bet.round_no) !== Number(row.round_no)) {
    return err(409, "ALREADY_CRASHED", "飞机已坠毁，本注已结算");
  }
  const phase = phaseOf(row, now);
  if (phase === "betting") return err(409, "NOT_FLYING", "尚未起飞，可取消投注");
  if (phase === "crashed" || now >= Number(row.crash_at)) {
    return err(409, "ALREADY_CRASHED", "飞机已坠毁，提现失败");
  }
  // 按服务器收到请求时刻倍数结算；倍数向下取整到 0.0001。
  const multiplierX10000 = Math.floor(pilotMultiplierAt(now - Number(row.flight_started_at)) * 10000);
  if (multiplierX10000 >= Number(row.crash_x10000)) {
    return err(409, "ALREADY_CRASHED", "飞机已坠毁，提现失败");
  }
  const paid = await payCashout(db, bet, Math.max(10000, multiplierX10000), now, "manual");
  if (!paid) return err(409, "ALREADY_CRASHED", "飞机已坠毁，提现失败");
  if (payload?.light) {
    // 精简响应：只回本注+余额+服务器时刻，前端合并进现有状态，减少查库与传输。
    const fresh = await getUserById(db, user.id);
    return ok({ light: true, serverNow: now, roundNo: Number(row.round_no), phase: phaseOf(row, now),
      bet: publicBet(paid), duplicate: false, user: fresh ? publicUser(fresh) : null,
      wallets: fresh ? await getWallets(db, fresh) : null, venue: "pilot",
      balanceCents: fresh ? await venueBalance(db, fresh.id, "pilot") : 0 });
  }
  return ok({ ...(await buildState(db, user, now, row)), bet: publicBet(paid), duplicate: false });
}

/** 核心处理（可注入时钟供测试）；user 可为 null（未登录只看）。 */
export async function handlePilot(db, user, payload, now = Date.now()) {
  await ensureSchema(db);
  const action = String(payload?.action || "");
  if (!["state", "bet", "betBatch", "cancel", "cancelBatch", "cashout"].includes(action)) {
    return err(400, "BAD_ACTION", "操作类型不正确");
  }
  if (action !== "state" && !user?.id) return err(401, "UNAUTHORIZED", "请先登录账号");
  const row = await ensureCurrentPilotRound(db, now);
  if (action === "cashout") {
    // 提现快路径：不做全桌结算扫描/自动提现批处理/重复查用户，倍数按服务器收到时刻 now。
    // 自动提现与坠毁结算由 state 轮询（飞行期 250ms）懒触发，不影响手动提现口径。
    return handleCashout(db, user, payload, now, row);
  }
  const freshUser = user?.id ? await getUserById(db, user.id) : null;
  if (action !== "state" && !freshUser) return err(401, "UNAUTHORIZED", "请先登录账号");
  await settleDuePilotRounds(db, now);
  await processAutoCashouts(db, row, now);
  const current = (await db.prepare("SELECT * FROM pilot_rounds WHERE round_no = ?").bind(Number(row.round_no)).first()) || row;
  if ((action === "bet" || action === "betBatch") && freshUser && requireNotBanned(freshUser)) {
    const e = requireNotBanned(freshUser);
    return err(403, "BANNED", JSON.parse(await e.text()).message);
  }
  if (action === "state") return ok(await cachedState(db, freshUser, now, current));
  const result = action === "bet" ? await handleBet(db, freshUser, payload, now, current)
    : action === "betBatch" ? await handleBetBatch(db, freshUser, payload, now, current)
    : action === "cancel" ? await handleCancel(db, freshUser, payload, now, current)
    : await handleCancelBatch(db, freshUser, payload, now, current);
  if (result?.body?.roundNo) await edgeCachePut(publicCacheKey(now, current), publicStatePart(result.body), 1);
  return result;
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    const payload = await parseJsonBody(request);
    const action = String(payload?.action || "");
    if (action === "state") { const g = publicApiGuard(request, "pilot-state"); if (g) return g; }
    const user = await getSessionUser(env.DB, request);
    if (action !== "state" && !user) return apiError("UNAUTHORIZED", "请先登录账号", 401);
    if (action === "bet" || action === "betBatch" || action === "cashout" || action === "cancel" || action === "cancelBatch") {
      if (!(await checkRateLimit(env.DB, request, `pilot-${action}`, 120, 60 * 1000, user.id))) {
        return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
      }
    }
    const { status, body } = await handlePilot(env.DB, user, payload, Date.now());
    return json(body, status);
  } catch (caught) {
    if (caught?.code && caught?.status) return apiError(caught.code, caught.message, caught.status);
    return apiError("SERVER_ERROR", "CG飞行员暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestGet({ request, env }) {
  const url = new URL(request.url);
  if (url.searchParams.get("public") !== "1") return apiError("METHOD_NOT_ALLOWED", "请求方式不正确", 405);
  const guard = publicApiGuard(request, "pilot-public");
  if (guard) return guard;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    const now = Date.now();
    await ensureSchema(env.DB);
    const row = await ensureCurrentPilotRound(env.DB, now);
    const key = publicCacheKey(now, row);
    const cached = await edgeCacheGet(key);
    if (cached) return publicJson({ ok: true, ...cached, serverNow: now }, 1, true);
    await settleDuePilotRounds(env.DB, now);
    await processAutoCashouts(env.DB, row, now);
    const current = (await env.DB.prepare("SELECT * FROM pilot_rounds WHERE round_no = ?").bind(Number(row.round_no)).first()) || row;
    const pub = publicStatePart(await buildState(env.DB, null, now, current));
    await edgeCachePut(key, pub, 1);
    return publicJson({ ok: true, ...pub }, 1, false);
  } catch { return apiError("SERVER_ERROR", "CG飞行员暂时不可用，请稍后再试", 500); }
}
