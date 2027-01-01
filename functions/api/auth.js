import {
  allocateUid,
  apiError,
  checkRateLimit,
  createSession,
  destroySession,
  ensureSchema,
  getSessionUser,
  getUserById,
  isValidCgAddress,
  hashPassword,
  json,
  parseJsonBody,
  randomId,
  requireNotBanned,
  requireSameOrigin,
  stateForUser,
  validateCgAddress,
  validatePassword,
  validateUsername,
  verifyPassword,
} from "../_lib/shared.js";


async function register(request, env, payload) {
  const usernameCheck = validateUsername(payload?.username);
  if (!usernameCheck.ok) return apiError("BAD_USERNAME", usernameCheck.message, 400);
  const passwordCheck = validatePassword(payload?.password);
  if (!passwordCheck.ok) return apiError("BAD_PASSWORD", passwordCheck.message, 400);
  const cgCheck = validateCgAddress(payload?.cgAddress);
  if (!cgCheck.ok) return apiError("BAD_CG", cgCheck.message, 400);
  const inviteCode = String(payload?.inviteCode || payload?.ref || "").trim();
  let parent = null;
  if (inviteCode) {
    if (!/^\d{6}$/.test(inviteCode)) {
      return apiError("BAD_INVITE", "邀请码不正确，应为上级 6 位 UID，请检查后重试", 400);
    }
    parent = await env.DB.prepare("SELECT id, uid FROM users WHERE uid = ?").bind(inviteCode).first();
    if (!parent) return apiError("BAD_INVITE", "邀请码不存在，请检查上级 UID 后重试", 400);
  }

  if (!(await checkRateLimit(env.DB, request, "register", 10, 24 * 60 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "注册尝试次数过多，请稍后再试", 429);
  }

  const existing = await env.DB
    .prepare("SELECT id FROM users WHERE username_key = ?")
    .bind(usernameCheck.usernameKey)
    .first();
  if (existing) return apiError("USERNAME_EXISTS", "账号已存在，请直接登录", 409);
  const existingCg = await env.DB
    .prepare("SELECT id FROM users WHERE cg_address_key = ?")
    .bind(cgCheck.cgAddressKey)
    .first();
  if (existingCg) return apiError("CG_EXISTS", "该 CG 地址已被其他账号绑定", 409);

  const now = Date.now();
  const userId = randomId("u_");
  const passwordHash = await hashPassword(passwordCheck.password);

  let inserted = false;
  for (let attempt = 0; attempt < 10 && !inserted; attempt += 1) {
    const uid = await allocateUid(env.DB, inviteCode || null);
    try {
      await env.DB
        .prepare(
          `INSERT INTO users
            (id, username, username_key, cg_address, cg_address_key, password_hash, balance_cents,
             free_left, free_bet_cents, free_win_cents, uid, parent_id, support_quota, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, 0, 0, 0, ?, ?, 0, ?, ?)`,
        )
        .bind(
          userId,
          usernameCheck.username,
          usernameCheck.usernameKey,
          cgCheck.cgAddress,
          cgCheck.cgAddressKey,
          passwordHash,
          uid,
          parent ? parent.id : null,
          now,
          now,
        )
        .run();
      inserted = true;
    } catch (error) {
      const [uRow, cRow] = await Promise.all([
        env.DB.prepare("SELECT id FROM users WHERE username_key = ?").bind(usernameCheck.usernameKey).first(),
        env.DB.prepare("SELECT id FROM users WHERE cg_address_key = ?").bind(cgCheck.cgAddressKey).first(),
      ]);
      if (uRow || cRow) break;
      // 仅 UID 并发冲突时换一个 UID 重试。
    }
  }
  if (!inserted) {
    // 并发注册时以数据库唯一约束为准，再区分冲突字段。
    const [usernameRow, cgRow] = await Promise.all([
      env.DB.prepare("SELECT id FROM users WHERE username_key = ?").bind(usernameCheck.usernameKey).first(),
      env.DB.prepare("SELECT id FROM users WHERE cg_address_key = ?").bind(cgCheck.cgAddressKey).first(),
    ]);
    if (cgRow && !usernameRow) return apiError("CG_EXISTS", "该 CG 地址已被其他账号绑定", 409);
    if (usernameRow) return apiError("USERNAME_EXISTS", "账号已存在，请直接登录", 409);
    return apiError("REGISTER_CONFLICT", "注册信息冲突，请稍后再试", 409);
  }

  const cookie = await createSession(env.DB, request, userId);
  const user = await getUserById(env.DB, userId);
  return json(
    { ...(await stateForUser(env.DB, user)), message: "注册成功" },
    201,
    { "Set-Cookie": cookie },
  );
}

async function bindCg(request, env, payload) {
  const user = await getSessionUser(env.DB, request);
  if (!user) return apiError("UNAUTHORIZED", "请先登录账号", 401);
  const banError = requireNotBanned(user);
  if (banError) return banError;
  if (isValidCgAddress(user.cg_address)) {
    return apiError("CG_ALREADY_BOUND", "19 位 CG 地址已绑定，不能自行修改", 409);
  }
  const cgCheck = validateCgAddress(payload?.cgAddress);
  if (!cgCheck.ok) return apiError("BAD_CG", cgCheck.message, 400);
  if (!(await checkRateLimit(env.DB, request, "bind-cg", 20, 10 * 60 * 1000, user.id))) {
    return apiError("RATE_LIMIT", "绑定尝试次数过多，请稍后再试", 429);
  }
  try {
    const result = await env.DB
      .prepare(
        `UPDATE users
         SET cg_address = ?, cg_address_key = ?, updated_at = ?
         WHERE id = ? AND (cg_address IS NULL OR TRIM(cg_address) = '' OR LENGTH(TRIM(cg_address)) <> 19)`,
      )
      .bind(cgCheck.cgAddress, cgCheck.cgAddressKey, Date.now(), user.id)
      .run();
    if (Number(result?.meta?.changes || 0) !== 1) {
      const fresh = await getUserById(env.DB, user.id);
      if (isValidCgAddress(fresh?.cg_address)) {
        return apiError("CG_ALREADY_BOUND", "19 位 CG 地址已绑定，不能自行修改", 409);
      }
      return apiError("CG_EXISTS", "该 CG 地址已被其他账号绑定", 409);
    }
  } catch {
    return apiError("CG_EXISTS", "该 CG 地址已被其他账号绑定", 409);
  }
  const freshUser = await getUserById(env.DB, user.id);
  return json({ ...(await stateForUser(env.DB, freshUser)), message: "CG 地址绑定成功" });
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
    if (payload?.action === "bindCg") return bindCg(request, env, payload);
    if (payload?.action === "logout") {
      const cookie = await destroySession(env.DB, request);
      return json(
        { ok: true, authenticated: false, user: null, orders: [], g28History: [], exchangeRequests: [], message: "已退出登录" },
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
