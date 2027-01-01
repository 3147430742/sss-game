// SSS娱乐本人流水/明细接口：只返回当前登录账号自己的记录。
import {
  apiError,
  ensureSchema,
  json,
  requireSameOrigin,
  requireUser,
} from "../_lib/shared.js";

const GAME_NAMES = {
  nr: "NEON REELS",
  mj: "麻将夺宝",
  mf: "黑帮风云",
  g28: "大小单双 28",
  dragonTiger: "龙虎斗",
  baccarat: "百家乐",
  niuniu: "牛牛",
  sicbo: "骰宝",
  pilot: "CG飞行员",
  shannxi28: "shannxi28（陕西28）",
  zhajinhua: "炸金花（多人房）",
  holdem: "德州扑克（多人房）",
  "mahjong-tuidaohu": "麻将 · 推倒胡",
  "mahjong-hongzhong": "麻将 · 红中麻将",
  "mahjong-xuezhan": "麻将 · 血战到底",
  "nr-buy": "NEON REELS 购买免费旋转",
  "mf-buy": "黑帮风云 购买免费旋转",
};

const LEDGER_NAMES = {
  ban_clear: "账号封禁清零",
  admin_clear: "管理员清空余额",
  vip_reward: "VIP奖励",
  register_gift: "注册赠送",
  redeem: "卡密充值",
  admin_grant: "管理员下发",
  admin_deduct: "管理员扣减",
  exchange_request: "兑换扣除",
  exchange_refund: "兑换退款",
  slot_spin: "老虎机结算",
  slot_free_spin: "免费旋转结算",
  slot_room_prize: "老虎机房间瓜分",
  slot_loss_compensation: "老虎机输额补偿",
  g28: "大小单双 28 结算",
  dragonTiger: "龙虎斗结算",
  baccarat: "百家乐结算",
  niuniu: "牛牛结算",
  sicbo: "骰宝结算",
  pilot: "CG飞行员结算",
  shannxi28: "shannxi28结算",
  buy_free: "购买免费旋转",
  room_buyin: "房间带入",
  room_cashout: "房间带出",
  support58: "上级58扶持",
  support58_quota: "赠送58扶持（扣名额）",
  support_quota_grant: "扶持名额赠送",
  referral_auto_reward: "下级自动奖励288",
  rebate_self: "每日返水0.9%",
  rebate_downline: "下级返水0.4%",
  stage_tip: "大舞台打赏",
  stage_tip_received: "大舞台收到打赏",
  gift_tip: "礼物打赏",
  gift_tip_received: "收到礼物打赏",
  promo_first_recharge: "新人首充赠送",
  promo_signin: "开业签到奖励",
  venue_transfer_in: "转入场馆",
  venue_transfer_out: "场馆转回主余额",
};

function parseJson(value) {
  try {
    return JSON.parse(value || "{}");
  } catch {
    return {};
  }
}

function pageParams(url) {
  const limitRaw = Number(url.searchParams.get("limit") || 20);
  const offsetRaw = Number(url.searchParams.get("offset") || 0);
  return {
    limit: Number.isInteger(limitRaw) ? Math.min(50, Math.max(1, limitRaw)) : 20,
    offset: Number.isInteger(offsetRaw) ? Math.min(100000, Math.max(0, offsetRaw)) : 0,
  };
}

function gameDetail(row) {
  const result = parseJson(row.result_json);
  const detail = {
    mode: result.mode || null,
    event: result.event || null,
    freeSpins: Number(result.freeSpins || 0),
    barrel: result.barrel ?? null,
    capped: Boolean(result.capped),
    priceCents: Number(result.priceCents || 0),
  };
  detail.room = Boolean(result.room);
  detail.role = result.role || null;
  detail.tier = result.tier || null;
  detail.handName = result.handName || "";
  detail.patterns = Array.isArray(result.patterns) ? result.patterns : [];
  detail.fan = Number(result.fan || 0);
  detail.potCents = Number(result.potCents || 0);
  if (["dragonTiger", "baccarat", "niuniu", "sicbo", "zhajinhua", "holdem"].includes(row.game) || row.game.startsWith("mahjong-")) {
    detail.live = Boolean(result.live);
    detail.roundNo = result.roundNo ?? null;
    detail.outcome = result.outcome || "";
    detail.outcomeName = result.outcomeName || "";
    detail.winKeys = Array.isArray(result.winKeys) ? result.winKeys : [];
    detail.betsCents = result.betsCents || {};
    detail.totalBetCents = Number(result.totalBetCents || row.bet_cents || 0);
    detail.payoutCents = Number(result.payoutCents ?? row.win_cents ?? 0);
    detail.dragonCard = result.dragonCard || null;
    detail.tigerCard = result.tigerCard || null;
    detail.playerCards = result.playerCards || [];
    detail.bankerCards = result.bankerCards || [];
    detail.playerPoint = result.playerPoint ?? null;
    detail.bankerPoint = result.bankerPoint ?? null;
    detail.playerPair = Boolean(result.playerPair);
    detail.bankerPair = Boolean(result.bankerPair);
    detail.playerHand = result.playerHand || null;
    detail.bankerHand = result.bankerHand || null;
    detail.multiplier = Number(result.multiplier || 0);
    detail.dice = result.dice || [];
    detail.sum = result.sum ?? null;
    detail.triple = Boolean(result.triple);
  }
  if (row.game === "pilot" || row.game === "shannxi28") {
    detail.roundNo = result.roundNo ?? result.periodNo ?? null;
    detail.periodNo = result.periodNo ?? null;
    detail.slot = result.slot || null;
    detail.cashoutX = result.cashoutX ?? null;
    detail.crashX = result.crashX ?? null;
    detail.digits = Array.isArray(result.digits) ? result.digits : [];
    detail.sum = result.sum ?? null;
    detail.betsCents = result.betsCents || {};
    detail.totalBetCents = Number(result.totalBetCents || row.bet_cents || 0);
    detail.payoutCents = Number(result.payoutCents ?? row.win_cents ?? 0);
  }
  if (row.game === "g28") {
    detail.digits = Array.isArray(result.digits) ? result.digits : [];
    detail.sum = result.sum ?? null;
    detail.tagName = result.tagName || "";
    detail.winKeys = Array.isArray(result.winKeys) ? result.winKeys : [];
    detail.betsCents = result.betsCents || {};
    detail.totalBetCents = Number(result.totalBetCents || row.bet_cents || 0);
    detail.payoutCents = Number(result.payoutCents ?? row.win_cents ?? 0);
  }
  return detail;
}

