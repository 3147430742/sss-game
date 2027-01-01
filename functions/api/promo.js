// SSS娱乐开业活动接口：活动状态/签到/我的钱包数据。
import {
  apiError,
  checkRateLimit,
  claimPromoSignin,
  ensureSchema,
  getUserById,
  json,
  parseJsonBody,
  promoState,
  requireSameOrigin,
  requireUser,
  stateForUser,
  walletState,
} from "../_lib/shared.js";

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "活动服务尚未就绪", 503);
  try {
    await ensureSchema(env.DB);
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    const [promo, wallet] = await Promise.all([
      promoState(env.DB, user),
      walletState(env.DB, user),
    ]);
    return json({ ok: true, promo, wallet });
  } catch {
    return apiError("SERVER_ERROR", "活动服务暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "活动服务尚未就绪", 503);
  try {
    await ensureSchema(env.DB);
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    if (!(await checkRateLimit(env.DB, request, "promo", 60, 10 * 60 * 1000, user.id))) {
      return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
    }
    const payload = await parseJsonBody(request);
    if (String(payload?.action || "") !== "signin") {
      return apiError("BAD_ACTION", "请求类型不正确", 400);
    }
    const result = await claimPromoSignin(env.DB, user);
    if (result.error) return result.error;
    const fresh = await getUserById(env.DB, user.id);
    return json({
      ok: true,
      duplicate: Boolean(result.duplicate),
      amountCents: result.amountCents,
      streakBonusCents: result.streakBonusCents || 0,
      dateKey: result.dateKey,
      promo: await promoState(env.DB, fresh || user),
      wallet: await walletState(env.DB, fresh || user),
      ...(await stateForUser(env.DB, fresh || user)),
      message: result.duplicate
        ? "今日已签到"
        : `签到成功，¥${(result.amountCents / 100).toFixed(2)} 已到账`
          + (result.streakBonusCents ? `，连签7天额外 ¥${(result.streakBonusCents / 100).toFixed(2)}` : ""),
    });
  } catch {
    return apiError("SERVER_ERROR", "活动服务暂时不可用，请稍后再试", 500);
  }
}
