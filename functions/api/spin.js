import {
  accountSlotRoomRound,
  apiError,
  checkRateLimit,
  commitRound,
  getRound,
  getSlotTuning,
  getUserById,
  maybeRunHouseAutoOps,
  json,
  parseJsonBody,
  processSlotLossCompensationForRound,
  publicUser,
  requireCgBound,
  requireNotBanned,
  requireSameOrigin,
  requireUser,
  roundResult,
  slotRoomState,
  slotTuningFactors,
  stateForUser,
  validRequestId,
  venueBalance,
  venueInsufficientMessage,
  getWallets,
} from "../_lib/shared.js";
import { BET_LEVELS_CENTS, SLOT_CONFIG, settleSlot } from "../_lib/slot-engine.js";
import { MAFIA_CONFIG, settleMafia } from "../_lib/mafia-engine.js";

// 三款老虎机各自独立的免费旋转状态列。
const FREE_STATE = {
  nr: { left: "free_left", bet: "free_bet_cents", win: "free_win_cents",
        expLeft: "expectedFreeLeft", expBet: "expectedFreeBetCents",
        newLeft: "newFreeLeft", newBet: "newFreeBetCents", newWin: "newFreeWinCents" },
  mj: { left: "mj_free_left", bet: "mj_free_bet_cents", win: "mj_free_win_cents",
        expLeft: "expectedMjFreeLeft", expBet: "expectedMjFreeBetCents",
        newLeft: "newMjFreeLeft", newBet: "newMjFreeBetCents", newWin: "newMjFreeWinCents" },
  mf: { left: "mf_free_left", bet: "mf_free_bet_cents", win: "mf_free_win_cents",
        expLeft: "expectedMfFreeLeft", expBet: "expectedMfFreeBetCents",
        newLeft: "newMfFreeLeft", newBet: "newMfFreeBetCents", newWin: "newMfFreeWinCents" },
};
const BUY_FREE = {
  // NEON 购买价投注x13（免费期望返还约10-11倍投注，旧价x75明显不划算）。
  nr: { mult: 13, spins: () => SLOT_CONFIG.nr.baseFree },
  mf: { mult: MAFIA_CONFIG.buyFreeMult, spins: () => MAFIA_CONFIG.baseFree },
};

async function responseForRound(env, userId, round) {
  // 自动运营懒触发：冷却/节流内只读一次设置；失败绝不影响本局结算，玩家端不下发调控数据。
  try { await maybeRunHouseAutoOps(env.DB); } catch {}
  const roomAccounting = await accountSlotRoomRound(env.DB, round.request_id);
  const slotLossCompensation = await processSlotLossCompensationForRound(env.DB, round.request_id);
  let slotRoomPrize = null;
  if (roomAccounting?.distribution?.status === "completed") {
    const payout = await env.DB
      .prepare(
        `SELECT amount_cents, bet_cents, total_bet_cents
         FROM slot_room_payouts
         WHERE cycle_id = ? AND user_id = ? AND status = 'paid'`,
      )
      .bind(roomAccounting.distribution.cycleId, userId)
      .first();
    if (payout && Number(payout.amount_cents || 0) > 0) {
      slotRoomPrize = {
        cycleNo: roomAccounting.distribution.cycleNo,
        amountCents: Number(payout.amount_cents || 0),
        betCents: Number(payout.bet_cents || 0),
        totalBetCents: Number(payout.total_bet_cents || 0),
        prizeCents: roomAccounting.distribution.prizeCents,
      };
    }
  }
  const freshUser = await getUserById(env.DB, userId);
  const state = await stateForUser(env.DB, freshUser);
  const wallets = state.wallets || (await getWallets(env.DB, userId));
  return json({
    ok: true,
    result: roundResult(round),
    user: state.user,
    wallets,
    venue: "cjb",
    balanceCents: wallets.venues.cjb.balanceCents,
    orders: state.orders,
    g28History: state.g28History,
    slotRoom: state.slotRoom,
    slotRoomPrize,
    slotLossCompensation,
  });
}

