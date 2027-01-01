// SSS娱乐场馆制接口：进入场馆（不转账，玩家自选金额转入）/ 转入 / 退出（全额转回）/ 刷新钱包。
// 响应：{ ok, venue, wallets, user(publicUser, balanceCents=主余额), balanceCents=场馆余额, amountCents }
import {
  apiError,
  checkRateLimit,
  exitVenueToMain,
  getUserById,
  getWallets,
  isVenue,
  json,
  parseJsonBody,
  publicUser,
  requireSameOrigin,
  requireUser,
  transferMainToVenue,
  transferVenueToMain,
  validRequestId,
  venueExitBlocker,
} from "../_lib/shared.js";

async function venueResponse(db, userId, venue, amountCents, extra = {}) {
  const fresh = await getUserById(db, userId);
  const wallets = await getWallets(db, fresh || userId);
  return json({
    ok: true,
    venue,
    wallets,
    user: fresh ? { ...publicUser(fresh), wallets } : null,
    balanceCents: venue ? wallets.venues[venue].balanceCents : wallets.mainCents,
    amountCents: amountCents ?? 0,
    ...extra,
  });
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const { user, error } = await requireUser(env, request);
  if (error) return error;
  try {
    if (!(await checkRateLimit(env.DB, request, "venue", 300, 10 * 60 * 1000, user.id))) {
      return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
    }
    const payload = await parseJsonBody(request);
    const action = String(payload?.action || "");
    const venue = String(payload?.venue || "");
    if (!["enter", "transferIn", "transferOut", "exit", "refresh"].includes(action)) {
      return apiError("BAD_ACTION", "请求类型不正确", 400);
    }
    if (action !== "refresh" && !isVenue(venue)) {
      return apiError("BAD_VENUE", "场馆不正确", 400);
    }
    if (action === "refresh") {
      const target = isVenue(venue) ? venue : null;
      const blocker = target ? await venueExitBlocker(env.DB, user, target) : null;
      return venueResponse(env.DB, user.id, target, 0, { exitBlocker: blocker });
    }
    if (!validRequestId(payload?.requestId)) {
      return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
    }
    // enter/transferIn 封禁拦截在 shared 内（封禁不可转入）；exit/refresh 封禁可走（余额已清零）。
    let result;
    if (action === "enter") {
      // 玩家自选转入：enter 只确认场馆、绝不默认全转（旧客户端也不会被全转）
      return venueResponse(env.DB, user.id, venue, 0, { entered: true });
    } else if (action === "transferIn") {
      const amount = payload?.amountCents === undefined || payload?.amountCents === null
        ? null
        : Number(payload.amountCents);
      result = await transferMainToVenue(env.DB, user.id, venue, amount, payload.requestId);
    } else if (action === "transferOut") {
      // 部分转出（钱包页）；amountCents 缺省=全额，未结算拦截同退出场馆。
      const amount = payload?.amountCents === undefined || payload?.amountCents === null
        ? null
        : Number(payload.amountCents);
      result = await transferVenueToMain(env.DB, user.id, venue, amount, payload.requestId);
    } else {
      result = await exitVenueToMain(env.DB, user.id, venue, payload.requestId);
    }
    if (result.error) return result.error;
    return venueResponse(env.DB, user.id, venue, result.amountCents, {
      duplicate: Boolean(result.duplicate),
    });
  } catch (caught) {
    if (caught?.code && caught?.status) return apiError(caught.code, caught.message, caught.status);
    return apiError("SERVER_ERROR", "场馆服务暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestGet() {
  return apiError("METHOD_NOT_ALLOWED", "请求方式不正确", 405);
}
