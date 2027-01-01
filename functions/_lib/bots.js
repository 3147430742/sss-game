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

/* ---------- 人机言论库（bot-speech 后台可控） ----------
   分类：发帖六类（晒单/吐槽/求带/路子讨论/首充活动/日常）+ 评论 + 回复串。
   模板支持占位符 {amount}{stake}{game}{multiple}{vip}{name}{points}{points2}{days}{target}，
   金额按作者 VIP 单注层生成（约2-7倍单注，VIP0不晒五位数），自定义模板同样不越界。
   后台配置（模式/分类占比/权重/启停/自定义/禁词）存 DB，见 shared.js bot_speech_v1；
   本文件只放内置模板与纯函数（校验/抽样/渲染），玩家端不下发模板库。 */
export const BOT_SPEECH_POST_CATEGORIES = ["showoff", "complain", "help", "road", "promo", "daily"];
export const BOT_SPEECH_CATEGORY_NAMES = {
  showoff: "晒单", complain: "吐槽", help: "求带", road: "路子讨论",
  promo: "首充活动", daily: "日常", comment: "评论", reply: "回复串",
};
export const BOT_SPEECH_PLACEHOLDERS = ["amount", "stake", "game", "multiple", "vip", "name", "points", "points2", "sum", "days", "target"];
export const BOT_SPEECH_MODES = ["mixed", "custom", "builtin"];
export const BOT_SPEECH_DEFAULT_CATEGORY_WEIGHTS = {
  showoff: 30, complain: 15, help: 10, road: 20, promo: 10, daily: 15,
};
const BOT_SPEECH_GAME_NAMES = {
  baccarat: "百家乐", dragonTiger: "龙虎斗", pilot: "CG飞行员",
  slots: "CJB电子", shannxi28: "shannxi28",
};

