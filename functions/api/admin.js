// SSS娱乐云端余额后台接口。
// 管理员密码只从 Cloudflare Production 加密 Secret ADMIN_PASSWORD 读取，代码中不写死密码。
import {
  apiError,
  banUser,
  clearUserBalance,
  unbanUser,
  isBanned,
  base64Url,
  checkRateLimit,
  ensureSchema,
  getAnnouncement,
  getSlotTuning,
  generateOwnCards,
  grantSupportQuota,
  ownCardsAdminData,
  voidOwnCards,
  houseOpsAdminData,
  setAnnouncement,
  setHouseAutoOpsEnabled,
  json,
  parseCookies,
  parseJsonBody,
  publicExchangeRequest,
  randomBytes,
  requireSameOrigin,
  setSlotTuning,
  sha256Hex,
  slotRoomAdminData,
  getBotStageEnabled,
  setBotStageEnabled,
  getBotControl,
  setBotControl,
  botControlPreview,
  botSpeechAdminData,
  setBotSpeechSettings,
  saveBotSpeechTemplates,
  deleteBotSpeechTemplate,
  previewBotSpeech,
  publishBotSpeechNow,
  stageAdminDelete,
  stageAdminList,
  avatarReviewQueue,
  reviewAvatar,
  GIFTS,
  BOT_BOOST_TIP_MAX_CENTS,
  cancelBotBoostPlan,
  createBotBoostPlan,
  ensureBotBoostDue,
  previewBotBoost,
  maybeFirstRechargeBonus,
  promoAdminData,
  setPromoConfig,
  supportAdminUnread,
  setStagePostPinned,
  timingSafeEqual,
  validateSlotTuningPatch,
  validateUsername,
  validRequestId,
  validateAnnouncement,
  vipLevelFor,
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

const VENUE_KEYS = ["cjb", "live", "qipai", "lottery", "pilot"];
const VENUE_NAMES_ADMIN = { cjb: "CJB电子", live: "真人视讯", qipai: "棋牌", lottery: "彩票", pilot: "CG飞行员" };
function walletsFromRow(row) {
  const venues = {};
  let venueTotal = 0;
  for (const key of VENUE_KEYS) {
    const balanceCents = Number(row?.[`venue_${key}_cents`] || 0);
    venues[key] = { name: VENUE_NAMES_ADMIN[key], balanceCents };
    venueTotal += balanceCents;
  }
  const mainCents = Number(row?.balance_cents || 0);
  return { mainCents, venueTotalCents: venueTotal, totalCents: mainCents + venueTotal, venues };
}
function publicAdminUser(row) {
  const wallets = walletsFromRow(row);
  return {
    username: row.username,
    uid: row.uid || null,
    parentUid: row.parent_uid || null,
    downlineCount: Number(row.downline_count || 0),
    supportQuota: Number(row.support_quota || 0),
    cgAddress: row.cg_address || null,
    balanceCents: Number(row.balance_cents || 0),
    mainBalanceCents: wallets.mainCents,
    venueWallets: wallets.venues,
    venueTotalCents: wallets.venueTotalCents,
    totalAssetsCents: wallets.totalCents,
    wallets,
    freeLeft: Number(row.free_left || 0),
    banned: Boolean(row.banned_at),
    bannedAt: row.banned_at ? new Date(Number(row.banned_at)).toISOString() : null,
    banReason: row.banned_at ? (row.ban_reason || "") : "",
    createdAt: new Date(Number(row.created_at)).toISOString(),
    updatedAt: new Date(Number(row.updated_at)).toISOString(),
  };
}


const DAY_MS = 24 * 60 * 60 * 1000;
const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;
const RANGE_KEYS = ["today", "yesterday", "last7", "last30", "all"];
const RANGE_LABELS = { today: "今天", yesterday: "昨天", last7: "近7日", last30: "近30日", all: "全部" };
const GAME_NAMES = {
  nr: "NEON REELS",
  "nr-buy": "NEON REELS 购买免费旋转",
  mj: "麻将夺宝",
  mf: "黑帮风云",
  "mf-buy": "黑帮风云 购买免费旋转",
  g28: "大小单双 28",
  dragonTiger: "龙虎斗",
  baccarat: "百家乐",
  pilot: "CG飞行员",
  shannxi28: "shannxi28（陕西28）",
  niuniu: "牛牛",
  sicbo: "骰宝",
  zhajinhua: "炸金花（多人房）",
  holdem: "德州扑克（多人房）",
  "mahjong-tuidaohu": "麻将 · 推倒胡",
  "mahjong-hongzhong": "麻将 · 红中麻将",
  "mahjong-xuezhan": "麻将 · 血战到底",
  roomFunds: "房间带入 / 带出",
};
const CANONICAL_GAMES = [
  "nr", "mj", "mf", "g28", "dragonTiger", "baccarat", "niuniu", "sicbo",
  "zhajinhua", "holdem", "mahjong-tuidaohu", "mahjong-hongzhong", "mahjong-xuezhan",
];
const LEDGER_NAMES = {
  register_gift: "注册赠送",
  redeem: "卡密充值",
  admin_grant: "管理员下发",
  admin_deduct: "管理员扣减",
  exchange_request: "兑换扣除",
  exchange_refund: "兑换退款",
  slot_spin: "老虎机结算",
  slot_free_spin: "免费旋转结算",
  slot_room_prize: "老虎机房间瓜分",
  slot_loss_compensation: "老虎机输额补偿",
  buy_free: "购买免费旋转",
  g28: "大小单双 28 结算",
  dragonTiger: "龙虎斗结算",
  baccarat: "百家乐结算",
  niuniu: "牛牛结算",
  sicbo: "骰宝结算",
  room_buyin: "房间带入",
  room_cashout: "房间带出",
  support58: "上级58扶持",
  support58_quota: "赠送58扶持（扣名额）",
  support_quota_grant: "扶持名额赠送",
  referral_auto_reward: "下级自动奖励288",
  rebate_self: "每日返水0.9%",
  stage_tip: "大舞台打赏",
  stage_tip_received: "大舞台收到打赏",
  gift_tip: "礼物打赏",
  gift_tip_received: "收到礼物打赏",
  rebate_downline: "下级返水0.4%",
  venue_transfer_in: "转入场馆",
  venue_transfer_out: "场馆转回主余额",
  pilot: "CG飞行员结算",
  shannxi28: "shannxi28结算",
  ban_clear: "账号封禁清零",
  admin_clear: "管理员清空余额",
  vip_reward: "VIP奖励",
};
// 平台对局：玩家输赢直接与平台/系统额度相关。炸金花、德州、麻将、房间牛牛为玩家间转移，
// 只计入总流水和玩家净输赢，不计入平台毛利，避免把玩家互赢误报为平台利润。
const PLATFORM_GAME_SQL = `(
  game IN ('nr','mj','mf','nr-buy','mf-buy','g28','sicbo','dragonTiger','baccarat')
  OR (game = 'niuniu' AND COALESCE(result_json,'') NOT LIKE '%"room":true%')
)`;
const TURNOVER_DEFINITION =
  "总流水 = 已结算局有效投注额（game_rounds.bet_cents）；不含房间带入/带出、卡密充值、兑换和管理员下发/扣减。免费旋转投注为0，购买免费旋转按购买价计入。麻将与房间牛牛庄家按系统记录的净结算额计入。平台毛利只统计平台对局，玩家间对局不计入；老虎机房间瓜分奖金与输额补偿作为平台派彩成本从平台毛利中扣除。";

let adminIndexPromise = null;
async function ensureAdminIndexes(db) {
  if (!adminIndexPromise) {
    adminIndexPromise = db.batch([
      db.prepare("CREATE INDEX IF NOT EXISTS idx_rounds_applied_time ON game_rounds(applied, created_at DESC)"),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_rounds_user_time ON game_rounds(user_id, applied, created_at DESC)"),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_ledger_type_time ON ledger(type, created_at DESC)"),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_ledger_time ON ledger(created_at DESC)"),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_users_created ON users(created_at DESC)"),
      db.prepare("CREATE INDEX IF NOT EXISTS idx_exchange_created ON exchange_requests(created_at DESC)"),
    ]).catch((error) => {
      adminIndexPromise = null;
      throw error;
    });
  }
  await adminIndexPromise;
}

function shanghaiDayStart(now = Date.now(), offsetDays = 0) {
  const shifted = Math.floor((Number(now) + SHANGHAI_OFFSET_MS) / DAY_MS) * DAY_MS;
  return shifted - SHANGHAI_OFFSET_MS - offsetDays * DAY_MS;
}
function rangeBounds(key, now = Date.now()) {
  const todayStart = shanghaiDayStart(now, 0);
  switch (key) {
    case "today": return { key, label: RANGE_LABELS[key], start: todayStart, end: todayStart + DAY_MS };
    case "yesterday": return { key, label: RANGE_LABELS[key], start: todayStart - DAY_MS, end: todayStart };
    case "last7": return { key, label: RANGE_LABELS[key], start: todayStart - 6 * DAY_MS, end: todayStart + DAY_MS };
    case "last30": return { key, label: RANGE_LABELS[key], start: todayStart - 29 * DAY_MS, end: todayStart + DAY_MS };
    default: return { key: "all", label: RANGE_LABELS.all, start: 0, end: 4102444800000 };
  }
}
function parseRange(value) {
  return RANGE_KEYS.includes(value) ? value : "all";
}
function parsePage(payload, defaultSize = 20, maxSize = 100) {
  const pageRaw = Number(payload?.page || 1);
  const sizeRaw = Number(payload?.pageSize || defaultSize);
  return {
    page: Number.isInteger(pageRaw) ? Math.min(100000, Math.max(1, pageRaw)) : 1,
    pageSize: Number.isInteger(sizeRaw) ? Math.min(maxSize, Math.max(1, sizeRaw)) : defaultSize,
  };
}
function parseOffsetLimit(payload, prefix) {
  const offsetRaw = Number(payload?.[`${prefix}Offset`] || 0);
  const limitRaw = Number(payload?.[`${prefix}Limit`] || 30);
  return {
    offset: Number.isInteger(offsetRaw) ? Math.min(1000000, Math.max(0, offsetRaw)) : 0,
    limit: Number.isInteger(limitRaw) ? Math.min(100, Math.max(1, limitRaw)) : 30,
  };
}
function isoTime(value) {
  const n = Number(value || 0);
  return n > 0 ? new Date(n).toISOString() : null;
}
function dateKeyShanghai(value) {
  const n = Number(value || 0);
  return n > 0 ? new Date(n + SHANGHAI_OFFSET_MS).toISOString().slice(0, 10) : "";
}
function parseJsonSafe(value) {
  try { return JSON.parse(value || "{}"); } catch { return {}; }
}
function yuanText(cents) {
  return (Number(cents || 0) / 100).toFixed(2);
}

