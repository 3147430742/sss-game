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
const T3_HOSTS = [
  "w.t3yanzheng.com",
  "w2.t3yanzheng.com",
  "w3.t3yanzheng.com",
  "w4.t3yanzheng.com",
  "w5.t3yanzheng.com",
  "w.t3data.net",
];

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
    if (!["https:", "http:"].includes(url.protocol) || !T3_HOSTS.includes(url.hostname)) return null;
    config[key] = url.toString();
    config[key + "Code"] = url.pathname.split("/").filter(Boolean).pop() || "";
    if (!config[key + "Code"]) return null;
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

function md5Hex(input) {
  const bytes = utf8Bytes(String(input));
  const originalLength = bytes.length;
  bytes.push(0x80);
  while (bytes.length % 64 !== 56) bytes.push(0);
  const bitLengthLow = (originalLength << 3) >>> 0;
  const bitLengthHigh = Math.floor(originalLength / 0x20000000) >>> 0;
  for (let i = 0; i < 4; i += 1) bytes.push((bitLengthLow >>> (8 * i)) & 0xff);
  for (let i = 0; i < 4; i += 1) bytes.push((bitLengthHigh >>> (8 * i)) & 0xff);

  const shifts = [
    7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
    5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
    4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
    6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
  ];
  const constants = [];
  for (let i = 0; i < 64; i += 1) {
    constants.push(Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0);
  }
  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;
  const leftRotate = (value, amount) => ((value << amount) | (value >>> (32 - amount))) >>> 0;

  for (let offset = 0; offset < bytes.length; offset += 64) {
    const words = [];
    for (let i = 0; i < 16; i += 1) {
      const j = offset + i * 4;
      words.push((bytes[j] | (bytes[j + 1] << 8) | (bytes[j + 2] << 16) | (bytes[j + 3] << 24)) >>> 0);
    }
    let a = a0;
    let b = b0;
    let c = c0;
    let d = d0;
    for (let i = 0; i < 64; i += 1) {
      let f;
      let g;
      if (i < 16) {
        f = (b & c) | (~b & d);
        g = i;
      } else if (i < 32) {
        f = (d & b) | (~d & c);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        f = b ^ c ^ d;
        g = (3 * i + 5) % 16;
      } else {
        f = c ^ (b | ~d);
        g = (7 * i) % 16;
      }
      const sum = (a + (f >>> 0) + constants[i] + words[g]) >>> 0;
      a = d;
      d = c;
      c = b;
      b = (b + leftRotate(sum, shifts[i])) >>> 0;
    }
    a0 = (a0 + a) >>> 0;
    b0 = (b0 + b) >>> 0;
    c0 = (c0 + c) >>> 0;
    d0 = (d0 + d) >>> 0;
  }
  return [a0, b0, c0, d0]
    .map((word) => [0, 8, 16, 24].map((shift) => ((word >>> shift) & 0xff).toString(16).padStart(2, "0")).join(""))
    .join("");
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
  return hexFromString(customB64Encode(String(value), config.alphabet)).toUpperCase();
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

  const STANDARD = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  const inverseAlphabet = [...STANDARD].map((ch) => STANDARD[config.alphabet.indexOf(ch)] || ch).join("");
  for (const alpha of [config.alphabet, STANDARD, inverseAlphabet]) {
    try {
      const b1 = customB64Decode(raw, alpha);
      add(b1);
      add(xorBytes(b1, appKeyBytes));
      add(xorBytes(b1, secretBytes));
    } catch {}
  }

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
  const code = url.pathname.split("/").filter(Boolean).pop() || "";
  if (!code) return [];
  const configuredHost = url.hostname;
  const hosts = [configuredHost, ...T3_HOSTS.filter((host) => host !== configuredHost)];
  return hosts.map((host) => `https://${host}/${code}`);
}

