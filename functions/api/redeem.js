// SSS娱乐卡密充值接口（Cloudflare Pages Functions）
// T3 配置只从 Cloudflare 的加密 Secret 中读取，绝不下发到浏览器。
// D1 绑定名必须是 DB；同一张卡只允许成功兑换一次，金额直接进入服务器账号余额。
import {
  ensureSchema as ensureAppSchema,
  getUserById,
  requireCgBound,
  requireSameOrigin,
  requireUser,
  stateForUser,
  validRequestId,
} from "../_lib/shared.js";

const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
};

const RATE_LIMIT_PER_10_MIN = 30;
const PENDING_STALE_MS = 2 * 60 * 1000;

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function cleanMessage(value, fallback) {
  const text = String(value || "")
    .replace(/https?:\/\/\S+/gi, "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return text || fallback;
}

function parseConfig(env) {
  let cfg = {};
  if (env && typeof env.T3_CONFIG_JSON === "string" && env.T3_CONFIG_JSON.trim()) {
    try {
      cfg = JSON.parse(env.T3_CONFIG_JSON);
    } catch {
      return null;
    }
  }

  const config = {
    singleUrl: String(cfg.singleUrl || env?.T3_SINGLE_URL || "").trim(),
    unifiedUrl: String(cfg.unifiedUrl || env?.T3_UNIFIED_URL || "").trim(),
    appKey: String(cfg.appKey || env?.T3_APPKEY || "").trim(),
    secret: String(cfg.secret || env?.T3_SECRET || "").trim(),
    prog: String(cfg.prog || env?.T3_PROG || "").trim(),
    alphabet: String(cfg.alphabet || env?.T3_ALPHABET || "").trim(),
  };

  for (const key of ["singleUrl", "unifiedUrl"]) {
    let url;
    try {
      url = new URL(config[key]);
    } catch {
      return null;
    }
    // 固定上游域名，防止配置被误改后把接口变成任意地址请求工具。
    // T3 后台可能给出 http 地址，旧游戏使用 https；两种协议都只允许同一固定域名。
    if (!["https:", "http:"].includes(url.protocol) || url.hostname !== "w.t3yanzheng.com") return null;
    config[key] = url.toString();
  }

  if (!config.appKey || !config.secret || !config.prog) return null;
  if (config.alphabet.length !== 64) return null;
  if (new Set(config.alphabet).size !== 64) return null;
  return config;
}

function bytesToHex(bytes) {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(keyText, value) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(keyText),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(value));
  return bytesToHex(sig);
}

async function checkRateLimit(db, config, request, now) {
  const ip =
    request.headers.get("CF-Connecting-IP") ||
    request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "unknown";
  const bucket = Math.floor(now / (10 * 60 * 1000));
  const bucketKey = await hmacHex(config.secret + ":" + config.appKey, `rate:${ip}:${bucket}`);
  const row = await db
    .prepare(
      `INSERT INTO redeem_attempts (bucket_key, count, updated_at)
       VALUES (?, 1, ?)
       ON CONFLICT(bucket_key) DO UPDATE SET
         count = redeem_attempts.count + 1,
         updated_at = excluded.updated_at
       RETURNING count`,
    )
    .bind(bucketKey, now)
    .first();
  return Number(row?.count || 0) <= RATE_LIMIT_PER_10_MIN;
}

function utf8Bytes(str) {
  return [...new TextEncoder().encode(String(str))];
}

function utf8Text(bytes) {
  return new TextDecoder().decode(new Uint8Array(bytes));
}

function hexFromString(str) {
  return [...String(str)]
    .map((ch) => ch.charCodeAt(0).toString(16).padStart(2, "0"))
    .join("");
}

function stringFromHex(hex) {
  const clean = String(hex || "").replace(/[^0-9a-fA-F]/g, "");
  let out = "";
  for (let i = 0; i + 1 < clean.length; i += 2) {
    out += String.fromCharCode(parseInt(clean.slice(i, i + 2), 16));
  }
  return out;
}