async function periodStats(db, bounds) {
  const [game, ledger, exchange, users] = await db.batch([
    db.prepare(
      `SELECT COUNT(*) AS rounds,
              COUNT(DISTINCT user_id) AS active_users,
              COALESCE(SUM(bet_cents),0) AS turnover_cents,
              COALESCE(SUM(win_cents),0) AS payout_cents,
              COALESCE(SUM(delta_cents),0) AS player_net_cents,
              COALESCE(SUM(CASE WHEN ${PLATFORM_GAME_SQL} THEN -delta_cents ELSE 0 END),0) AS platform_gross_cents
       FROM game_rounds
       WHERE applied = 1 AND created_at >= ? AND created_at < ?`,
    ).bind(bounds.start, bounds.end),
    db.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'redeem' THEN amount_cents ELSE 0 END),0) AS redeem_cents,
         COALESCE(SUM(CASE WHEN type = 'admin_grant' THEN amount_cents ELSE 0 END),0) AS admin_grant_cents,
         COALESCE(SUM(CASE WHEN type = 'admin_deduct' THEN -amount_cents ELSE 0 END),0) AS admin_deduct_cents,
         COALESCE(SUM(CASE WHEN type = 'room_buyin' THEN -amount_cents ELSE 0 END),0) AS room_buyin_cents,
         COALESCE(SUM(CASE WHEN type = 'room_cashout' THEN amount_cents ELSE 0 END),0) AS room_cashout_cents,
         COALESCE(SUM(CASE WHEN type = 'slot_room_prize' THEN amount_cents ELSE 0 END),0) AS slot_room_prize_cents,
         COALESCE(SUM(CASE WHEN type = 'slot_loss_compensation' THEN amount_cents ELSE 0 END),0) AS slot_loss_compensation_cents
       FROM ledger WHERE created_at >= ? AND created_at < ?`,
    ).bind(bounds.start, bounds.end),
    db.prepare(
      `SELECT COALESCE(SUM(points_cents),0) AS points_cents,
              COALESCE(SUM(cg_amount),0) AS cg_amount,
              COUNT(*) AS n
       FROM exchange_requests
       WHERE status <> 'rejected' AND created_at >= ? AND created_at < ?`,
    ).bind(bounds.start, bounds.end),
    db.prepare(
      "SELECT COUNT(*) AS n FROM users WHERE created_at >= ? AND created_at < ?",
    ).bind(bounds.start, bounds.end),
  ]);
  const g = game?.results?.[0] || {};
  const l = ledger?.results?.[0] || {};
  const e = exchange?.results?.[0] || {};
  return {
    key: bounds.key,
    label: bounds.label,
    startAt: isoTime(bounds.start),
    endAt: isoTime(bounds.end),
    newUsers: Number(users?.results?.[0]?.n || 0),
    activeUsers: Number(g.active_users || 0),
    rounds: Number(g.rounds || 0),
    turnoverCents: Number(g.turnover_cents || 0),
    payoutCents: Number(g.payout_cents || 0),
    playerNetCents: Number(g.player_net_cents || 0),
    platformGrossCents: Number(g.platform_gross_cents || 0) - Number(l.slot_room_prize_cents || 0) - Number(l.slot_loss_compensation_cents || 0),
    slotRoomPrizeCents: Number(l.slot_room_prize_cents || 0),
    slotLossCompensationCents: Number(l.slot_loss_compensation_cents || 0),
    redeemCents: Number(l.redeem_cents || 0),
    adminGrantCents: Number(l.admin_grant_cents || 0),
    adminDeductCents: Number(l.admin_deduct_cents || 0),
    adminNetCents: Number(l.admin_grant_cents || 0) - Number(l.admin_deduct_cents || 0),
    roomBuyinCents: Number(l.room_buyin_cents || 0),
    roomCashoutCents: Number(l.room_cashout_cents || 0),
    exchangePointsCents: Number(e.points_cents || 0),
    exchangeCgAmount: Number(e.cg_amount || 0),
    exchangeCount: Number(e.n || 0),
  };
}

async function operationsTodos(db, now, housePendingCents, pendingExchangeCount, slotRoom = null) {
  const today = rangeBounds("today", now);
  const [oldestPending, bigWins, frequent, highBalances, largeGrants] = await db.batch([
    db.prepare(
      "SELECT id, username, cg_amount, points_cents, created_at FROM exchange_requests WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1",
    ),
    db.prepare(
      `SELECT u.username, r.game, r.bet_cents, r.win_cents, r.delta_cents, r.created_at
       FROM game_rounds r JOIN users u ON u.id = r.user_id
       WHERE r.applied = 1 AND r.created_at >= ? AND r.created_at < ? AND r.delta_cents >= 1000000
       ORDER BY r.delta_cents DESC LIMIT 5`,
    ).bind(today.start, today.end),
    db.prepare(
      `SELECT u.username, COUNT(*) AS rounds,
              COALESCE(SUM(r.bet_cents),0) AS turnover_cents,
              COALESCE(SUM(CASE WHEN r.created_at >= ? THEN 1 ELSE 0 END),0) AS last_hour_rounds
       FROM game_rounds r JOIN users u ON u.id = r.user_id
       WHERE r.applied = 1 AND r.created_at >= ? AND r.created_at < ?
       GROUP BY r.user_id, u.username
       HAVING COUNT(*) >= 200 OR SUM(CASE WHEN r.created_at >= ? THEN 1 ELSE 0 END) >= 100
       ORDER BY rounds DESC LIMIT 5`,
    ).bind(now - 60 * 60 * 1000, today.start, today.end, now - 60 * 60 * 1000),
    db.prepare(
      `SELECT username, balance_cents, updated_at,
              balance_cents + COALESCE((SELECT SUM(balance_cents) FROM venue_wallets WHERE user_id = users.id),0) AS total_cents
       FROM users
       WHERE balance_cents + COALESCE((SELECT SUM(balance_cents) FROM venue_wallets WHERE user_id = users.id),0) >= 5000000
       ORDER BY total_cents DESC LIMIT 5`,
    ),
    db.prepare(
      `SELECT u.username, l.amount_cents, l.created_at
       FROM ledger l JOIN users u ON u.id = l.user_id
       WHERE l.type = 'admin_grant' AND l.amount_cents >= 1000000
         AND l.created_at >= ? AND l.created_at < ?
       ORDER BY l.amount_cents DESC LIMIT 5`,
    ).bind(today.start, today.end),
  ]);
  const todos = [];
  const oldest = oldestPending?.results?.[0];
  if (pendingExchangeCount > 0 && oldest) {
    const ageHours = Math.max(0, (now - Number(oldest.created_at || now)) / 3600000);
    todos.push({
      level: ageHours >= 24 ? "danger" : ageHours >= 2 ? "warn" : "info",
      title: `待处理兑换 ${pendingExchangeCount} 笔${ageHours >= 24 ? "（已超时）" : ""}`,
      detail: `最早一笔 ${oldest.username} 申请 ${oldest.cg_amount} CG 币，已等待 ${ageHours.toFixed(1)} 小时；发放后在下方标记已发放，未发放不要标记。`,
      createdAt: isoTime(oldest.created_at),
    });
  }
  if (housePendingCents < 0) {
    todos.push({
      level: "danger",
      title: "龙虎庄家待结算为负",
      detail: `当前待结算 ¥${yuanText(housePendingCents)}，表示平台庄家净亏、需要补足后再标记结算。`,
      createdAt: isoTime(now),
    });
  } else if (housePendingCents > 0) {
    todos.push({
      level: "info",
      title: "龙虎庄家有待结算净额",
      detail: `当前待结算 ¥${yuanText(housePendingCents)}（庄家赢/应收），核对后可标记结算清零。`,
      createdAt: isoTime(now),
    });
  }
  for (const row of bigWins?.results || []) {
    todos.push({
      level: "warn",
      title: `异常大额赢分：${row.username}`,
      detail: `${GAME_NAMES[row.game] || row.game} 单局投注 ¥${yuanText(row.bet_cents)}、派彩 ¥${yuanText(row.win_cents)}、净赢 ¥${yuanText(row.delta_cents)}。只提示，请人工核对流水，不要自动扣款。`,
      createdAt: isoTime(row.created_at),
    });
  }
  for (const row of frequent?.results || []) {
    todos.push({
      level: "warn",
      title: `高频下注：${row.username}`,
      detail: `今日 ${Number(row.rounds || 0)} 局，近1小时 ${Number(row.last_hour_rounds || 0)} 局，今日流水 ¥${yuanText(row.turnover_cents)}。只提示，请人工观察。`,
      createdAt: isoTime(now),
    });
  }
  for (const row of highBalances?.results || []) {
    todos.push({
      level: "warn",
      title: `高余额账户：${row.username}`,
      detail: `当前总资产 ¥${yuanText(row.total_cents ?? row.balance_cents)}（主余额 ¥${yuanText(row.balance_cents)}，含各场馆钱包），请核对充值、下发和兑换记录。只提示，不自动处理。`,
      createdAt: isoTime(row.updated_at),
    });
  }
  for (const row of largeGrants?.results || []) {
    todos.push({
      level: "info",
      title: `今日大额管理员下发：${row.username}`,
      detail: `下发 ¥${yuanText(row.amount_cents)}，请确认备注和审计记录。`,
      createdAt: isoTime(row.created_at),
    });
  }
  if (slotRoom?.current?.status === "distributing") {
    todos.push({
      level: "warn",
      title: `老虎机房间第 ${slotRoom.current.cycleNo} 周期正在瓜分`,
      detail: `玩家累计净输 ¥${yuanText(slotRoom.current.playerNetLossCents)} 已达到 ¥${yuanText(slotRoom.current.thresholdCents)}，系统正在按投注比例发放 ¥${yuanText(slotRoom.current.prizeCents)}；如长时间未完成，请检查下方房间记录，不要手动重复下发。`,
      createdAt: isoTime(now),
    });
  }
  if (Number(slotRoom?.unaccountedRounds || 0) > 0) {
    todos.push({
      level: "warn",
      title: `老虎机房间有 ${slotRoom.unaccountedRounds} 局待补记`,
      detail: "这些已结算老虎机局尚未计入共享房间周期；玩家下一次打开游戏或旋转时系统会自动补记，巡检时请留意是否持续增加。",
      createdAt: isoTime(now),
    });
  }
  if (Number(slotRoom?.compensation?.pendingCount || 0) > 0) {
    todos.push({
      level: "info",
      title: `老虎机输额补偿待发放 ${slotRoom.compensation.pendingCount} 笔`,
      detail: "玩家在共享房间周期内累计净输每满 ¥5,000 排队一次，下一次付费老虎机投注结算后系统自动发放 ¥500~¥1,500（2% 概率 ¥5,500~¥7,500）；无需后台手动处理。",
      createdAt: isoTime(now),
    });
  }
  if (!todos.length) {
    todos.push({ level: "info", title: "暂无运营待办", detail: "兑换、庄家结算和异常提示目前均正常。", createdAt: isoTime(now) });
  }
  return todos;
}

function publicLedgerRow(row) {
  const metadata = parseJsonSafe(row.metadata_json);
  let note = String(metadata.note || "");
  if (row.type === "redeem" && metadata.cardMask) {
    note = [note, `卡密 ${metadata.cardMask}`].filter(Boolean).join(" · ");
  }
  if (row.type === "redeem" && metadata.source === "manual_topup") {
    note = ["手动上分", metadata.channel, metadata.refNo, note].filter(Boolean).join(" · ");
  }
  return {
    id: row.id,
    type: row.type,
    typeName: LEDGER_NAMES[row.type] || row.type,
    username: row.username || null,
    cgAddress: row.cg_address || null,
    amountCents: Number(row.amount_cents || 0),
    balanceAfterCents: row.balance_after_cents === null ? null : Number(row.balance_after_cents || 0),
    note,
    createdAt: isoTime(row.created_at),
    dateKey: dateKeyShanghai(row.created_at),
  };
}

function cardText(card) {
  if (!card) return "";
  if (typeof card === "string") return card;
  return `${card.rank || ""}${card.suit || ""}`;
}
function roundDetailSummary(row) {
  const result = parseJsonSafe(row.result_json);
  const parts = [];
  if (result.live) parts.push(`直播桌第${result.roundNo || "-"}局`);
  if (result.room) parts.push(result.tier ? `多人房·${result.tier}` : "多人房");
  if (result.mode === "free") parts.push("免费旋转");
  if (result.mode === "buyFree") parts.push(`购买免费旋转 ${Number(result.freeSpins || 0)} 次`);
  if (result.event) parts.push(String(result.event));
  if (Number(result.freeSpins || 0) > 0 && result.mode !== "buyFree") parts.push(`触发/追加免费旋转 ${Number(result.freeSpins)} 次`);
  if (result.barrel !== null && result.barrel !== undefined) parts.push(`酒桶 x${result.barrel}`);
  if (result.capped) parts.push("已封顶");
  if (Array.isArray(result.digits) && result.digits.length) {
    parts.push(`开奖 ${result.digits.join("+")}=${result.sum ?? ""}${result.tagName ? ` ${result.tagName}` : ""}`);
  }
  if (result.dragonCard || result.tigerCard) parts.push(`龙 ${cardText(result.dragonCard)} / 虎 ${cardText(result.tigerCard)}`);
  if (result.playerPoint !== null && result.playerPoint !== undefined) {
    parts.push(`闲 ${result.playerPoint} 点 / 庄 ${result.bankerPoint ?? "-"} 点${result.playerPair ? " · 闲对" : ""}${result.bankerPair ? " · 庄对" : ""}`);
  }
  if (result.playerHand?.name || result.bankerHand?.name) {
    parts.push(`玩家 ${result.playerHand?.name || "-"} / 庄家 ${result.bankerHand?.name || "-"}`);
  }
  if (Array.isArray(result.dice) && result.dice.length) {
    parts.push(`骰子 ${result.dice.join("、")}，总和 ${result.sum ?? ""}${result.triple ? "，豹子" : ""}`);
  }
  if (result.handName) parts.push(`牌型 ${result.handName}`);
  if (Array.isArray(result.patterns) && result.patterns.length) parts.push(result.patterns.join("、"));
  if (Number(result.fan || 0) > 0) parts.push(`${Number(result.fan)} 番`);
  if (Number(result.potCents || 0) > 0) parts.push(`底池 ¥${yuanText(result.potCents)}`);
  if (result.betsCents && typeof result.betsCents === "object") {
    const betNames = { dragon: "龙", tiger: "虎", tie: "和", banker: "庄", player: "闲", bankerPair: "庄对", playerPair: "闲对", big: "大", small: "小", odd: "单", even: "双", triple: "豹子" };
    const bets = Object.entries(result.betsCents)
      .filter(([, amount]) => Number(amount || 0) > 0)
      .map(([key, amount]) => `${betNames[key] || key} ¥${yuanText(amount)}`);
    if (bets.length) parts.push(`下注 ${bets.join("，")}`);
  }
  if (result.outcomeName) parts.push(String(result.outcomeName));
  if (result.role) parts.push(String(result.role));
  if (result.banker === true) parts.push("坐庄结算");
  return parts.filter(Boolean).join("；") || "已结算";
}
function publicRoundRow(row) {
  return {
    id: row.request_id,
    game: row.game,
    gameName: GAME_NAMES[row.game] || row.game,
    betCents: Number(row.bet_cents || 0),
    winCents: Number(row.win_cents || 0),
    deltaCents: Number(row.delta_cents || 0),
    balanceAfterCents: row.balance_after_cents === null ? null : Number(row.balance_after_cents || 0),
    detailSummary: roundDetailSummary(row),
    createdAt: isoTime(row.created_at),
    dateKey: dateKeyShanghai(row.created_at),
  };
}


async function dashboardData(db) {
  await ensureAdminIndexes(db);
  const now = Date.now();
  const todayBounds = rangeBounds("today", now);
  const [usersResult, recordsResult, ledgerResult, exchangeResult, pendingResult, houseResult, houseLedgerResult, totalsResult, venueTotalsResult] = await db.batch([
    db.prepare(
      `SELECT username, uid, cg_address, balance_cents, free_left, banned_at, ban_reason, created_at, updated_at,
              COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = users.id AND venue = 'cjb'),0) AS venue_cjb_cents,
              COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = users.id AND venue = 'live'),0) AS venue_live_cents,
              COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = users.id AND venue = 'qipai'),0) AS venue_qipai_cents,
              COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = users.id AND venue = 'lottery'),0) AS venue_lottery_cents,
              COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = users.id AND venue = 'pilot'),0) AS venue_pilot_cents
       FROM users ORDER BY created_at DESC LIMIT 30`,
    ),
    db.prepare(
      `SELECT l.id, l.type, l.amount_cents, l.balance_after_cents, l.metadata_json, l.created_at,
              u.username, u.cg_address
       FROM ledger l JOIN users u ON u.id = l.user_id
       WHERE l.type IN ('admin_grant', 'admin_deduct')
       ORDER BY l.created_at DESC LIMIT 100`,
    ),
    db.prepare(
      `SELECT l.id, l.type, l.amount_cents, l.balance_after_cents, l.metadata_json, l.created_at,
              u.username, u.cg_address
       FROM ledger l JOIN users u ON u.id = l.user_id
       ORDER BY l.created_at DESC LIMIT 100`,
    ),
    db.prepare(
      `SELECT * FROM exchange_requests
       ORDER BY CASE WHEN status = 'pending' THEN 0 ELSE 1 END, created_at DESC
       LIMIT 100`,
    ),
    db.prepare("SELECT COUNT(*) AS n FROM exchange_requests WHERE status = 'pending'"),
    db.prepare("SELECT balance_cents, total_income_cents, total_payout_cents, updated_at FROM house_banker WHERE id = 1"),
    db.prepare(
      "SELECT room_id, hand_no, delta_cents, balance_after_cents, detail_json, created_at FROM house_banker_ledger ORDER BY created_at DESC LIMIT 100",
    ),
    db.prepare(`SELECT COUNT(*) AS total_users, COALESCE(SUM(balance_cents),0) AS total_balance_cents,
                COALESCE((SELECT SUM(balance_cents) FROM venue_wallets),0) AS venue_balance_cents FROM users`),
    db.prepare("SELECT venue, COALESCE(SUM(balance_cents),0) AS balance_cents FROM venue_wallets GROUP BY venue"),
  ]);
  const periods = [];
  for (const key of RANGE_KEYS) periods.push(await periodStats(db, rangeBounds(key, now)));
  const pendingExchangeCount = Number(pendingResult?.results?.[0]?.n || 0);
  const avatarPendingRow = await db.prepare(
    "SELECT COUNT(*) AS n FROM avatar_reviews WHERE status = 'pending'",
  ).first().catch(() => null);
  const avatarPendingCount = Number(avatarPendingRow?.n || 0);
  const supportUnreadRaw = await supportAdminUnread(db).catch(() => null);
  const supportUnreadCount = Math.max(0, Math.floor(Number(supportUnreadRaw?.unread) || 0));
  const promo = await promoAdminData(db).catch(() => null);
  const housePendingCents = Number(houseResult?.results?.[0]?.balance_cents || 0);
  const today = periods[0];
  // 单模块失败降级空数据，不拖垮登录/overview（错误标注在 sectionErrors）。
  const sectionErrors = {};
  const slotRoom = await slotRoomAdminData(db).catch((e) => {
    sectionErrors.slotRoom = String(e?.message || e).slice(0, 160);
    return { current: { cycleNo: 0, playerNetLossCents: 0, thresholdCents: 25000000 },
             compensation: { pendingCount: 0 } };
  });
  const todos = await operationsTodos(db, now, housePendingCents, pendingExchangeCount, slotRoom)
    .catch((e) => { sectionErrors.todos = String(e?.message || e).slice(0, 160); return []; });
  const houseRecent = (houseLedgerResult?.results || []).map((row) => {
    const detail = parseJsonSafe(row.detail_json);
    return {
      roomId: row.room_id,
      handNo: row.hand_no,
      deltaCents: Number(row.delta_cents || 0),
      humanDeltaCents: Number(detail.humanDeltaCents ?? row.delta_cents ?? 0),
      botDeltaCents: Number(detail.botDeltaCents || 0),
      botGift: Boolean(detail.botGift),
      botGiftCents: Number(detail.botGiftCents || 0),
      botBoost: Boolean(detail.botBoost),
      botBoostCost: Boolean(detail.botBoostCost),
      botBoostCostCents: Number(detail.botBoostCostCents || 0),
      botBoostToHouse: Boolean(detail.botBoostToHouse),
      botBoostCents: Number(detail.botBoostCents || 0),
      settlement: Boolean(detail.settlement),
      clearedCents: Number(detail.clearedCents || 0),
      note: String(detail.note || ""),
      balanceAfterCents: Number(row.balance_after_cents || 0),
      createdAt: isoTime(row.created_at),
      dateKey: dateKeyShanghai(row.created_at),
    };
  });
  return {
    overview: {
      generatedAt: isoTime(now),
      timezone: "Asia/Shanghai",
      definition: TURNOVER_DEFINITION,
      totalUsers: Number(totalsResult?.results?.[0]?.total_users || 0),
      mainBalanceCents: Number(totalsResult?.results?.[0]?.total_balance_cents || 0),
      venueBalanceCents: Number(totalsResult?.results?.[0]?.venue_balance_cents || 0),
      venueBalances: Object.fromEntries(VENUE_KEYS.map((key) => [
        key,
        Number((venueTotalsResult?.results || []).find((r) => r.venue === key)?.balance_cents || 0),
      ])),
      totalBalanceCents: Number(totalsResult?.results?.[0]?.total_balance_cents || 0)
        + Number(totalsResult?.results?.[0]?.venue_balance_cents || 0),
      pendingExchangeCount,
      housePendingCents,
      slotRoom: slotRoom.current,
      periods,
    },
    brief: {
      dateLabel: dateKeyShanghai(now),
      newUsers: today.newUsers,
      activeUsers: today.activeUsers,
      rounds: today.rounds,
      turnoverCents: today.turnoverCents,
      payoutCents: today.payoutCents,
      playerNetCents: today.playerNetCents,
      platformGrossCents: today.platformGrossCents,
      redeemCents: today.redeemCents,
      pendingExchangeCount,
      housePendingCents,
      slotRoomPrizeCents: today.slotRoomPrizeCents,
      slotLossCompensationCents: today.slotLossCompensationCents,
      slotLossCompensationPendingCount: slotRoom.compensation.pendingCount,
      slotRoom: slotRoom.current,
      text: `今日新增 ${today.newUsers} 人，活跃 ${today.activeUsers} 人，${today.rounds} 局，总流水 ¥${yuanText(today.turnoverCents)}，平台毛利 ¥${yuanText(today.platformGrossCents)}，待处理兑换 ${pendingExchangeCount} 笔，庄家待结算 ¥${yuanText(housePendingCents)}。老虎机房间第 ${slotRoom.current.cycleNo} 周期玩家累计净输 ¥${yuanText(slotRoom.current.playerNetLossCents)} / ¥${yuanText(slotRoom.current.thresholdCents)}，输额补偿待发放 ${slotRoom.compensation.pendingCount} 笔。`,
    },
    todos,
    recentUsers: (usersResult?.results || []).map(publicAdminUser),
    recentRecords: (recordsResult?.results || []).map((row) => ({
      ...publicLedgerRow(row),
      requestId: row.id,
    })),
    recentLedger: (ledgerResult?.results || []).map(publicLedgerRow),
    exchangeRequests: (exchangeResult?.results || []).map((row) => ({
      ...publicExchangeRequest(row),
      dateKey: dateKeyShanghai(row.created_at),
    })),
    pendingExchangeCount,
    sectionErrors,
    avatarPendingCount,
    supportUnreadCount,
    promo,
    slotRoom,
    houseBanker: {
      balanceCents: housePendingCents,
      totalIncomeCents: Number(houseResult?.results?.[0]?.total_income_cents || 0),
      totalPayoutCents: Number(houseResult?.results?.[0]?.total_payout_cents || 0),
      todayNetCents: houseRecent
        .filter((row) => !row.settlement && Date.parse(row.createdAt) >= todayBounds.start && Date.parse(row.createdAt) < todayBounds.end)
        .reduce((sum, row) => sum + row.humanDeltaCents, 0),
      recent: houseRecent,
    },
  };
}

function userSearchWhere(query) {
  const text = String(query || "").trim().slice(0, 128);
  if (!text) return { sql: "", params: [] };
  const key = text.toLocaleLowerCase("en-US");
  const like = `%${key.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
  return {
    sql: `WHERE u.username_key = ? OR u.cg_address_key = ? OR u.uid = ?
             OR u.username_key LIKE ? ESCAPE '\\'
             OR u.cg_address_key LIKE ? ESCAPE '\\'
             OR u.uid LIKE ? ESCAPE '\\'`,
    params: [key, key, text, like, like, like],
    exactKey: key,
  };
}
function publicUserStats(row) {
  const wallets = walletsFromRow(row);
  return {
    username: row.username,
    uid: row.uid || null,
    parentUid: row.parent_uid || null,
    downlineCount: Number(row.downline_count || 0),
    supportQuota: Number(row.support_quota || 0),
    cgAddress: row.cg_address || null,
    balanceCents: Number(row.balance_cents || 0),
    mainBalanceCents: wallets.mainCents,
    venueWallets: wallets.venues,
    venueTotalCents: wallets.venueTotalCents,
    totalAssetsCents: wallets.totalCents,
    wallets,
    freeLeft: Number(row.free_left || 0),
    banned: Boolean(row.banned_at),
    bannedAt: isoTime(row.banned_at),
    banReason: row.banned_at ? (row.ban_reason || "") : "",
    createdAt: isoTime(row.created_at),
    updatedAt: isoTime(row.updated_at),
    turnoverCents: Number(row.turnover_cents || 0),
    payoutCents: Number(row.payout_cents || 0),
    playerNetCents: Number(row.player_net_cents || 0),
    platformGrossCents: Number(row.platform_gross_cents || 0) - Number(row.slot_room_prize_cents || 0) - Number(row.slot_loss_compensation_cents || 0),
    slotRoomPrizeCents: Number(row.slot_room_prize_cents || 0),
    slotLossCompensationCents: Number(row.slot_loss_compensation_cents || 0),
    rounds: Number(row.rounds || 0),
    rechargeCents: Number(row.recharge_cents || 0),
    vipLevel: vipLevelFor(row.vip_recharge_cents, row.vip_turnover_cents),
    exchangePointsCents: Number(row.exchange_points_cents || 0),
    exchangeCgAmount: Number(row.exchange_cg_amount || 0),
    roomBuyinCents: Number(row.room_buyin_cents || 0),
    roomCashoutCents: Number(row.room_cashout_cents || 0),
    lastGameAt: isoTime(row.last_game_at),
  };
}
async function queryUsers(db, { query = "", sort = "turnover", range = "all", limit = 20, offset = 0, bannedOnly = false } = {}) {
  await ensureAdminIndexes(db);
  const bounds = rangeBounds(parseRange(range));
  const search = userSearchWhere(query);
  if (bannedOnly) {
    search.sql = search.sql
      ? search.sql.replace(/^WHERE /, "WHERE u.banned_at IS NOT NULL AND (") + ")"
      : "WHERE u.banned_at IS NOT NULL";
  }
  const sortSql = {
    turnover: "turnover_cents DESC, rounds DESC, u.created_at DESC",
    net: "player_net_cents DESC, turnover_cents DESC, u.created_at DESC",
    balance: "(u.balance_cents + COALESCE((SELECT SUM(balance_cents) FROM venue_wallets WHERE user_id = u.id),0)) DESC, turnover_cents DESC, u.created_at DESC",
    lastActive: "last_game_at DESC, u.updated_at DESC",
    created: "u.created_at DESC",
  }[sort] || "turnover_cents DESC, rounds DESC, u.created_at DESC";
  const exactOrder = search.exactKey
    ? "CASE WHEN u.username_key = ? OR u.cg_address_key = ? OR u.uid = ? THEN 0 ELSE 1 END, "
    : "";
  const rowsPromise = db.prepare(
    `SELECT u.username, u.uid, u.support_quota, u.cg_address, u.balance_cents, u.free_left, u.banned_at, u.ban_reason, u.created_at, u.updated_at, COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = u.id AND venue = 'cjb'),0) AS venue_cjb_cents,
            COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = u.id AND venue = 'live'),0) AS venue_live_cents,
            COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = u.id AND venue = 'qipai'),0) AS venue_qipai_cents,
            COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = u.id AND venue = 'lottery'),0) AS venue_lottery_cents,
            COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = u.id AND venue = 'pilot'),0) AS venue_pilot_cents,
            (SELECT uid FROM users p WHERE p.id = u.parent_id) AS parent_uid,
            (SELECT COUNT(*) FROM users d WHERE d.parent_id = u.id) AS downline_count,
            COALESCE(g.turnover_cents,0) AS turnover_cents,
            COALESCE(g.payout_cents,0) AS payout_cents,
            COALESCE(g.player_net_cents,0) AS player_net_cents,
            COALESCE(g.platform_gross_cents,0) AS platform_gross_cents,
            COALESCE(g.rounds,0) AS rounds,
            g.last_game_at AS last_game_at,
            COALESCE(l.recharge_cents,0) AS recharge_cents,
            COALESCE(l.room_buyin_cents,0) AS room_buyin_cents,
            COALESCE(l.room_cashout_cents,0) AS room_cashout_cents,
            COALESCE(l.slot_room_prize_cents,0) AS slot_room_prize_cents,
            COALESCE(l.slot_loss_compensation_cents,0) AS slot_loss_compensation_cents,
            COALESCE(e.exchange_points_cents,0) AS exchange_points_cents,
            COALESCE((SELECT SUM(amount_cents) FROM ledger WHERE user_id = u.id AND type = 'redeem'),0) AS vip_recharge_cents,
            COALESCE((SELECT SUM(bet_cents) FROM game_rounds WHERE user_id = u.id AND applied = 1),0) AS vip_turnover_cents,
            COALESCE(e.exchange_cg_amount,0) AS exchange_cg_amount
     FROM users u
     LEFT JOIN (
       SELECT user_id, COUNT(*) AS rounds, MAX(created_at) AS last_game_at,
              COALESCE(SUM(bet_cents),0) AS turnover_cents,
              COALESCE(SUM(win_cents),0) AS payout_cents,
              COALESCE(SUM(delta_cents),0) AS player_net_cents,
              COALESCE(SUM(CASE WHEN ${PLATFORM_GAME_SQL} THEN -delta_cents ELSE 0 END),0) AS platform_gross_cents
       FROM game_rounds
       WHERE applied = 1 AND created_at >= ? AND created_at < ?
       GROUP BY user_id
     ) g ON g.user_id = u.id
     LEFT JOIN (
       SELECT user_id,
              COALESCE(SUM(CASE WHEN type = 'redeem' THEN amount_cents ELSE 0 END),0) AS recharge_cents,
              COALESCE(SUM(CASE WHEN type = 'room_buyin' THEN -amount_cents ELSE 0 END),0) AS room_buyin_cents,
              COALESCE(SUM(CASE WHEN type = 'room_cashout' THEN amount_cents ELSE 0 END),0) AS room_cashout_cents,
              COALESCE(SUM(CASE WHEN type = 'slot_room_prize' THEN amount_cents ELSE 0 END),0) AS slot_room_prize_cents,
              COALESCE(SUM(CASE WHEN type = 'slot_loss_compensation' THEN amount_cents ELSE 0 END),0) AS slot_loss_compensation_cents
       FROM ledger WHERE created_at >= ? AND created_at < ?
       GROUP BY user_id
     ) l ON l.user_id = u.id
     LEFT JOIN (
       SELECT user_id, COALESCE(SUM(points_cents),0) AS exchange_points_cents,
              COALESCE(SUM(cg_amount),0) AS exchange_cg_amount
       FROM exchange_requests
       WHERE status <> 'rejected' AND created_at >= ? AND created_at < ?
       GROUP BY user_id
     ) e ON e.user_id = u.id
     ${search.sql}
     ORDER BY ${exactOrder}${sortSql}
     LIMIT ? OFFSET ?`,
  ).bind(
    bounds.start, bounds.end,
    bounds.start, bounds.end,
    bounds.start, bounds.end,
    ...search.params,
    ...(search.exactKey ? [search.exactKey, search.exactKey, search.exactKey] : []),
    limit, offset,
  ).all();
  const countPromise = db.prepare(
    `SELECT COUNT(*) AS n FROM users u ${search.sql}`,
  ).bind(...search.params).first();
  const [rows, count] = await Promise.all([rowsPromise, countPromise]);
  return {
    users: (rows?.results || []).map(publicUserStats),
    total: Number(count?.n || 0),
    range: bounds.key,
  };
}
async function listUsers(env, payload) {
  const { page, pageSize } = parsePage(payload);
  const result = await queryUsers(env.DB, {
    query: payload?.query,
    sort: String(payload?.sort || "turnover"),
    range: parseRange(payload?.range),
    limit: pageSize,
    offset: (page - 1) * pageSize,
    bannedOnly: payload?.bannedOnly === true,
  });
  return json({ ok: true, ...result, page, pageSize });
}