async function fetchT3(url, init, timeoutMs) {
  let current = new URL(url);
  for (let redirectCount = 0; redirectCount <= 3; redirectCount += 1) {
    if (!T3_HOSTS.includes(current.hostname) || current.protocol !== "https:") {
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
      if (!T3_HOSTS.includes(next.hostname) || next.protocol !== "https:") {
        throw t3Error("T3_REDIRECT_BLOCKED", "验证服务重定向地址不正确");
      }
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

function buildT3LoginRequest(card, deviceId, config, nowSeconds = Math.floor(Date.now() / 1000)) {
  const imei = /^[0-9a-f]{32}$/i.test(deviceId)
    ? String(deviceId).toUpperCase()
    : md5Hex(deviceId).toUpperCase();
  const plain = {
    kami: String(card),
    imei,
    t: String(nowSeconds),
  };
  const encoded = {};
  for (const [key, value] of Object.entries(plain)) {
    encoded[key] = encryptValue(value, config);
  }
  const sOriginal =
    Object.entries(encoded).map(([key, value]) => `${key}=${value}`).join("&") +
    "&" +
    config.appKey;
  encoded.s = encryptValue(md5Hex(sOriginal), config);
  return { body: new URLSearchParams(encoded), sOriginal, timestamp: nowSeconds, imei };
}

const T3_STANDARD_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// 多变体参数：只有与 T3 后台真实协议一致的变体才可能登录成功并扣次，
// 其余变体只会得到错误响应、不扣次。前端拿到长响应（疑似成功）即停止。
function buildT3LoginVariants(card, deviceId, config, nowSeconds = Math.floor(Date.now() / 1000)) {
  const imeiUpper = /^[0-9a-f]{32}$/i.test(deviceId)
    ? String(deviceId).toUpperCase()
    : md5Hex(deviceId).toUpperCase();
  const inverseAlphabet = [...T3_STANDARD_ALPHABET]
    .map((ch) => T3_STANDARD_ALPHABET[config.alphabet.indexOf(ch)] || ch)
    .join("");
  const stripped = String(card).includes("-") ? String(card).slice(String(card).indexOf("-") + 1) : "";
  const defs = [
    { id: "std", kami: String(card), imei: imeiUpper, t: String(nowSeconds), signKey: "appKey", signPlain: false, md5Upper: false, alphabet: config.alphabet, hex: true },
    { id: "sign-secret", kami: String(card), imei: imeiUpper, t: String(nowSeconds), signKey: "secret", signPlain: false, md5Upper: false, alphabet: config.alphabet, hex: true },
    { id: "sign-plain", kami: String(card), imei: imeiUpper, t: String(nowSeconds), signKey: "appKey", signPlain: true, md5Upper: false, alphabet: config.alphabet, hex: true },
    { id: "sign-plain-secret", kami: String(card), imei: imeiUpper, t: String(nowSeconds), signKey: "secret", signPlain: true, md5Upper: false, alphabet: config.alphabet, hex: true },
    { id: "md5-upper", kami: String(card), imei: imeiUpper, t: String(nowSeconds), signKey: "appKey", signPlain: false, md5Upper: true, alphabet: config.alphabet, hex: true },
    { id: "imei-lower", kami: String(card), imei: imeiUpper.toLowerCase(), t: String(nowSeconds), signKey: "appKey", signPlain: false, md5Upper: false, alphabet: config.alphabet, hex: true },
    { id: "t-ms", kami: String(card), imei: imeiUpper, t: String(nowSeconds * 1000), signKey: "appKey", signPlain: false, md5Upper: false, alphabet: config.alphabet, hex: true },
    { id: "alpha-inverse", kami: String(card), imei: imeiUpper, t: String(nowSeconds), signKey: "appKey", signPlain: false, md5Upper: false, alphabet: inverseAlphabet, hex: true },
    { id: "raw-b64", kami: String(card), imei: imeiUpper, t: String(nowSeconds), signKey: "appKey", signPlain: false, md5Upper: false, alphabet: config.alphabet, hex: false },
    { id: "alpha-std", kami: String(card), imei: imeiUpper, t: String(nowSeconds), signKey: "appKey", signPlain: false, md5Upper: false, alphabet: T3_STANDARD_ALPHABET, hex: true },
  ];
  if (stripped && stripped !== String(card)) {
    defs.push({ id: "kami-stripped", kami: stripped, imei: imeiUpper, t: String(nowSeconds), signKey: "appKey", signPlain: false, md5Upper: false, alphabet: config.alphabet, hex: true });
  }
  return defs.map((def) => {
    const plain = { kami: def.kami, imei: def.imei, t: def.t };
    const enc = (value) => {
      const b64 = customB64Encode(String(value), def.alphabet);
      return def.hex ? hexFromString(b64).toUpperCase() : b64;
    };
    const params = {};
    for (const [key, value] of Object.entries(plain)) params[key] = enc(value);
    const signBase = def.signPlain
      ? Object.entries(plain).map(([key, value]) => `${key}=${value}`).join("&")
      : ["kami", "imei", "t"].map((key) => `${key}=${params[key]}`).join("&");
    const keyValue = def.signKey === "secret" ? config.secret : config.appKey;
    const digest = md5Hex(`${signBase}&${keyValue}`);
    params.s = enc(def.md5Upper ? digest.toUpperCase() : digest);
    return { id: def.id, params, signBase, signKey: def.signKey, timestamp: nowSeconds };
  });
}

function decodeT3Response(text, config) {
  const raw = String(text || "").trim();
  if (!raw) return null;
  const candidates = [raw, ...decryptAttempts(raw, config)];
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {}
  }
  return null;
}

function formatYmdHiUtc8(timestampSeconds) {
  const date = new Date((Number(timestampSeconds) + 8 * 3600) * 1000);
  const pad = (value) => String(value).padStart(2, "0");
  return (
    String(date.getUTCFullYear()) +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes())
  );
}

function responseShape(text) {
  const raw = String(text || "").trim();
  let kind = "OTHER";
  if (/^\{/.test(raw)) kind = "JSON";
  else if (/^[0-9a-fA-F]+$/.test(raw)) kind = "HEX";
  else if (/[\u4e00-\u9fff]/.test(raw)) kind = "CN";
  else if (/^[A-Za-z0-9+/=_-]+$/.test(raw)) kind = "B64";
  return `${kind}${raw.length}`;
}

function verifyT3LoginResponse(data, sOriginal, config, requestTimestamp, rawText = "") {
  if (!data || typeof data !== "object") {
    return {
      ok: false,
      gotResponse: true,
      diagnostic: `T3_UNKNOWN_RESPONSE_${responseShape(rawText)}`,
      msg: "验证服务返回无法识别",
    };
  }
  const code = Number(data.code);
  const msg = cleanMessage(data.msg || data.message || "", code === 200 ? "验证成功" : "卡密无效或已使用");
  if (code !== 200) {
    const invalid = /卡密|不存在|无效|过期|已用|使用|禁用|冻结|封禁|作废|设备|绑定|次数|时长/i.test(msg);
    return {
      ok: false,
      gotResponse: true,
      diagnostic: invalid ? "T3_INVALID_CARD" : "T3_REJECTED",
      msg,
    };
  }

  const userId = data.id;
  const endTime = data.end_time;
  const token = data.token;
  const statecode = data.statecode;
  const responseTime = Number(data.time);
  if (
    userId === undefined || userId === null || userId === "" ||
    !endTime || !token || !statecode || !Number.isFinite(responseTime)
  ) {
    return { ok: false, gotResponse: true, diagnostic: "T3_BAD_RESPONSE", msg: "验证服务返回缺少必要字段" };
  }
  if (Math.abs(requestTimestamp - responseTime) > 300) {
    return { ok: false, gotResponse: true, diagnostic: "T3_TIME_SKEW", msg: "验证服务时间校验失败" };
  }
  const tokenOk = [config.appKey, config.secret].some((keyValue) =>
    [-60, 0, 60].some((offset) => {
      const expected = md5Hex(
        `${userId}${keyValue}${sOriginal}${endTime}${formatYmdHiUtc8(responseTime + offset)}`,
      );
      return expected.toLowerCase() === String(token).toLowerCase();
    }),
  );
  if (!tokenOk) {
    return { ok: false, gotResponse: true, diagnostic: "T3_TOKEN_INVALID", msg: "验证服务返回校验失败" };
  }

  return {
    ok: true,
    gotResponse: true,
    diagnostic: "T3_OK",
    msg,
    // T3 amount 是卡密时长/次数，不是游戏余额；充值面额由卡密前缀或后续次数卡规则决定。
    cardAmount: data.amount,
    available: data.available,
    recharge: data.recharge,
    endTime,
  };
}

async function verifyWithT3(card, deviceId, config) {
  const request = buildT3LoginRequest(card, deviceId, config);
  const urls = variantUrls(config.singleUrl);
  let lastDiagnostic = "T3_NETWORK";
  let lastMessage = "验证服务连接失败，请稍后再试";
  const hostDiagnostics = [];

  for (const url of urls) {
    let response;
    try {
      response = await fetchT3(
        url,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            Accept: "*/*",
            "User-Agent": "T3SDK-Python/1.0",
          },
          body: request.body.toString(),
        },
        5000,
      );
    } catch (error) {
      lastDiagnostic = t3Diagnostic(error);
      lastMessage = lastDiagnostic === "T3_TIMEOUT"
        ? "验证服务连接超时，请稍后再试"
        : "验证服务连接失败，请稍后再试";
      continue;
    }

    const text = (await response.text()).trim();
    if (response.status === 408 || response.status >= 500 || !text) {
      lastDiagnostic = `T3_HTTP_${response.status}`;
      hostDiagnostics.push(String(response.status));
      lastMessage = "验证服务暂时不可用，请稍后再试";
      continue;
    }
    if (!response.ok) {
      return {
        ok: false,
        gotResponse: true,
        diagnostic: `T3_HTTP_${response.status}`,
        msg: "验证服务暂时不可用，请稍后再试",
      };
    }
    const data = decodeT3Response(text, config);
    const result = verifyT3LoginResponse(data, request.sOriginal, config, request.timestamp);
    return { ...result, source: "T3单码验证" };
  }

  return {
    ok: false,
    gotResponse: false,
    diagnostic: hostDiagnostics.length > 1
      ? `${lastDiagnostic}_${hostDiagnostics.join("-")}`
      : lastDiagnostic,
    msg: lastMessage,
  };
}