async function handleSpin(request, env, user, payload) {
  const game = String(payload?.game || "");
  if (!FREE_STATE[game]) return apiError("BAD_GAME", "游戏类型不正确", 400);
  if (!validRequestId(payload?.requestId)) {
    return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  }

  const existing = await getRound(env.DB, payload.requestId);
  if (existing) {
    if (existing.user_id !== user.id) return apiError("REQUEST_CONFLICT", "请求编号冲突，请重试", 409);
    if (Number(existing.applied) === 1) return responseForRound(env, user.id, existing);
    if (existing.status === "rejected") {
      return apiError("STATE_CONFLICT", "上一局状态已变化，请重新点击旋转", 409);
    }
  }

  const cgError = requireCgBound(user);
  if (cgError) return cgError;
  const fs = FREE_STATE[game];
  const freeLeftOf = Number(user[fs.left] || 0);
  const freeBetOf = Number(user[fs.bet] || 0);
  const isFree = freeLeftOf > 0;
  const mode = isFree ? "free" : "base";
  const betCents = isFree ? freeBetOf : Number(payload?.betCents);
  if (!BET_LEVELS_CENTS.includes(betCents)) {
    return apiError("BAD_BET", "投注金额不正确", 400);
  }
  if (!isFree && (await venueBalance(env.DB, user.id, "cjb")) < betCents) {
    return apiError("INSUFFICIENT_BALANCE", venueInsufficientMessage("cjb"), 402);
  }

  // 概率实时调控：每局直接读 D1，后台保存后下一局立即生效（不下发给玩家端）。
  const { tuning } = await getSlotTuning(env.DB);
  const factors = slotTuningFactors(tuning, game);
  const result = game === "mf"
    ? settleMafia(betCents, mode, { tuning: factors })
    : settleSlot(game, betCents, mode, factors);
  const previousFreeLeft = freeLeftOf;
  const previousFreeBet = freeBetOf;
  const previousFreeWin = Number(user[fs.win] || 0);

  let newFreeLeft;
  let newFreeBetCents;
  let newFreeWinCents;
  if (isFree) {
    newFreeLeft = Math.max(0, previousFreeLeft - 1 + result.freeSpins);
    newFreeBetCents = newFreeLeft > 0 ? betCents : 0;
    newFreeWinCents = previousFreeWin + result.totalCents;
  } else if (result.freeSpins > 0) {
    newFreeLeft = result.freeSpins;
    newFreeBetCents = betCents;
    newFreeWinCents = 0;
  } else {
    newFreeLeft = previousFreeLeft;
    newFreeBetCents = previousFreeBet;
    newFreeWinCents = previousFreeWin;
  }
  // 只写本游戏的免费状态列，其他游戏状态不被覆盖（commitRound 动态列）。
  const freeStateOptions = {
    [fs.expLeft]: previousFreeLeft,
    [fs.expBet]: previousFreeBet,
    [fs.newLeft]: newFreeLeft,
    [fs.newBet]: newFreeBetCents,
    [fs.newWin]: newFreeWinCents,
  };

  const deltaCents = isFree ? result.totalCents : result.totalCents - betCents;
  const committed = await commitRound(env.DB, {
    requestId: payload.requestId,
    user,
    game,
    betCents: isFree ? 0 : betCents,
    winCents: result.totalCents,
    deltaCents,
    result,
    requireBalanceCents: isFree ? 0 : betCents,
    ...freeStateOptions,
    venue: "cjb",
    ledgerType: isFree ? "slot_free_spin" : "slot_spin",
    metadata: { game, mode, betCents, winCents: result.totalCents, freeSpins: result.freeSpins },
  });

  if (committed.conflict) return apiError("REQUEST_CONFLICT", "请求编号冲突，请重试", 409);
  if (committed.rejected) {
    if (!isFree && (await venueBalance(env.DB, user.id, "cjb")) < betCents) {
      return apiError("INSUFFICIENT_BALANCE", venueInsufficientMessage("cjb"), 402);
    }
    return apiError("STATE_CONFLICT", "游戏状态已变化，请重新点击旋转", 409);
  }
  return responseForRound(env, user.id, committed.round);
}