function speechTpl(id, kind, category, game, text, shot = false) {
  return { id, kind, category, game, text, shot, source: "builtin", weight: 5, enabled: true };
}
export const BOT_SPEECH_BUILTIN = [
  // 晒单
  speechTpl("builtin:post:showoff:1", "post", "showoff", "baccarat", "百家乐这把庄{points}点压闲{points2}点，差点没敢看🙈 {amount}到手", true),
  speechTpl("builtin:post:showoff:2", "post", "showoff", "dragonTiger", "龙虎连开三把龙了，第四把我还跟龙，{amount}到手", true),
  speechTpl("builtin:post:showoff:3", "post", "showoff", "pilot", "飞行员{multiple}倍跳的，再贪一秒就爆了…落袋{amount}", true),
  speechTpl("builtin:post:showoff:4", "post", "showoff", "slots", "麻将夺宝免费旋转最后一把翻倍，{amount}，截图留念", true),
  speechTpl("builtin:post:showoff:5", "post", "showoff", "shannxi28", "28这期开{sum}，我压的大单，{amount}小赚", true),
  speechTpl("builtin:post:showoff:6", "post", "showoff", "slots", "黑帮风云金框连变两个百搭，{amount}，这游戏上头", true),
  speechTpl("builtin:post:showoff:7", "post", "showoff", "baccarat", "闲对子中了！{amount}，对子这东西真看命", true),
  speechTpl("builtin:post:showoff:8", "post", "showoff", "shannxi28", "豹子！！！{amount}，守株待兔成功，今晚加鸡腿🍗", true),
  speechTpl("builtin:post:showoff:9", "post", "showoff", "dragonTiger", "和局赔8倍我中了！！{amount}，小注怡情大注伤身啊", true),
  speechTpl("builtin:post:showoff:10", "post", "showoff", "slots", "NEON免费旋转连追加，{amount}，这波不亏", true),
  speechTpl("builtin:post:showoff:11", "post", "showoff", "baccarat", "跟庄跟了十把，{amount}，长庄就是香", true),
  speechTpl("builtin:post:showoff:12", "post", "showoff", "pilot", "{multiple}倍跳伞，{amount}，再贪就爆，见好就收", true),
  speechTpl("builtin:post:showoff:13", "post", "showoff", "dragonTiger", "龙K虎Q，险胜！{amount}，差一点就没了", true),
  speechTpl("builtin:post:showoff:14", "post", "showoff", "pilot", "小注滚雪球滚到{amount}，飞行员还是稳扎稳打好", true),
  speechTpl("builtin:post:showoff:15", "post", "showoff", "shannxi28", "守小双守了八期终于来了，{amount}，守号还是有用的", true),
  speechTpl("builtin:post:showoff:16", "post", "showoff", "baccarat", "家人们谁懂啊，闲补牌补出个8点，{amount}直接起飞", true),
  speechTpl("builtin:post:showoff:17", "post", "showoff", "dragonTiger", "这把稳了我说啥来着，龙直接压过去，{amount}到手", true),
  speechTpl("builtin:post:showoff:18", "post", "showoff", "pilot", "{multiple}倍我跑了家人们，再贪真要原地爆炸，{amount}落袋", true),
  speechTpl("builtin:post:showoff:19", "post", "showoff", "slots", "绝绝子，免费旋转最后一把给我翻这么大，{amount}", true),
  speechTpl("builtin:post:showoff:20", "post", "showoff", "shannxi28", "开{sum}！！守了半天总算等到，{amount}，蚌埠住了", true),
  speechTpl("builtin:post:showoff:21", "post", "showoff", "baccarat", "欧皇附体了今天，对子连着来，{amount}，先撤为敬", true),
  speechTpl("builtin:post:showoff:22", "post", "showoff", "dragonTiger", "你就是怕我好起来了是吧，虎K直接拿下，{amount}", true),
  speechTpl("builtin:post:showoff:23", "post", "showoff", "slots", "垫了这么多把总算垫出来了，{amount}，攒人品有用啊", true),
  speechTpl("builtin:post:showoff:24", "post", "showoff", "pilot", "手抖点早了…结果刚好躲过爆点，{amount}，笑死", true),
  speechTpl("builtin:post:showoff:25", "post", "showoff", "baccarat", "反手一个闲，{amount}，这波啊这波是预判", true),
  speechTpl("builtin:post:showoff:26", "post", "showoff", "shannxi28", "小双又来了，{amount}，懂的都懂不多说了", true),
  speechTpl("builtin:post:showoff:27", "post", "showoff", "slots", "金框变百搭那一刻我直接站起来了，{amount}", true),
  speechTpl("builtin:post:showoff:28", "post", "showoff", "dragonTiger", "跟一手龙，{amount}，稳住别浪先落袋", true),
  speechTpl("builtin:post:showoff:29", "post", "showoff", "baccarat", "庄{points}点闲{points2}点，差一点就翻车，{amount}险胜", true),
  speechTpl("builtin:post:showoff:30", "post", "showoff", "pilot", "滚雪球滚起来了，{amount}，今天手感yyds", true),
  speechTpl("builtin:post:showoff:31", "post", "showoff", "slots", "保底都给我保出花来了，{amount}，真香", true),
  // 吐槽
  speechTpl("builtin:post:complain:1", "post", "complain", "pilot", "飞行员连爆两次1.0x，心态崩了，先歇会儿喝口水"),
  speechTpl("builtin:post:complain:2", "post", "complain", "slots", "NEON免费旋转8次只给这么点？？下次再战"),
  speechTpl("builtin:post:complain:3", "post", "complain", "dragonTiger", "刚被虎连吃三把，换龙试试，玄学换边"),
  speechTpl("builtin:post:complain:4", "post", "complain", "pilot", "连爆三把1.0x我先撤了，明天再战"),
  speechTpl("builtin:post:complain:5", "post", "complain", "baccarat", "输了就想翻本，赢了就想再赢，说的是不是你😂"),
  speechTpl("builtin:post:complain:6", "post", "complain", "baccarat", "天牌9点！庄闲都9点和局，注退回来了，虚惊一场"),
  speechTpl("builtin:post:complain:7", "post", "complain", "slots", "麻将夺宝金牌连变百搭那一下太爽了，可惜没截图"),
  speechTpl("builtin:post:complain:8", "post", "complain", "pilot", "救命，刚跳就起飞，刚贪就爆，针对我是吧"),
  speechTpl("builtin:post:complain:9", "post", "complain", "baccarat", "破防了家人们，庄8点闲9点，我押的庄…"),
  speechTpl("builtin:post:complain:10", "post", "complain", "dragonTiger", "麻了，连开五把虎我连跟五把龙，我真服了"),
  speechTpl("builtin:post:complain:11", "post", "complain", "slots", "免费旋转转了个寂寞，贪了贪了，早该收"),
  speechTpl("builtin:post:complain:12", "post", "complain", "shannxi28", "差一点就中了，就差一个数，心态崩了啊"),
  speechTpl("builtin:post:complain:13", "post", "complain", "pilot", "flag刚立完说这把稳了，反手1.0x，打脸了"),
  speechTpl("builtin:post:complain:14", "post", "complain", "baccarat", "非酋本酋实锤，对子守一晚上影子都没有"),
  speechTpl("builtin:post:complain:15", "post", "complain", "dragonTiger", "你就是怕我好起来了，连吃我三把"),
  speechTpl("builtin:post:complain:16", "post", "complain", "slots", "垫刀垫了一晚上，刀刀垫在自己身上，离谱"),
  speechTpl("builtin:post:complain:17", "post", "complain", "pilot", "手抖了点错注…算了不说了先撤"),
  speechTpl("builtin:post:complain:18", "post", "complain", "baccarat", "这牌发的，闲{points}点还能补成{points2}点？？我直接裂开"),
  speechTpl("builtin:post:complain:19", "post", "complain", "shannxi28", "守极小守到怀疑人生，下次一定（不是）"),
  speechTpl("builtin:post:complain:20", "post", "complain", "dragonTiger", "见好就收四个字我是一个没做到，麻了"),
  speechTpl("builtin:post:complain:22", "post", "complain", "pilot", "不说了，天台的风我先不吹了，撤了撤了"),
  speechTpl("builtin:post:complain:21", "post", "complain", "slots", "攒人品攒了三天，一把全还回去了，蚌埠住了"),
  // 求带
  speechTpl("builtin:post:help:1", "post", "help", "dragonTiger", "龙虎路子看不懂了，有没有大佬带带，跟着小注玩玩"),
  speechTpl("builtin:post:help:2", "post", "help", "baccarat", "求带！百家乐新手，只会押庄闲，路单怎么看啊"),
  speechTpl("builtin:post:help:3", "post", "help", "baccarat", "百家乐长闲之后一般接啥？在线等，急"),
  speechTpl("builtin:post:help:4", "post", "help", "shannxi28", "28极小好久没出了，守了十期了，有一起守的吗"),
  speechTpl("builtin:post:help:5", "post", "help", "pilot", "飞行员自动提现设几倍合适啊，我手抖设{multiple}倍"),
  speechTpl("builtin:post:help:6", "post", "help", "baccarat", "家人们，百家乐连开闲之后你们一般咋打啊，在线等"),
  speechTpl("builtin:post:help:7", "post", "help", "dragonTiger", "求带求带，龙虎我只会无脑跟龙，有没有稳一点的打法"),
  speechTpl("builtin:post:help:8", "post", "help", "pilot", "飞行员你们都设几倍跑啊，我一贪就爆，救命"),
  speechTpl("builtin:post:help:9", "post", "help", "slots", "麻将夺宝买免费划算还是等自然出啊，纠结半天了"),
  speechTpl("builtin:post:help:10", "post", "help", "shannxi28", "28守号到底有没有用啊，守了十几期了家人们"),
  speechTpl("builtin:post:help:11", "post", "help", "baccarat", "路单这个大眼仔咋看的，看不懂一点"),
  speechTpl("builtin:post:help:12", "post", "help", "dragonTiger", "和局好久没出了，能不能小注蹲一手"),
  speechTpl("builtin:post:help:13", "post", "help", "pilot", "自动提现设{multiple}倍会不会太贪啊，手抖星人求建议"),
  speechTpl("builtin:post:help:14", "post", "help", "slots", "黑帮风云金框一般几把出一个啊，我转半天了"),
  speechTpl("builtin:post:help:15", "post", "help", "baccarat", "新手只敢押{stake}，跟庄走稳不稳啊"),
  // 路子讨论
  speechTpl("builtin:post:road:1", "post", "road", "baccarat", "百家乐路单看着像要长庄，今晚跟庄走，有一起的吗"),
  speechTpl("builtin:post:road:2", "post", "road", "dragonTiger", "龙虎和局刚开完，下一把大概率不和了吧，我压龙虎各一份"),
  speechTpl("builtin:post:road:3", "post", "road", "shannxi28", "极大极小好久没出了，今晚蹲一波，有一起守的吗"),
  speechTpl("builtin:post:road:4", "post", "road", "shannxi28", "色波红波连开，{amount}，波色这东西真有规律？", true),
  speechTpl("builtin:post:road:5", "post", "road", "baccarat", "闲{points}点补牌补成{points2}点反杀庄，这牌看得我心脏疼", true),
  speechTpl("builtin:post:road:6", "post", "road", "pilot", "谁跟我一样自动提现设2倍的，手抖星人福音"),
  speechTpl("builtin:post:road:7", "post", "road", "shannxi28", "28开奖刮开那一下最刺激，刮一半就知道中没中"),
  speechTpl("builtin:post:road:8", "post", "road", "baccarat", "庄闲都开对子这局我只押了对子，{amount}，今晚手气在对子上", true),
  speechTpl("builtin:post:road:9", "post", "road", "baccarat", "这路子看着要长闲了，我先跟两把看看，别上头"),
  speechTpl("builtin:post:road:10", "post", "road", "dragonTiger", "龙虎单跳了好几把了，下一把我反手压虎"),
  speechTpl("builtin:post:road:11", "post", "road", "shannxi28", "大单连着出，这波是不是要转小了，懂的都懂"),
  speechTpl("builtin:post:road:12", "post", "road", "pilot", "刚连爆三次1.0x，后面大概率要出高倍了吧（玄学）"),
  speechTpl("builtin:post:road:13", "post", "road", "baccarat", "庄闲交替得这么整齐，这路我跟定了，小注"),
  speechTpl("builtin:post:road:14", "post", "road", "dragonTiger", "和局刚出完，短期应该不会再和了，我压龙虎"),
  speechTpl("builtin:post:road:15", "post", "road", "shannxi28", "{sum}这个数最近热得很，我继续守"),
  speechTpl("builtin:post:road:16", "post", "road", "slots", "电子这东西没路子，纯看脸，别想太多家人们"),
  speechTpl("builtin:post:road:17", "post", "road", "baccarat", "对子好久没出了，垫一手小注蹲蹲"),
  speechTpl("builtin:post:road:18", "post", "road", "pilot", "2倍跑最稳，贪高倍的十个九个爆，不信你看"),
  speechTpl("builtin:post:road:19", "post", "road", "dragonTiger", "虎连开三把了，第四把我还跟虎，顺势而为"),
  speechTpl("builtin:post:road:20", "post", "road", "shannxi28", "色波绿波冷了好久，该回暖了吧"),
  // 首充活动
  speechTpl("builtin:post:promo:1", "post", "promo", "slots", "首充到账了，送的也到了，今晚电子走起🎰"),
  speechTpl("builtin:post:promo:2", "post", "promo", "slots", "返水到账了，每天都有，积少成多"),
  speechTpl("builtin:post:promo:3", "post", "promo", "baccarat", "注册没几天首充每100送18，薅到了，{amount}小赚", true),
  speechTpl("builtin:post:promo:4", "post", "promo", "dragonTiger", "签到领的到账了，白嫖的快乐谁懂"),
  speechTpl("builtin:post:promo:5", "post", "promo", "pilot", "邀请好友的奖励到了，合营返水真香"),
  speechTpl("builtin:post:promo:6", "post", "promo", "slots", "首充送的18%到了，真香，今晚电子走起"),
  speechTpl("builtin:post:promo:7", "post", "promo", "dragonTiger", "签到第7天那个18.8我拿到了，家人们别断签啊"),
  speechTpl("builtin:post:promo:8", "post", "promo", "baccarat", "返水又到账了，每天薅一点，积少成多"),
  speechTpl("builtin:post:promo:9", "post", "promo", "pilot", "邀请朋友一起玩还有返水，这波不亏"),
  speechTpl("builtin:post:promo:10", "post", "promo", "shannxi28", "首充每100多送18，薅完就跑（不是）"),
  speechTpl("builtin:post:promo:11", "post", "promo", "slots", "签到连着签奖励越来越大，第7天最香，冲"),
  speechTpl("builtin:post:promo:12", "post", "promo", "baccarat", "活动送的都到账了，白嫖使我快乐"),
  speechTpl("builtin:post:promo:13", "post", "promo", "dragonTiger", "58扶持领到了，回血一波，感谢大哥带"),
  speechTpl("builtin:post:promo:14", "post", "promo", "pilot", "首充赠送打够流水就能兑，慢慢打不急"),
  speechTpl("builtin:post:promo:15", "post", "promo", "slots", "开业活动这波力度可以，家人们懂的都懂"),
  // 日常
  speechTpl("builtin:post:daily:1", "post", "daily", "dragonTiger", "刚充的又回本了，见好就收，今天到此为止✌️"),
  speechTpl("builtin:post:daily:2", "post", "daily", "dragonTiger", "晚间场人真多，总注都堆起来了，跟着大部队走"),
  speechTpl("builtin:post:daily:3", "post", "daily", "slots", "黑帮风云倍数球叠到{amount}，截图纪念一下", true),
  speechTpl("builtin:post:daily:4", "post", "daily", "pilot", "自动提现设{multiple}倍真香，不用手抖了"),
  speechTpl("builtin:post:daily:5", "post", "daily", "baccarat", "玩了{days}天了，VIP{vip}，小注怡情最舒服"),
  speechTpl("builtin:post:daily:6", "post", "daily", "shannxi28", "开{sum}大单，我押对了，{amount}到手，今晚收工", true),
  speechTpl("builtin:post:daily:7", "post", "daily", "baccarat", "回血了回血了，今天见好就收，撤"),
  speechTpl("builtin:post:daily:8", "post", "daily", "dragonTiger", "晚间场就是热闹，跟着大部队小注玩玩"),
  speechTpl("builtin:post:daily:9", "post", "daily", "pilot", "今天手感不错，小赚就跑，不贪"),
  speechTpl("builtin:post:daily:10", "post", "daily", "slots", "转电子转到手酸，先歇会儿喝口水"),
  speechTpl("builtin:post:daily:11", "post", "daily", "shannxi28", "守号守到现在，总算回本了，麻了"),
  speechTpl("builtin:post:daily:12", "post", "daily", "baccarat", "玩了{days}天VIP{vip}了，小注怡情最舒服"),
  speechTpl("builtin:post:daily:13", "post", "daily", "dragonTiger", "刚回本路过，沾沾喜气，今天到此为止"),
  speechTpl("builtin:post:daily:14", "post", "daily", "pilot", "自动提现真香，手抖星人狂喜"),
  speechTpl("builtin:post:daily:15", "post", "daily", "slots", "今晚运气一般，明天再战，下次一定"),
  speechTpl("builtin:post:daily:16", "post", "daily", "baccarat", "稳住别浪，赢一点就撤，这是我最后的倔强"),
  speechTpl("builtin:post:daily:17", "post", "daily", "dragonTiger", "半夜场人还这么多，大家都不睡的吗笑死"),
  speechTpl("builtin:post:daily:18", "post", "daily", "shannxi28", "开{sum}，没中，算了收工睡觉"),
  // 评论
  ...[
    "羡慕了，我刚被收割😂", "这把我也跟了，小赚", "路单看着不错，下一把我也上",
    "见好就收啊兄弟", "运气来了挡不住", "我守对子守一晚上了还没出",
    "截图为证，确实牛", "这倍数我不敢贪，2倍我就跑", "今晚庄家手气一般，可以打",
    "刚回本路过，沾沾喜气🍀", "别上头，赢了就撤", "这期我反着买，看看谁对",
    "大佬带带我", "我上次也是这么赢的，然后全还回去了🤣", "稳住，别浪",
    "这手牌绝了", "半夜场就是刺激", "小注怡情，跟着玩玩",
    "{amount}到手可以啊，我跟一注{stake}试试", "VIP{vip}大佬就是稳",
      "666这把",
    "牛啊兄弟",
    "家人们谁懂啊我刚反着买",
    "绝绝子",
    "破防了，我没跟",
    "这把稳了",
    "跟一手跟一手",
    "稳住别浪啊",
    "见好就收见好就收",
    "贪了贪了快跑",
    "笑死我刚也中了",
    "救命这牌",
    "离谱，这都能翻",
    "欧皇附体了你",
    "非酋路过沾沾喜气",
    "反手一个赞",
    "直接起飞了这波",
    "麻了，我守了一晚上",
    "蚌埠住了哈哈哈",
    "手抖了没跟上，亏死",
    "差一点我就跟了",
    "懂的都懂",
    "真香，我也去试试",
    "yyds这手气",
    "回血了兄弟恭喜",
    "垫刀垫出效果了",
    "攒人品有用啊",
    "flag别乱立啊哈哈",
    "下次一定带我",
    "这波啊这波是高手",
    "别梭哈啊兄弟稳住",
    "梭哈是不可能梭哈的",
].map((text, i) => speechTpl(`builtin:comment:${i + 1}`, "comment", "comment", null, text)),
  // 回复串
  ...[
    "说得对，我也这么觉得", "哈哈同感", "+1，刚我也跟了", "别上头啊兄弟",
    "这把我站你这边", "学到了，下把试试", "我上次跟你反着来输了，这次跟你",
    "稳住，下一把见分晓",
      "哈哈哈同感",
    "你就是怕我好起来了是吧",
    "稳了稳了",
    "别浪别浪",
    "跟了跟了",
    "笑死",
    "确实离谱",
    "我也麻了",
    "见好就收啊",
    "贪了就没了",
    "666",
    "牛的",
    "破防了别说了",
    "下次一定",
    "真香警告",
    "打脸来得太快",
    "欧皇本皇",
    "非酋抱抱",
    "懂的都懂不多说",
    "救命哈哈哈",
].map((text, i) => speechTpl(`builtin:reply:${i + 1}`, "reply", "reply", null, text)),
];

