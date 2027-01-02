// SSS娱乐伪真人人机（只展示，永不入账）。20270102-bot-lively：数量不设上限。
// 档案池=原固定48人（老帖/主页不变）+ 种子确定性虚拟无限池 bot:v<index>；
// 同一人机跨龙虎/百家乐/飞行员/shannxi28/大舞台同名同头像；
// 行为确定性生成（所有玩家看到一致），投注时机/金额/选边不规则，有休息与状态起伏。
// 铁律：人机不写 users/ledger/game_rounds，不进流水/返水/庄家统计/敞口/限额，
// 不影响真人派彩与开奖；展示结算一律按真实结果与真实赔率计算，禁止为展示改牌。

export function botRng(seedKey) {
  let h = 2166136261 >>> 0;
  const str = String(seedKey);
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  let state = h >>> 0;
  return function next() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const AVATARS = ["🦊", "🐼", "🦁", "🐯", "🐸", "🦉", "🐺", "🦄", "🐲", "🦅", "🐳", "🦋", "🍀", "🔥", "⭐", "🎲", "🃏", "👑", "💎", "🚀"];
const COLORS = ["#7c3aed", "#db2777", "#ea580c", "#0891b2", "#16a34a", "#b45309", "#4f46e5", "#be185d", "#0f766e", "#9333ea"];
const PERSONAS = ["steady", "aggressive", "chaser", "nightowl", "steady", "cautious"];
export const BOT_PERSONA_NAMES = {
  steady: "稳健型", aggressive: "激进型", chaser: "追路型", nightowl: "夜猫子", cautious: "保守型",
};
const GAME_KEYS = ["dragonTiger", "baccarat", "pilot", "shannxi28", "slots"];

// VIP 真实门槛（累计充值/累计流水双达标，元），与真人 VIP 表一致（20270102-bot-vip-match 核对）。
export const BOT_VIP_THRESHOLDS = [
  { vip: 0, rechargeYuan: 0, turnoverYuan: 0 },
  { vip: 1, rechargeYuan: 300, turnoverYuan: 5000 },
  { vip: 2, rechargeYuan: 1000, turnoverYuan: 20000 },
  { vip: 3, rechargeYuan: 3000, turnoverYuan: 50000 },
  { vip: 4, rechargeYuan: 5000, turnoverYuan: 100000 },
  { vip: 5, rechargeYuan: 10000, turnoverYuan: 200000 },
  { vip: 6, rechargeYuan: 30000, turnoverYuan: 500000 },
  { vip: 7, rechargeYuan: 50000, turnoverYuan: 1000000 },
  { vip: 8, rechargeYuan: 100000, turnoverYuan: 2000000 }, // 仅作 VIP7 区间上限
];
// 单注金额分层（元）：性格/连赢连输只在层内浮动，大注不越层。
export const BOT_STAKE_TIERS_YUAN = [
  [10, 100], [20, 200], [50, 300], [100, 500],
  [200, 1000], [300, 2000], [500, 3000], [1000, 5000],
];
export function botStakeTierYuan(profile) {
  return BOT_STAKE_TIERS_YUAN[Math.max(0, Math.min(7, Number(profile?.vip || 0)))];
}

function botName(rng, used) {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const chars = letters + "0123456789";
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const len = 6 + Math.floor(rng() * 3);
    let name = letters[Math.floor(rng() * letters.length)];
    for (let i = 1; i < len; i += 1) name += chars[Math.floor(rng() * chars.length)];
    if (!/[0-9]/.test(name)) {
      const pos = 1 + Math.floor(rng() * (len - 1));
      name = name.slice(0, pos) + String(Math.floor(rng() * 10)) + name.slice(pos + 1);
    }
    if (!used.has(name)) { used.add(name); return name; }
  }
  return "bot" + used.size;
}

/** 固定 48 个伪真人档案（确定性生成，永不变化；id 带 bot: 前缀防与真人冲突）。 */
export const BOT_PROFILES = (() => {
  const rng = botRng("sss-pseudo-bots-v1");
  const used = new Set();
  const profiles = [];
  for (let i = 0; i < 48; i += 1) {
    const persona = PERSONAS[i % PERSONAS.length];
    const favCount = 1 + Math.floor(rng() * 3);
    const games = [];
    while (games.length < favCount) {
      const g = GAME_KEYS[Math.floor(rng() * GAME_KEYS.length)];
      if (!games.includes(g)) games.push(g);
    }
    // 活跃时段（上海时间）：夜猫子深夜、保守型白天、其余晚间为主。
    let activeStart; let activeEnd;
    if (persona === "nightowl") { activeStart = 21; activeEnd = 4; }
    else if (persona === "cautious") { activeStart = 9; activeEnd = 22; }
    else { activeStart = 12 + Math.floor(rng() * 6); activeEnd = 23 + Math.floor(rng() * 2); }
    profiles.push({
      id: `bot:${String(i + 1).padStart(2, "0")}`,
      name: botName(rng, used),
      avatar: AVATARS[Math.floor(rng() * AVATARS.length)],
      color: COLORS[Math.floor(rng() * COLORS.length)],
      vip: 0, // 下方按加入时长+性格统一分层赋值，保证与投注一一对应
      // 固定加入日期 2026-12-04..2027-01-01 分布：当前显示 <=30 天，
      // 随日期自然增长（2027-01-11 开业时约 10-38 天）。
      joinedAtMs: Date.UTC(2026, 11, 4) - 8 * 3600000 + Math.floor(rng() * 29) * 86400000,
      joinedDays: 0, // 占位，botPublic 按日期现算
      games,
      persona,
      activeStart,
      activeEnd: activeEnd % 24,
      baseStakeYuan: 60, // 下方按 VIP 单注层几何均值赋值
      // 选边偏好（龙虎/百家乐/28 共用倾向值 -1..1）
      sideBias: Math.round((rng() * 2 - 1) * 100) / 100,
      luckyNumbers: [Math.floor(rng() * 28), Math.floor(rng() * 28)],
    });
  }
  // VIP 分层与加入时长一一对应：加入越久、性格越激进等级越高。
  // 分布 VIP0:15 / 1:11 / 2:9 / 3:6 / 4:3 / 5:2 / 6:1 / 7:1（多数 0-3，6-7 极少数）；
  // VIP7 只给加入最久且大注者（流水100万/约29天≈日均3.4万，与单注1000-5000匹配）。
  const refMs = Date.UTC(2027, 0, 2) - 8 * 3600000;
  const personaBonus = { aggressive: 7, chaser: 3.5, nightowl: 1, steady: 0, cautious: -5 };
  const ranked = [...profiles].sort((a, b) => {
    const score = (x) => Math.floor((refMs - x.joinedAtMs) / 86400000) * 2 + (personaBonus[x.persona] || 0);
    return score(b) - score(a) || a.id.localeCompare(b.id);
  });
  const quotas = [1, 1, 2, 3, 6, 9, 11, 15]; // VIP7..VIP0
  let cursor = 0;
  quotas.forEach((count, idx) => {
    const vip = 7 - idx;
    for (let k = 0; k < count; k += 1) { ranked[cursor].vip = vip; cursor += 1; }
  });
  for (const profile of profiles) {
    const [lo, hi] = BOT_STAKE_TIERS_YUAN[profile.vip];
    profile.baseStakeYuan = Math.round(Math.sqrt(lo * hi));
  }
  return profiles;
})();


