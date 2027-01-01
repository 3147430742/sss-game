// SSS娱乐 CG 币兑换接口：107 分（¥107.00 游戏余额）兑换 100 CG 币。
// 提交时原子扣款并创建待处理申请，管理员在余额后台标记发放或拒绝退款。
import {
  apiError,
  checkRateLimit,
  ensureSchema,
  getUserById,
  json,
  parseJsonBody,
  promoExchangeGate,
  publicExchangeRequest,
  requireCgBound,
  requireNotBanned,
  requireSameOrigin,
  requireUser,
  stateForUser,
  supportExchangeGate,
  validRequestId,
} from "../_lib/shared.js";

export const EXCHANGE_POINTS_CENTS = 10700;
export const EXCHANGE_CG_AMOUNT = 100;
const MAX_UNITS = 1000;

async function getExchange(db, id) {
  return db.prepare("SELECT * FROM exchange_requests WHERE id = ?").bind(id).first();
}

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  try {
    await ensureSchema(env.DB);
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    const rows = await env.DB
      .prepare(
        `SELECT * FROM exchange_requests
         WHERE user_id = ?
         ORDER BY created_at DESC LIMIT 30`,
      )
      .bind(user.id)
      .all();
    return json({
      ok: true,
      exchangeRequests: (rows?.results || []).map(publicExchangeRequest),
      pointsCentsPerUnit: EXCHANGE_POINTS_CENTS,
      cgAmountPerUnit: EXCHANGE_CG_AMOUNT,
    });
  } catch {
    return apiError("SERVER_ERROR", "兑换服务暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    const banError = requireNotBanned(user);
    if (banError) return banError;
    const cgError = requireCgBound(user);
    if (cgError) return cgError;

    const payload = await parseJsonBody(request);
    const units = Number(payload?.units);
    if (!Number.isInteger(units) || units < 1 || units > MAX_UNITS) {
      return apiError("BAD_UNITS", `兑换份数需为 1~${MAX_UNITS} 的整数`, 400);
    }
    const requestId = String(payload?.requestId || "").trim();
    if (!validRequestId(requestId)) {
      return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
    }
    if (!(await checkRateLimit(env.DB, request, "exchange", 60, 10 * 60 * 1000, user.id))) {
      return apiError("RATE_LIMIT", "兑换提交过于频繁，请稍后再试", 429);
    }

    const pointsCents = EXCHANGE_POINTS_CENTS * units;
    const cgAmount = EXCHANGE_CG_AMOUNT * units;
    const existing = await getExchange(env.DB, requestId);
    if (existing) {
      if (
        existing.user_id !== user.id ||
        Number(existing.units) !== units ||
        Number(existing.points_cents) !== pointsCents ||
        Number(existing.cg_amount) !== cgAmount
      ) {
        return apiError("REQUEST_CONFLICT", "请求编号冲突，请刷新后重试", 409);
      }
      const fresh = await getUserById(env.DB, user.id);
      return json({
        ok: true,
        duplicate: true,
        exchangeRequest: publicExchangeRequest(existing),
        ...(await stateForUser(env.DB, fresh)),
        message: "该兑换申请已提交，未重复扣款",
      });
    }

    const promoGate = await promoExchangeGate(env.DB, user.id);
    if (promoGate.blocked) {
      return apiError(
        "PROMO_TURNOVER_REQUIRED",
        `首充赠送 ¥${(promoGate.bonusCents / 100).toFixed(2)} 需累计流水满 ¥${(promoGate.requiredTurnoverCents / 100).toFixed(2)} 才能兑换，还差 ¥${(promoGate.remainingTurnoverCents / 100).toFixed(2)} 流水`,
        403,
      );
    }
    const gate = await supportExchangeGate(env.DB, user.id);
    if (gate.blocked) {
      return apiError(
        "SUPPORT_TURNOVER_REQUIRED",
        `收到 58 扶持后累计流水满 ¥500 才能兑换 100 CG 币，还差 ¥${(gate.remainingTurnoverCents / 100).toFixed(2)} 流水`,
        403,
      );
    }
    const now = Date.now();
    const metadata = JSON.stringify({
      note: `兑换 ${cgAmount} CG 币（${units} 份）`,
      exchangeId: requestId,
      units,
      cgAmount,
      cgAddress: user.cg_address,
    });
    await env.DB.batch([
      env.DB
        .prepare(
          `INSERT INTO exchange_requests
            (id, user_id, username, cg_address, units, points_cents, cg_amount,
             status, admin_note, created_at, processed_at, updated_at)
           SELECT ?, id, username, cg_address, ?, ?, ?, 'pending', NULL, ?, NULL, ?
           FROM users
           WHERE id = ? AND balance_cents >= ?
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(requestId, units, pointsCents, cgAmount, now, now, user.id, pointsCents),
      env.DB
        .prepare(
          `UPDATE users
           SET balance_cents = balance_cents - ?, last_round_id = ?, updated_at = ?
           WHERE id = ? AND balance_cents >= ?
             AND (last_round_id IS NULL OR last_round_id <> ?)
             AND EXISTS (
               SELECT 1 FROM exchange_requests
               WHERE id = ? AND user_id = users.id AND status = 'pending'
             )
             AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
        )
        .bind(pointsCents, requestId, now, user.id, pointsCents, requestId, requestId, `exchange:${requestId}`),
      env.DB
        .prepare(
          `INSERT INTO ledger
            (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
           SELECT ?, ?, 'exchange_request', ?, balance_cents, ?, ?, ?
           FROM users
           WHERE id = ? AND last_round_id = ?
             AND EXISTS (SELECT 1 FROM exchange_requests WHERE id = ? AND user_id = ?)
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(
          `exchange:${requestId}`,
          user.id,
          -pointsCents,
          requestId,
          metadata,
          now,
          user.id,
          requestId,
          requestId,
          user.id,
        ),
    ]);

    const created = await getExchange(env.DB, requestId);
    if (!created || created.user_id !== user.id) {
      const fresh = await getUserById(env.DB, user.id);
      if (Number(fresh?.balance_cents || 0) < pointsCents) {
        return apiError("INSUFFICIENT_BALANCE", "余额不足，每份兑换需 107 分", 402);
      }
      return apiError("STATE_CONFLICT", "余额状态已变化，请刷新后重试", 409);
    }
    const ledger = await env.DB
      .prepare("SELECT id FROM ledger WHERE id = ?")
      .bind(`exchange:${requestId}`)
      .first();
    if (!ledger) {
      return apiError("STATE_CONFLICT", "兑换状态确认中，请用同一申请重试", 409);
    }

    const fresh = await getUserById(env.DB, user.id);
    return json(
      {
        ok: true,
        duplicate: false,
        exchangeRequest: publicExchangeRequest(created),
        ...(await stateForUser(env.DB, fresh)),
        message: "兑换申请已提交，等待管理员发放 CG 币",
      },
      201,
    );
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", "兑换服务暂时不可用，请稍后再试", 500);
  }
}