function bytesFromHex(hex) {
  const clean = String(hex || "").replace(/[^0-9a-fA-F]/g, "");
  const out = [];
  for (let i = 0; i + 1 < clean.length; i += 2) {
    out.push(parseInt(clean.slice(i, i + 2), 16));
  }
  return out;
}

function customB64Encode(str, alphabet) {
  const bytes = utf8Bytes(str);
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const b1 = i + 1 < bytes.length ? bytes[i + 1] : null;
    const b2 = i + 2 < bytes.length ? bytes[i + 2] : null;
    const n = (b0 << 16) | ((b1 ?? 0) << 8) | (b2 ?? 0);
    out += alphabet[(n >> 18) & 63] + alphabet[(n >> 12) & 63];
    out += b1 === null ? "=" : alphabet[(n >> 6) & 63];
    out += b2 === null ? "=" : alphabet[n & 63];
  }
  return out;
}

function customB64Decode(str, alphabet) {
  const map = new Map([...alphabet].map((ch, i) => [ch, i]));
  const out = [];
  let buffer = 0;
  let bits = 0;
  for (const ch of String(str || "")) {
    if (ch === "=") break;
    const value = map.get(ch);
    if (value === undefined) continue;
    buffer = (buffer << 6) | value;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  return out;
}

function xorBytes(bytes, keyBytes) {
  if (!keyBytes.length) return bytes;
  return bytes.map((b, i) => b ^ keyBytes[i % keyBytes.length]);
}

function encryptValue(value, config) {
  return hexFromString(customB64Encode(String(value), config.alphabet));
}

function decryptAttempts(text, config) {
  const raw = String(text || "").trim();
  if (!raw) return [];
  const appKeyBytes = utf8Bytes(config.appKey);
  const secretBytes = bytesFromHex(config.secret);
  const attempts = [];

  const add = (bytes) => {
    try {
      const decoded = utf8Text(bytes).trim();
      if (decoded) attempts.push(decoded);
    } catch {
      // 忽略无法解码的尝试。
    }
  };

  try {
    const b1 = customB64Decode(raw, config.alphabet);
    add(b1);
    add(xorBytes(b1, appKeyBytes));
    add(xorBytes(b1, secretBytes));
  } catch {}

  try {
    const reversed = [...raw].reverse().join("");
    const b2 = customB64Decode(reversed, config.alphabet);
    add(b2);
    add(xorBytes(b2, appKeyBytes));
  } catch {}

  try {
    const fromHex = stringFromHex(raw);
    if (fromHex) {
      const b3 = customB64Decode(fromHex, config.alphabet);
      add(b3);
      add(xorBytes(b3, appKeyBytes));
    }
  } catch {}

  return [...new Set(attempts)];
}

const FAIL_RE =
  /失败|无效|不存在|错误|异常|过期|已用|已使用|已失效|失效|禁用|封禁|冻结|作废|未授权|未激活|不匹配|不一致|fail|invalid|error|expired|used|not\s*found|denied|forbidden/i;
const OK_RE = /成功|通过|正确|有效|正常|已激活|success/i;

function classifyT3(text) {
  const raw = String(text || "").trim();
  if (!raw) return { unknown: true, msg: "验证服务返回为空" };
  if (/^<(!doctype|html|head|body|\?xml)/i.test(raw)) {
    return { unknown: true, msg: "验证服务返回格式异常" };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {}

  if (parsed && typeof parsed === "object") {
    let node = parsed;
    if (parsed.data && typeof parsed.data === "object") {
      node = { ...parsed, ...parsed.data };
    }
    const msg = String(
      node.msg || node.message || node.info || node.tips || node.remark || node.des || node["提示"] || "",
    );
    if (FAIL_RE.test(msg)) return { fail: true, msg: cleanMessage(msg, "卡密无效") };

    let amount = 0;
    for (const value of [
      node.money,
      node.amount,
      node.price,
      node.value,
      node.rmb,
      node.coin,
      node.score,
      node["余额"],
      node["面额"],
      node["金额"],
    ]) {
      const n = Number.parseFloat(value);
      if (Number.isFinite(n) && n > 0) {
        amount = n;
        break;
      }
    }

    if (node.ok === true || node.success === true || node.result === true) {
      return { ok: true, msg: cleanMessage(msg, "验证成功"), amount };
    }
    if (node.ok === false || node.success === false || node.result === false) {
      return { fail: true, msg: cleanMessage(msg, "卡密无效") };
    }

    const code = node.code ?? node.status ?? node.ret ?? node.state;
    if (code !== undefined && code !== null) {
      const codeText = String(code).toLowerCase();
      if (["1", "200", "0", "ok", "success", "true"].includes(codeText)) {
        return { ok: true, msg: cleanMessage(msg, "验证成功"), amount };
      }
      if (OK_RE.test(msg)) return { ok: true, msg: cleanMessage(msg, "验证成功"), amount };
      return { fail: true, msg: cleanMessage(msg, "卡密无效") };
    }
    if (OK_RE.test(msg)) return { ok: true, msg: cleanMessage(msg, "验证成功"), amount };
    return { unknown: true, msg: "验证服务返回无法识别" };
  }

  if (FAIL_RE.test(raw)) return { fail: true, msg: cleanMessage(raw, "卡密无效") };
  if (OK_RE.test(raw) || raw === "1" || /^ok$/i.test(raw) || /^true$/i.test(raw)) {
    return { ok: true, msg: "验证成功", amount: 0 };
  }
  return { unknown: true, msg: "验证服务返回无法识别" };
}

function classifyDecrypted(text) {
  const raw = String(text || "").trim();
  if (!raw || raw.length > 2000) return { unknown: true };
  let isJson = false;
  try {
    const parsed = JSON.parse(raw);
    isJson = parsed && typeof parsed === "object";
  } catch {}
  // 解密候选只接受 JSON 或较短的明确文本，避免把乱码误判为成功/失败。
  if (!isJson && raw.length > 100) return { unknown: true };
  return classifyT3(raw);
}

function t3Diagnostic(error) {
  if (error?.diagnostic) return error.diagnostic;
  if (error?.name === "AbortError") return "T3_TIMEOUT";
  return "T3_NETWORK";
}

function t3Error(diagnostic, message) {
  const error = new Error(message || diagnostic);
  error.diagnostic = diagnostic;
  return error;
}

function variantUrls(configuredUrl) {
  const url = new URL(configuredUrl);
  if (url.hostname !== "w.t3yanzheng.com") return [];
  const httpsUrl = new URL(url.toString());
  httpsUrl.protocol = "https:";
  const httpUrl = new URL(url.toString());
  httpUrl.protocol = "http:";
  // 先 HTTPS；只有连接/HTTP/无法识别时才回退到同一 host/path 的 HTTP。
  // HTTP 会明文传输卡密与 AppKey，存在网络窃听/重放风险，因此绝不扩大到其他域名或路径。
  return [...new Set([httpsUrl.toString(), httpUrl.toString()])];
}

async function fetchT3(url, init, timeoutMs) {
  let current = new URL(url);
  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    if (current.hostname !== "w.t3yanzheng.com" || !["https:", "http:"].includes(current.protocol)) {
      throw t3Error("T3_REDIRECT_BLOCKED", "验证服务重定向地址不正确");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    try {
      response = await fetch(current.toString(), {
        ...init,
        signal: controller.signal,
        redirect: "manual",
      });
    } catch (error) {
      if (error?.name === "AbortError") throw t3Error("T3_TIMEOUT", "验证服务连接超时");
      throw t3Error("T3_NETWORK", "验证服务连接失败");
    } finally {
      clearTimeout(timer);
    }

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("Location");
      if (!location || redirectCount === 3) {
        throw t3Error("T3_REDIRECT_BLOCKED", "验证服务重定向次数过多");
      }
      const next = new URL(location, current);
      if (next.hostname !== "w.t3yanzheng.com" || !["https:", "http:"].includes(next.protocol)) {
        throw t3Error("T3_REDIRECT_BLOCKED", "验证服务重定向地址不正确");
      }
      // 303 以及部分旧服务对 301/302 的 POST 重定向会改成 GET；308/307 保留方法与请求体。
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && init.method === "POST")) {
        init = { ...init, method: "GET", body: undefined };
      }
      current = next;
      continue;
    }
    return response;
  }
  throw t3Error("T3_REDIRECT_BLOCKED", "验证服务重定向次数过多");
}

