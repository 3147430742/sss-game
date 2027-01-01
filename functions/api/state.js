import {
  apiError,
  ensureSchema,
  getSessionUser,
  json,
  requireSameOrigin,
  liteStateForUser,
  stateForUser,
} from "../_lib/shared.js";

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    const user = await getSessionUser(env.DB, request);
    const lite = new URL(request.url).searchParams.get("lite") === "1";
    return json(lite ? await liteStateForUser(env.DB, user) : await stateForUser(env.DB, user));
  } catch (error) {
    return apiError("SERVER_ERROR", `服务器状态读取失败：${String(error?.message || error).slice(0, 160)}`, 500);
  }
}

export async function onRequestPost() {
  return apiError("METHOD_NOT_ALLOWED", "请求方式不正确", 405);
}