/** 言论库默认配置（后台未保存时）。 */
export function botSpeechDefaultConfig() {
  return {
    mode: "mixed",
    categoryWeights: { ...BOT_SPEECH_DEFAULT_CATEGORY_WEIGHTS },
    bannedWords: [],
    overrides: {},
    custom: [],
  };
}
export function normalizeBotSpeechConfig(input = {}) {
  const base = botSpeechDefaultConfig();
  const mode = BOT_SPEECH_MODES.includes(input.mode) ? input.mode : base.mode;
  const categoryWeights = {};
  for (const c of BOT_SPEECH_POST_CATEGORIES) {
    const n = Number(input.categoryWeights?.[c] ?? base.categoryWeights[c]);
    categoryWeights[c] = Number.isFinite(n) ? Math.max(0, Math.min(100, Math.round(n))) : base.categoryWeights[c];
  }
  const bannedWords = [...new Set((Array.isArray(input.bannedWords) ? input.bannedWords : [])
    .map((w) => String(w || "").trim()).filter(Boolean).slice(0, 200))];
  const overrides = {};
  if (input.overrides && typeof input.overrides === "object") {
    for (const [id, ov] of Object.entries(input.overrides).slice(0, 300)) {
      if (!ov || typeof ov !== "object") continue;
      overrides[String(id)] = {
        enabled: ov.enabled !== false,
        weight: Math.max(0, Math.min(10, Math.round(Number(ov.weight ?? 5)) || 0)),
        ...(typeof ov.text === "string" && ov.text.trim() ? { text: ov.text.trim().slice(0, 300) } : {}),
      };
    }
  }
  const custom = (Array.isArray(input.custom) ? input.custom : []).slice(0, 500).map((t) => ({
    id: String(t.id || ""), kind: ["post", "comment", "reply"].includes(t.kind) ? t.kind : "post",
    category: t.kind === "comment" ? "comment" : t.kind === "reply" ? "reply"
      : (BOT_SPEECH_POST_CATEGORIES.includes(t.category) ? t.category : "daily"),
    game: BOT_SPEECH_GAME_NAMES[t.game] ? t.game : null,
    text: String(t.text || "").trim().slice(0, 300),
    shot: t.shot === true,
    source: "custom",
    weight: Math.max(0, Math.min(10, Math.round(Number(t.weight ?? 5)) || 0)),
    enabled: t.enabled !== false,
  })).filter((t) => t.id && t.text);
  return { mode, categoryWeights, bannedWords, overrides, custom };
}

