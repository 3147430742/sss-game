// SSS娱乐伪真人人机（只展示，永不入账）。
// 统一档案池：同一人机跨龙虎/百家乐/飞行员/shannxi28/大舞台同名同头像；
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
export function botById(id) { return BOT_BY_ID.get(String(id || "")) || null; }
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

/**
 * 某局参战人机：按活跃时段/常玩游戏/休息周期加权确定性挑选。
 * 状态记忆感：以约 12 局为一个状态段，连赢段注码渐涨、连输段渐减并可能提前休息。
 * 返回 [{profile, stakeMult, mood}]，mood: hot/cold/steady。
 */
export function pickRoundBots(game, roundNo, nowMs, min, max) {
  const hour = shanghaiHour(nowMs);
  const rng = botRng(`bot-pick:${game}:${roundNo}`);
  // 凌晨人少、晚间人多：人数随时间不规则浮动。
  const hourFactor = hour >= 20 || hour < 1 ? 1 : hour >= 12 ? 0.82 : hour >= 7 ? 0.62 : 0.45;
  const target = Math.max(3, Math.round((min + rng() * (max - min)) * hourFactor));
  const scored = BOT_PROFILES.map((p) => {
    const block = Math.floor(Number(roundNo) / 12);
    const moodRng = botRng(`bot-mood:${p.id}:${game}:${block}`);
    const moodRoll = moodRng();
    const mood = moodRoll < 0.3 ? "hot" : moodRoll < 0.58 ? "cold" : "steady";
    const resting = moodRng() < (mood === "cold" ? 0.34 : 0.16); // 连输更容易停手休息几段
    let score = rng();
    if (p.games.includes(game)) score += 0.55;
    if (inActiveWindow(p, hour)) score += 0.6; else score -= 0.75;
    if (resting) score -= 1.35;
    const pos = Number(roundNo) % 12;
    let stakeMult = 1;
    if (mood === "hot") stakeMult = Math.min(2.2, 1 + pos * 0.11); // 连赢加注
    else if (mood === "cold") stakeMult = Math.max(0.35, 1 - pos * 0.07); // 连输减注
    return { profile: p, score, mood, stakeMult };
  }).sort((a, b) => b.score - a.score);
  return scored.slice(0, Math.min(target, scored.length)).filter((x) => x.score > -0.85);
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
  const pool = BOT_PROFILES.filter((p) => p.vip >= 2);
  const profile = pool[Math.floor(rng() * pool.length)];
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
// 节奏：约每 3 小时一槽（槽内随机时刻），每日上限 8 条，后台可开关。
export const BOT_STAGE_SLOT_MS = 3 * 3600000;
export const BOT_STAGE_DAILY_CAP = 8;

const STAGE_POST_TEMPLATES = [
  { game: "baccarat", text: (a, b) => `百家乐这把庄${a}点压闲${b}点，差点没敢看🙈 运气不错`, shot: true },
  { game: "dragonTiger", text: (a) => `龙虎连开三把龙了，第四把我还跟龙，${a}到手`, shot: true },
  { game: "pilot", text: (a, b) => `飞行员${a}倍跳的，再贪一秒就爆了…落袋${b}`, shot: true },
  { game: "slots", text: (a) => `麻将夺宝免费旋转最后一把翻倍，${a}，截图留念`, shot: true },
  { game: "shannxi28", text: (a, b) => `28这期开${a}，我压的大单，${b}小赚`, shot: true },
  { game: "baccarat", text: () => `百家乐路单看着像要长庄，今晚跟庄走，有一起的吗`, shot: false },
  { game: "dragonTiger", text: () => `龙虎和局刚开完，下一把大概率不和了吧，我压龙虎各一份`, shot: false },
  { game: "pilot", text: () => `飞行员连爆两次1.0x，心态崩了，先歇会儿喝口水`, shot: false },
  { game: "slots", text: (a) => `黑帮风云金框连变两个百搭，${a}，这游戏上头`, shot: true },
  { game: "shannxi28", text: () => `28极小好久没出了，守了十期了，今晚必出（我说的）`, shot: false },
  { game: "baccarat", text: (a) => `闲对子中了！${a}，对子这东西真看命`, shot: true },
  { game: "dragonTiger", text: () => `刚充的又回本了，见好就收，今天到此为止✌️`, shot: false },
  { game: "slots", text: () => `NEON免费旋转8次只给这么点？？下次再战`, shot: false },
  { game: "pilot", text: (a) => `自动提现设${a}倍真香，不用手抖了`, shot: false },
  { game: "baccarat", text: () => `天牌9点！庄闲都9点和局，注退回来了，虚惊一场`, shot: false },
  { game: "shannxi28", text: (a) => `豹子！！！${a}，守株待兔成功，今晚加鸡腿🍗`, shot: true },
];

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

/** 某时间槽的人机帖规格（确定性）：作者/文案/截图/计划时刻。 */
export function botStageSpec(slot) {
  const rng = botRng(`bot-stage:${slot}`);
  const hour = shanghaiHour(slot * BOT_STAGE_SLOT_MS);
  const pool = BOT_PROFILES.filter((p) => inActiveWindow(p, hour));
  const author = (pool.length ? pool : BOT_PROFILES)[Math.floor(rng() * (pool.length || BOT_PROFILES.length))];
  const tpl = STAGE_POST_TEMPLATES[Math.floor(rng() * STAGE_POST_TEMPLATES.length)];
  // 晒单金额与作者 VIP 单注层对应（约 2-7 倍单注，VIP0 不晒五位数）。
  const [tierLo, tierHi] = botStakeTierYuan(author);
  const amountYuan = Math.round(Math.min(tierHi * 7, Math.max(tierLo * 2, tierHi * (1.2 + rng() * 4.5))) / 10) * 10;
  const ptA = String(7 + Math.floor(rng() * 3));
  const ptB = String(3 + Math.floor(rng() * 4));
  const mult = (1.8 + rng() * 4).toFixed(2);
  const text = tpl.game === "baccarat" && tpl.text.length > 1
    ? tpl.text(ptA, ptB)
    : tpl.game === "pilot" && tpl.text.length > 1
      ? tpl.text(mult, `¥${amountYuan}`)
      : tpl.game === "shannxi28" && tpl.text.length > 1
        ? tpl.text(String(14 + Math.floor(rng() * 12)), `¥${amountYuan}`)
        : tpl.text(`¥${amountYuan}`);
  return {
    slot,
    postId: `botpost:${slot}`,
    author,
    game: tpl.game,
    text,
    image: tpl.shot ? botShotImage(tpl.game, amountYuan, rng) : null,
    amountYuan,
    // 槽内不规则时刻（避开整点）
    scheduledAt: slot * BOT_STAGE_SLOT_MS + 7 * 60000 + Math.floor(rng() * (BOT_STAGE_SLOT_MS - 20 * 60000)),
  };
}

const BOT_COMMENTS = [
  "羡慕了，我刚被收割😂", "这把我也跟了，小赚", "路单看着不错，下一把我也上",
  "见好就收啊兄弟", "运气来了挡不住", "我守对子守一晚上了还没出",
  "截图为证，确实牛", "这倍数我不敢贪，2倍我就跑", "今晚庄家手气一般，可以打",
  "刚回本路过，沾沾喜气🍀", "别上头，赢了就撤", "这期我反着买，看看谁对",
  "大佬带带我", "我上次也是这么赢的，然后全还回去了🤣", "稳住，别浪",
  "这手牌绝了", "半夜场就是刺激", "小注怡情，跟着玩玩",
];
export function botCommentText(rng) {
  return BOT_COMMENTS[Math.floor(rng() * BOT_COMMENTS.length)];
}

/** 某帖的人机互动计划（确定性）：点赞/评论的人选与延迟，数量克制。 */
export function botEngagementPlan(postId, authorId) {
  const rng = botRng(`bot-engage:${postId}`);
  const likeCount = Math.floor(Math.pow(rng(), 1.5) * 7); // 0-6
  const commentCount = rng() < 0.45 ? 0 : 1 + Math.floor(rng() * 3); // 0 或 1-3
  const shuffled = [...BOT_PROFILES].sort(() => rng() - 0.5)
    .filter((p) => p.id !== authorId);
  const likes = shuffled.slice(0, likeCount).map((p) => ({
    bot: p, delayMs: 4 * 60000 + Math.floor(Math.pow(rng(), 1.6) * 6 * 3600000),
  }));
  const comments = shuffled.slice(likeCount, likeCount + commentCount).map((p) => ({
    bot: p,
    delayMs: 11 * 60000 + Math.floor(Math.pow(rng(), 1.4) * 8 * 3600000),
    text: botCommentText(rng),
  }));
  return { likes, comments };
}
