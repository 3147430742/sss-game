// SSS娱乐客服接口：玩家端聊天 + Xin 专用客服站 support-admin.html。
// 管理员动作复用余额后台管理员会话 cookie（sss_admin_session，/api/admin 登录）；
// 玩家只能看自己会话；封禁账号也可联系客服申诉（不做封禁/CG 拦截）。
import {
  apiError,
  checkRateLimit,
  ensureSchema,
  getSupportConfig,
  json,
  parseCookies,
  parseJsonBody,
  requireSameOrigin,
  requireUser,
  sendSupportMessage,
  setSupportConfig,
  sha256Hex,
  supportAdminList,
  supportAdminReply,
  supportAdminSetStatus,
  supportAdminThread,
  supportAdminUnread,
  supportPlayerState,
} from "../_lib/shared.js";

const ADMIN_COOKIE = "sss_admin_session";

async function isAdmin(db, request) {
  const token = parseCookies(request)[ADMIN_COOKIE];
  if (!token) return false;
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  const row = await db
    .prepare("SELECT token_hash, last_seen_at FROM admin_sessions WHERE token_hash = ? AND expires_at > ?")
    .bind(tokenHash, now)
    .first();
  if (!row) return false;
  if (now - Number(row.last_seen_at || 0) > 5 * 60 * 1000) {
    await db.prepare("UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?")
      .bind(now, tokenHash).run();
  }
  return true;
}

async function requireAdmin(env, request) {
  if (!env?.DB) return { error: apiError("NOT_CONFIGURED", "服务器尚未配置数据库", 503) };
  await ensureSchema(env.DB);
  if (!(await isAdmin(env.DB, request))) {
    return { error: apiError("ADMIN_UNAUTHORIZED", "请先登录客服后台", 401) };
  }
  return {};
}

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    const url = new URL(request.url);
    if (url.searchParams.get("view") === "admin") {
      const { error } = await requireAdmin(env, request);
      if (error) return error;
      const data = await supportAdminList(env.DB, {
        query: url.searchParams.get("query") || "",
        status: url.searchParams.get("status") || "",
      });
      return json({ ok: true, ...data, config: await getSupportConfig(env.DB) });
    }
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    const sinceMs = Math.max(0, Number(url.searchParams.get("since") || 0) || 0);
    return json({ ok: true, ...(await supportPlayerState(env.DB, user, sinceMs)) });
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", "客服读取失败，请稍后再试", 500);
  }
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    // 带截图，请求体上限约 512KB；服务端另有图片大小校验。
    const payload = await parseJsonBody(request, 512 * 1024);
    const action = String(payload?.action || "");

    if (action === "send") {
      const { user, error } = await requireUser(env, request);
      if (error) return error;
      // 防刷：每玩家每分钟最多 10 条。
      if (!(await checkRateLimit(env.DB, request, "support-send", 10, 60 * 1000, user.id))) {
        return apiError("RATE_LIMIT", "发送太频繁了，请稍后再发", 429);
      }
      const result = await sendSupportMessage(env.DB, user, payload);
      if (result.error) return result.error;
      return json({ ok: true, duplicate: result.duplicate, message: result.message, status: result.status });
    }

    if (action.startsWith("admin")) {
      const { error } = await requireAdmin(env, request);
      if (error) return error;
      if (action === "adminUnread") {
        return json({ ok: true, ...(await supportAdminUnread(env.DB)) });
      }
      if (action === "adminList") {
        const data = await supportAdminList(env.DB, { query: payload?.query, status: payload?.status });
        return json({ ok: true, ...data, config: await getSupportConfig(env.DB) });
      }
      if (action === "adminThread") {
        const result = await supportAdminThread(env.DB, payload?.threadId);
        if (result.error) return result.error;
        return json({ ok: true, ...result, config: await getSupportConfig(env.DB) });
      }
      if (action === "adminReply") {
        if (!(await checkRateLimit(env.DB, request, "support-admin-reply", 120, 60 * 1000))) {
          return apiError("RATE_LIMIT", "发送太频繁了，请稍后再发", 429);
        }
        const result = await supportAdminReply(env.DB, payload?.threadId, payload);
        if (result.error) return result.error;
        return json({ ok: true, duplicate: result.duplicate, message: result.message });
      }
      if (action === "adminResolve" || action === "adminReopen") {
        const result = await supportAdminSetStatus(
          env.DB, payload?.threadId, action === "adminResolve" ? "resolved" : "open",
        );
        if (result.error) return result.error;
        return json({ ok: true, ...result });
      }
      if (action === "adminConfigGet") {
        return json({ ok: true, config: await getSupportConfig(env.DB) });
      }
      if (action === "adminConfigSet") {
        const result = await setSupportConfig(env.DB, payload?.config || {});
        if (result.error) return result.error;
        return json({ ok: true, config: result.config });
      }
      return apiError("BAD_ACTION", "请求类型不正确", 400);
    }
    return apiError("BAD_ACTION", "请求类型不正确", 400);
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", "客服操作失败，请稍后再试", 500);
  }
}