const BOT_SPEECH_CONTACT_RE = /(https?:\/\/|www\.|[a-z0-9-]{2,}\.(com|cn|net|org|io|xyz|top|vip|cc|me|site|online)|微信|wechat|vx[:：\s]|v信|qq[:：\s号]|telegram|电报|手机号|电话[:：]|二维码|扫码|加我|私聊|联系方式|\d{7,})/i;
export function botSpeechBannedHit(text, bannedWords = []) {
  const hay = String(text || "").toLowerCase().replace(/[\s\-_·.。,，!！?？]/g, "");
  for (const word of bannedWords || []) {
    const needle = String(word || "").toLowerCase().replace(/[\s\-_·.。,，!！?？]/g, "");
    if (needle && hay.includes(needle)) return String(word);
  }
  return null;
}
/** 模板校验：未知占位符/网址联系方式拦截；禁词命中返回 bannedHit（保存时自动停用）。 */
export function validateBotSpeechTemplate(text, bannedWords = []) {
  const clean = String(text || "").trim();
  if (!clean) return { ok: false, error: "模板不能为空" };
  if ([...clean].length > 300) return { ok: false, error: "模板最多 300 字" };
  const unknown = [...clean.matchAll(/\{([^{}]+)\}/g)]
    .map((m) => m[1].trim()).filter((name) => !BOT_SPEECH_PLACEHOLDERS.includes(name));
  if (unknown.length) {
    return { ok: false, error: `未知占位符 {${unknown[0]}}，可用：${BOT_SPEECH_PLACEHOLDERS.map((x) => `{${x}}`).join(" ")}`, unknown };
  }
  if (/[{}]/.test(clean.replace(/\{[^{}]+\}/g, ""))) {
    return { ok: false, error: "占位符大括号不完整，请写成 {amount} 形式" };
  }
  if (BOT_SPEECH_CONTACT_RE.test(clean)) {
    return { ok: false, error: "模板不能包含网址/联系方式（防引流），请删掉后再保存", contact: true };
  }
  return { ok: true, text: clean, bannedHit: botSpeechBannedHit(clean, bannedWords) };
}

