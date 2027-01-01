// SSS娱乐用户主页 + 昵称/头像审核提交 + 礼物打赏接口。
// GET ?key=UID|bot:xx 公开看主页（隐私隐藏时只见基本信息）；
// POST 需登录：setDisplayName / submitAvatar / setPrivacy / gift。
// 头像不得含网址/二维码/联系方式：前端 BarcodeDetector 先扫，服务端校验后
// 进人工审核队列，通过才生效。打赏人机金额进庄家待结算（见 shared.sendGift）。
import {
  apiError,
  checkRateLimit,
  ensureSchema,
  getSessionUser,
  getUserById,
  json,
  parseJsonBody,
  publicUser,
  requireNotBanned,
  requireSameOrigin,
  requireUser,
  sendGift,
  setDisplayName,
  setProfilePublic,
  submitAvatar,
  userProfile,
  validRequestId,
} from "../_lib/shared.js";

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    const url = new URL(request.url);
    const key = url.searchParams.get("key") || "";
    const viewer = await getSessionUser(env.DB, request);
    const result = await userProfile(env.DB, viewer, key);
    if (result.error) return result.error;
    return json({ ok: true, ...result });
  } catch {
    return apiError("SERVER_ERROR", "主页读取失败，请稍后再试", 500);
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
    // 头像 data URL ≤60KB，请求体上限 128KB。
    const payload = await parseJsonBody(request, 128 * 1024);
    const action = String(payload?.action || "");
    if (!(await checkRateLimit(env.DB, request, "profile", 300, 10 * 60 * 1000, user.id))) {
      return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
    }
    if (["setDisplayName", "submitAvatar", "gift"].includes(action)) {
      const banError = requireNotBanned(user);
      if (banError) return banError;
    }
    if (action === "setDisplayName") {
      const result = await setDisplayName(env.DB, user, payload?.displayName);
      if (result.error) return result.error;
      const fresh = (await getUserById(env.DB, user.id)) || user;
      return json({ ok: true, displayName: result.displayName, user: publicUser(fresh), message: "昵称已保存" });
    }
    if (action === "submitAvatar") {
      const result = await submitAvatar(env.DB, user, payload?.image);
      if (result.error) return result.error;
      const fresh = (await getUserById(env.DB, user.id)) || user;
      return json({
        ok: true, status: result.status, user: publicUser(fresh),
        message: "头像已提交审核，通过后生效（审核期间继续显示旧头像）",
      });
    }
    if (action === "setPrivacy") {
      const result = await setProfilePublic(env.DB, user, payload?.profilePublic === true);
      const fresh = (await getUserById(env.DB, user.id)) || user;
      return json({
        ok: true, profilePublic: result.profilePublic, user: publicUser(fresh),
        message: result.profilePublic ? "主页投注已公开" : "主页投注已隐藏，他人只见基本信息",
      });
    }
    if (action === "gift") {
      if (!validRequestId(String(payload?.requestId || ""))) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const result = await sendGift(env.DB, user, {
        toKey: payload?.toKey, postId: payload?.postId,
        giftId: payload?.giftId, customAmountCents: payload?.customAmountCents,
        qty: payload?.qty, requestId: payload?.requestId,
      });
      if (result.error) return result.error;
      const fresh = (await getUserById(env.DB, user.id)) || user;
      return json({
        ok: true, duplicate: Boolean(result.duplicate),
        amountCents: result.amountCents, giftName: result.giftName, qty: result.qty,
        user: publicUser(fresh),
        message: result.duplicate
          ? "该打赏已处理，未重复扣款"
          : `已打赏${result.giftName}${result.qty > 1 ? ` x${result.qty}` : ""} ¥${(result.amountCents / 100).toFixed(2)}`,
      });
    }
    return apiError("BAD_ACTION", "请求类型不正确", 400);
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", "操作失败，请稍后再试", 500);
  }
}