async function findAdminUser(db, username) {
  const text = String(username || "").trim();
  if (/^\d{6}$/.test(text)) {
    return db.prepare("SELECT * FROM users WHERE uid = ?").bind(text).first();
  }
  if (text.length === 19 && !/\s/.test(text)) {
    const byCg = await db.prepare("SELECT * FROM users WHERE cg_address_key = ?")
      .bind(text.toLowerCase()).first();
    if (byCg) return byCg;
  }
  const check = validateUsername(text);
  if (!check.ok) return null;
  return db.prepare("SELECT * FROM users WHERE username_key = ?").bind(check.usernameKey).first();
}
async function adminReferralData(db, user) {
  const iso = (ts) => (ts ? new Date(Number(ts)).toISOString() : null);
  const [parent, downlines, quotaGrants, given, received, rebates, auto] = await db.batch([
    db.prepare("SELECT uid, username FROM users WHERE id = ?").bind(user.parent_id || ""),
    db.prepare(
      `SELECT u.uid, u.username, u.created_at,
              COALESCE((SELECT SUM(amount_cents) FROM ledger WHERE user_id = u.id AND type = 'redeem'),0) AS recharge_cents,
              COALESCE((SELECT SUM(bet_cents) FROM game_rounds WHERE user_id = u.id AND applied = 1),0) AS turnover_cents
       FROM users u WHERE u.parent_id = ? ORDER BY u.created_at ASC LIMIT 200`,
    ).bind(user.id),
    db.prepare(
      "SELECT quota, source, note, created_at FROM support_quota_grants WHERE user_id = ? ORDER BY created_at DESC LIMIT 50",
    ).bind(user.id),
    db.prepare(
      `SELECT g.amount_cents, g.created_at, u.uid AS to_uid, u.username AS to_username
       FROM support_grants g JOIN users u ON u.id = g.to_user_id
       WHERE g.from_user_id = ? ORDER BY g.created_at DESC LIMIT 50`,
    ).bind(user.id),
    db.prepare(
      `SELECT g.amount_cents, g.created_at, u.uid AS from_uid, u.username AS from_username
       FROM support_grants g JOIN users u ON u.id = g.from_user_id
       WHERE g.to_user_id = ? ORDER BY g.created_at DESC LIMIT 50`,
    ).bind(user.id),
    db.prepare(
      `SELECT date_key, type, turnover_cents, amount_cents, created_at
       FROM rebate_settlements WHERE user_id = ? ORDER BY date_key DESC, type ASC LIMIT 50`,
    ).bind(user.id),
    db.prepare("SELECT * FROM referral_auto_rewards WHERE user_id = ?").bind(user.id),
  ]);
  const autoRow = auto?.results?.[0] || null;
  return {
    uid: user.uid || null,
    parent: parent?.results?.[0]
      ? { uid: parent.results[0].uid, username: parent.results[0].username }
      : null,
    supportQuota: Number(user.support_quota || 0),
    downlines: (downlines?.results || []).map((r) => ({
      uid: r.uid, username: r.username,
      rechargeCents: Number(r.recharge_cents || 0),
      turnoverCents: Number(r.turnover_cents || 0),
      createdAt: iso(r.created_at),
    })),
    quotaGrants: (quotaGrants?.results || []).map((r) => ({
      quota: Number(r.quota || 0), source: r.source, note: r.note || "", createdAt: iso(r.created_at),
    })),
    supportGiven: (given?.results || []).map((r) => ({
      toUid: r.to_uid, toUsername: r.to_username,
      amountCents: Number(r.amount_cents || 0), createdAt: iso(r.created_at),
    })),
    supportReceived: (received?.results || []).map((r) => ({
      fromUid: r.from_uid, fromUsername: r.from_username,
      amountCents: Number(r.amount_cents || 0), createdAt: iso(r.created_at),
    })),
    rebates: (rebates?.results || []).map((r) => ({
      dateKey: r.date_key, type: r.type,
      turnoverCents: Number(r.turnover_cents || 0),
      amountCents: Number(r.amount_cents || 0), createdAt: iso(r.created_at),
    })),
    autoReward: autoRow
      ? {
          claimed: true,
          balanceCents: Number(autoRow.balance_cents || 0),
          quota: Number(autoRow.quota || 0),
          downlineRechargeCents: Number(autoRow.downline_recharge_cents || 0),
          turnoverCents: Number(autoRow.turnover_cents || 0),
          createdAt: iso(autoRow.created_at),
        }
      : { claimed: false },
  };
}
async function userDetail(env, payload) {
  await ensureAdminIndexes(env.DB);
  const user = await findAdminUser(env.DB, payload?.uid || payload?.username);
  if (!user) return apiError("USER_NOT_FOUND", "找不到这个用户名或 UID", 404);
  const range = parseRange(payload?.range);
  const bounds = rangeBounds(range);
  const roundsPage = parseOffsetLimit(payload, "rounds");
  const ledgerPage = parseOffsetLimit(payload, "ledger");
  const [stats, byGameRows, summaryRows, rounds, roundsCount, ledger, ledgerCount, exchanges] = await env.DB.batch([
    env.DB.prepare(
      `SELECT u.username, u.uid, u.support_quota, u.cg_address, u.balance_cents, u.free_left, u.banned_at, u.ban_reason, u.created_at, u.updated_at, COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = u.id AND venue = 'cjb'),0) AS venue_cjb_cents,
            COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = u.id AND venue = 'live'),0) AS venue_live_cents,
            COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = u.id AND venue = 'qipai'),0) AS venue_qipai_cents,
            COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = u.id AND venue = 'lottery'),0) AS venue_lottery_cents,
            COALESCE((SELECT balance_cents FROM venue_wallets WHERE user_id = u.id AND venue = 'pilot'),0) AS venue_pilot_cents,
              (SELECT uid FROM users p WHERE p.id = u.parent_id) AS parent_uid,
              (SELECT COUNT(*) FROM users d WHERE d.parent_id = u.id) AS downline_count,
              COALESCE(g.turnover_cents,0) AS turnover_cents,
              COALESCE(g.payout_cents,0) AS payout_cents,
              COALESCE(g.player_net_cents,0) AS player_net_cents,
              COALESCE(g.platform_gross_cents,0) AS platform_gross_cents,
              COALESCE(g.rounds,0) AS rounds, g.last_game_at,
              COALESCE(l.recharge_cents,0) AS recharge_cents,
              COALESCE(l.room_buyin_cents,0) AS room_buyin_cents,
              COALESCE(l.room_cashout_cents,0) AS room_cashout_cents,
              COALESCE(l.slot_room_prize_cents,0) AS slot_room_prize_cents,
              COALESCE(l.slot_loss_compensation_cents,0) AS slot_loss_compensation_cents,
              COALESCE(e.exchange_points_cents,0) AS exchange_points_cents,
            COALESCE((SELECT SUM(amount_cents) FROM ledger WHERE user_id = u.id AND type = 'redeem'),0) AS vip_recharge_cents,
            COALESCE((SELECT SUM(bet_cents) FROM game_rounds WHERE user_id = u.id AND applied = 1),0) AS vip_turnover_cents,
              COALESCE(e.exchange_cg_amount,0) AS exchange_cg_amount
       FROM users u
       LEFT JOIN (
         SELECT user_id, COUNT(*) AS rounds, MAX(created_at) AS last_game_at,
                COALESCE(SUM(bet_cents),0) AS turnover_cents,
                COALESCE(SUM(win_cents),0) AS payout_cents,
                COALESCE(SUM(delta_cents),0) AS player_net_cents,
                COALESCE(SUM(CASE WHEN ${PLATFORM_GAME_SQL} THEN -delta_cents ELSE 0 END),0) AS platform_gross_cents
         FROM game_rounds WHERE applied = 1 AND user_id = ? AND created_at >= ? AND created_at < ?
         GROUP BY user_id
       ) g ON g.user_id = u.id
       LEFT JOIN (
         SELECT user_id,
                COALESCE(SUM(CASE WHEN type = 'redeem' THEN amount_cents ELSE 0 END),0) AS recharge_cents,
                COALESCE(SUM(CASE WHEN type = 'room_buyin' THEN -amount_cents ELSE 0 END),0) AS room_buyin_cents,
                COALESCE(SUM(CASE WHEN type = 'room_cashout' THEN amount_cents ELSE 0 END),0) AS room_cashout_cents,
                COALESCE(SUM(CASE WHEN type = 'slot_room_prize' THEN amount_cents ELSE 0 END),0) AS slot_room_prize_cents,
                COALESCE(SUM(CASE WHEN type = 'slot_loss_compensation' THEN amount_cents ELSE 0 END),0) AS slot_loss_compensation_cents
         FROM ledger WHERE user_id = ? AND created_at >= ? AND created_at < ?
         GROUP BY user_id
       ) l ON l.user_id = u.id
       LEFT JOIN (
         SELECT user_id, COALESCE(SUM(points_cents),0) AS exchange_points_cents,
                COALESCE(SUM(cg_amount),0) AS exchange_cg_amount
         FROM exchange_requests
         WHERE user_id = ? AND status <> 'rejected' AND created_at >= ? AND created_at < ?
         GROUP BY user_id
       ) e ON e.user_id = u.id
       WHERE u.id = ?`,
    ).bind(user.id, bounds.start, bounds.end, user.id, bounds.start, bounds.end, user.id, bounds.start, bounds.end, user.id),
    env.DB.prepare(
      `SELECT game, COUNT(*) AS rounds,
              COALESCE(SUM(bet_cents),0) AS turnover_cents,
              COALESCE(SUM(win_cents),0) AS payout_cents,
              COALESCE(SUM(delta_cents),0) AS player_net_cents
       FROM game_rounds
       WHERE applied = 1 AND user_id = ? AND created_at >= ? AND created_at < ?
       GROUP BY game`,
    ).bind(user.id, bounds.start, bounds.end),
    env.DB.prepare(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'room_buyin' THEN -amount_cents ELSE 0 END),0) AS room_buyin_cents,
         COALESCE(SUM(CASE WHEN type = 'room_cashout' THEN amount_cents ELSE 0 END),0) AS room_cashout_cents,
         COALESCE(SUM(CASE WHEN type IN ('room_buyin','room_cashout') THEN 1 ELSE 0 END),0) AS room_fund_count
       FROM ledger WHERE user_id = ? AND created_at >= ? AND created_at < ?`,
    ).bind(user.id, bounds.start, bounds.end),
    env.DB.prepare(
      `SELECT request_id, game, bet_cents, win_cents, delta_cents,
              balance_after_cents, result_json, created_at
       FROM game_rounds
       WHERE applied = 1 AND user_id = ? AND created_at >= ? AND created_at < ?
       ORDER BY created_at DESC, request_id DESC LIMIT ? OFFSET ?`,
    ).bind(user.id, bounds.start, bounds.end, roundsPage.limit, roundsPage.offset),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM game_rounds
       WHERE applied = 1 AND user_id = ? AND created_at >= ? AND created_at < ?`,
    ).bind(user.id, bounds.start, bounds.end),
    env.DB.prepare(
      `SELECT l.id, l.type, l.amount_cents, l.balance_after_cents, l.metadata_json, l.created_at,
              u.username, u.cg_address
       FROM ledger l JOIN users u ON u.id = l.user_id
       WHERE l.user_id = ? AND l.created_at >= ? AND l.created_at < ?
       ORDER BY l.created_at DESC, l.id DESC LIMIT ? OFFSET ?`,
    ).bind(user.id, bounds.start, bounds.end, ledgerPage.limit, ledgerPage.offset),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM ledger
       WHERE user_id = ? AND created_at >= ? AND created_at < ?`,
    ).bind(user.id, bounds.start, bounds.end),
    env.DB.prepare(
      `SELECT * FROM exchange_requests
       WHERE user_id = ? AND created_at >= ? AND created_at < ?
       ORDER BY created_at DESC LIMIT 50`,
    ).bind(user.id, bounds.start, bounds.end),
  ]);
  const userStats = publicUserStats(stats?.results?.[0] || user);
  const grouped = new Map(CANONICAL_GAMES.map((game) => [game, {
    game, gameName: GAME_NAMES[game], turnoverCents: 0, payoutCents: 0, playerNetCents: 0, rounds: 0,
  }]));
  for (const row of byGameRows?.results || []) {
    const game = row.game === "nr-buy" ? "nr" : row.game === "mf-buy" ? "mf" : row.game;
    if (!grouped.has(game)) {
      grouped.set(game, { game, gameName: GAME_NAMES[game] || game, turnoverCents: 0, payoutCents: 0, playerNetCents: 0, rounds: 0 });
    }
    const item = grouped.get(game);
    item.turnoverCents += Number(row.turnover_cents || 0);
    item.payoutCents += Number(row.payout_cents || 0);
    item.playerNetCents += Number(row.player_net_cents || 0);
    item.rounds += Number(row.rounds || 0);
  }
  const roomFunds = summaryRows?.results?.[0] || {};
  const byGame = [...grouped.values()].sort((a, b) => b.turnoverCents - a.turnoverCents || b.rounds - a.rounds);
  byGame.push({
    game: "roomFunds",
    gameName: GAME_NAMES.roomFunds,
    turnoverCents: 0,
    payoutCents: Number(roomFunds.room_cashout_cents || 0),
    playerNetCents: Number(roomFunds.room_cashout_cents || 0) - Number(roomFunds.room_buyin_cents || 0),
    rounds: Number(roomFunds.room_fund_count || 0),
    roomBuyinCents: Number(roomFunds.room_buyin_cents || 0),
    roomCashoutCents: Number(roomFunds.room_cashout_cents || 0),
  });
  const roundsTotal = Number(roundsCount?.results?.[0]?.n || 0);
  const ledgerTotal = Number(ledgerCount?.results?.[0]?.n || 0);
  return json({
    ok: true,
    range,
    definition: TURNOVER_DEFINITION,
    user: userStats,
    summary: {
      turnoverCents: userStats.turnoverCents,
      payoutCents: userStats.payoutCents,
      playerNetCents: userStats.playerNetCents,
      platformGrossCents: userStats.platformGrossCents,
      rounds: userStats.rounds,
      rechargeCents: userStats.rechargeCents,
      exchangePointsCents: userStats.exchangePointsCents,
      exchangeCgAmount: userStats.exchangeCgAmount,
      roomBuyinCents: userStats.roomBuyinCents,
      roomCashoutCents: userStats.roomCashoutCents,
      slotRoomPrizeCents: userStats.slotRoomPrizeCents,
      slotLossCompensationCents: userStats.slotLossCompensationCents,
    },
    byGame,
    rounds: {
      items: (rounds?.results || []).map(publicRoundRow),
      total: roundsTotal,
      hasMore: roundsPage.offset + (rounds?.results || []).length < roundsTotal,
      nextOffset: roundsPage.offset + (rounds?.results || []).length,
    },
    ledger: {
      items: (ledger?.results || []).map(publicLedgerRow),
      total: ledgerTotal,
      hasMore: ledgerPage.offset + (ledger?.results || []).length < ledgerTotal,
      nextOffset: ledgerPage.offset + (ledger?.results || []).length,
    },
    exchanges: (exchanges?.results || []).map((row) => ({
      ...publicExchangeRequest(row),
      dateKey: dateKeyShanghai(row.created_at),
    })),
    referral: await adminReferralData(env.DB, user),
  });
}

function csvCell(value) {
  const text = String(value ?? "");
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
function csvResponse(filename, headers, rows) {
  const body = "\uFEFF" + [headers, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
function shanghaiDateTime(value) {
  const n = typeof value === "number" ? value : Date.parse(value || "");
  if (!Number.isFinite(n) || n <= 0) return "";
  return new Date(n + SHANGHAI_OFFSET_MS).toISOString().replace("T", " ").slice(0, 19);
}
async function exportCsv(request, env, payload) {
  if (!(await checkRateLimit(env.DB, request, "admin-export", 30, 10 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "导出过于频繁，请稍后再试", 429);
  }
  const range = parseRange(payload?.range);
  if (payload?.kind === "rounds") {
    const user = await findAdminUser(env.DB, payload?.username);
    if (!user) return apiError("USER_NOT_FOUND", "找不到这个用户名", 404);
    const bounds = rangeBounds(range);
    const rows = await env.DB.prepare(
      `SELECT request_id, game, bet_cents, win_cents, delta_cents,
              balance_after_cents, result_json, created_at
       FROM game_rounds
       WHERE applied = 1 AND user_id = ? AND created_at >= ? AND created_at < ?
       ORDER BY created_at DESC, request_id DESC LIMIT 5000`,
    ).bind(user.id, bounds.start, bounds.end).all();
    return csvResponse(
      `sss-user-rounds-${range}.csv`,
      ["用户名", "CG地址", "时间(Asia/Shanghai)", "游戏", "投注(元)", "派彩(元)", "净额(元)", "结算后余额(元)", "细节摘要"],
      (rows?.results || []).map((row) => {
        const item = publicRoundRow(row);
        return [
          user.username, user.cg_address || "", shanghaiDateTime(row.created_at), item.gameName,
          yuanText(item.betCents), yuanText(item.winCents), yuanText(item.deltaCents),
          item.balanceAfterCents === null ? "" : yuanText(item.balanceAfterCents), item.detailSummary,
        ];
      }),
    );
  }
  const result = await queryUsers(env.DB, {
    query: payload?.query,
    sort: String(payload?.sort || "turnover"),
    range,
    limit: 5000,
    offset: 0,
  });
  return csvResponse(
    `sss-users-turnover-${range}.csv`,
    ["用户名", "CG地址", "主余额(元)", "CJB电子(元)", "真人视讯(元)", "棋牌(元)", "彩票(元)", "CG飞行员(元)", "总资产(元)", "注册时间(Asia/Shanghai)", "总流水(元)", "总派彩(元)", "玩家净输赢(元)", "局数", "卡密充值(元)", "兑换扣除(元)", "兑换CG币", "最后游戏时间(Asia/Shanghai)"],
    result.users.map((user) => [
      user.username, user.cgAddress || "", yuanText(user.mainBalanceCents ?? user.balanceCents),
      yuanText(user.venueWallets?.cjb?.balanceCents), yuanText(user.venueWallets?.live?.balanceCents),
      yuanText(user.venueWallets?.qipai?.balanceCents), yuanText(user.venueWallets?.lottery?.balanceCents),
      yuanText(user.venueWallets?.pilot?.balanceCents), yuanText(user.totalAssetsCents ?? user.balanceCents),
      shanghaiDateTime(user.createdAt),
      yuanText(user.turnoverCents), yuanText(user.payoutCents), yuanText(user.playerNetCents), user.rounds,
      yuanText(user.rechargeCents), yuanText(user.exchangePointsCents), user.exchangeCgAmount,
      shanghaiDateTime(user.lastGameAt),
    ]),
  );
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
  const result = await queryUsers(env.DB, {
    query: payload?.query,
    sort: String(payload?.sort || "turnover"),
    range: parseRange(payload?.range),
    limit: 30,
    offset: 0,
    bannedOnly: payload?.bannedOnly === true,
  });
  return json({ ok: true, users: result.users, total: result.total, range: result.range });
}

function parseAmountCents(value) {
  const text = String(value ?? "").trim();
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const cents = Math.round(Number(text) * 100);
  if (!Number.isSafeInteger(cents) || cents <= 0 || cents > MAX_ADJUST_CENTS) return null;
  return cents;
}

async function adjustBalance(request, env, payload) {
  const targetText = String(payload?.uid || payload?.username || "").trim();
  const isCg = targetText.length === 19 && !/\s/.test(targetText);
  if (!/^\d{6}$/.test(targetText) && !isCg && !validateUsername(targetText).ok) {
    return apiError("BAD_USERNAME", "请填写正确的用户名、6 位 UID 或 19 位 CG 地址", 400);
  }
  const mode = ["deduct", "grant", "topup"].includes(payload?.mode) ? payload.mode : "";
  if (!mode) return apiError("BAD_MODE", "请选择手动上分、下发或扣减", 400);
  const amountCents = parseAmountCents(payload?.amountYuan);
  if (!amountCents) return apiError("BAD_AMOUNT", "金额需为大于 0 的数字，最多两位小数，单次不超过 ¥1,000,000", 400);
  const requestId = String(payload?.requestId || "").trim();
  if (!validRequestId(requestId)) return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  const note = String(payload?.note || "").trim().slice(0, 120);
  const deltaCents = mode === "deduct" ? -amountCents : amountCents;
  // 手动上分记 type='redeem'（metadata.source=manual_topup），与卡密充值同口径：
  // 计入累计充值、合营存款、自动奖励下级充值统计。
  const ledgerType = mode === "topup" ? "redeem" : mode === "grant" ? "admin_grant" : "admin_deduct";
  const channel = String(payload?.channel || "").trim().slice(0, 40);
  const refNo = String(payload?.refNo || "").trim().slice(0, 60);

  if (!(await checkRateLimit(env.DB, request, "admin-adjust", 120, 10 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "下发操作过于频繁，请稍后再试", 429);
  }

  const user = await findAdminUser(env.DB, targetText);
  if (!user) return apiError("USER_NOT_FOUND", "找不到这个用户名、UID 或 CG 地址", 404);
  if (isBanned(user) && mode !== "deduct") {
    return apiError("BANNED", "该账号已被封禁，不能下发/手动上分；如需恢复请先解封（解封不恢复已清零资金）", 403);
  }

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
        message: "该请求已处理，未重复到账",
      });
    }
    return apiError("REQUEST_CONFLICT", "请求编号冲突，请刷新后重试", 409);
  }

  if (mode === "deduct" && Number(user.balance_cents || 0) < amountCents) {
    return apiError("INSUFFICIENT_BALANCE", "用户余额不足，不能扣减超过现有余额", 402);
  }

  const now = Date.now();
  const metadata = JSON.stringify(mode === "topup"
    ? { note, mode, admin: true, source: "manual_topup", channel, refNo }
    : { note, mode, admin: true });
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

  // 手动上分同样触发新人首充赠送；后台勾选 promoSkip 时不赠（资格用掉）。
  let promo = null;
  if (mode === "topup") {
    promo = await maybeFirstRechargeBonus(env.DB, user.id, amountCents, "manual_topup", requestId, Date.now(), {
      excludeLedgerIds: [requestId],
      skip: payload?.promoSkip === true,
    });
  }
  const fresh = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
  return json({
    ok: true,
    duplicate: false,
    user: publicAdminUser(fresh),
    balanceAfterCents: Number(fresh?.balance_cents || 0),
    promoBonusCents: promo && !promo.duplicate ? promo.bonusCents : 0,
    ...(await dashboardData(env.DB)),
    message: mode === "topup"
      ? promo && promo.bonusCents > 0 && !promo.duplicate
        ? `手动上分成功，首充赠送 ¥${(promo.bonusCents / 100).toFixed(2)} 已到账`
        : "手动上分成功，已计入充值统计"
      : mode === "grant" ? "余额下发成功" : "余额扣减成功",
  });
}

async function setUserBan(request, env, payload, ban) {
  const targetText = String(payload?.uid || payload?.username || "").trim();
  const isCg = targetText.length === 19 && !/\s/.test(targetText);
  if (!/^\d{6}$/.test(targetText) && !isCg && !validateUsername(targetText).ok) {
    return apiError("BAD_USERNAME", "请填写正确的用户名、6 位 UID 或 19 位 CG 地址", 400);
  }
  const requestId = String(payload?.requestId || "").trim();
  if (!validRequestId(requestId)) return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  const reason = String(payload?.reason || "").trim().slice(0, 200);
  if (!(await checkRateLimit(env.DB, request, "admin-ban", 60, 10 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "封禁操作过于频繁，请稍后再试", 429);
  }
  const user = await findAdminUser(env.DB, targetText);
  if (!user) return apiError("USER_NOT_FOUND", "找不到这个用户名、UID 或 CG 地址", 404);
  const result = ban
    ? await banUser(env.DB, user.id, reason, requestId)
    : await unbanUser(env.DB, user.id, reason, requestId);
  if (result.conflict) return apiError("REQUEST_CONFLICT", "请求编号冲突，请刷新后重试", 409);
  if (result.notFound) return apiError("USER_NOT_FOUND", "找不到这个用户", 404);
  const fresh = result.user || await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
  const audit = result.audit || null;
  return json({
    ok: true,
    duplicate: Boolean(result.duplicate),
    alreadyBanned: Boolean(result.alreadyBanned),
    notBanned: Boolean(result.notBanned),
    user: publicAdminUser(fresh),
    clearedCents: Number(audit?.cleared_cents || 0),
    clearedBreakdown: result.breakdown || parseJsonSafe(audit?.detail_json),
    rejectedExchangeCount: Number(audit?.rejected_exchange_count || 0),
    rejectedExchangeCents: Number(audit?.rejected_exchange_cents || 0),
    message: ban
      ? result.alreadyBanned
        ? `${fresh.username} 已是封禁状态，未重复清零`
        : `已封禁 ${fresh.username}（UID ${fresh.uid || "-"}），清零 ¥${(Number(audit?.cleared_cents || 0) / 100).toFixed(2)}${Number(audit?.rejected_exchange_count || 0) ? `，自动拒绝 ${audit.rejected_exchange_count} 笔待处理兑换（不退款）` : ""}；不可游戏/充值/兑换/发布大舞台`
      : result.notBanned
        ? `${fresh.username} 未被封禁`
        : `已解封 ${fresh.username}（UID ${fresh.uid || "-"}），已清零资金不恢复`,
  });
}

async function clearBalance(request, env, payload) {
  const targetText = String(payload?.uid || payload?.username || "").trim();
  const isCg = targetText.length === 19 && !/\s/.test(targetText);
  if (!/^\d{6}$/.test(targetText) && !isCg && !validateUsername(targetText).ok) {
    return apiError("BAD_USERNAME", "请填写正确的用户名、6 位 UID 或 19 位 CG 地址", 400);
  }
  const requestId = String(payload?.requestId || "").trim();
  if (!validRequestId(requestId)) return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  const reason = String(payload?.reason || "").trim().slice(0, 200);
  if (!(await checkRateLimit(env.DB, request, "admin-clear-balance", 60, 10 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "清空余额操作过于频繁，请稍后再试", 429);
  }
  const user = await findAdminUser(env.DB, targetText);
  if (!user) return apiError("USER_NOT_FOUND", "找不到这个用户名、UID 或 CG 地址", 404);
  const result = await clearUserBalance(env.DB, user.id, reason, requestId);
  if (result.conflict) return apiError("REQUEST_CONFLICT", "请求编号冲突，请刷新后重试", 409);
  if (result.notFound) return apiError("USER_NOT_FOUND", "找不到这个用户", 404);
  const fresh = result.user || await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
  const audit = result.audit || null;
  const pending = Number(audit?.pending_exchange_count || 0);
  return json({
    ok: true,
    duplicate: Boolean(result.duplicate),
    alreadyZero: Boolean(result.alreadyZero),
    user: publicAdminUser(fresh),
    clearedCents: Number(audit?.cleared_cents || 0),
    clearedBreakdown: result.breakdown || parseJsonSafe(audit?.detail_json),
    pendingExchangeCount: pending,
    pendingExchangeCents: Number(audit?.pending_exchange_cents || 0),
    message: result.alreadyZero
      ? `${fresh.username} 余额已为 ¥0.00，无需清空`
      : `已清空 ${fresh.username}（UID ${fresh.uid || "-"}）余额 ¥${(Number(audit?.cleared_cents || 0) / 100).toFixed(2)}（不清免费旋转、不封禁）${pending ? `；另有 ${pending} 笔待处理兑换未动（已扣款待发），请另行处理` : ""}`,
  });
}

async function grantQuota(request, env, payload) {
  const targetText = String(payload?.uid || payload?.username || "").trim();
  const quota = Number(payload?.quota);
  if (!Number.isInteger(quota) || quota < 1 || quota > 10000) {
    return apiError("BAD_QUOTA", "名额需为 1~10000 的整数", 400);
  }
  const requestId = String(payload?.requestId || "").trim();
  if (!validRequestId(requestId)) return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  const note = String(payload?.note || "").trim().slice(0, 120);
  if (!(await checkRateLimit(env.DB, request, "admin-support-quota", 120, 10 * 60 * 1000))) {
    return apiError("RATE_LIMIT", "赠送名额操作过于频繁，请稍后再试", 429);
  }
  const user = await findAdminUser(env.DB, targetText);
  if (!user) return apiError("USER_NOT_FOUND", "找不到这个用户名或 UID", 404);
  if (isBanned(user)) return apiError("BANNED", "该账号已被封禁，不能赠送扶持名额", 403);
  const result = await grantSupportQuota(env.DB, user.id, quota, "admin", requestId, note);
  if (result.conflict) return apiError("REQUEST_CONFLICT", "请求编号冲突，请刷新后重试", 409);
  const fresh = await env.DB.prepare("SELECT * FROM users WHERE id = ?").bind(user.id).first();
  return json({
    ok: true,
    duplicate: Boolean(result.duplicate),
    user: publicAdminUser(fresh),
    supportQuota: Number(fresh?.support_quota || 0),
    message: result.duplicate
      ? "该名额赠送已处理，未重复赠送"
      : `已给 ${fresh.username}（UID ${fresh.uid || "-"}）赠送 ${quota} 个 58 扶持名额，当前名额 ${Number(fresh.support_quota || 0)} 个`,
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


/* ---------- 老虎机概率实时调控（仅管理员，玩家端不下发） ---------- */
async function slotTuningGet(env) {
  const { tuning, updatedAt } = await getSlotTuning(env.DB);
  return json({ ok: true, tuning, updatedAt });
}

async function slotTuningSet(env, payload) {
  if (!validRequestId(payload?.requestId)) {
    return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  }
  // 支持 {tuning:{nr:{...}}} 部分更新，或 {game:"nr", values:{...}} 单款保存。
  let patch = payload?.tuning;
  if (!patch && payload?.game && payload?.values) {
    patch = { [String(payload.game)]: payload.values };
  }
  const validated = validateSlotTuningPatch(patch);
  if (!validated) {
    return apiError("BAD_TUNING", "调控参数不正确：每项须为 0-300 的整数百分比", 400);
  }
  const result = await setSlotTuning(env.DB, validated, payload.requestId);
  return json({
    ok: true,
    tuning: result.tuning,
    updatedAt: result.updatedAt,
    duplicate: result.duplicate,
    message: result.duplicate
      ? "该次保存已生效（重复请求未重复应用）"
      : "概率调控已保存，下一局旋转立即生效",
  });
}

/* ---------- 官方公告（仅管理员编辑，玩家端经 /api/stage 只读） ---------- */
async function announcementGet(env) {
  return json({ ok: true, announcement: await getAnnouncement(env.DB) });
}
async function announcementSet(env, payload) {
  if (!validRequestId(payload?.requestId)) {
    return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  }
  const validated = validateAnnouncement(payload?.title, payload?.body);
  if (!validated) {
    return apiError("BAD_ANNOUNCEMENT", "公告不正确：标题（≤60字）与正文（≤1000字）须同时填写，或同时清空", 400);
  }
  const result = await setAnnouncement(env.DB, validated, payload.requestId);
  const cleared = !result.announcement.title && !result.announcement.body;
  return json({
    ok: true,
    announcement: result.announcement,
    duplicate: result.duplicate,
    message: result.duplicate
      ? "该次公告保存已生效（重复请求未重复应用）"
      : cleared ? "官方公告已清空，大舞台顶部不再显示" : "官方公告已保存，大舞台顶部立即展示",
  });
}

/* ---------- 庄家输赢 + 自动运营（仅管理员） ---------- */
async function houseOpsGet(env, payload) {
  const range = ["today", "last7", "last30", "all"].includes(payload?.range) ? payload.range : "today";
  return json({ ok: true, houseOps: await houseOpsAdminData(env.DB, range) });
}
async function houseOpsSet(env, payload) {
  if (!validRequestId(payload?.requestId)) {
    return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
  }
  if (typeof payload?.enabled !== "boolean") {
    return apiError("BAD_REQUEST", "enabled 须为 true/false", 400);
  }
  const result = await setHouseAutoOpsEnabled(env.DB, payload.enabled, payload.requestId);
  return json({
    ok: true,
    duplicate: Boolean(result.duplicate),
    houseOps: await houseOpsAdminData(env.DB, "today"),
    message: result.duplicate
      ? "该次开关操作已处理，未重复应用"
      : payload.enabled ? "自动运营已开启：庄家亏损自动下调、盈利很多自动上调（护栏见庄家输赢区）" : "自动运营已关闭：概率只按手动调控面板生效",
  });
}

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  try {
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
  } catch (error) {
    return apiError("SERVER_ERROR", `管理员后台暂时不可用：${String(error?.message || error).slice(0, 160)}`, 500);
  }
}

let dashboardCache = null;
const DASHBOARD_MUTATING_ACTIONS = new Set([
  "adjust", "userBan", "userUnban", "userClearBalance", "cardsGenerate", "cardsVoid",
  "exchangeProcess", "houseSettle", "supportQuota", "slotTuningSet", "announcementSet",
  "houseOpsSet", "promoSet", "botSpeechSettings", "botSpeechTemplateSave",
  "botSpeechTemplateDelete", "botSpeechPublish",
  "stagePinPost", "botBoostCreate", "botBoostCancel", "botStageSet", "botControlSet",
  "avatarReview", "stageDeletePost", "stageDeleteComment",
]);

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  try {
    const payload = await parseJsonBody(request, 65536); // 人机运营自定义评论可达 50 条
    if (payload?.action === "login") return login(request, env, payload);
    if (payload?.action === "logout") return logout(request, env);

    const { error } = await requireAdmin(env, request);
    if (error) return error;
    // D1 读优化：dashboard 全表聚合（5个周期+待办+奖池）缓存15秒；
    // 任何资金/运营写动作先失效缓存，后台操作后刷新看到最新值。
    if (DASHBOARD_MUTATING_ACTIONS.has(payload?.action)) dashboardCache = null;
    if (payload?.action === "dashboard") {
      if (dashboardCache && dashboardCache.expiresAt > Date.now())
        return json({ ok: true, authenticated: true, ...dashboardCache.data });
      const data = await dashboardData(env.DB);
      dashboardCache = { data, expiresAt: Date.now() + 15000 };
      return json({ ok: true, authenticated: true, ...data });
    }
    if (payload?.action === "search") return searchUsers(env, payload);
    if (payload?.action === "users") return listUsers(env, payload);
    if (payload?.action === "userDetail") return userDetail(env, payload);
    if (payload?.action === "exportCsv") return exportCsv(request, env, payload);
    if (payload?.action === "adjust") return adjustBalance(request, env, payload);
    if (payload?.action === "userBan") return setUserBan(request, env, payload, true);
    if (payload?.action === "userUnban") return setUserBan(request, env, payload, false);
    if (payload?.action === "userClearBalance") return clearBalance(request, env, payload);
    if (payload?.action === "cardsGenerate") {
      if (!(await checkRateLimit(env.DB, request, "admin-cards-gen", 60, 10 * 60 * 1000))) {
        return apiError("RATE_LIMIT", "生成卡密过于频繁，请稍后再试", 429);
      }
      const result = await generateOwnCards(env.DB, payload);
      if (result.error) return result.error;
      return json({ ok: true, ...result, message: "卡密已生成，明文只显示这一次，请立即复制或下载保存" });
    }
    if (payload?.action === "cardsList") {
      return json({ ok: true, ...(await ownCardsAdminData(env.DB, payload)) });
    }
    if (payload?.action === "cardsVoid") {
      const result = await voidOwnCards(env.DB, payload);
      if (result.error) return result.error;
      return json({ ok: true, ...result, ...(await ownCardsAdminData(env.DB, payload)), message: "已作废" });
    }
    if (payload?.action === "exchangeProcess") return processExchange(request, env, payload);
    if (payload?.action === "houseSettle") return settleHouseBanker(request, env, payload);
    if (payload?.action === "supportQuota") return grantQuota(request, env, payload);
    if (payload?.action === "slotTuningGet") return slotTuningGet(env);
    if (payload?.action === "slotTuningSet") return slotTuningSet(env, payload);
    if (payload?.action === "announcementGet") return announcementGet(env);
    if (payload?.action === "announcementSet") return announcementSet(env, payload);
    if (payload?.action === "houseOpsGet") return houseOpsGet(env, payload);
    if (payload?.action === "houseOpsSet") return houseOpsSet(env, payload);
    if (payload?.action === "promoGet") {
      return json({ ok: true, promo: await promoAdminData(env.DB) });
    }
    if (payload?.action === "promoSet") {
      const requestId = String(payload?.requestId || "").trim();
      if (!validRequestId(requestId)) return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      const config = await setPromoConfig(env.DB, {
        firstRechargeEnabled: payload?.firstRechargeEnabled,
        signinEnabled: payload?.signinEnabled,
      }, requestId);
      return json({ ok: true, config, promo: await promoAdminData(env.DB), message: "活动开关已保存" });
    }
    if (payload?.action === "stageList") {
      try { await ensureBotBoostDue(env.DB, Date.now()); } catch { /* ignore */ }
      return json({
        ok: true, ...(await stageAdminList(env.DB, { limit: payload?.limit, offset: payload?.offset, authorType: payload?.authorType, commentType: payload?.commentType, q: payload?.q, pinnedOnly: payload?.pinnedOnly, hasImageOnly: payload?.hasImageOnly })),
        botStageEnabled: await getBotStageEnabled(env.DB),
        botControl: await getBotControl(env.DB),
        botControlPreview: botControlPreview(await getBotControl(env.DB)),
        botSpeech: await botSpeechAdminData(env.DB),
        gifts: GIFTS, botBoostTipMaxCents: BOT_BOOST_TIP_MAX_CENTS,
      });
    }
    if (payload?.action === "botSpeechGet") {
      return json({ ok: true, botSpeech: await botSpeechAdminData(env.DB) });
    }
    if (payload?.action === "botSpeechSettings") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const result = await setBotSpeechSettings(env.DB, payload, payload.requestId);
      if (result.error) return result.error;
      return json({
        ok: true, botSpeech: result.speech, autoDisabled: result.autoDisabled,
        message: result.autoDisabled.length
          ? `种子言论设置已保存；${result.autoDisabled.length} 条种子命中禁词已自动停用`
          : "种子言论设置已保存，即时生效",
      });
    }
    if (payload?.action === "botSpeechTemplateSave") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const result = await saveBotSpeechTemplates(env.DB, payload, payload.requestId);
      if (result.error) return result.error;
      return json({
        ok: true, botSpeech: result.speech, savedIds: result.savedIds, warnings: result.warnings,
        message: `种子已保存（${result.savedIds.length} 条）`
          + (result.warnings.length ? `；${result.warnings.join("；")}` : ""),
      });
    }
    if (payload?.action === "botSpeechTemplateDelete") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const result = await deleteBotSpeechTemplate(env.DB, payload?.templateId, payload.requestId);
      if (result.error) return result.error;
      return json({
        ok: true, botSpeech: result.speech,
        message: "种子已删除",
      });
    }
    if (payload?.action === "botSpeechPreview") {
      const result = await previewBotSpeech(env.DB, payload);
      if (result.error) return result.error;
      return json({ ok: true, examples: result.examples });
    }
    if (payload?.action === "botSpeechPublish") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      if (!(await checkRateLimit(env.DB, request, "admin-bot-speech", 120, 10 * 60 * 1000))) {
        return apiError("RATE_LIMIT", "人机发帖操作过于频繁，请稍后再试", 429);
      }
      const result = await publishBotSpeechNow(env.DB, payload);
      if (result.error) return result.error;
      return json({
        ok: true, ...result,
        ...(await stageAdminList(env.DB, { limit: payload?.limit, offset: payload?.offset, authorType: payload?.authorType, commentType: payload?.commentType, q: payload?.q, pinnedOnly: payload?.pinnedOnly, hasImageOnly: payload?.hasImageOnly })),
        gifts: GIFTS, botBoostTipMaxCents: BOT_BOOST_TIP_MAX_CENTS,
        message: result.duplicate
          ? "该条已发布，未重复发布"
          : result.commentId
            ? `已以人机 ${result.botName} 身份评论到该帖`
            : `已以人机 ${result.botName}（VIP${result.vip}）身份发到大舞台`,
      });
    }
    if (payload?.action === "stagePinPost") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const result = await setStagePostPinned(env.DB, payload?.postId, payload?.pinned === true, payload.requestId);
      if (result.error) return result.error;
      return json({
        ok: true, pinned: result.pinned, duplicate: Boolean(result.duplicate),
        ...(await stageAdminList(env.DB, { limit: payload?.limit, offset: payload?.offset, authorType: payload?.authorType, commentType: payload?.commentType, q: payload?.q, pinnedOnly: payload?.pinnedOnly, hasImageOnly: payload?.hasImageOnly })),
        gifts: GIFTS, botBoostTipMaxCents: BOT_BOOST_TIP_MAX_CENTS,
        message: result.pinned ? "帖子已置顶（官方公告仍在最上）" : "已取消置顶",
      });
    }
    if (payload?.action === "botBoostPreview") {
      const result = await previewBotBoost(env.DB, payload);
      if (result.error) return result.error;
      return json({ ok: true, preview: result });
    }
    if (payload?.action === "botBoostCreate") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      if (!(await checkRateLimit(env.DB, request, "admin-bot-boost", 120, 10 * 60 * 1000))) {
        return apiError("RATE_LIMIT", "人机运营操作过于频繁，请稍后再试", 429);
      }
      const result = await createBotBoostPlan(env.DB, payload);
      if (result.error) return result.error;
      const plan = result.plan;
      return json({
        ok: true, duplicate: Boolean(result.duplicate), plan,
        ...(await stageAdminList(env.DB, { limit: payload?.limit, offset: payload?.offset, authorType: payload?.authorType, commentType: payload?.commentType, q: payload?.q, pinnedOnly: payload?.pinnedOnly, hasImageOnly: payload?.hasImageOnly })),
        gifts: GIFTS, botBoostTipMaxCents: BOT_BOOST_TIP_MAX_CENTS,
        message: result.duplicate
          ? "该运营计划已执行，未重复执行"
          : `人机运营已执行：点赞 ${plan.likeCount}、评论 ${plan.commentCount}、打赏 ${plan.tipBotCount} 人共 ¥${(plan.tipTotalCents / 100).toFixed(2)}`
            + (plan.pendingCount ? `，${plan.pendingCount} 项将在 ${plan.delayHours} 小时内陆续到达` : "，已全部到达"),
      });
    }
    if (payload?.action === "botBoostCancel") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const result = await cancelBotBoostPlan(env.DB, payload?.planId, payload.requestId);
      if (result.error) return result.error;
      return json({
        ok: true, duplicate: Boolean(result.duplicate), plan: result.plan,
        ...(await stageAdminList(env.DB, { limit: payload?.limit, offset: payload?.offset, authorType: payload?.authorType, commentType: payload?.commentType, q: payload?.q, pinnedOnly: payload?.pinnedOnly, hasImageOnly: payload?.hasImageOnly })),
        gifts: GIFTS, botBoostTipMaxCents: BOT_BOOST_TIP_MAX_CENTS,
        message: result.duplicate ? "该计划已结束，无未到达项可撤销" : "未到达的人机运营已撤销（已到达的保留）",
      });
    }
    if (payload?.action === "botStageSet") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const result = await setBotStageEnabled(env.DB, payload?.enabled === true, payload.requestId);
      return json({
        ok: true, botStageEnabled: result.enabled,
        message: result.enabled ? "大舞台人机已开启" : "大舞台人机已关闭（不再发帖点赞评论）",
      });
    }
    if (payload?.action === "botControlGet") {
      const control = await getBotControl(env.DB);
      return json({ ok: true, botControl: control, botControlPreview: botControlPreview(control) });
    }
    if (payload?.action === "botControlSet") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const control = await setBotControl(env.DB, {
        enabled: payload?.enabled, countPct: payload?.countPct,
        activityPct: payload?.activityPct, poolPct: payload?.poolPct, games: payload?.games,
      }, payload.requestId);
      return json({
        ok: true, botControl: control, botControlPreview: botControlPreview(control),
        botStageEnabled: control.enabled && control.games.stage,
        message: "人机控制已保存，下一局/下次刷新生效",
      });
    }
    if (payload?.action === "avatarReviewList") {
      return json({ ok: true, ...(await avatarReviewQueue(env.DB, payload?.limit)) });
    }
    if (payload?.action === "avatarReview") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const result = await reviewAvatar(env.DB, payload?.reviewId, payload?.decision, payload?.reason);
      if (result.error) return result.error;
      return json({
        ok: true, status: result.status, duplicate: Boolean(result.duplicate),
        ...(await avatarReviewQueue(env.DB, payload?.limit)),
        message: result.duplicate ? "该头像已审核，未重复处理"
          : result.status === "approved" ? "头像审核通过，已生效" : "头像已拒绝，玩家将看到原因",
      });
    }
    if (payload?.action === "stageDeletePost" || payload?.action === "stageDeleteComment") {
      if (!validRequestId(payload?.requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const kind = payload.action === "stageDeletePost" ? "post" : "comment";
      const result = await stageAdminDelete(env.DB, kind, payload?.targetId, payload.requestId);
      if (result.error) return result.error;
      return json({
        ok: true,
        ...(await stageAdminList(env.DB, { limit: payload?.limit, offset: payload?.offset, authorType: payload?.authorType, commentType: payload?.commentType, q: payload?.q, pinnedOnly: payload?.pinnedOnly, hasImageOnly: payload?.hasImageOnly })),
        message: kind === "post" ? "帖子已删除" : "评论已删除",
      });
    }
    return apiError("BAD_ACTION", "请求类型不正确", 400);
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", `管理员后台暂时不可用：${String(error?.message || error).slice(0, 160)}`, 500);
  }
}
