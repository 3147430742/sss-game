// SSS娱乐自有卡密充值接口（替代 T3，不再调用任何第三方）。
// 卡密由余额后台生成，服务器只存 SHA256 哈希；充值原子扣 1 次并到账面额，
// ledger type='redeem'，与原充值统计口径一致。旧 T3 表数据保留不动、不再调用。
import {
  apiError,
  checkRateLimit,
  ensureSchema,
  json,
  maybeFirstRechargeBonus,
  redeemOwnCard,
  requireCgBound,
  requireNotBanned,
  requireSameOrigin,
  requireUser,
  stateForUser,
  validRequestId,
} from "../_lib/shared.js";

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  let database = false;
  let detail = null;
  if (env?.DB) {
    try {
      await ensureSchema(env.DB);
      const row = await env.DB.prepare("SELECT 1 AS ok").first();
      database = Number(row?.ok) === 1;
    } catch (error) {
      database = false;
      detail = String(error?.message || error).slice(0, 160);
    }
  }
  return json(
    {
      ok: database,
      service: "sss-own-cards",
      configured: database,
      database,
      ...(detail ? { detail } : {}),
      message: database ? "卡密充值服务已就绪" : "卡密充值服务尚未就绪",
    },
    database ? 200 : 503,
  );
}

export async function onRequestOptions() {
  return json({ ok: false, code: "METHOD_NOT_ALLOWED", message: "请求方式不正确" }, 405);
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const { user, error: userError } = await requireUser(env, request);
  if (userError) return userError;
  const banError = requireNotBanned(user);
  if (banError) return banError;
  const cgError = requireCgBound(user);
  if (cgError) return cgError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "充值服务尚未就绪，请联系管理员", 503);
  await ensureSchema(env.DB);

  let payload;
  try {
    payload = await request.json();
  } catch {
    return apiError("BAD_REQUEST", "请求格式不正确", 400);
  }
  const code = String(payload?.code || "").trim();
  const requestId = String(payload?.requestId || "").trim();
  if (code.length < 8 || code.length > 64 || /[<>]/.test(code)) {
    return apiError("BAD_CARD", "卡密格式不正确", 400);
  }
  if (!validRequestId(requestId)) {
    return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  }
  // 防爆破：同 IP+账号 10 分钟最多 30 次尝试；卡号本身高熵。
  if (!(await checkRateLimit(env.DB, request, "own-redeem", 30, 10 * 60 * 1000, user.id))) {
    return apiError("RATE_LIMIT", "尝试次数过多，请 10 分钟后再试", 429);
  }
  const result = await redeemOwnCard(env.DB, user, code, requestId);
  if (result.error) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    return result.error;
  }
  // 新人首充赠送：注册 7 天内首充每满 100 送 18（封顶 888，每账号一次，幂等）。
  const promo = result.duplicate
    ? null
    : await maybeFirstRechargeBonus(env.DB, user.id, result.amountCents, "own_card", requestId, Date.now(), {
      excludeLedgerIds: [`owncard:${requestId}`],
    });
  const freshUser = promo && promo.bonusCents > 0
    ? await stateForUser(env.DB, result.user)
    : await stateForUser(env.DB, result.user);
  return json({
    ...freshUser,
    ok: true,
    duplicate: Boolean(result.duplicate),
    amountCents: result.amountCents,
    remainingUses: result.remainingUses,
    promoBonusCents: promo && !promo.duplicate ? promo.bonusCents : 0,
    message: result.duplicate
      ? "该次充值已到账，未重复扣次"
      : promo && promo.bonusCents > 0 && !promo.duplicate
        ? `充值成功，首充赠送 ¥${(promo.bonusCents / 100).toFixed(2)} 已到账`
        : "充值成功",
  });
}