/* ---------- 虚拟无限人机池（bot-lively） ----------
   botProfileByIndex(i)：i<48 原固定档案；其余确定性生成（同 i 永远同一人，
   id=bot:v<i-48>，主页可访问）。名字用双射编码保证唯一（字母+字母数字+数字+
   4位字母数字），VIP 分布与原48同口径（多数0-3、少数4-7），加入天数随 VIP
   递增下限，保证隐含充值/流水与单注分层一一对应（botImpliedStats 钳制）。 */
const BOT_VIP_WEIGHTS = [31, 23, 19, 13, 6, 4, 2, 2]; // VIP0..7，合计100
const BOT_VIP_MIN_JOINED_DAYS = [1, 3, 6, 10, 16, 20, 24, 26];
const BOT_NAME_SPACE = 26 * 36 * 10 * 36 ** 4;
const BOT_ORIGINAL_NAMES = new Set(BOT_PROFILES.map((x) => x.name));
function virtualBotName(index) {
  const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
  let v = (Math.imul(index + 1, 1234567) + 987654321) % BOT_NAME_SPACE;
  if (v < 0) v += BOT_NAME_SPACE;
  const tail = [];
  for (let k = 0; k < 4; k += 1) { tail.unshift(chars[v % 36]); v = Math.floor(v / 36); }
  const digit = String(v % 10); v = Math.floor(v / 10);
  const second = chars[v % 36]; v = Math.floor(v / 36);
  let name = "abcdefghijklmnopqrstuvwxyz"[v % 26] + second + digit + tail.join("");
  if (BOT_ORIGINAL_NAMES.has(name)) name = name.slice(0, 6) + (name[6] === "9" ? "8" : "9");
  return name;
}
const virtualCache = new Map();
export function botProfileByIndex(index) {
  const i = Math.max(0, Math.floor(Number(index) || 0));
  if (i < BOT_PROFILES.length) return BOT_PROFILES[i];
  const cached = virtualCache.get(i);
  if (cached) return cached;
  const rng = botRng(`sss-virtual-bot:${i}`);
  const roll = rng() * 100;
  let vip = 0; let acc = 0;
  for (let v = 0; v < 8; v += 1) { acc += BOT_VIP_WEIGHTS[v]; if (roll < acc) { vip = v; break; } vip = v; }
  const persona = PERSONAS[Math.floor(rng() * PERSONAS.length)];
  const favCount = 1 + Math.floor(rng() * 3);
  const games = [];
  while (games.length < favCount) {
    const g = GAME_KEYS[Math.floor(rng() * GAME_KEYS.length)];
    if (!games.includes(g)) games.push(g);
  }
  let activeStart; let activeEnd;
  if (persona === "nightowl") { activeStart = 21; activeEnd = 4; }
  else if (persona === "cautious") { activeStart = 9; activeEnd = 22; }
  else { activeStart = 12 + Math.floor(rng() * 6); activeEnd = 23 + Math.floor(rng() * 2); }
  const minDays = BOT_VIP_MIN_JOINED_DAYS[vip];
  const joinedDaysAtRef = minDays + Math.floor(rng() * (30 - minDays));
  const [lo, hi] = BOT_STAKE_TIERS_YUAN[vip];
  const profile = {
    id: `bot:v${i - BOT_PROFILES.length}`,
    name: virtualBotName(i),
    avatar: AVATARS[Math.floor(rng() * AVATARS.length)],
    color: COLORS[Math.floor(rng() * COLORS.length)],
    vip,
    joinedAtMs: Date.UTC(2027, 0, 2) - 8 * 3600000 - joinedDaysAtRef * 86400000,
    joinedDays: 0,
    games,
    persona,
    activeStart,
    activeEnd: activeEnd % 24,
    baseStakeYuan: Math.round(Math.sqrt(lo * hi)),
    sideBias: Math.round((rng() * 2 - 1) * 100) / 100,
    luckyNumbers: [Math.floor(rng() * 28), Math.floor(rng() * 28)],
  };
  if (virtualCache.size > 8000) virtualCache.clear();
  virtualCache.set(i, profile);
  return profile;
}
/** 从无限池不重复抽 n 个人机（原48与虚拟混合），excludeId 排除一人。 */
export function botPoolSample(rng, count, excludeId = null) {
  const n = Math.max(0, Math.floor(Number(count) || 0));
  const out = []; const seen = new Set();
  let guard = 0;
  while (out.length < n && guard < n * 30 + 100) {
    guard += 1;
    const idx = rng() < 0.12
      ? Math.floor(rng() * BOT_PROFILES.length)
      : BOT_PROFILES.length + Math.floor(rng() * 6000);
    if (seen.has(idx)) continue;
    seen.add(idx);
    const profile = botProfileByIndex(idx);
    if (profile.id === excludeId) continue;
    out.push(profile);
  }
  return out;
}

/**
 * 人机隐含累计充值/流水/净盈亏（展示口径，与 VIP 区间严格对应）：
 * 流水按单注层均值×日均注数×加入天数增长，并钳制在本级区间内
 * （≥本级双门槛、<下一级门槛，不会出现已达下一级却显示低级）；
 * 净盈亏为流水的固定小比例（±8% 内）。
 */
