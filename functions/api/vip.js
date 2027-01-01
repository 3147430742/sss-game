// SSS娱乐 VIP 接口：等级/进度/领取记录读取 + 晋级奖/月礼领取。
// 门槛表为 shared.js 中 VIP_LEVELS 单一常量，前端等级表由本接口下发。
import {
  apiError,
  checkRateLimit,
  claimVipReward,
  ensureSchema,
  json,
  parseJsonBody,
  requireSameOrigin,
  requireUser,
  vipState,
} from "../_lib/shared.js";

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    return json({ ok: true, vip: await vipState(env.DB, user) });
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", "VIP 读取失败，请稍后再试", 500);
  }
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    const payload = await parseJsonBody(request);
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    if (String(payload?.action || "") !== "claim") {
      return apiError("BAD_ACTION", "请求类型不正确", 400);
    }
    if (!(await checkRateLimit(env.DB, request, "vip-claim", 30, 60 * 1000, user.id))) {
      return apiError("RATE_LIMIT", "操作太频繁了，请稍后再试", 429);
    }
    const result = await claimVipReward(env.DB, user, payload);
    if (result.error) return result.error;
    return json({ ok: true, ...result });
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", "VIP 领取失败，请稍后再试", 500);
  }
}