async function callT3(url, card, deviceId, encrypted, config, timeoutMs = 4000) {
  const encode = encrypted ? (value) => encryptValue(value, config) : (value) => String(value);
  const body = new URLSearchParams({
    card: encode(card),
    kami: encode(card),
    key: encode(card),
    appkey: config.appKey,
    prog: config.prog,
    device: encode(deviceId),
    mac: encode(deviceId),
    time: encode(Date.now()),
  });

  const response = await fetchT3(
    url,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
        Accept: "application/json,text/plain,*/*;q=0.8",
        "User-Agent":
          "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
        Referer: "https://w.t3yanzheng.com/",
        Origin: "https://w.t3yanzheng.com",
      },
      body,
    },
    timeoutMs,
  );
  const text = (await response.text()).trim();
  if (!response.ok) {
    throw t3Error(`T3_HTTP_${response.status}`, `验证服务返回 HTTP ${response.status}`);
  }
  return text;
}

async function verifyWithT3(card, deviceId, config) {
  const endpoints = [
    [config.singleUrl, "单码验证"],
    [config.unifiedUrl, "统一验证"],
  ];
  const deadline = Date.now() + 20000;
  let lastMessage = "卡密验证失败";
  let lastDiagnostic = "T3_UNKNOWN_RESPONSE";
  let gotResponse = false;
  let sawDefinitiveFail = false;

  // 两轮：第一轮全部 HTTPS，第二轮仅在未得到明确失败时同 host/path HTTP 回退。
  for (let round = 0; round < 2; round += 1) {
    if (round === 1 && sawDefinitiveFail) break;
    for (const [configuredUrl, source] of endpoints) {
      const urls = variantUrls(configuredUrl);
      const url = urls[round];
      if (!url) continue;
      for (const encrypted of [false, true]) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return {
            ok: false,
            msg: "验证服务连接超时，请稍后再试",
            gotResponse,
            diagnostic: "T3_TIMEOUT",
          };
        }
        let text;
        try {
          text = await callT3(url, card, deviceId, encrypted, config, Math.min(4000, remaining));
        } catch (error) {
          lastDiagnostic = t3Diagnostic(error);
          lastMessage =
            lastDiagnostic === "T3_TIMEOUT"
              ? "验证服务连接超时，请稍后再试"
              : lastDiagnostic.startsWith("T3_HTTP_")
                ? "验证服务暂时不可用，请稍后再试"
                : "验证服务连接失败，请稍后再试";
          continue;
        }
        gotResponse = true;
        const result = classifyT3(text);
        if (result.ok) return { ...result, source, diagnostic: "T3_OK" };
        if (result.fail) {
          sawDefinitiveFail = true;
          lastMessage = "卡密无效或已使用";
          lastDiagnostic = "T3_INVALID_CARD";
          break;
        }

        let decodedFail = null;
        for (const candidate of decryptAttempts(text, config)) {
          const decoded = classifyDecrypted(candidate);
          if (decoded.ok) return { ...decoded, source, diagnostic: "T3_OK" };
          if (decoded.fail) {
            decodedFail = decoded;
            break;
          }
        }
        if (decodedFail) {
          sawDefinitiveFail = true;
          lastMessage = "卡密无效或已使用";
          lastDiagnostic = "T3_INVALID_CARD";
          break;
        }
        lastMessage = result.msg || "验证服务返回无法识别";
        lastDiagnostic = "T3_UNKNOWN_RESPONSE";
      }
      // 单码明确失败时仍尝试统一验证；只有整轮 HTTPS 都明确失败才不做 HTTP 回退。
    }
  }

  return { ok: false, msg: lastMessage, gotResponse, diagnostic: lastDiagnostic };
}