export function botImpliedStats(profile, nowMs = Date.now()) {
  const vip = Math.max(0, Math.min(7, Number(profile?.vip || 0)));
  const cur = BOT_VIP_THRESHOLDS[vip];
  const next = BOT_VIP_THRESHOLDS[vip + 1];
  const days = Math.max(1, botJoinedDays(profile, nowMs));
  const rng = botRng(`bot-implied:${profile.id}`);
  const frac = rng(); const frac2 = rng();
  const [lo, hi] = BOT_STAKE_TIERS_YUAN[vip];
  const avgStake = Math.sqrt(lo * hi);
  const betsPerDay = { aggressive: 26, chaser: 20, nightowl: 16, steady: 13, cautious: 8 }[profile.persona] || 13;
  const clampInterval = (raw, lowYuan, highYuan) => {
    const low = Math.ceil(lowYuan);
    const high = Math.floor(highYuan);
    if (raw < low) return Math.round(low + frac * Math.max(0, Math.min(high - low, low * 0.35)));
    if (raw > high) return Math.round(high - frac2 * Math.max(0, Math.min(high - low, high * 0.08)));
    return Math.round(raw);
  };
  const turnoverYuan = vip === 0
    ? Math.min(4900, Math.max(120, Math.round(avgStake * betsPerDay * days * (0.5 + frac * 0.5))))
    : clampInterval(avgStake * betsPerDay * days * (0.72 + frac * 0.55), cur.turnoverYuan * 1.08, next.turnoverYuan * 0.92);
  const rechargeRaw = turnoverYuan / (11 + frac2 * 8);
  const rechargeYuan = vip === 0
    ? Math.min(280, Math.max(0, Math.round(rechargeRaw)))
    : clampInterval(rechargeRaw, cur.rechargeYuan * 1.1, next.rechargeYuan * 0.9);
  const netRate = -0.06 + botRng(`bot-netrate:${profile.id}`)() * 0.11; // -6%..+5%
  const netYuan = Math.round(turnoverYuan * netRate);
  return {
    vip, joinedDays: botJoinedDays(profile, nowMs),
    rechargeCents: rechargeYuan * 100,
    turnoverCents: turnoverYuan * 100,
    betCents: turnoverYuan * 100,
    winCents: (turnoverYuan + netYuan) * 100,
    netCents: netYuan * 100,
    dailyTurnoverYuan: Math.round(turnoverYuan / days),
    stakeTierYuan: [lo, hi],
  };
}

const BOT_BY_ID = new Map(BOT_PROFILES.map((p) => [p.id, p]));
export function botById(id) {
  const key = String(id || "");
  const hit = BOT_BY_ID.get(key);
  if (hit) return hit;
  const m = /^bot:v(\d{1,9})$/.exec(key);
  if (m) return botProfileByIndex(BOT_PROFILES.length + Number(m[1]));
  return null;
}
export function isBotId(id) { return String(id || "").startsWith("bot:"); }
export function botJoinedDays(p, nowMs = Date.now()) {
  return Math.max(0, Math.floor((Number(nowMs) - Number(p.joinedAtMs || nowMs)) / 86400000));
}
export function botPublic(p, nowMs = Date.now()) {
  return {
    botId: p.id, player: p.name, avatar: p.avatar, color: p.color,
    vip: p.vip, joinedDays: botJoinedDays(p, nowMs), joinedAtMs: p.joinedAtMs, persona: p.persona,
  };
}

export function shanghaiHour(nowMs) {
  return new Date(Number(nowMs) + 8 * 3600000).getUTCHours();
}
function inActiveWindow(p, hour) {
  if (p.activeStart <= p.activeEnd) return hour >= p.activeStart && hour < p.activeEnd;
  return hour >= p.activeStart || hour < p.activeEnd; // 跨午夜
}

/** 各游戏晚间（峰值）每局人机人数区间；凌晨按时段曲线回落，无硬上限。 */
export const BOT_GAME_RANGES = {
  dragonTiger: [80, 200], baccarat: [80, 200], pilot: [60, 150], shannxi28: [50, 120],
};
/** 时段曲线（上海时间）：晚间峰值=1，凌晨约0.25（龙虎凌晨约20-50人）。 */
export function botHourFactor(hour) {
  if (hour >= 20) return 1;
  if (hour >= 18) return 0.85;
  if (hour >= 12) return 0.65;
  if (hour >= 9) return 0.5;
  if (hour >= 6) return 0.35;
  if (hour >= 2) return 0.25;
  if (hour === 1) return 0.38;
  return 0.55; // 0点
}
/** 预览某游戏人数区间（后台控制面板/测试）：scale=数量倍率（1=100%）。 */
export function botCountRange(game, hour, scale = 1) {
  const [lo, hi] = BOT_GAME_RANGES[game] || [40, 100];
  const f = botHourFactor(hour) * Math.max(0, Number(scale) || 0);
  return [Math.round(lo * f), Math.round(hi * f)];
}
/** 大厅在玩人数（确定性、5分钟桶抖动）：含各游戏与总在线。 */
export function botOnlineCounts(nowMs, control = {}) {
  const hour = shanghaiHour(nowMs);
  const bucket = Math.floor(Number(nowMs) / 300000);
  const enabled = control.enabled !== false;
  const scale = enabled ? Math.max(0, Number(control.countScale ?? 1)) : 0;
  const games = {};
  let total = 0;
  for (const game of Object.keys(BOT_GAME_RANGES)) {
    const on = enabled && control.games?.[game] !== false;
    const rng = botRng(`bot-online:${game}:${bucket}`);
    const [lo, hi] = BOT_GAME_RANGES[game];
    const n = on ? Math.round((lo + rng() * (hi - lo)) * botHourFactor(hour) * scale * 1.35) : 0;
    games[game] = n; total += n;
  }
  const rng = botRng(`bot-online:slots:${bucket}`);
  games.slots = enabled ? Math.round((120 + rng() * 260) * botHourFactor(hour) * scale) : 0;
  games.stage = enabled && control.games?.stage !== false
    ? Math.round((30 + rng() * 90) * botHourFactor(hour) * scale) : 0;
  games.qipai = enabled ? Math.round((40 + rng() * 110) * botHourFactor(hour) * scale) : 0;
  games.g28 = enabled ? Math.round((25 + rng() * 70) * botHourFactor(hour) * scale) : 0;
  total += games.slots + games.stage + games.qipai + games.g28;
  return { total, games };
}

/**
 * 某局参战人机（无限池抽样）：人数=游戏区间×时段曲线×数量倍率（后台可调，
 * opts.countScale，0=无人机；opts.enabled=false 直接空）。下注期内渐进进场
 * 由各游戏 placedOffsetMs 过滤实现。状态记忆感：约12局一段，连赢加注/连输减注。
 * 返回 [{profile, stakeMult, mood}]，同局不重复。
 */