async function probeUpstream(config) {
  if (!config) return { upstreamReachable: false, upstreamDiagnostic: "T3_NOT_CONFIGURED" };
  const probes = T3_HOSTS.map(async (host) => {
    try {
      const response = await fetchT3(
        `https://${host}/`,
        {
          method: "GET",
          headers: {
            Accept: "text/html,application/json,text/plain,*/*;q=0.8",
            "User-Agent": "SSSEntertainment/1.0",
          },
        },
        3000,
      );
      await response.text().catch(() => "");
      return { ok: true, diagnostic: `T3_HTTP_${response.status}` };
    } catch (error) {
      return { ok: false, diagnostic: t3Diagnostic(error) };
    }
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

async function getCountRequest(db, requestId) {
  return db
    .prepare(
      `SELECT request_id, card_hash, user_id, device_hash, amount_cents, status,
              balance_after_cents, challenge_params, challenge_timestamp,
              challenge_expires_at, created_at, updated_at
       FROM redeem_count_requests WHERE request_id = ?`,
    )
    .bind(requestId)
    .first();
}

function changes(result) {
  return Number(result?.meta?.changes || 0);
}

async function claimCountCard(db, cardHash, requestId, userId, deviceHash, amountCents, now) {
  const existingRequest = await getCountRequest(db, requestId);
  if (existingRequest) {
    if (existingRequest.card_hash !== cardHash || existingRequest.user_id !== userId) {
      return { conflict: true };
    }
    if (existingRequest.status === "redeemed") {
      return { alreadyRedeemed: true, amountCents: Number(existingRequest.amount_cents || 0) };
    }
    if (existingRequest.status === "pending" && now - Number(existingRequest.updated_at || 0) < PENDING_STALE_MS) {
      return { processing: true };
    }
  }

  await db
    .prepare(
      `INSERT INTO redeem_count_cards
        (card_hash, amount_cents, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(card_hash) DO UPDATE SET amount_cents = excluded.amount_cents`,
    )
    .bind(cardHash, amountCents, now, now)
    .run();

  const lockExpiresAt = now + 45000;
  const locked = await db
    .prepare(
      `UPDATE redeem_count_cards
       SET lock_request_id = ?, lock_user_id = ?, lock_expires_at = ?, updated_at = ?
       WHERE card_hash = ?
         AND (lock_request_id IS NULL OR lock_expires_at <= ? OR lock_request_id = ?)`,
    )
    .bind(requestId, userId, lockExpiresAt, now, cardHash, now, requestId)
    .run();
  if (changes(locked) !== 1) return { processing: true };

  if (!existingRequest) {
    const inserted = await db
      .prepare(
        `INSERT INTO redeem_count_requests
          (request_id, card_hash, user_id, device_hash, amount_cents, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', ?, ?)
         ON CONFLICT(request_id) DO NOTHING`,
      )
      .bind(requestId, cardHash, userId, deviceHash, amountCents, now, now)
      .run();
    if (changes(inserted) !== 1) {
      await releaseCountCardLock(db, cardHash, requestId, Date.now());
      return claimCountCard(db, cardHash, requestId, userId, deviceHash, amountCents, Date.now());
    }
  } else {
    const updated = await db
      .prepare(
        `UPDATE redeem_count_requests
         SET device_hash = ?, amount_cents = ?, status = 'pending', updated_at = ?
         WHERE request_id = ? AND card_hash = ? AND user_id = ? AND status != 'redeemed'`,
      )
      .bind(deviceHash, amountCents, now, requestId, cardHash, userId)
      .run();
    if (changes(updated) !== 1) {
      await releaseCountCardLock(db, cardHash, requestId, Date.now());
      return { processing: true };
    }
  }
  return { claimed: true };
}

async function releaseCountCardLock(db, cardHash, requestId, now) {
  await db
    .prepare(
      `UPDATE redeem_count_cards
       SET lock_request_id = NULL, lock_user_id = NULL, lock_expires_at = 0, updated_at = ?
       WHERE card_hash = ? AND lock_request_id = ?`,
    )
    .bind(now, cardHash, requestId)
    .run();
}

async function markFailed(db, cardHash, requestId, userId, now) {
  await db.batch([
    db
      .prepare(
        `UPDATE redeem_count_requests
         SET status = 'failed', updated_at = ?
         WHERE request_id = ? AND card_hash = ? AND user_id = ? AND status = 'pending'`,
      )
      .bind(now, requestId, cardHash, userId),
    db
      .prepare(
        `UPDATE redeem_count_cards
         SET lock_request_id = NULL, lock_user_id = NULL, lock_expires_at = 0, updated_at = ?
         WHERE card_hash = ? AND lock_request_id = ?`,
      )
      .bind(now, cardHash, requestId),
  ]);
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
        `UPDATE redeem_count_requests
         SET status = 'redeemed', amount_cents = ?,
             balance_after_cents = (SELECT balance_cents + ? FROM users WHERE id = ?),
             updated_at = ?
         WHERE request_id = ? AND card_hash = ? AND user_id = ? AND status = 'pending'`,
      )
      .bind(amountCents, amountCents, userId, now, requestId, cardHash, userId),
    db
      .prepare(
        `UPDATE users
         SET balance_cents = balance_cents + ?, last_round_id = ?, updated_at = ?
         WHERE id = ?
           AND EXISTS (
             SELECT 1 FROM redeem_count_requests
             WHERE request_id = ? AND card_hash = ? AND user_id = ? AND status = 'redeemed'
           )
           AND NOT EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(amountCents, requestId, now, userId, requestId, cardHash, userId, requestId),
    db
      .prepare(
        `INSERT INTO ledger
          (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
         SELECT ?, ?, 'redeem', ?, balance_cents, ?, ?, ?
         FROM users
         WHERE id = ? AND last_round_id = ?
           AND EXISTS (
             SELECT 1 FROM redeem_count_requests
             WHERE request_id = ? AND card_hash = ? AND user_id = ? AND status = 'redeemed'
           )
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        requestId,
        userId,
        amountCents,
        requestId,
        JSON.stringify({ cardMask, countConsumed: 1, denominationCents: amountCents }),
        now,
        userId,
        requestId,
        requestId,
        cardHash,
        userId,
      ),
    db
      .prepare(
        `UPDATE redeem_count_cards
         SET redeemed_count = redeemed_count + 1,
             redeemed_amount_cents = redeemed_amount_cents + ?,
             lock_request_id = NULL, lock_user_id = NULL, lock_expires_at = 0,
             updated_at = ?
         WHERE card_hash = ? AND lock_request_id = ?
           AND EXISTS (
             SELECT 1 FROM redeem_count_requests
             WHERE request_id = ? AND card_hash = ? AND user_id = ? AND status = 'redeemed'
           )
           AND EXISTS (SELECT 1 FROM ledger WHERE id = ?)`,
      )
      .bind(amountCents, now, cardHash, requestId, requestId, cardHash, userId, requestId),
  ]);
  const existing = await getCountRequest(db, requestId);
  return Boolean(
    existing?.status === "redeemed" &&
      existing.card_hash === cardHash &&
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
  if (contentLength > 16384) {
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

    const denomination = parseCardAmount(code);
    const amountCents = Math.round(denomination * 100);
    if (!Number.isSafeInteger(amountCents) || amountCents <= 0 || amountCents > 10000000) {
      return json(
        { ok: false, code: "NO_AMOUNT", message: "卡密前缀未识别到充值面额，请联系管理员" },
        422,
      );
    }

    const hashKey = config.secret + ":" + config.appKey;
    cardHash = await hmacHex(hashKey, "card:" + code);
    const deviceHash = await hmacHex(hashKey, "device:" + deviceId);
    const action = String(payload?.action || "prepare");

    if (action === "complete") {
      const existing = await getCountRequest(env.DB, requestId);
      if (!existing || existing.card_hash !== cardHash || existing.user_id !== user.id) {
        return json(
          { ok: false, code: "REQUEST_CONFLICT", message: "充值请求已失效，请重新充值" },
          409,
        );
      }
      if (existing.status === "redeemed") {
        return redeemResponse(env, user.id, requestId, Number(existing.amount_cents || amountCents), true);
      }
      if (
        existing.status !== "pending" ||
        !existing.challenge_params ||
        Number(existing.challenge_expires_at || 0) < now
      ) {
        await markFailed(env.DB, cardHash, requestId, user.id, Date.now());
        return json(
          { ok: false, code: "UPSTREAM", diagnostic: "T3_CHALLENGE_EXPIRED", message: "验证请求已超时，请重新充值（诊断码 T3_CHALLENGE_EXPIRED）" },
          502,
        );
      }
      claimed = true;
      const relayError = String(payload?.relayError || "").replace(/[^A-Z0-9_-]/gi, "").slice(0, 80);
      if (relayError) {
        await markFailed(env.DB, cardHash, requestId, user.id, Date.now());
        claimed = false;
        return json(
          { ok: false, code: "UPSTREAM", diagnostic: relayError, message: `验证服务暂时不可用，请稍后再试（诊断码 ${relayError}）` },
          502,
        );
      }
      let challengeVariants = null;
      try {
        const parsedChallenge = JSON.parse(existing.challenge_params || "");
        if (Array.isArray(parsedChallenge?.variants)) challengeVariants = parsedChallenge.variants;
      } catch {}
      const responseItems = [];
      if (Array.isArray(payload?.responses)) {
        for (const item of payload.responses.slice(0, 16)) {
          const text = String(item?.text || "").slice(0, 8192);
          if (text) responseItems.push({ variantId: String(item?.variantId || ""), text });
        }
      }
      for (const legacy of [payload?.responseText, payload?.altResponseText]) {
        const text = String(legacy || "").slice(0, 8192);
        if (text) responseItems.push({ variantId: "", text });
      }
      let verified = null;
      const shapes = [];
      for (const { variantId, text: responseText } of responseItems) {
        shapes.push(responseShape(responseText));
        const variant = challengeVariants?.find((v) => v.id === variantId);
        const sOriginal = variant
          ? `${variant.signBase}&${variant.signKey === "secret" ? config.secret : config.appKey}`
          : `${existing.challenge_params}&${config.appKey}`;
        const data = decodeT3Response(responseText, config);
        const attempt = verifyT3LoginResponse(
          data,
          sOriginal,
          config,
          Number(existing.challenge_timestamp || 0),
          responseText,
        );
        if (attempt.ok) { verified = attempt; break; }
        if (!verified || !String(verified.diagnostic || "").startsWith("T3_UNKNOWN")) verified = attempt;
        else if (!String(attempt.diagnostic || "").startsWith("T3_UNKNOWN")) verified = attempt;
      }
      if (verified && !verified.ok && String(verified.diagnostic || "").startsWith("T3_UNKNOWN") && shapes.length) {
        verified = { ...verified, diagnostic: `T3_UNKNOWN_RESPONSE_${shapes.join("-")}`.slice(0, 120) };
      }
      if (!verified) {
        verified = { ok: false, diagnostic: "T3_UNKNOWN_RESPONSE_EMPTY0", msg: "验证服务返回为空" };
      }
      if (!verified.ok) {
        await markFailed(env.DB, cardHash, requestId, user.id, Date.now());
        claimed = false;
        const diagnostic = verified.diagnostic || "T3_UNKNOWN_RESPONSE";
        return json(
          {
            ok: false,
            code: "INVALID",
            diagnostic,
            message: `${cleanMessage(verified.msg, "卡密验证失败")}（诊断码 ${diagnostic}）`,
          },
          422,
        );
      }
    } else {
      const claim = await claimCountCard(
        env.DB,
        cardHash,
        requestId,
        user.id,
        deviceHash,
        amountCents,
        now,
      );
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
      if (claim.conflict) {
        return json(
          { ok: false, code: "REQUEST_CONFLICT", message: "请求编号冲突，请刷新后重试" },
          409,
        );
      }
      if (claim.processing) {
        return json(
          { ok: false, code: "PROCESSING", message: "该卡密正在验证，请稍后再试" },
          409,
        );
      }
      claimed = true;
      // Cloudflare Worker 直连 T3 全部线路返回 520；改为服务器生成加密参数、
      // 浏览器中转到 T3、服务器再校验 T3 返回 token。密钥不下发浏览器。
      const variants = buildT3LoginVariants(code, deviceId, config);
      const challengeParams = JSON.stringify({
        variants: variants.map((v) => ({ id: v.id, signBase: v.signBase, signKey: v.signKey })),
      });
      await env.DB
        .prepare(
          `UPDATE redeem_count_requests
           SET challenge_params = ?, challenge_timestamp = ?, challenge_expires_at = ?, updated_at = ?
           WHERE request_id = ? AND card_hash = ? AND user_id = ? AND status = 'pending'`,
        )
        .bind(challengeParams, variants[0].timestamp, now + 180000, now, requestId, cardHash, user.id)
        .run();
      claimed = false;
      const relayVariants = variants.map((v) => ({
        id: v.id,
        urls: variantUrls(config.singleUrl),
        params: v.params,
      }));
      if (config.unifiedUrlCode && config.unifiedUrlCode !== config.singleUrlCode) {
        relayVariants.push({
          id: "std",
          urls: variantUrls(config.unifiedUrl),
          params: variants[0].params,
        });
      }
      return json({
        ok: true,
        relay: true,
        requestId,
        urls: variantUrls(config.singleUrl),
        altUrls: config.unifiedUrlCode && config.unifiedUrlCode !== config.singleUrlCode
          ? variantUrls(config.unifiedUrl)
          : [],
        params: variants[0].params,
        variants: relayVariants,
      });
    }

    const finalized = await finalizeRedeem(env.DB, {
      cardHash,
      requestId,
      userId: user.id,
      amountCents,
      cardMask: maskCard(code),
    });
    if (!finalized) {
      return json(
        { ok: false, code: "PROCESSING", message: "充值正在处理，请稍后查看余额和明细" },
        409,
      );
    }

    claimed = false;
    return redeemResponse(env, user.id, requestId, amountCents, false, "T3单码验证");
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

export const __test = {
  verifyWithT3,
  classifyT3,
  parseConfig,
  probeUpstream,
  variantUrls,
  md5Hex,
  buildT3LoginRequest,
  buildT3LoginVariants,
  decodeT3Response,
  verifyT3LoginResponse,
};
