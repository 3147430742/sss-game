// SSS娱乐牛牛、骰宝（棋牌场馆）：服务器发牌、结算与幂等扣款。百家乐已升级为 24h 直播桌（/api/baccarat，真人视讯场馆）。
import {
  apiError,
  checkRateLimit,
  commitRound,
  getRound,
  getUserById,
  json,
  parseJsonBody,
  publicUser,
  requireCgBound,
  requireNotBanned,
  requireSameOrigin,
  requireUser,
  roundResult,
  stateForUser,
  validRequestId,
  venueBalance,
  venueInsufficientMessage,
  getWallets,
} from "../_lib/shared.js";
import { CARD_GAME_CONFIG, settleCardGame } from "../_lib/cardgames-engine.js";

const MAX_TOTAL_BET_CENTS = 1000000; // 单局最多 ¥10,000

async function responseForRound(env, userId, round, betResults) {
  const freshUser = await getUserById(env.DB, userId);
  const state = await stateForUser(env.DB, freshUser);
  const wallets = state.wallets || (await getWallets(env.DB, userId));
  return json({
    ok: true,
    result: roundResult(round),
    user: state.user,
    wallets,
    venue: "qipai",
    balanceCents: wallets.venues.qipai.balanceCents,
    orders: state.orders,
    g28History: state.g28History,
    cardGameHistory: state.cardGameHistory,
    exchangeRequests: state.exchangeRequests,
    betResults: betResults || undefined,
  });
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const { user, error } = await requireUser(env, request);
  if (error) return error;
  const banError = requireNotBanned(user);
  if (banError) return banError;

  try {
    if (!(await checkRateLimit(env.DB, request, "cardgames", 600, 10 * 60 * 1000, user.id))) {
      return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
    }
    const payload = await parseJsonBody(request);
    const game = String(payload?.game || "");
    if (game === "baccarat") {
      return apiError("BACCARAT_LIVE", "百家乐已升级为24小时直播桌，请刷新页面后从真人视讯进入", 410);
    }
    const config = CARD_GAME_CONFIG[game];
    if (!config) return apiError("BAD_GAME", "游戏类型不正确", 400);
    if (!validRequestId(payload?.requestId)) {
      return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
    }

    const existing = await getRound(env.DB, payload.requestId);
    if (existing) {
      if (existing.user_id !== user.id || existing.game !== game) {
        return apiError("REQUEST_CONFLICT", "请求编号冲突，请重试", 409);
      }
      if (Number(existing.applied) === 1) return responseForRound(env, user.id, existing);
      if (existing.status === "rejected") {
        return apiError("STATE_CONFLICT", "上一局状态已变化，请重新开局", 409);
      }
    }

    const cgError = requireCgBound(user);
    if (cgError) return cgError;

    // 批量下注格式 bets:[{zone,amountCents,requestId}]（连点合并一请求）与旧 betsCents 兼容；
    // 逐笔校验，单笔不合法只记该笔失败，有效笔聚合为一局原子结算（限额/余额口径不变）。
    const betsCents = {};
    const betResults = [];
    let totalBetCents = 0;
    if (Array.isArray(payload?.bets)) {
      if (payload.bets.length === 0 || payload.bets.length > 24) {
        return apiError("BAD_BETS", "批量下注须为 1-24 笔", 400);
      }
      for (const item of payload.bets) {
        const key = String(item?.zone || "");
        const amount = Number(item?.amountCents);
        const itemId = String(item?.requestId || "");
        if (!(key in config.odds)) {
          betResults.push({ requestId: itemId, ok: false, code: "BAD_ZONE", message: "投注区域不正确" });
          continue;
        }
        if (!Number.isSafeInteger(amount) || amount <= 0 || amount % 100 !== 0) {
          betResults.push({ requestId: itemId, ok: false, code: "BAD_AMOUNT", message: "投注金额必须是整元" });
          continue;
        }
        betsCents[key] = (betsCents[key] || 0) + amount;
        totalBetCents += amount;
        betResults.push({ requestId: itemId, ok: true, zone: key, amountCents: amount });
      }
    } else {
      const rawBets = payload?.betsCents;
      if (!rawBets || typeof rawBets !== "object" || Array.isArray(rawBets)) {
        return apiError("BAD_BETS", "投注内容不正确", 400);
      }
      for (const [key, value] of Object.entries(rawBets)) {
        if (!(key in config.odds)) return apiError("BAD_BETS", "投注区域不正确", 400);
        const amount = Number(value);
        if (!Number.isSafeInteger(amount) || amount < 0 || amount % 100 !== 0) {
          return apiError("BAD_BETS", "投注金额必须是整元", 400);
        }
        if (amount > 0) {
          betsCents[key] = amount;
          totalBetCents += amount;
        }
      }
    }
    if (totalBetCents <= 0) return apiError("BAD_BETS", "请先下注", 400);
    if (totalBetCents > MAX_TOTAL_BET_CENTS) {
      return apiError("BET_TOO_LARGE", "单局投注不能超过 ¥10,000", 400);
    }
    if ((await venueBalance(env.DB, user.id, "qipai")) < totalBetCents) {
      return apiError("INSUFFICIENT_BALANCE", venueInsufficientMessage("qipai"), 402);
    }

    const settled = settleCardGame(game, betsCents);
    const result = {
      ...settled,
      totalBetCents,
      winCents: settled.payoutCents,
    };
    const committed = await commitRound(env.DB, {
      requestId: payload.requestId,
      user,
      game,
      betCents: totalBetCents,
      winCents: settled.payoutCents,
      deltaCents: settled.payoutCents - totalBetCents,
      result,
      requireBalanceCents: totalBetCents,
      expectedFreeLeft: Number(user.free_left || 0),
      expectedFreeBetCents: Number(user.free_bet_cents || 0),
      newFreeLeft: Number(user.free_left || 0),
      newFreeBetCents: Number(user.free_bet_cents || 0),
      newFreeWinCents: Number(user.free_win_cents || 0),
      venue: "qipai",
      ledgerType: game,
      metadata: {
        gameName: config.name,
        outcome: settled.outcome,
        outcomeName: settled.outcomeName,
        totalBetCents,
        payoutCents: settled.payoutCents,
      },
    });

    if (committed.conflict) return apiError("REQUEST_CONFLICT", "请求编号冲突，请重试", 409);
    if (committed.rejected) {
      if ((await venueBalance(env.DB, user.id, "qipai")) < totalBetCents) {
        return apiError("INSUFFICIENT_BALANCE", venueInsufficientMessage("qipai"), 402);
      }
      return apiError("STATE_CONFLICT", "游戏状态已变化，请重新开局", 409);
    }
    return responseForRound(env, user.id, committed.round, betResults.length ? betResults : undefined);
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
  const freshUser = await getUserById(env.DB, user.id);
  const state = await stateForUser(env.DB, freshUser);
  const wallets = state.wallets || (await getWallets(env.DB, freshUser));
  return json({
    ok: true,
    service: "sss-cloud-cardgames",
    user: { ...publicUser(freshUser), wallets },
    wallets,
    venue: "qipai",
    balanceCents: wallets.venues.qipai.balanceCents,
    cardGameHistory: state.cardGameHistory,
  });
}