export function pickRoundBots(game, roundNo, nowMs, min, max, opts = {}) {
  if (opts.enabled === false) return [];
  const scale = Math.max(0, Number(opts.countScale ?? 1));
  if (scale <= 0) return [];
  const hour = shanghaiHour(nowMs);
  const rng = botRng(`bot-pick:${game}:${roundNo}:${Math.round(scale * 100)}`);
  const [lo, hi] = BOT_GAME_RANGES[game] || [min || 40, max || 100];
  const target = Math.round((lo + rng() * (hi - lo)) * botHourFactor(hour) * scale);
  if (target <= 0) return [];
  const out = []; const seen = new Set();
  let attempts = 0;
  while (out.length < target && attempts < target * 14 + 200) {
    attempts += 1;
    const idx = rng() < 0.1
      ? Math.floor(rng() * BOT_PROFILES.length)
      : BOT_PROFILES.length + Math.floor(rng() * 4000);
    if (seen.has(idx)) continue;
    seen.add(idx);
    const p = botProfileByIndex(idx);
    const block = Math.floor(Number(roundNo) / 12);
    const moodRng = botRng(`bot-mood:${p.id}:${game}:${block}`);
    const moodRoll = moodRng();
    const mood = moodRoll < 0.3 ? "hot" : moodRoll < 0.58 ? "cold" : "steady";
    const resting = moodRng() < (mood === "cold" ? 0.3 : 0.14);
    // 活跃时段/常玩游戏/休息影响入选概率（不设硬上限，靠抽样概率塑造）。
    let accept = 0.55;
    if (p.games.includes(game)) accept += 0.3;
    if (inActiveWindow(p, hour)) accept += 0.25; else accept -= 0.3;
    if (resting) accept -= 0.45;
    if (rng() > Math.max(0.18, Math.min(0.98, accept))) continue;
    const pos = Number(roundNo) % 12;
    let stakeMult = 1;
    if (mood === "hot") stakeMult = Math.min(2.2, 1 + pos * 0.11);
    else if (mood === "cold") stakeMult = Math.max(0.35, 1 - pos * 0.07);
    out.push({ profile: p, score: rng(), mood, stakeMult });
  }
  return out;
}

/**
 * 展示列表裁剪：最近25 + 大额25 去重补齐 Top50，防响应/渲染卡顿；
 * 总注/人数由调用方对全量聚合（不随裁剪丢失）。
 */
export function botDisplayTop50(bets) {
  if (bets.length <= 50) return bets;
  const recent = [...bets].sort((a, b) => (b.placedOffsetMs || b.createdAt || 0) - (a.placedOffsetMs || a.createdAt || 0));
  const picked = []; const seen = new Set();
  const take = (b) => { if (!seen.has(b.id)) { seen.add(b.id); picked.push(b); } };
  recent.slice(0, 25).forEach(take);
  [...bets].sort((a, b) => b.amountCents - a.amountCents).slice(0, 25).forEach(take);
  for (const b of recent) { if (picked.length >= 50) break; take(b); }
  return picked.slice(0, 50).sort((a, b) => (b.placedOffsetMs || b.createdAt || 0) - (a.placedOffsetMs || a.createdAt || 0));
}

/* 共享奖池人机模拟（checkin-pool）：老虎机人机活跃人数昼夜浮动（随数量控制），
   模拟投注按 VIP 分层均注聚合，净输率约 5%（RTP 约 95%）。
   校准：100% 时日均人机净输约 ¥3-4 万，单独推进约 7 天满一周期；
   只推进奖池进度与瓜分占比，永不产生真钱。poolScale=后台奖池贡献倍率。 */
export const BOT_SLOT_AVG_STAKE_CENTS = 21500; // VIP 分布加权层均注约 ¥215
export const BOT_SLOT_SPINS_PER_HOUR = 0.7;
export const BOT_SLOT_NET_LOSS_BPS = 500; // 净输率 5%
export function botSlotPoolRate(nowMs, control = {}) {
  const enabled = control.enabled !== false;
  const countScale = enabled ? Math.max(0, Number(control.countScale ?? 1)) : 0;
  const poolScale = enabled ? Math.max(0, Number(control.poolScale ?? 1)) : 0;
  const hour = shanghaiHour(nowMs);
  const bucket = Math.floor(Number(nowMs) / 3600000);
  const rng = botRng(`bot-slot-pool:${bucket}`);
  const participants = Math.round((120 + rng() * 260) * botHourFactor(hour) * countScale);
  const jitter = 0.85 + rng() * 0.3;
  const betCentsPerHour = Math.round(
    participants * BOT_SLOT_AVG_STAKE_CENTS * BOT_SLOT_SPINS_PER_HOUR * jitter * poolScale);
  const netLossCentsPerHour = Math.round(betCentsPerHour * BOT_SLOT_NET_LOSS_BPS / 10000);
  return { participants, betCentsPerHour, netLossCentsPerHour,
    payoutCentsPerHour: betCentsPerHour - netLossCentsPerHour };
}

const ODD_STAKES_YUAN = [66, 88, 128, 168, 188, 288, 388, 666, 888, 1288, 1688, 2888];
/**
 * 不规则注额（VIP 分层）：层内对数分布，性格决定层内位置
 * （保守偏下限、激进偏上限），连赢/连输在层内浮动，大注不越层上限。
 */
export function botStakeCents(rng, profile, stakeMult = 1) {
  const [lo, hi] = botStakeTierYuan(profile);
  if (rng() < 0.09) {
    const odds = ODD_STAKES_YUAN.filter((v) => v >= lo && v <= hi);
    if (odds.length) return odds[Math.floor(rng() * odds.length)] * 100;
  }
  const personaShift = { aggressive: 0.28, chaser: 0.12, nightowl: 0.02, steady: -0.05, cautious: -0.3 }[profile.persona] || 0;
  let q = Math.pow(rng(), 1.35) + personaShift; // 多小额、少大额
  q += (Math.max(0.35, Math.min(2.2, stakeMult)) - 1) * 0.18; // 状态起伏只在层内移动
  q = Math.max(0, Math.min(1, q));
  let yuan = Math.exp(Math.log(lo) + q * (Math.log(hi) - Math.log(lo)));
  yuan = Math.round(yuan / 10) * 10;
  if (rng() < 0.12 && yuan + 8 <= hi) yuan += [8, 18, 28, 68][Math.floor(rng() * 4)]; // 吉利零头
  yuan = Math.max(lo, Math.min(hi, yuan));
  return yuan * 100;
}