async function probeUpstream(config) {
  if (!config) return { upstreamReachable: false, upstreamDiagnostic: "T3_NOT_CONFIGURED" };
  const probes = [config.singleUrl, config.unifiedUrl].map(async (configuredUrl) => {
    const errors = [];
    for (const url of variantUrls(configuredUrl)) {
      try {
        // 只做连接层探测：不发送卡密、不发送 AppKey，避免消耗真实卡或触发卡密风控。
        const response = await fetchT3(
          url,
          {
            method: "GET",
            headers: {
              Accept: "text/html,application/json,text/plain,*/*;q=0.8",
              "User-Agent":
                "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
            },
          },
          3000,
        );
        // 任意 HTTP 响应都证明连接层可达；具体卡密验证仍以 POST 结果为准。
        await response.text().catch(() => "");
        return { ok: true, diagnostic: `T3_HTTP_${response.status}` };
      } catch (error) {
        errors.push(t3Diagnostic(error));
      }
    }
    return { ok: false, diagnostic: errors[0] || "T3_NETWORK" };
  });
  const results = await Promise.all(probes);
  const reachable = results.some((result) => result.ok);
  return {
    upstreamReachable: reachable,
    upstreamDiagnostic: reachable ? "T3_REACHABLE" : results[0]?.diagnostic || "T3_NETWORK",
  };
}

