// SSS娱乐云端余额后台接口。
// 管理员密码只从 Cloudflare Production 加密 Secret ADMIN_PASSWORD 读取，代码中不写死密码。
import {
  apiError,
  base64Url,
  checkRateLimit,
  ensureSchema,
  json,
  parseCookies,
  parseJsonBody,
  publicExchangeRequest,
  randomBytes,
  requireSameOrigin,
  sha256Hex,
  timingSafeEqual,
  validateUsername,
  validRequestId,
} from "../_lib/shared.js";

const ADMIN_COOKIE = "sss_admin_session";
const ADMIN_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_ADJUST_CENTS = 100000000; // 单次最多 ¥1,000,000，避免误填天文数字

function adminCookie(request, value, maxAgeSeconds) {
  const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
  return `${ADMIN_COOKIE}=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
}

function configured(env) {
  return typeof env?.ADMIN_PASSWORD === "string" && env.ADMIN_PASSWORD.length >= 8;
}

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
    await db
      .prepare("UPDATE admin_sessions SET last_seen_at = ? WHERE token_hash = ?")
      .bind(now, tokenHash)
      .run();
  }
  return true;
}

async function requireAdmin(env, request) {
  if (!env?.DB) return { error: apiError("NOT_CONFIGURED", "服务器尚未配置数据库", 503) };
  await ensureSchema(env.DB);
  if (!configured(env)) {
    return {
      error: apiError(
        "ADMIN_NOT_CONFIGURED",
        "管理员后台尚未配置：请在 Cloudflare Pages Production 加密 Secret 中设置 ADMIN_PASSWORD（至少 8 位），然后重新部署",
        503,
      ),
    };
  }
  if (!(await isAdmin(env.DB, request))) {
    return { error: apiError("ADMIN_UNAUTHORIZED", "请先登录管理员后台", 401) };
  }
  return {};
}

function publicAdminUser(row) {
  return {
    username: row.username,
    cgAddress: row.cg_address || null,
    balanceCents: Number(row.balance_cents || 0),
    freeLeft: Number(row.free_left || 0),
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}

async function dashboardData(db) {
  const [usersResult, recordsResult, exchangeResult, pendingResult, houseResult, houseLedgerResult] = await db.batch([
    db.prepare(
      `SELECT username, cg_address, balance_cents, free_left, created_at, updated_at
       FROM users ORDER BY created_at DESC LIMIT 30`,
    ),
    db.prepare(
      `SELECT l.id, l.type, l.amount_cents, l.balance_after_cents, l.metadata_json, l.created_at,
              u.username, u.cg_address
       FROM ledger l JOIN users u ON u.id = l.user_id
       WHERE l.type IN ('admin_grant', 'admin_deduct')
       ORDER BY l.created_at DESC LIMIT 30`,
    ),
    db.prepare(
      `SELECT * FROM exchange_requests
       ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
       LIMIT 50`,
    ),
    db.prepare(
      "SELECT COUNT(*) AS n FROM exchange_requests WHERE status = 'pending'",
    ),
    db.prepare("SELECT balance_cents, total_income_cents, total_payout_cents, updated_at FROM house_banker WHERE id = 1"),
    db.prepare(
      "SELECT room_id, hand_no, delta_cents, balance_after_cents, detail_json, created_at FROM house_banker_ledger ORDER BY created_at DESC LIMIT 30",
    ),
  ]);
  return {
    recentUsers: (usersResult?.results || []).map(publicAdminUser),
    recentRecords: (recordsResult?.results || []).map((row) => {
      let metadata = {};
      try {
        metadata = JSON.parse(row.metadata_json || "{}");
      } catch {}
      return {
        requestId: row.id,
        type: row.type,
        username: row.username,
        cgAddress: row.cg_address || null,
        amountCents: Number(row.amount_cents || 0),
        balanceAfterCents: Number(row.balance_after_cents || 0),
        note: String(metadata.note || ""),
        createdAt: new Date(Number(row.created_at)).toISOString(),
      };
    }),
    exchangeRequests: (exchangeResult?.results || []).map(publicExchangeRequest),
    pendingExchangeCount: Number(pendingResult?.results?.[0]?.n || 0),
    houseBanker: {
      balanceCents: Number(houseResult?.results?.[0]?.balance_cents || 0),
      totalIncomeCents: Number(houseResult?.results?.[0]?.total_income_cents || 0),
      totalPayoutCents: Number(houseResult?.results?.[0]?.total_payout_cents || 0),
      todayNetCents: (houseLedgerResult?.results || [])
        .filter((row) => new Date(Number(row.created_at)).toDateString() === new Date().toDateString())
        .reduce((sum, row) => sum + Number(row.delta_cents || 0), 0),
      recent: (houseLedgerResult?.results || []).map((row) => {
        let detail = {};
        try { detail = JSON.parse(row.detail_json || "{}"); } catch {}
        return {
          roomId: row.room_id, handNo: row.hand_no, deltaCents: Number(row.delta_cents || 0),
          humanDeltaCents: Number(detail.humanDeltaCents ?? row.delta_cents ?? 0),
          botDeltaCents: Number(detail.botDeltaCents || 0),
          settlement: Boolean(detail.settlement),
          clearedCents: Number(detail.clearedCents || 0),
          balanceAfterCents: Number(row.balance_after_cents || 0),
          createdAt: new Date(Number(row.created_at)).toISOString(),
        };
      }),
    },
  };
}

async function processExchange(request, env, payload) {
  const id = String(payload?.id || "").trim();
  const decision = payload?.decision === "approve" ? "approve" : payload?.decision === "reject" ? "reject" : "";
  const note = String(payload?.note || "").trim().slice(0, 120);
  if (!validRequestId(id)) return apiError("BAD_REQUEST", "兑换申请编号不正确", 400);
  if (!decision) return apiError("BAD_DECISION", "请选择标记已发放或拒绝退款", 400);
  if (!(await checkRateLimit(env.DB, request, "admin-exchange", 120, 10 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "兑换处理过于频繁，请稍后再试", 429);
  }
  const existing = await env.DB
    .prepare("SELECT * FROM exchange_requests WHERE id = ?")
    .bind(id)
    .first();
  if (!existing) return apiError("EXCHANGE_NOT_FOUND", "找不到这条兑换申请", 404);
  if (existing.status === "completed") {
    if (decision === "approve") {
      return json({
        ok: true,
        duplicate: true,
        exchangeRequest: publicExchangeRequest(existing),
        ...(await dashboardData(env.DB)),
        message: "该兑换申请已标记发放，未重复处理",
      });
    }
    return apiError("EXCHANGE_ALREADY_COMPLETED", "该兑换申请已发放，不能再拒绝退款", 409);
  }
  if (existing.status === "rejected") {
    if (decision === "reject") {
      return json({
        ok: true,
        duplicate: true,
        exchangeRequest: publicExchangeRequest(existing),
        ...(await dashboardData(env.DB)),
        message: "该兑换申请已拒绝退款，未重复退款",
      });
    }
    return apiError("EXCHANGE_ALREADY_REJECTED", "该兑换申请已拒绝退款，不能再标记发放", 409);
  }

  const now = Date.now();
  if (decision === "approve") {
    await env.DB
      .prepare(
        `UPDATE exchange_requests
         SET status = 'completed', admin_note = ?, processed_at = ?, updated_at = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .bind(note || "已发放 CG 币", now, now, id)
      .run();
  } else {
    const refundLedgerId = `exchange-refund:${id}`;
    const metadata = JSON.stringify({
      note: note || "兑换申请拒绝退款",
      exchangeId: id,
      units: Number(existing.units || 0),
      cgAmount: Number(existing.cg_amount || 0),
      cgAddress: existing.cg_address,
    });
    await env.DB.batch([
      env.DB
        .prepare(
          `UPDATE exchange_requests
           SET status = 'rejected', admin_note = ?, processed_at = ?, updated_at = ?
           WHERE id = ? AND status = 'pending'`,
        )
        .bind(note || "已拒绝并退款", now, now, id),
      env.DB
        .prepare(
          `UPDATE users
           SET balance_cents = balance_cents + ?, last_round_id = ?, updated_at = ?
           WHERE id = ?
             AND EXISTS (
               SELECT 1 FROM exchange_requests
               WHERE id = ? AND user_id = users.id AND status = 'rejected'
             )
             AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
        )
        .bind(Number(existing.points_cents || 0), refundLedgerId, now, existing.user_id, id, refundLedgerId),
      env.DB
        .prepare(
          `INSERT INTO ledger
            (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
           SELECT ?, ?, 'exchange_refund', ?, balance_cents, ?, ?, ?
           FROM users
           WHERE id = ? AND last_round_id = ?
             AND EXISTS (
               SELECT 1 FROM exchange_requests
               WHERE id = ? AND user_id = ? AND status = 'rejected'
             )
           ON CONFLICT(id) DO NOTHING`,
        )
        .bind(
          refundLedgerId,
          existing.user_id,
          Number(existing.points_cents || 0),
          id,
          metadata,
          now,
          existing.user_id,
          refundLedgerId,
          id,
          existing.user_id,
        ),
    ]);
  }

  const fresh = await env.DB
    .prepare("SELECT * FROM exchange_requests WHERE id = ?")
    .bind(id)
    .first();
  const expectedStatus = decision === "approve" ? "completed" : "rejected";
  if (!fresh || fresh.status !== expectedStatus) {
    return apiError("STATE_CONFLICT", "兑换申请状态已变化，请刷新后台", 409);
  }
  if (decision === "reject") {
    const refund = await env.DB
      .prepare("SELECT id FROM ledger WHERE id = ?")
      .bind(`exchange-refund:${id}`)
      .first();
    if (!refund) return apiError("STATE_CONFLICT", "退款状态确认中，请刷新后台", 409);
  }
  return json({
    ok: true,
    duplicate: false,
    exchangeRequest: publicExchangeRequest(fresh),
    ...(await dashboardData(env.DB)),
    message: decision === "approve" ? "已标记发放 CG 币" : "已拒绝兑换并退回扣除分数",
  });
}

async function login(request, env, payload) {
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置数据库", 503);
  await ensureSchema(env.DB);
  if (!configured(env)) {
    return apiError(
      "ADMIN_NOT_CONFIGURED",
      "管理员后台尚未配置：请在 Cloudflare Pages Production 加密 Secret 中设置 ADMIN_PASSWORD（至少 8 位），然后重新部署",
      503,
    );
  }
  if (!(await checkRateLimit(env.DB, request, "admin-login", 10, 10 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "管理员登录尝试次数过多，请稍后再试", 429);
  }
  const supplied = String(payload?.password || "");
  const [suppliedHash, expectedHash] = await Promise.all([
    sha256Hex(supplied),
    sha256Hex(env.ADMIN_PASSWORD),
  ]);
  if (!supplied || !timingSafeEqual(suppliedHash, expectedHash)) {
    return apiError("ADMIN_LOGIN_FAILED", "管理员密码错误", 401);
  }
  const token = base64Url(randomBytes(32));
  const tokenHash = await sha256Hex(token);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM admin_sessions WHERE expires_at <= ?").bind(now),
    env.DB
      .prepare(
        "INSERT INTO admin_sessions (token_hash, expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?)",
      )
      .bind(tokenHash, now + ADMIN_TTL_MS, now, now),
  ]);
  return json(
    { ok: true, authenticated: true, ...(await dashboardData(env.DB)), message: "管理员登录成功" },
    200,
    { "Set-Cookie": adminCookie(request, token, Math.floor(ADMIN_TTL_MS / 1000)) },
  );
}

async function logout(request, env) {
  if (env?.DB) {
    await ensureSchema(env.DB);
    const token = parseCookies(request)[ADMIN_COOKIE];
    if (token) {
      await env.DB
        .prepare("DELETE FROM admin_sessions WHERE token_hash = ?")
        .bind(await sha256Hex(token))
        .run();
    }
  }
  return json({ ok: true, authenticated: false, message: "已退出管理员后台" }, 200, {
    "Set-Cookie": adminCookie(request, "", 0),
  });
}

async function searchUsers(env, payload) {
  const query = String(payload?.query || "").trim().slice(0, 128);
  let rows;
  if (!query) {
    rows = await env.DB
      .prepare(
        `SELECT username, cg_address, balance_cents, free_left, created_at, updated_at
         FROM users ORDER BY created_at DESC LIMIT 30`,
      )
      .all();
  } else {
    const key = query.toLocaleLowerCase("en-US");
    const like = `%${key.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
    rows = await env.DB
      .prepare(
        `SELECT username, cg_address, balance_cents, free_left, created_at, updated_at
         FROM users
         WHERE username_key = ? OR cg_address_key = ?
            OR username_key LIKE ? ESCAPE '\\'
            OR cg_address_key LIKE ? ESCAPE '\\'
         ORDER BY
           CASE WHEN username_key = ? OR cg_address_key = ? THEN 0 ELSE 1 END,
           created_at DESC
         LIMIT 30`,
      )
      .bind(key, key, like, like, key, key)
      .all();
  }
  return json({ ok: true, users: (rows?.results || []).map(publicAdminUser) });
}

function parseAmountCents(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const cents = Math.round(Number(text) * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_ADJUST_CENTS) return null;
  return cents;
}

async function adjustBalance(request, env, payload) {
  const usernameCheck = validateUsername(payload?.username);
  if (!usernameCheck.ok) return apiError("BAD_USERNAME", "请填写正确的指定用户名", 400);
  const mode = payload?.mode === "deduct" ? "deduct" : payload?.mode === "grant" ? "grant" : "";
  if (!mode) return apiError("BAD_MODE", "请选择下发或扣减", 400);
  const amountCents = parseAmountCents(payload?.amountYuan);
  if (!amountCents) return apiError("BAD_AMOUNT", "金额需为大于 0 的数字，最多两位小数，单次不超过 ¥1,000,000", 400);
  const requestId = String(payload?.requestId || "").trim();
  if (!validRequestId(requestId)) return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  const note = String(payload?.note || "").trim().slice(0, 120);
  const deltaCents = mode === "grant" ? amountCents : -amountCents;
  const ledgerType = mode === "grant" ? "admin_grant" : "admin_deduct";

  if (!(await checkRateLimit(env.DB, request, "admin-adjust", 120, 10 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "下发操作过于频繁，请稍后再试", 429);
  }

  const user = await env.DB
    .prepare("SELECT * FROM users WHERE username_key = ?")
    .bind(usernameCheck.usernameKey)
    .first();
  if (!user) return apiError("USER_NOT_FOUND", "找不到这个用户名", 404);

  const existing = await env.DB
    .prepare("SELECT * FROM ledger WHERE id = ?")
    .bind(requestId)
    .first();
  if (existing) {
    if (
      existing.user_id === user.id &&
      existing.type === ledgerType &&
      Number(existing.amount_cents) === deltaCents
    ) {
      const fresh = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
      return json({
        ok: true,
        duplicate: true,
        user: publicAdminUser(fresh),
        balanceAfterCents: Number(existing.balance_after_cents || 0),
        ...(await dashboardData(env.DB)),
        message: "该下发请求已处理，未重复到账",
      });
    }
    return apiError("REQUEST_CONFLICT", "请求编号冲突，请刷新后重试", 409);
  }

  if (mode === "deduct" && Number(user.balance_cents || 0) < amountCents) {
    return apiError("INSUFFICIENT_BALANCE", "用户余额不足，不能扣减超过现有余额", 402);
  }

  const now = Date.now();
  const metadata = JSON.stringify({ note, mode, admin: true });
  await env.DB.batch([
    env.DB
      .prepare(
        `UPDATE users
         SET balance_cents = balance_cents + ?, last_round_id = ?, updated_at = ?
         WHERE id = ? AND balance_cents + ? >= 0
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(deltaCents, requestId, now, user.id, deltaCents, requestId),
    env.DB
      .prepare(
        `INSERT INTO ledger
          (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, ?, ?, balance_cents, ?, ?, ?
         FROM users
         WHERE id = ? AND last_round_id = ?
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(requestId, user.id, ledgerType, deltaCents, requestId, metadata, now, user.id, requestId),
  ]);

  const ledger = await env.DB.prepare("SELECT * FROM ledger WHERE id = ?").bind(requestId).first();
  if (!ledger || ledger.user_id !== user.id) {
    const fresh = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
    if (mode === "deduct" && Number(fresh?.balance_cents || 0) < amountCents) {
      return apiError("INSUFFICIENT_BALANCE", "用户余额不足，不能扣减超过现有余额", 402);
    }
    return apiError("STATE_CONFLICT", "余额状态已变化，请刷新后重试", 409);
  }

  const fresh = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
  return json({
    ok: true,
    duplicate: false,
    user: publicAdminUser(fresh),
    balanceAfterCents: Number(ledger.balance_after_cents || 0),
    ...(await dashboardData(env.DB)),
    message: mode === "grant" ? "余额下发成功" : "余额扣减成功",
  });
}

async function settleHouseBanker(request, env, payload) {
  const requestId = String(payload?.requestId || "").trim();
  if (!validRequestId(requestId)) return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  const note = String(payload?.note || "").trim().slice(0, 120);
  if (!(await checkRateLimit(env.DB, request, "admin-house-settle", 60, 10 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "结算操作过于频繁，请稍后再试", 429);
  }
  const ledgerId = `house-settle:${requestId}`;
  const existing = await env.DB.prepare("SELECT id FROM house_banker_ledger WHERE id = ?").bind(ledgerId).first();
  if (existing) {
    return json({ ok: true, duplicate: true, ...(await dashboardData(env.DB)), message: "该结算已处理，未重复清零" });
  }
  const house = await env.DB.prepare("SELECT balance_cents FROM house_banker WHERE id = 1").first();
  const cleared = Number(house?.balance_cents || 0);
  const now = Date.now();
  // 标记已结算：待结算净额清零并写审计，不改玩家余额。
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO house_banker_ledger (id, room_id, hand_no, delta_cents, balance_after_cents, detail_json, created_at)
       VALUES (?, NULL, NULL, ?, 0, ?, ?) ON CONFLICT(id) DO NOTHING`,
    ).bind(ledgerId, -cleared, JSON.stringify({ settlement: true, clearedCents: cleared, note }), now),
    env.DB.prepare(
      `UPDATE house_banker SET balance_cents = 0, updated_at = ?
       WHERE id = 1 AND EXISTS (SELECT 1 FROM house_banker_ledger WHERE id = ?)`,
    ).bind(now, ledgerId),
  ]);
  return json({
    ok: true, duplicate: false, clearedCents: cleared,
    ...(await dashboardData(env.DB)),
    message: cleared === 0 ? "待结算净额已为 0" : `已标记结算，清零待结算净额 ¥${(cleared / 100).toFixed(2)}（正数庄家应收、负数需补）`,
  });
}

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) {
    return json({ ok: false, configured: false, authenticated: false, message: "服务器尚未配置数据库" }, 503);
  }
  await ensureSchema(env.DB);
  const isConfigured = configured(env);
  const authenticated = isConfigured && (await isAdmin(env.DB, request));
  return json({
    ok: true,
    configured: isConfigured,
    authenticated,
    ...(authenticated ? await dashboardData(env.DB) : {}),
    message: isConfigured
      ? authenticated
        ? "管理员已登录"
        : "请输入管理员密码"
      : "请先在 Cloudflare Pages Production 加密 Secret 中设置 ADMIN_PASSWORD（至少 8 位），然后重新部署",
  });
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  try {
    const payload = await parseJsonBody(request, 8192);
    if (payload?.action === "login") return login(request, env, payload);
    if (payload?.action === "logout") return logout(request, env);

    const { error } = await requireAdmin(env, request);
    if (error) return error;
    if (payload?.action === "dashboard") {
      return json({ ok: true, authenticated: true, ...(await dashboardData(env.DB)) });
    }
    if (payload?.action === "search") return searchUsers(env, payload);
    if (payload?.action === "adjust") return adjustBalance(request, env, payload);
    if (payload?.action === "exchangeProcess") return processExchange(request, env, payload);
    if (payload?.action === "houseSettle") return settleHouseBanker(request, env, payload);
    return apiError("BAD_ACTION", "请求类型不正确", 400);
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", "管理员后台暂时不可用，请稍后再试", 500);
  }
}