/** 爆奖展示规格：只选 VIP>=2 人机，注额在层内、派彩>=1000 且倍数合理。 */
export function botBigWinSpec(rng) {
  let profile = null;
  for (let k = 0; k < 60 && !profile; k += 1) {
    const cand = botProfileByIndex(BOT_PROFILES.length + Math.floor(rng() * 6000));
    if (cand.vip >= 2) profile = cand;
  }
  if (!profile) profile = BOT_PROFILES.find((p) => p.vip >= 2);
  const [lo, hi] = botStakeTierYuan(profile);
  const mults = [3.6, 4.2, 8, 11, 19, 25].filter((m) => Math.ceil(1000 / m) <= hi);
  const mult = mults[Math.floor(rng() * mults.length)];
  let betYuan = Math.round((1000 + rng() * hi * 2.2) / mult / 10) * 10;
  betYuan = Math.max(lo, Math.ceil(1000 / mult), Math.min(hi, betYuan));
  const payoutYuan = Math.round(betYuan * mult);
  return { profile, betCents: betYuan * 100, payoutCents: payoutYuan * 100, mult };
}

/** 下注时机：下注期内不规则分布（早到/临截止扎堆+中间零散），毫秒级非整秒。 */
export function botPlacedOffsetMs(rng, bettingMs) {
  const u = rng();
  let frac;
  if (u < 0.3) frac = Math.pow(rng(), 1.8) * 0.35; // 早下注
  else if (u < 0.62) frac = 0.25 + rng() * 0.5; // 中段零散
  else frac = 1 - Math.pow(rng(), 2.2) * 0.3; // 临截止追单
  return Math.max(137, Math.min(bettingMs - 211, Math.floor(frac * bettingMs + rng() * 733)));
}

/** 选边：庄闲/龙虎为主，和/对子少量；追路型更偏向自己偏好边，偶尔反手。 */
export function botPickZone(rng, profile, zones) {
  // zones: [{key, weight, biasSign}] biasSign: +1 偏庄/龙，-1 偏闲/虎，0 中性
  let total = 0;
  const weights = zones.map((z) => {
    let w = z.weight;
    if (z.biasSign) w *= 1 + profile.sideBias * z.biasSign * (profile.persona === "chaser" ? 0.85 : 0.45);
    if (rng() < 0.05) w *= 2.4; // 偶尔反手/心血来潮
    total += Math.max(0.01, w);
    return Math.max(0.01, w);
  });
  let roll = rng() * total;
  for (let i = 0; i < zones.length; i += 1) {
    roll -= weights[i];
    if (roll <= 0) return zones[i].key;
  }
  return zones[0].key;
}

/* ---------------- 大舞台人机内容 ---------------- */
// 节奏（bot-lively）：约每 20 分钟一槽（10-30分钟/帖，晚间更密，槽内随机时刻），
// 每日上限 72 条；活跃度倍率缩放间隔与上限，后台可开关。
export const BOT_STAGE_SLOT_MS = 20 * 60000;
export const BOT_STAGE_DAILY_CAP = 72;

/* ---------- 人机种子言论（bot-seed-speech） ----------
   无任何内置整句模板：内容只来自后台「种子信息」（Xin 给的原句/话题/关键词），
   人机发表与种子近似的变体（同义替换/语序标点语气词/长短增删/占位符渲染）。
   内置的只有网络用语润色词库（单词/短语，非整句），概率植入、后台可开关调强度。
   无种子时不自动发帖/评论/回复（不回退任何旧内容）；点赞/打赏不受影响。
   配置存 DB app_settings.bot_speech_v1（seeds/bannedWords/slang），见 shared.js；
   旧配置的 custom 模板迁移为种子，mode/categoryWeights/overrides 一律忽略清除。 */