/** 生效模板列表（内置+override+自定义，标注禁词命中）；后台展示与生成共用。 */
export function botSpeechEffectiveTemplates(configInput = {}) {
  const config = normalizeBotSpeechConfig(configInput);
  const builtin = BOT_SPEECH_BUILTIN.map((t) => {
    const ov = config.overrides[t.id];
    const merged = ov ? { ...t, enabled: ov.enabled, weight: ov.weight, text: ov.text || t.text, edited: Boolean(ov.text) } : { ...t };
    return { ...merged, bannedHit: botSpeechBannedHit(merged.text, config.bannedWords) };
  });
  const custom = config.custom.map((t) => ({ ...t, bannedHit: botSpeechBannedHit(t.text, config.bannedWords) }));
  return [...builtin, ...custom];
}
function botSpeechAvailable(config, kind, category = null) {
  return botSpeechEffectiveTemplates(config).filter((t) =>
    t.kind === kind
    && (category ? t.category === category : true)
    && t.enabled && t.weight > 0 && !t.bannedHit
    && (config.mode === "mixed" || t.source === config.mode)
    && validateBotSpeechTemplate(t.text, []).ok);
}
function weightedPick(rng, items, weightOf) {
  const total = items.reduce((sum, x) => sum + Math.max(0, weightOf(x)), 0);
  if (!items.length || total <= 0) return null;
  let roll = rng() * total;
  for (const item of items) { roll -= Math.max(0, weightOf(item)); if (roll <= 0) return item; }
  return items[items.length - 1];
}
/** 按模式/分类占比/权重抽一条模板；指定 category 时只抽该类。无可用返回 null。 */
export function pickBotSpeechTemplate(rng, configInput = {}, kind = "post", category = null) {
  const config = normalizeBotSpeechConfig(configInput);
  if (kind === "post" && !category) {
    const cats = BOT_SPEECH_POST_CATEGORIES
      .map((c) => ({ c, w: config.categoryWeights[c] || 0, n: botSpeechAvailable(config, "post", c).length }))
      .filter((x) => x.w > 0 && x.n > 0);
    const pickedCat = weightedPick(rng, cats, (x) => x.w);
    if (!pickedCat) return null;
    category = pickedCat.c;
  }
  return weightedPick(rng, botSpeechAvailable(config, kind, category), (t) => t.weight);
}

