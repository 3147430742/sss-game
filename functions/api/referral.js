// SSS娱乐 UID / 下级 / 58 扶持接口。资金动作全部服务器校验并幂等。
import {
  apiError,
  checkRateLimit,
  ensureSchema,
  giftSupport58,
  json,
  parseJsonBody,
  partnerState,
  referralState,
  supportPageState,
  requireSameOrigin,
  requireNotBanned,
  requireUser,
  stateForUser,
  validRequestId,
} from "../_lib/shared.js";

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    const url = new URL(request.url);
    const view = url.searchParams.get("view") || "";
    if (view === "support" || view === "partner") {
      if (!(await checkRateLimit(env.DB, request, "partner", 240, 10 * 60 * 1000, user.id))) {
        return apiError("RATE_LIMIT", "查询过于频繁，请稍后再试", 429);
      }
      const opts = {
        query: url.searchParams.get("q") || "",
        scope: url.searchParams.get("scope") || "all",
        sort: url.searchParams.get("sort") || "created",
        offset: Number(url.searchParams.get("offset") || 0),
        limit: Number(url.searchParams.get("limit") || 20),
        recordsOffset: Number(url.searchParams.get("recordsOffset") || 0),
      };
      if (view === "support") {
        return json({ ok: true, support: await supportPageState(env.DB, user, opts) });
      }
      return json({ ok: true, partner: await partnerState(env.DB, user, opts) });
    }
    return json({ ok: true, referral: await referralState(env.DB, user) });
  } catch {
    return apiError("SERVER_ERROR", "下级信息读取失败，请稍后再试", 500);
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
    const payload = await parseJsonBody(request);
    if (payload?.action !== "giftSupport58") {
      return apiError("BAD_ACTION", "请求类型不正确", 400);
    }
    const toUid = String(payload?.toUid || "").trim();
    if (!/^\d{6}$/.test(toUid)) return apiError("BAD_UID", "请选择要赠送的下级", 400);
    const requestId = String(payload?.requestId || "").trim();
    if (!validRequestId(requestId)) {
      return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
    }
    if (!(await checkRateLimit(env.DB, request, "support58", 60, 10 * 60 * 1000, user.id))) {
      return apiError("RATE_LIMIT", "赠送过于频繁，请稍后再试", 429);
    }
    const result = await giftSupport58(env.DB, user, toUid, requestId);
    if (result.error) return result.error;
    return json({
      ok: true,
      duplicate: Boolean(result.duplicate),
      ...(await stateForUser(env.DB, user)),
      message: result.duplicate
        ? "该扶持赠送已处理，未重复扣名额"
        : `已给下级 UID ${toUid} 赠送 58 扶持`,
    });
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", "扶持赠送失败，请稍后再试", 500);
  }
}