export const BOT_SPEECH_PLACEHOLDERS = ["amount", "stake", "game", "multiple", "vip", "name", "points", "points2", "sum", "days", "target"];
export const BOT_SEED_KINDS = ["post", "comment", "reply", "all"];
export const BOT_SEED_KIND_NAMES = { post: "发帖", comment: "评论", reply: "回复", all: "通用" };
const BOT_SPEECH_GAME_NAMES = {
  baccarat: "百家乐", dragonTiger: "龙虎斗", pilot: "CG飞行员",
  slots: "CJB电子", shannxi28: "shannxi28",
};
/** 网络用语润色词库（2026 流行语 + 常用梗；仅单词/短语，作变体润色植入）。 */
export const BOT_SLANG_WORDS = [
  "夯爆了", "夯", "不烧心", "爱你老己", "老己", "大结果", "严肃品鉴", "纯过日子",
  "不吃压力", "幸福者退让", "手搓", "中式DNA觉醒",
  "你就是怕我好起来了", "家人们谁懂啊", "破防了", "稳住别浪", "见好就收",
  "回血", "梭哈", "跟一手", "绝绝子", "yyds", "真香", "欧皇附体", "非酋本酋",
  "心态崩了", "蚌埠住了", "这波啊这波是", "懂的都懂", "下次一定", "垫刀",
  "攒人品", "笑死", "救命", "麻了", "离谱", "上头", "落袋为安", "先撤为敬",
  "贪了贪了", "打脸了", "预判", "起飞", "翻车", "守株待兔", "小注怡情",
];
export function botSpeechDefaultConfig() {
  return { seeds: [], bannedWords: [], slang: { enabled: true, intensity: 40, customWords: [], disabledWords: [] } };
}
function normalizeSeed(t) {
  const kind = BOT_SEED_KINDS.includes(t?.kind) ? t.kind : "post";
  return {
    id: String(t?.id || ""), kind,
    game: BOT_SPEECH_GAME_NAMES[t?.game] ? t.game : null,
    text: String(t?.text || "").trim().slice(0, 300),
    shot: t?.shot === true,
    weight: Math.max(0, Math.min(10, Math.round(Number(t?.weight ?? 5)) || 0)),
    enabled: t?.enabled !== false,
  };
}
export function normalizeBotSpeechConfig(input = {}) {
  const bannedWords = [...new Set((Array.isArray(input.bannedWords) ? input.bannedWords : [])
    .map((w) => String(w || "").trim()).filter(Boolean).slice(0, 200))];
  // 种子来源：新 seeds 优先；旧 custom 模板迁移为种子保留。旧 mode/占比/overrides 忽略。
  const rawSeeds = Array.isArray(input.seeds) ? input.seeds
    : (Array.isArray(input.custom) ? input.custom : []);
  const seeds = rawSeeds.slice(0, 500).map(normalizeSeed).filter((t) => t.id && t.text);
  const slangIn = (input.slang && typeof input.slang === "object") ? input.slang : {};
  const cleanWords = (arr) => [...new Set((Array.isArray(arr) ? arr : [])
    .map((w) => String(w || "").trim().slice(0, 30)).filter(Boolean).slice(0, 200))];
  return {
    seeds, bannedWords,
    slang: {
      enabled: slangIn.enabled !== false,
      intensity: Math.max(0, Math.min(100, Math.round(Number(slangIn.intensity ?? 40)) || 0)),
      customWords: cleanWords(slangIn.customWords),
      disabledWords: cleanWords(slangIn.disabledWords),
    },
  };
}
/** 当前生效润色词库：内置词库 − 后台停用词 + 后台自定义词。 */
export function botSlangLexicon(configInput = {}) {
  const config = normalizeBotSpeechConfig(configInput);
  const disabled = new Set(config.slang.disabledWords);
  return [...BOT_SLANG_WORDS.filter((w) => !disabled.has(w)), ...config.slang.customWords];
}
const BOT_SPEECH_CONTACT_RE = /(https?:\/\/|www\.|[a-z0-9-]{2,}\.(com|cn|net|org|io|xyz|top|vip|cc|me|site|online)\b|微信|wechat|vx[:：\s]|v信|qq[:：\s号]|telegram|电报|手机号|电话[:：]|二维码|扫码|加我|私聊|联系方式|\d{7,})/i;
export function botSpeechBannedHit(text, bannedWords = []) {
  const hay = String(text || "").toLowerCase().replace(/[\s\-_·.。,，!！?？]/g, "");
  for (const word of bannedWords || []) {
    const needle = String(word || "").toLowerCase().replace(/[\s\-_·.。,，!！?？]/g, "");
    if (needle && hay.includes(needle)) return String(word);
  }
  return null;
}
/** 种子校验：未知占位符/网址联系方式拦截；禁词命中返回 bannedHit（保存时自动停用）。 */
export function validateBotSpeechTemplate(text, bannedWords = []) {
  const clean = String(text || "").trim();
  if (!clean) return { ok: false, error: "种子信息不能为空" };
  if ([...clean].length > 300) return { ok: false, error: "种子信息最多 300 字" };
  const unknown = [...clean.matchAll(/\{([^{}]+)\}/g)]
    .map((m) => m[1].trim()).filter((name) => !BOT_SPEECH_PLACEHOLDERS.includes(name));
  if (unknown.length) {
    return { ok: false, error: `未知占位符 {${unknown[0]}}，可用：${BOT_SPEECH_PLACEHOLDERS.map((x) => `{${x}}`).join(" ")}`, unknown };
  }
  if (/[{}]/.test(clean.replace(/\{[^{}]+\}/g, ""))) {
    return { ok: false, error: "占位符大括号不完整，请写成 {amount} 形式" };
  }
  if (BOT_SPEECH_CONTACT_RE.test(clean)) {
    return { ok: false, error: "种子不能包含网址/联系方式（防引流），请删掉后再保存", contact: true };
  }
  return { ok: true, text: clean, bannedHit: botSpeechBannedHit(clean, bannedWords) };
}
/** 生效种子列表（标注禁词命中）；后台展示用。 */
export function botSpeechSeeds(configInput = {}) {
  const config = normalizeBotSpeechConfig(configInput);
  return config.seeds.map((t) => ({ ...t, bannedHit: botSpeechBannedHit(t.text, config.bannedWords) }));
}
function botSeedAvailable(config, kind) {
  const kinds = kind === "reply" ? ["reply", "comment", "all"] : [kind, "all"];
  return botSpeechSeeds(config).filter((t) =>
    kinds.includes(t.kind) && t.enabled && t.weight > 0 && !t.bannedHit
    && validateBotSpeechTemplate(t.text, []).ok);
}
function weightedPick(rng, items, weightOf) {
  const total = items.reduce((sum, x) => sum + Math.max(0, weightOf(x)), 0);
  if (!items.length || total <= 0) return null;
  let roll = rng() * total;
  for (const item of items) { roll -= Math.max(0, weightOf(item)); if (roll <= 0) return item; }
  return items[items.length - 1];
}
/** 按权重抽一条种子；无可用种子返回 null（调用方不发帖/评论）。 */
export function pickBotSeed(rng, configInput = {}, kind = "post") {
  return weightedPick(rng, botSeedAvailable(normalizeBotSpeechConfig(configInput), kind), (t) => t.weight);
}
export function hasBotSeed(configInput = {}, kind = "post") {
  return botSeedAvailable(normalizeBotSpeechConfig(configInput), kind).length > 0;
}
/* 同义/口语替换表（变体用，只换词不换意）。 */
const BOT_SYNONYMS = [
  ["今天", ["今晚", "今日", "这会儿"]], ["感觉", ["觉得", "总觉得", "说真的"]],
  ["真的", ["真", "确实", "属实"]], ["特别", ["格外", "贼", "超级"]],
  ["已经", ["都", "早就"]], ["还是", ["依然", "还是"]], ["可以", ["能", "可以"]],
  ["应该", ["该", "应该"]], ["兄弟", ["哥们", "家人们", "兄弟们"]],
  ["朋友", ["家人们", "朋友们"]], ["赚钱", ["赢钱", "搞钱", "回血"]],
  ["赢了", ["拿下了", "到手了", "赢麻了"]], ["输了", ["亏了", "被吃了", "翻车了"]],
  ["厉害", ["牛", "强", "夯"]], ["舒服", ["舒坦", "巴适", "得劲"]],
  ["开心", ["高兴", "乐呵", "美滋滋"]], ["倒霉", ["非酋", "点背", "倒霉透了"]],
  ["运气", ["手气", "运气"]], ["继续", ["接着", "继续"]], ["马上", ["立刻", "马上"]],
  ["一点", ["一丢丢", "一点点"]], ["很多", ["好多", "一大把"]],
  ["差一点", ["就差一点", "险些", "差点"]], ["没想到", ["谁能想到", "万万没想到"]],
  ["一起", ["一块儿", "一起"]], ["看看", ["瞅瞅", "瞧瞧", "看看"]],
  ["知道", ["懂", "知道"]], ["喜欢", ["爱", "稀罕", "喜欢"]],
];
const BOT_FILLERS = ["就是", "真的", "感觉", "说实话", "讲真", "有一说一"];
const BOT_OPENERS = ["哎", "害", "好家伙", "说真的", "家人们", "讲真", "有一说一"];
const BOT_PARTICLES = ["啊", "呀", "呢", "吧", "哦", "嘛"];
const BOT_EMOJIS = ["😂", "🙈", "🔥", "🍗", "😭", "👀", "💪", "🎉"];
function pickOf(rng, arr) { return arr[Math.floor(rng() * arr.length)]; }
/** 占位符渲染：金额/注额按作者 VIP 单注层，不越界。 */
export function renderBotSpeech(seed, profile, rng, opts = {}) {
  const [tierLo, tierHi] = botStakeTierYuan(profile);
  const amountYuan = opts.amountYuan ?? Math.round(
    Math.min(tierHi * 7, Math.max(tierLo * 2, tierHi * (1.2 + rng() * 4.5))) / 10) * 10;
  const stakeYuan = Math.round(botStakeCents(rng, profile) / 100);
  const game = opts.game || seed?.game || profile?.games?.[0] || "slots";
  const values = {
    amount: `¥${amountYuan}`, stake: `¥${stakeYuan}`,
    game: BOT_SPEECH_GAME_NAMES[game] || "游戏",
    multiple: (1.8 + rng() * 4).toFixed(2),
    vip: String(profile?.vip ?? 0), name: profile?.name || "",
    points: String(7 + Math.floor(rng() * 3)), points2: String(3 + Math.floor(rng() * 4)),
    sum: String(14 + Math.floor(rng() * 12)),
    days: String(Math.max(1, botJoinedDays(profile, opts.nowMs ?? Date.now()))),
    target: opts.targetName || "",
  };
  const text = String(seed?.text || seed || "")
    .replace(/\{(\w+)\}/g, (m, name) => (name in values ? values[name] : m));
  return { text, amountYuan, stakeYuan, game };
}
/**
 * 由种子生成近似变体：同义替换、语气词/标点变化、长短增删、网络用语概率润色。
 * opts.avoid: 近期已发文本集合（去重，连发不雷同）；opts.slangIntensity 覆盖配置。
 */