async function gameHistory(db, user, limit, offset) {
  const [rows, countRow] = await Promise.all([
    db
      .prepare(
        `SELECT request_id, game, bet_cents, win_cents, delta_cents,
                balance_after_cents, result_json, created_at
         FROM game_rounds
         WHERE user_id = ? AND applied = 1
         ORDER BY created_at DESC, request_id DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(user.id, limit, offset)
      .all(),
    db
      .prepare("SELECT COUNT(*) AS n FROM game_rounds WHERE user_id = ? AND applied = 1")
      .bind(user.id)
      .first(),
  ]);
  const total = Number(countRow?.n || 0);
  return {
    items: (rows?.results || []).map((row) => ({
      id: row.request_id,
      game: row.game,
      gameName: GAME_NAMES[row.game] || row.game,
      betCents: Number(row.bet_cents || 0),
      winCents: Number(row.win_cents || 0),
      deltaCents: Number(row.delta_cents || 0),
      balanceAfterCents:
        row.balance_after_cents === null ? null : Number(row.balance_after_cents || 0),
      detail: gameDetail(row),
      createdAt: new Date(Number(row.created_at)).toISOString(),
    })),
    total,
    hasMore: offset + (rows?.results || []).length < total,
    nextOffset: offset + (rows?.results || []).length,
  };
}

async function ledgerHistory(db, user, limit, offset) {
  const [rows, countRow] = await Promise.all([
    db
      .prepare(
        `SELECT id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at
         FROM ledger
         WHERE user_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(user.id, limit, offset)
      .all(),
    db.prepare("SELECT COUNT(*) AS n FROM ledger WHERE user_id = ?").bind(user.id).first(),
  ]);
  const total = Number(countRow?.n || 0);
  return {
    items: (rows?.results || []).map((row) => {
      const metadata = parseJson(row.metadata_json);
      return {
        id: row.id,
        type: row.type,
        typeName: LEDGER_NAMES[row.type] || row.type,
        amountCents: Number(row.amount_cents || 0),
        balanceAfterCents: Number(row.balance_after_cents || 0),
        refId: row.ref_id || null,
        note: String(metadata.note || ""),
        cardMask: metadata.cardMask || null,
        exchangeId: metadata.exchangeId || null,
        units: metadata.units ?? null,
        cgAmount: metadata.cgAmount ?? null,
        slotRoomCycleNo: metadata.cycleNo ?? null,
        slotRoomBetCents: metadata.betCents ?? null,
        slotRoomTotalBetCents: metadata.totalBetCents ?? null,
        slotLossCompensationMilestoneNo: metadata.milestoneNo ?? null,
        slotLossCompensationJackpot: Boolean(metadata.jackpot),
        venue: metadata.venue || null,
        breakdown: metadata.breakdown || null,
        createdAt: new Date(Number(row.created_at)).toISOString(),
      };
    }),
    total,
    hasMore: offset + (rows?.results || []).length < total,
    nextOffset: offset + (rows?.results || []).length,
  };
}

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    const url = new URL(request.url);
    const type = url.searchParams.get("type") || "game";
    const { limit, offset } = pageParams(url);
    if (type === "game") {
      return json({ ok: true, type, ...(await gameHistory(env.DB, user, limit, offset)) });
    }
    if (type === "ledger") {
      return json({ ok: true, type, ...(await ledgerHistory(env.DB, user, limit, offset)) });
    }
    return apiError("BAD_TYPE", "记录类型不正确", 400);
  } catch {
    return apiError("SERVER_ERROR", "记录服务暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestPost() {
  return apiError("METHOD_NOT_ALLOWED", "请求方式不正确", 405);
}