/** 渲染模板：金额/注额按作者 VIP 单注层（晒单约2-7倍单注），不越界。 */
export function renderBotSpeech(template, profile, rng, opts = {}) {
  const [tierLo, tierHi] = botStakeTierYuan(profile);
  const amountYuan = opts.amountYuan ?? Math.round(
    Math.min(tierHi * 7, Math.max(tierLo * 2, tierHi * (1.2 + rng() * 4.5))) / 10) * 10;
  const stakeYuan = Math.round(botStakeCents(rng, profile) / 100);
  const game = opts.game || template?.game || profile?.games?.[0] || "slots";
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
  const text = String(template?.text || template || "")
    .replace(/\{(\w+)\}/g, (m, name) => (name in values ? values[name] : m));
  return { text, amountYuan, stakeYuan, game };
}
/** 后台预览：随机生成 count 条示例（作者随机人机，金额 VIP 对应）。 */
export function botSpeechPreview(configInput = {}, kind = "post", category = null, count = 5, seed = "preview") {
  const config = normalizeBotSpeechConfig(configInput);
  const rng = botRng(`bot-speech-preview:${seed}:${kind}:${category || ""}`);
  const out = [];
  for (let i = 0; i < Math.max(1, Math.min(10, count)); i += 1) {
    const author = botPoolSample(rng, 1)[0];
    const template = pickBotSpeechTemplate(rng, config, kind, category);
    if (!template) break;
    const rendered = renderBotSpeech(template, author, rng);
    out.push({
      templateId: template.id, category: template.category, source: template.source,
      botId: author.id, botName: author.name, avatar: author.avatar, vip: author.vip,
      game: rendered.game, shot: Boolean(template.shot),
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
 *  speechConfig=后台言论库配置（模式/分类占比/权重/禁词），不传用内置默认。 */
export function botStageSpec(slot, slotMs = BOT_STAGE_SLOT_MS, speechConfig = null) {
  const rng = botRng(`bot-stage:${slotMs}:${slot}`);
  const hour = shanghaiHour(slot * slotMs);
  let author = null;
  for (let k = 0; k < 40 && !author; k += 1) {
    const cand = botPoolSample(rng, 1)[0];
    if (inActiveWindow(cand, hour) || k > 24) author = cand;
  }
  const template = pickBotSpeechTemplate(rng, speechConfig || {}, "post")
    || BOT_SPEECH_BUILTIN[0];
  const rendered = renderBotSpeech(template, author, rng, { nowMs: slot * slotMs });
  const game = rendered.game;
  return {
    slot,
    postId: `botpost:${slotMs}:${slot}`,
    author,
    game,
    category: template.category,
    templateId: template.id,
    text: rendered.text,
    image: template.shot ? botShotImage(game, rendered.amountYuan, rng) : null,
    amountYuan: rendered.amountYuan,
    // 槽内不规则时刻（避开整点）
    scheduledAt: slot * slotMs + Math.floor(slotMs * 0.08) + Math.floor(rng() * slotMs * 0.8),
  };
}

/** 评论模板抽一条（言论库配置可控；profile 用于金额 VIP 对应）。 */
export function botCommentText(rng, speechConfig = null, profile = null) {
  const template = pickBotSpeechTemplate(rng, speechConfig || {}, "comment");
  if (!template) return "稳住，别浪";
  const author = profile || botPoolSample(rng, 1)[0];
  return renderBotSpeech(template, author, rng).text;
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
  const commenters = pool.slice(likeCount, likeCount + commentCount);
  const comments = commenters.map((p, idx) => {
    let delayMs = 5 * 60000 + Math.floor(Math.pow(rng(), 1.4) * 6 * 3600000);
    let text = botCommentText(rng, speechConfig, p);
    // 互相回复成串：约45%回复前面某条评论（@对方），延迟排在其后。
    if (idx > 0 && rng() < 0.45) {
      const targetIdx = Math.floor(rng() * idx);
      const target = commenters[targetIdx];
      const replyTpl = pickBotSpeechTemplate(rng, speechConfig || {}, "reply");
      const replyText = replyTpl
        ? renderBotSpeech(replyTpl, p, rng, { targetName: target.name }).text
        : "说得对，我也这么觉得";
      text = replyText.includes(`@${target.name}`) ? replyText : `@${target.name} ${replyText}`;
      delayMs = Math.max(delayMs, 12 * 60000 + targetIdx * 7 * 60000 + Math.floor(rng() * 50 * 60000));
    }
    return { bot: p, delayMs, text };
  });
  return { likes, comments };
}