export function botSpeechVariant(seed, profile, rng, configInput = {}, opts = {}) {
  const config = normalizeBotSpeechConfig(configInput);
  const rendered = renderBotSpeech(seed, profile, rng, opts);
  let text = rendered.text.trim();
  // 同义替换（每处概率换，最多换 3 处，避免面目全非）。
  let swaps = 0;
  for (const [from, tos] of BOT_SYNONYMS) {
    if (swaps >= 3 || !text.includes(from)) continue;
    if (rng() < 0.55) { text = text.replace(from, pickOf(rng, tos)); swaps += 1; }
  }
  // 删冗余填充词 / 偶尔加填充词（长短变化）。
  if (rng() < 0.3) for (const f of BOT_FILLERS) if (text.includes(f) && rng() < 0.5) { text = text.replace(f, ""); break; }
  const isKeyword = [...text].length <= 10 && !/[，。！？、,.!?]/.test(text);
  // 开头语气词。
  if (rng() < 0.35 && !BOT_OPENERS.some((o) => text.startsWith(o))) {
    text = pickOf(rng, BOT_OPENERS) + (rng() < 0.6 ? "，" : "") + text;
  }
  // 网络用语润色：强度=植入概率%，不每条都塞；已含词库词则不再加。
  const intensity = opts.slangIntensity ?? (config.slang.enabled ? config.slang.intensity : 0);
  const lexicon = botSlangLexicon(config);
  if (lexicon.length && rng() * 100 < intensity && !lexicon.some((w) => text.includes(w))) {
    const word = pickOf(rng, lexicon);
    const style = rng();
    if (isKeyword || style < 0.55) text = `${text.replace(/[。！!？?]+$/, "")}，${word}`;
    else if (style < 0.8) text = `${word}，${text}`;
    else text = `${text.replace(/[。！!？?]+$/, "")}，${word}！`;
  } else if (isKeyword && rng() < 0.5) {
    text = `${text}，${pickOf(rng, BOT_FILLERS)}${pickOf(rng, ["得劲", "有说法", "舒服", "顺"])}`;
  }
  // 结尾语气词/标点/emoji 变化。
  const tail = rng();
  if (tail < 0.25 && !/[啊呀呢吧哦嘛！!？?。…]$/.test(text)) text += pickOf(rng, BOT_PARTICLES);
  else if (tail < 0.4) text = text.replace(/[。]$/, pickOf(rng, ["！", "…", "。", ""]));
  else if (tail < 0.5 && !/[！!]$/.test(text)) text += pickOf(rng, ["！", "！！", "…"]);
  if (rng() < 0.18 && ![...text].some((c) => BOT_EMOJIS.includes(c))) text += pickOf(rng, BOT_EMOJIS);
  text = text.replace(/，{2,}/g, "，").replace(/^，/, "").trim();
  return { ...rendered, text };
}
/** 生成一条不与 avoid 雷同的变体（最多重试 6 次，仍雷同返回最后一条）。 */
export function botSpeechVariantUnique(seed, profile, rng, configInput = {}, opts = {}) {
  const avoid = opts.avoid instanceof Set ? opts.avoid : new Set(opts.avoid || []);
  let out = null;
  for (let i = 0; i < 6; i += 1) {
    out = botSpeechVariant(seed, profile, rng, configInput, opts);
    if (!avoid.has(out.text)) break;
  }
  return out;
}
/** 后台预览：随机生成 count 条种子变体示例；无种子返回空数组。 */
export function botSpeechPreview(configInput = {}, kind = "post", count = 5, seed = "preview") {
  const config = normalizeBotSpeechConfig(configInput);
  const rng = botRng(`bot-seed-preview:${seed}:${kind}`);
  const out = []; const seen = new Set();
  for (let i = 0; i < Math.max(1, Math.min(10, count)); i += 1) {
    const author = botPoolSample(rng, 1)[0];
    const picked = pickBotSeed(rng, config, kind);
    if (!picked) break;
    const rendered = botSpeechVariantUnique(picked, author, rng, config, { avoid: seen });
    seen.add(rendered.text);
    out.push({
      seedId: picked.id, kind: picked.kind,
      botId: author.id, botName: author.name, avatar: author.avatar, vip: author.vip,
      game: rendered.game, shot: Boolean(picked.shot),
      amountYuan: rendered.amountYuan, text: rendered.text,
    });
  }
  return out;
}

const SHOT_TITLES = {
  baccarat: "百家乐 · 真人视讯", dragonTiger: "龙虎斗 · 真人视讯",
  pilot: "CG飞行员", slots: "CJB电子", shannxi28: "shannxi28",
};
const SHOT_FACES = {
  baccarat: ["🔴 庄 8点", "🔵 闲 6点", "K♠ 8♥  ·  9♦ 7♣"],
  dragonTiger: ["🐉 龙 K♠", "🐯 虎 9♥", "龙胜 · ×1.95"],
  pilot: ["✈️ 3.86x", "已跳伞提现", "曲线冲天"],
  slots: ["🀄 胡 ×16", "免费旋转", "连锁消除"],
  shannxi28: ["🎲 9+8+7=24", "大单", "开奖刮开"],
};

