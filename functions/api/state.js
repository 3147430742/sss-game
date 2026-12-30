import {
  apiError,
  ensureSchema,
  getSessionUser,
  json,
  requireSameOrigin,
  stateForUser,
} from "../_lib/shared.js";

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    const user = await getSessionUser(env.DB, request);
    return json(await stateForUser(env.DB, user));
  } catch {
    return apiError("SERVER_ERROR", "服务器状态读取失败，请稍后再试", 500);
  }
}

export async function onRequestPost() {
  return apiError("METHOD_NOT_ALLOWED", "请求方式不正确", 405);
}
