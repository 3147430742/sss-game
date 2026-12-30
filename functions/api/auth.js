import {
  apiError,
  checkRateLimit,
  createSession,
  destroySession,
  ensureSchema,
  getUserById,
  hashPassword,
  json,
  parseJsonBody,
  randomId,
  requireSameOrigin,
  stateForUser,
  validatePassword,
  validateUsername,
  verifyPassword,
} from "../_lib/shared.js";

const REGISTER_GIFT_CENTS = 100000; // ¥1000 娱乐余额

async function register(request, env, payload) {
  const usernameCheck = validateUsername(payload?.username);
  if (!usernameCheck.ok) return apiError("BAD_USERNAME", usernameCheck.message, 400);
  const passwordCheck = validatePassword(payload?.password);
  if (!passwordCheck.ok) return apiError("BAD_PASSWORD", passwordCheck.message, 400);

  if (!(await checkRateLimit(env.DB, request, "register", 10, 24 * 60 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "注册尝试次数过多，请稍后再试", 429);
  }

  const existing = await env.DB
    .prepare("SELECT id FROM users WHERE username_key = ?")
    .bind(usernameCheck.usernameKey)
    .first();
  if (existing) return apiError("USERNAME_EXISTS", "账号已存在，请直接登录", 409);

  const now = Date.now();
  const userId = randomId("u_");
  const passwordHash = await hashPassword(passwordCheck.password);

  try {
    await env.DB.batch([
      env.DB
        .prepare(
          `INSERT INTO users
            (id, username, username_key, password_hash, balance_cents,
             free_left, free_bet_cents, free_win_cents, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
        )
        .bind(
          userId,
          usernameCheck.username,
          usernameCheck.usernameKey,
          passwordHash,
          REGISTER_GIFT_CENTS,
          now,
          now,
        ),
      env.DB
        .prepare(
          `INSERT INTO ledger
            (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
           VALUES (?, ?, 'register_gift', ?, ?, ?, ?, ?)`,
        )
        .bind(
          `gift:${userId}`,
          userId,
          REGISTER_GIFT_CENTS,
          REGISTER_GIFT_CENTS,
          userId,
          JSON.stringify({ note: "注册赠送" }),
          now,
        ),
    ]);
  } catch {
    return apiError("USERNAME_EXISTS", "账号已存在，请直接登录", 409);
  }

  const cookie = await createSession(env.DB, request, userId);
  const user = await getUserById(env.DB, userId);
  return json(
    { ...(await stateForUser(env.DB, user)), message: "注册成功，已赠送 ¥1000 娱乐余额" },
    201,
    { "Set-Cookie": cookie },
  );
}

async function login(request, env, payload) {
  const usernameCheck = validateUsername(payload?.username);
  if (!usernameCheck.ok) return apiError("BAD_USERNAME", usernameCheck.message, 400);
  const password = String(payload?.password || "");
  if (!password || password.length > 64) return apiError("BAD_PASSWORD", "请输入密码", 400);

  const [ipAllowed, accountAllowed] = await Promise.all([
    checkRateLimit(env.DB, request, "login-ip", 30, 10 * 60 * 1000),
    checkRateLimit(env.DB, request, "login-account", 10, 10 * 60 * 1000, usernameCheck.usernameKey),
  ]);
  if (!ipAllowed || !accountAllowed) {
    return apiError("RATE_LIMIT", "登录尝试次数过多，请稍后再试", 429);
  }

  const user = await env.DB
    .prepare("SELECT * FROM users WHERE username_key = ?")
    .bind(usernameCheck.usernameKey)
    .first();

  // 账号不存在时也做一次同等成本的校验，减少通过响应时间猜账号的机会。
  const stored =
    user?.password_hash ||
    "pbkdf2$100000$00000000000000000000000000000000$0000000000000000000000000000000000000000000000000000000000000000";
  const passwordOk = await verifyPassword(password, stored);
  if (!user || !passwordOk) return apiError("LOGIN_FAILED", "账号或密码错误", 401);

  const cookie = await createSession(env.DB, request, user.id);
  return json({ ...(await stateForUser(env.DB, user)), message: "登录成功" }, 200, {
    "Set-Cookie": cookie,
  });
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);

  try {
    await ensureSchema(env.DB);
    const payload = await parseJsonBody(request);
    if (payload?.action === "register") return register(request, env, payload);
    if (payload?.action === "login") return login(request, env, payload);
    if (payload?.action === "logout") {
      const cookie = await destroySession(env.DB, request);
      return json(
        { ok: true, authenticated: false, user: null, orders: [], g28History: [], message: "已退出登录" },
        200,
        { "Set-Cookie": cookie },
      );
    }
    return apiError("BAD_ACTION", "请求类型不正确", 400);
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", "账号服务暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestGet() {
  return apiError("METHOD_NOT_ALLOWED", "请求方式不正确", 405);
}