function svgEscape(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}
/** 游戏内截图风小图（SVG data URL，约1-2KB）：手机框+游戏画面+金额，与帖文一致。 */
export function botShotImage(game, amountYuan, rng) {
  const faces = SHOT_FACES[game] || SHOT_FACES.slots;
  const hue = ["#14532d", "#3b0764", "#0c2d48", "#4a0e18", "#134e4a"][Math.floor(rng() * 5)];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="360" height="450">`
    + `<rect width="360" height="450" rx="26" fill="${hue}"/>`
    + `<rect x="14" y="14" width="332" height="422" rx="20" fill="rgba(0,0,0,.35)"/>`
    + `<text x="180" y="58" font-size="21" fill="#ffd75e" text-anchor="middle" font-family="sans-serif" font-weight="bold">SSS娱乐 · ${svgEscape(SHOT_TITLES[game] || "游戏")}</text>`
    + `<text x="180" y="150" font-size="40" fill="#fff" text-anchor="middle" font-family="sans-serif" font-weight="bold">${svgEscape(faces[0])}</text>`
    + `<text x="180" y="212" font-size="30" fill="#e7e5e4" text-anchor="middle" font-family="sans-serif">${svgEscape(faces[1])}</text>`
    + `<text x="180" y="268" font-size="24" fill="#cbd5e1" text-anchor="middle" font-family="sans-serif">${svgEscape(faces[2])}</text>`
    + `<rect x="70" y="310" width="220" height="64" rx="32" fill="#b45309"/>`
    + `<text x="180" y="352" font-size="30" fill="#fff7ed" text-anchor="middle" font-family="sans-serif" font-weight="bold">+ ¥${amountYuan}</text>`
    + `<text x="180" y="412" font-size="16" fill="#a8a29e" text-anchor="middle" font-family="sans-serif">余额已到账 · SSS娱乐</text></svg>`;
  const bytes = new TextEncoder().encode(svg); let bin = ""; for (const byte of bytes) bin += String.fromCharCode(byte);
  return "data:image/svg+xml;base64," + btoa(bin);
}

/** 某时间槽的人机帖规格（确定性）：作者/文案/截图/计划时刻。
 *  speechConfig=后台种子配置；无发帖种子返回 null（不自动发帖）。 */
export function botStageSpec(slot, slotMs = BOT_STAGE_SLOT_MS, speechConfig = null) {
  const rng = botRng(`bot-stage:${slotMs}:${slot}`);
  const hour = shanghaiHour(slot * slotMs);
  let author = null;
  for (let k = 0; k < 40 && !author; k += 1) {
    const cand = botPoolSample(rng, 1)[0];
    if (inActiveWindow(cand, hour) || k > 24) author = cand;
  }
  const seed = pickBotSeed(rng, speechConfig || {}, "post");
  if (!seed) return null;
  const rendered = botSpeechVariant(seed, author, rng, speechConfig || {}, { nowMs: slot * slotMs });
  const game = rendered.game;
  return {
    slot,
    postId: `botpost:${slotMs}:${slot}`,
    author,
    game,
    seedId: seed.id,
    text: rendered.text,
    image: seed.shot ? botShotImage(game, rendered.amountYuan, rng) : null,
    amountYuan: rendered.amountYuan,
    // 槽内不规则时刻（避开整点）
    scheduledAt: slot * slotMs + Math.floor(slotMs * 0.08) + Math.floor(rng() * slotMs * 0.8),
  };
}

/** 评论变体抽一条（种子配置可控）；无评论种子返回 null。 */
export function botCommentText(rng, speechConfig = null, profile = null, opts = {}) {
  const seed = pickBotSeed(rng, speechConfig || {}, "comment");
  if (!seed) return null;
  const author = profile || botPoolSample(rng, 1)[0];
  return botSpeechVariantUnique(seed, author, rng, speechConfig || {}, opts).text;
}

/** 某帖的人机互动计划（确定性，无限池）：点赞5-60、评论2-15，
 *  activityScale=活跃度倍率（1=100%，0=无互动），延迟不规则。 */
export function botEngagementPlan(postId, authorId, activityScale = 1, speechConfig = null) {
  const scale = Math.max(0, Number(activityScale ?? 1));
  const rng = botRng(`bot-engage:${postId}:${Math.round(scale * 100)}`);
  if (scale <= 0) return { likes: [], comments: [] };
  const likeCount = Math.min(500, Math.round((5 + Math.pow(rng(), 1.4) * 55) * scale));
  const commentCount = Math.min(100, Math.round((2 + Math.pow(rng(), 1.3) * 13) * scale));
  const pool = botPoolSample(rng, likeCount + commentCount, authorId);
  const likes = pool.slice(0, likeCount).map((p) => ({
    bot: p, delayMs: 2 * 60000 + Math.floor(Math.pow(rng(), 1.6) * 4 * 3600000),
  }));
  const commenters = hasBotSeed(speechConfig || {}, "comment")
    ? pool.slice(likeCount, likeCount + commentCount) : [];
  const seenTexts = new Set();
  const comments = commenters.map((p, idx) => {
    let delayMs = 5 * 60000 + Math.floor(Math.pow(rng(), 1.4) * 6 * 3600000);
    let text = botCommentText(rng, speechConfig, p, { avoid: seenTexts });
    // 互相回复成串：约45%回复前面某条评论（@对方），延迟排在其后。
    if (idx > 0 && rng() < 0.45) {
      const targetIdx = Math.floor(rng() * idx);
      const target = commenters[targetIdx];
      const replySeed = pickBotSeed(rng, speechConfig || {}, "reply");
      if (replySeed) {
        const replyText = botSpeechVariantUnique(replySeed, p, rng, speechConfig || {},
          { targetName: target.name, avoid: seenTexts }).text;
        text = replyText.includes(`@${target.name}`) ? replyText : `@${target.name} ${replyText}`;
      }
      delayMs = Math.max(delayMs, 12 * 60000 + targetIdx * 7 * 60000 + Math.floor(rng() * 50 * 60000));
    }
    seenTexts.add(text);
    return { bot: p, delayMs, text };
  }).filter((c) => c.text);
  return { likes, comments };
}