async function handleBuyFree(request, env, user, payload) {
  const game = String(payload?.game || "nr");
  if (!BUY_FREE[game]) return apiError("BAD_GAME", "该游戏不能购买免费旋转", 400);
  const fs = FREE_STATE[game];
  if (!validRequestId(payload?.requestId)) {
    return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  }
  const existing = await getRound(env.DB, payload.requestId);
  if (existing) {
    if (existing.user_id !== user.id) return apiError("REQUEST_CONFLICT", "请求编号冲突，请重试", 409);
    if (Number(existing.applied) === 1) return responseForRound(env, user.id, existing);
    if (existing.status === "rejected") {
      return apiError("STATE_CONFLICT", "购买状态已变化，请重新点击", 409);
    }
  }

  const cgError = requireCgBound(user);
  if (cgError) return cgError;
  const betCents = Number(payload?.betCents);
  if (!BET_LEVELS_CENTS.includes(betCents)) return apiError("BAD_BET", "投注金额不正确", 400);
  if (Number(user[fs.left] || 0) > 0) {
    return apiError("FREE_ACTIVE", "免费旋转进行中，不能重复购买", 409);
  }
  const priceCents = betCents * BUY_FREE[game].mult;
  if ((await venueBalance(env.DB, user.id, "cjb")) < priceCents) {
    return apiError("INSUFFICIENT_BALANCE", `${venueInsufficientMessage("cjb")}（购买免费旋转需 ¥${priceCents / 100}）`, 402);
  }

  const freeSpins = BUY_FREE[game].spins();
  const result = {
    game,
    mode: "buyFree",
    betCents,
    priceCents,
    frames: [],
    totalCents: 0,
    winCents: 0,
    freeSpins,
    event: null,
    eventAmtCents: 0,
    capped: false,
  };
  const committed = await commitRound(env.DB, {
    requestId: payload.requestId,
    user,
    game: `${game}-buy`,
    betCents: priceCents,
    winCents: 0,
    deltaCents: -priceCents,
    result,
    requireBalanceCents: priceCents,
    [fs.expLeft]: 0,
    [fs.expBet]: Number(user[fs.bet] || 0),
    [fs.newLeft]: freeSpins,
    [fs.newBet]: betCents,
    [fs.newWin]: 0,
    venue: "cjb",
    ledgerType: "buy_free",
    metadata: { game, betCents, priceCents, freeSpins },
  });
  if (committed.conflict) return apiError("REQUEST_CONFLICT", "请求编号冲突，请重试", 409);
  if (committed.rejected) {
    return apiError("STATE_CONFLICT", "购买状态已变化，请重新点击", 409);
  }
  return responseForRound(env, user.id, committed.round);
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const { user, error } = await requireUser(env, request);
  if (error) return error;
  const banError = requireNotBanned(user);
  if (banError) return banError;

  try {
    if (!(await checkRateLimit(env.DB, request, "spin", 900, 10 * 60 * 1000, user.id))) {
      return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
    }
    const payload = await parseJsonBody(request);
    if (payload?.action === "spin") return handleSpin(request, env, user, payload);
    if (payload?.action === "buyFree") return handleBuyFree(request, env, user, payload);
    return apiError("BAD_ACTION", "请求类型不正确", 400);
  } catch (caught) {
    if (caught?.code && caught?.status) return apiError(caught.code, caught.message, caught.status);
    return apiError("SERVER_ERROR", "云端发牌暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const { user, error } = await requireUser(env, request);
  if (error) return error;
  const slotRoom = await slotRoomState(env.DB, user.id);
  const freshUser = (await getUserById(env.DB, user.id)) || user;
  const wallets = await getWallets(env.DB, freshUser);
  return json({ ok: true, service: "sss-cloud-spin", user: { ...publicUser(freshUser), wallets }, wallets, venue: "cjb", balanceCents: wallets.venues.cjb.balanceCents, slotRoom });
}