function parseCardAmount(code) {
  const match = String(code || "").trim().match(/^(\d+(?:\.\d+)?)/);
  if (!match) return 0;
  const amount = Number.parseFloat(match[1]);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

async function getCard(db, cardHash) {
  return db
    .prepare(
      "SELECT card_hash, amount_cents, status, request_id, user_id, device_hash, balance_after_cents, created_at, updated_at FROM redeemed_cards WHERE card_hash = ?",
    )
    .bind(cardHash)
    .first();
}

function changes(result) {
  return Number(result?.meta?.changes || 0);
}

async function claimCard(db, cardHash, requestId, userId, deviceHash, now) {
  const existing = await getCard(db, cardHash);

  if (!existing) {
    const inserted = await db
      .prepare(
        `INSERT INTO redeemed_cards
          (card_hash, amount_cents, status, request_id, user_id, device_hash, created_at, updated_at)
         VALUES (?, 0, 'pending', ?, ?, ?, ?, ?)
         ON CONFLICT(card_hash) DO NOTHING`,
      )
      .bind(cardHash, requestId, userId, deviceHash, now, now)
      .run();
    if (changes(inserted) === 1) return { claimed: true };
    return claimCard(db, cardHash, requestId, userId, deviceHash, now);
  }

  if (existing.status === "redeemed") {
    if (existing.request_id === requestId && existing.user_id === userId) {
      return { alreadyRedeemed: true, amountCents: Number(existing.amount_cents || 0) };
    }
    return { used: true };
  }

  if (existing.status === "pending") {
    if (existing.request_id === requestId && existing.user_id === userId) {
      return { claimed: true, retry: true };
    }
    if (now - Number(existing.updated_at || 0) < PENDING_STALE_MS) {
      return { processing: true };
    }
    const updated = await db
      .prepare(
        `UPDATE redeemed_cards
         SET request_id = ?, user_id = ?, device_hash = ?, updated_at = ?
         WHERE card_hash = ? AND status = 'pending' AND updated_at = ?`,
      )
      .bind(requestId, userId, deviceHash, now, cardHash, existing.updated_at)
      .run();
    return changes(updated) === 1 ? { claimed: true } : { processing: true };
  }

  // failed：允许重新验证，但用条件更新保证同一时刻只有一个请求接管。
  const updated = await db
    .prepare(
      `UPDATE redeemed_cards
       SET status = 'pending', amount_cents = 0, request_id = ?, user_id = ?, device_hash = ?, updated_at = ?
       WHERE card_hash = ? AND status = 'failed' AND updated_at = ?`,
    )
    .bind(requestId, userId, deviceHash, now, cardHash, existing.updated_at)
    .run();
  return changes(updated) === 1 ? { claimed: true } : { processing: true };
}

async function markFailed(db, cardHash, requestId, userId, now) {
  await db
    .prepare(
      `UPDATE redeemed_cards
       SET status = 'failed', amount_cents = 0, updated_at = ?
       WHERE card_hash = ? AND status = 'pending' AND request_id = ? AND user_id = ?`,
    )
    .bind(now, cardHash, requestId, userId)
    .run();
}

function maskCard(code) {
  const text = String(code || "");
  if (text.length <= 8) return text.slice(0, 2) + "****";
  return text.slice(0, 4) + "****" + text.slice(-4);
}

async function finalizeRedeem(db, { cardHash, requestId, userId, amountCents, cardMask }) {
  const now = Date.now();
  await db.batch([
    db
      .prepare(
        `UPDATE redeemed_cards
         SET status = 'redeemed', amount_cents = ?,
             balance_after_cents = (SELECT balance_cents + ? FROM users WHERE id = ?),
             updated_at = ?
         WHERE card_hash = ? AND status = 'pending' AND request_id = ? AND user_id = ?`,
      )
      .bind(amountCents, amountCents, userId, now, cardHash, requestId, userId),
    db
      .prepare(
        `UPDATE users
         SET balance_cents = balance_cents + ?, last_round_id = ?, updated_at = ?
         WHERE id = ?
           AND EXISTS (
             SELECT 1 FROM redeemed_cards
             WHERE card_hash = ? AND status = 'redeemed' AND request_id = ? AND user_id = ?
           )
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(amountCents, requestId, now, userId, cardHash, requestId, userId, requestId),
    db
      .prepare(
        `INSERT INTO ledger
          (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'redeem', ?, balance_cents, ?, ?, ?
         FROM users
         WHERE id = ? AND last_round_id = ?
           AND EXISTS (
             SELECT 1 FROM redeemed_cards
             WHERE card_hash = ? AND status = 'redeemed' AND request_id = ? AND user_id = ?
           )
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        requestId,
        userId,
        amountCents,
        requestId,
        JSON.stringify({ cardMask }),
        now,
        userId,
        requestId,
        cardHash,
        requestId,
        userId,
      ),
  ]);
  const existing = await getCard(db, cardHash);
  return Boolean(
    existing?.status === "redeemed" &&
      existing.request_id === requestId &&
      existing.user_id === userId,
  );
}

async function redeemResponse(env, userId, requestId, amountCents, alreadyRedeemed, source) {
  const freshUser = await getUserById(env.DB, userId);
  const state = await stateForUser(env.DB, freshUser);
  return json({
    ok: true,
    amount: amountCents / 100,
    amountCents,
    balanceCents: state.user?.balanceCents || 0,
    redemptionId: requestId,
    alreadyRedeemed: Boolean(alreadyRedeemed),
    source: source || "服务器验证",
    message: "充值成功",
    user: state.user,
    orders: state.orders,
    g28History: state.g28History,
  });
}

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const config = parseConfig(env);
  let database = false;
  if (env?.DB) {
    try {
      const row = await env.DB.prepare("SELECT 1 AS ok").first();
      database = Number(row?.ok) === 1;
    } catch {
      database = false;
    }
  }
  const upstream = await probeUpstream(config);
  const ready = Boolean(config && database);
  return json(
    {
      ok: ready,
      service: "sss-redeem",
      configured: Boolean(config),
      database,
      upstreamReachable: upstream.upstreamReachable,
      upstreamDiagnostic: upstream.upstreamDiagnostic,
      message: !ready
        ? "卡密验证服务尚未配置完成"
        : upstream.upstreamReachable
          ? "卡密验证服务已就绪，上游连接可达"
          : "卡密配置和数据库已就绪，但上游连接暂不可达",
    },
    ready ? 200 : 503,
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
  const cgError = requireCgBound(user);
  if (cgError) return cgError;

  const config = parseConfig(env);
  if (!config || !env?.DB) {
    return json(
      { ok: false, code: "NOT_CONFIGURED", message: "充值服务尚未配置完成，请联系管理员" },
      503,
    );
  }

  const contentLength = Number(request.headers.get("Content-Length") || 0);
  if (contentLength > 4096) {
    return json({ ok: false, code: "TOO_LARGE", message: "请求内容过大" }, 413);
  }

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ ok: false, code: "BAD_REQUEST", message: "请求格式不正确" }, 400);
  }

  const code = String(payload?.code || "").replace(/\s+/g, "");
  const deviceId = String(payload?.deviceId || "").trim().slice(0, 128);
  const requestId = String(payload?.requestId || "").trim();
  if (code.length < 4 || code.length > 128 || /[<>]/.test(code)) {
    return json({ ok: false, code: "BAD_CARD", message: "卡密格式不正确" }, 400);
  }
  if (!validRequestId(requestId)) {
    return json({ ok: false, code: "BAD_REQUEST", message: "请求编号不正确，请刷新后重试" }, 400);
  }
  if (!deviceId) {
    return json({ ok: false, code: "BAD_REQUEST", message: "设备标识缺失，请刷新后重试" }, 400);
  }

  const now = Date.now();
  let cardHash = "";
  let claimed = false;

  try {
    await ensureAppSchema(env.DB);

    if (!(await checkRateLimit(env.DB, config, request, now))) {
      return json(
        { ok: false, code: "RATE_LIMIT", message: "尝试次数过多，请稍后再试" },
        429,
      );
    }

    const hashKey = config.secret + ":" + config.appKey;
    cardHash = await hmacHex(hashKey, "card:" + code);
    const deviceHash = await hmacHex(hashKey, "device:" + deviceId);
    const claim = await claimCard(env.DB, cardHash, requestId, user.id, deviceHash, now);

    if (claim.alreadyRedeemed) {
      await finalizeRedeem(env.DB, {
        cardHash,
        requestId,
        userId: user.id,
        amountCents: claim.amountCents,
        cardMask: maskCard(code),
      });
      return redeemResponse(env, user.id, requestId, claim.amountCents, true);
    }
    if (claim.used) {
      return json({ ok: false, code: "USED", message: "该卡密已使用" }, 409);
    }
    if (claim.processing) {
      return json(
        { ok: false, code: "PROCESSING", message: "该卡密正在验证，请稍后再试" },
        409,
      );
    }
    claimed = true;

    const verified = await verifyWithT3(code, deviceId, config);
    if (!verified.ok) {
      await markFailed(env.DB, cardHash, requestId, user.id, Date.now());
      claimed = false;
      const diagnostic = verified.diagnostic || "T3_UNKNOWN_RESPONSE";
      return json(
        {
          ok: false,
          code: verified.gotResponse ? "INVALID" : "UPSTREAM",
          diagnostic,
          message: `${cleanMessage(verified.msg, "卡密验证失败")}（诊断码 ${diagnostic}）`,
        },
        verified.gotResponse ? 422 : 502,
      );
    }

    const amount = Number(verified.amount) > 0 ? Number(verified.amount) : parseCardAmount(code);
    const amountCents = Math.round(amount * 100);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > 10000000) {
      await markFailed(env.DB, cardHash, requestId, user.id, Date.now());
      claimed = false;
      return json(
        { ok: false, code: "NO_AMOUNT", message: "卡密已通过验证，但未识别到面额，请联系管理员" },
        422,
      );
    }

    const finalized = await finalizeRedeem(env.DB, {
      cardHash,
      requestId,
      userId: user.id,
      amountCents,
      cardMask: maskCard(code),
    });
    if (!finalized) {
      return json({ ok: false, code: "USED", message: "该卡密已使用" }, 409);
    }

    claimed = false;
    return redeemResponse(env, user.id, requestId, amountCents, false, verified.source);
  } catch {
    if (claimed && cardHash) {
      try {
        await markFailed(env.DB, cardHash, requestId, user.id, Date.now());
      } catch {}
    }
    return json(
      { ok: false, code: "SERVER_ERROR", message: "充值服务暂时不可用，请稍后再试" },
      500,
    );
  }
}

export const __test = { verifyWithT3, classifyT3, parseConfig, probeUpstream, variantUrls };
