// SSS娱乐多人房间扑克纯引擎：炸金花 + 德州扑克（牌型判定 / 边池 / 分池 / 机器人粗略强度）。
// 纯函数、无随机、无 I/O，可在 Cloudflare Pages Functions 与 node 测试中直接使用。
//
// 卡牌格式与 cardgames-engine.js 一致：{ rank: 1..13（1=A）, suit: 0..3, ... }，
// 可用那边的 makeCard(rank, suit) / shuffledDeck(randomInt) 生成；本文件只读 rank/suit。
//
// 约定（调用方须知）：
// - A 的牌面值按 14 计，例外：顺子 A23（炸金花最小顺子，tiebreak 高牌=3）、
//   德州 A2345 轮子（tiebreak 高牌=5）；KA2 / QKA 之外 A 不与 K 绕圈成顺，QKA 为最大顺子。
// - 花色永不作 tiebreak：牌面值完全相同即平局（炸金花、德州均然）。
// - 235 特殊牌仅指杂色（非同花）的 2/3/5；同花 235 按同花处理，不吃豹子。
//   evaluateZhajinhua 恒报告 is235（与开关无关）；只有 compareZhajinhua 在
//   special235=true 且对手为豹子时才让 235 获胜，对其它牌型仍按普通单张比较。
// - 金额（totalBet）须为非负整数（筹码或分），否则抛错；分池余数按整数筹码处理。
// - buildSidePots 只按投入层级切池，不单独拆未跟注返还：唯一最高投入者会得到一个
//   仅自己有资格的顶层池（金额守恒）。distributeHoldemPots 才把这部分拆成 refund 池。
// - 无人可赢的层（该层投入者全部弃牌）：并入紧邻的上一层有资格池；若没有任何
//   有资格层但仍有未弃牌者（如其投入为 0、其余人弃牌），该金额归未弃牌者争夺；
//   若全员弃牌（异常入参），返回一个 eligibleSeats=[] 的池，distribute 时按各自
//   投入原样返还，保证守恒。
// - buttonDistance：0=按钮位本身，1=按钮后第一位，依次顺时针递增；分池余数全给
//   按钮后第一个赢家（距离最小且 >0 者，按钮位排最后）。不提供时按 seat 升序。
//   要提供就给所有玩家都提供，不要混用。
// - distributeHoldemPots 的 awards 包含所有玩家座位（输家为 0），总和恒等于
//   totalBet 总和（含未跟注返还）。
// - 两个 Strength 函数是供机器人决策的粗略启发式（0..1），不是精确胜率。

const ZHAJINHUA_NAMES = ["单张", "对子", "顺子", "同花", "同花顺", "豹子"];
const HOLDEM_NAMES = ["高牌", "一对", "两对", "三条", "顺子", "同花", "葫芦", "四条", "同花顺"];

function clamp01(x) {
  return Math.min(0.99, Math.max(0.02, x));
}

function round4(x) {
  return Math.round(x * 10000) / 10000;
}

/** rank 1..13 -> 牌面值（A=14）。 */
function valueOf(card) {
  return card.rank === 1 ? 14 : card.rank;
}

function validateCards(cards, allowedCounts, label) {
  if (!Array.isArray(cards) || !allowedCounts.includes(cards.length)) {
    throw new Error(`${label} 需要 ${allowedCounts.join("/")} 张牌`);
  }
  for (const card of cards) {
    if (
      !card ||
      !Number.isInteger(card.rank) || card.rank < 1 || card.rank > 13 ||
      !Number.isInteger(card.suit) || card.suit < 0 || card.suit > 3
    ) {
      throw new Error(`${label} 含非法卡牌（rank 须 1..13，suit 须 0..3）`);
    }
  }
  return cards;
}

function compareTiebreak(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

function compareEvaluated(a, b) {
  if (a.category !== b.category) return a.category > b.category ? 1 : -1;
  return compareTiebreak(a.tiebreak, b.tiebreak);
}

// ---------------------------------------------------------------- 炸金花

/**
 * 炸金花 3 张判定。
 * category: 5 豹子 / 4 同花顺 / 3 同花 / 2 顺子 / 1 对子 / 0 单张。
 * tiebreak: 豹子 [值]；同花顺/顺子 [高牌]（A23=3，QKA=14）；
 *           同花/单张 三张值降序；对子 [对子值, 踢脚]。A=14。
 * opts.special235 不影响判定结果（只影响 compareZhajinhua），接受是为了调用方传同一份配置。
 */
export function evaluateZhajinhua(cards3, opts = {}) {
  void opts;
  const cards = validateCards(cards3, [3], "evaluateZhajinhua");
  const valuesDesc = cards.map(valueOf).sort((a, b) => b - a);
  const ranksAsc = cards.map((c) => c.rank).sort((a, b) => a - b);
  const isFlush = cards.every((c) => c.suit === cards[0].suit);
  const is235 =
    ranksAsc[0] === 2 && ranksAsc[1] === 3 && ranksAsc[2] === 5 && !isFlush;

  let straightHigh = null;
  if (new Set(ranksAsc).size === 3) {
    if (ranksAsc[0] === 1 && ranksAsc[1] === 2 && ranksAsc[2] === 3) straightHigh = 3;
    else if (ranksAsc[0] === 1 && ranksAsc[1] === 12 && ranksAsc[2] === 13) straightHigh = 14;
    else if (ranksAsc[2] - ranksAsc[0] === 2) straightHigh = valuesDesc[0];
  }

  let category;
  let tiebreak;
  if (ranksAsc[0] === ranksAsc[2]) {
    category = 5;
    tiebreak = [valuesDesc[0]];
  } else if (straightHigh !== null && isFlush) {
    category = 4;
    tiebreak = [straightHigh];
  } else if (isFlush) {
    category = 3;
    tiebreak = valuesDesc;
  } else if (straightHigh !== null) {
    category = 2;
    tiebreak = [straightHigh];
  } else if (valuesDesc[0] === valuesDesc[1] || valuesDesc[1] === valuesDesc[2]) {
    const pairValue = valuesDesc[1];
    const kicker = valuesDesc[0] === valuesDesc[1] ? valuesDesc[2] : valuesDesc[0];
    category = 1;
    tiebreak = [pairValue, kicker];
  } else {
    category = 0;
    tiebreak = valuesDesc;
  }
  return { category, name: ZHAJINHUA_NAMES[category], tiebreak, is235 };
}

/** 炸金花比较：a 胜 1 / b 胜 -1 / 平 0。special235 开启时杂色 235 吃豹子。 */
export function compareZhajinhua(aCards, bCards, opts = {}) {
  const a = evaluateZhajinhua(aCards, opts);
  const b = evaluateZhajinhua(bCards, opts);
  if (opts && opts.special235) {
    if (a.is235 && b.category === 5) return 1;
    if (b.is235 && a.category === 5) return -1;
  }
  return compareEvaluated(a, b);
}

// ---------------------------------------------------------------- 德州扑克

/** 一组牌面值（A=14）中最高顺子的高牌，无顺子返回 null；A2345 高牌=5。 */
function straightHighOf(values) {
  const set = new Set(values);
  if (set.has(14)) set.add(1);
  for (let high = 14; high >= 5; high -= 1) {
    let ok = true;
    for (let v = high; v > high - 5; v -= 1) {
      if (!set.has(v)) { ok = false; break; }
    }
    if (ok) return high;
  }
  return null;
}

function pad5(tiebreak) {
  const out = tiebreak.slice(0, 5);
  while (out.length < 5) out.push(0);
  return out;
}

/**
 * 德州判定：标准入参 7 张（2 底牌 + 5 公共牌），也接受 5/6 张（供翻牌/转牌强度估算）。
 * category: 8 同花顺 / 7 四条 / 6 葫芦 / 5 同花 / 4 顺子 / 3 三条 / 2 两对 / 1 一对 / 0 高牌。
 * tiebreak 恒为 5 个数（不足补 0），A=14，轮子顺子高牌=5。
 */
export function evaluateHoldem(cards7) {
  const cards = validateCards(cards7, [5, 6, 7], "evaluateHoldem");
  const values = cards.map(valueOf);

  const countByValue = new Map();
  for (const v of values) countByValue.set(v, (countByValue.get(v) || 0) + 1);
  // groups: [值, 张数]，按张数降序、值降序。
  const groups = [...countByValue.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);
  const valuesDesc = [...values].sort((a, b) => b - a);
  const kickersExcluding = (excluded, n) =>
    valuesDesc.filter((v) => !excluded.includes(v)).slice(0, n);

  const suitValues = [[], [], [], []];
  for (const card of cards) suitValues[card.suit].push(valueOf(card));
  let flushValuesDesc = null;
  let straightFlushHigh = null;
  for (const suited of suitValues) {
    if (suited.length >= 5) {
      flushValuesDesc = [...suited].sort((a, b) => b - a).slice(0, 5);
      straightFlushHigh = straightHighOf(suited);
    }
  }

  let category;
  let tiebreak;
  const trips = groups.filter((g) => g[1] === 3).map((g) => g[0]);
  const pairs = groups.filter((g) => g[1] === 2).map((g) => g[0]);

  if (straightFlushHigh !== null) {
    category = 8;
    tiebreak = [straightFlushHigh];
  } else if (groups[0][1] === 4) {
    category = 7;
    tiebreak = [groups[0][0], ...kickersExcluding([groups[0][0]], 1)];
  } else if (trips.length >= 1 && (trips.length >= 2 || pairs.length >= 1)) {
    // 两组三条时取次高三条作对子部分；三条+对子取最高对子。
    const pairPart = Math.max(trips[1] || 0, pairs[0] || 0);
    category = 6;
    tiebreak = [trips[0], pairPart];
  } else if (flushValuesDesc) {
    category = 5;
    tiebreak = flushValuesDesc;
  } else if (straightHighOf(values) !== null) {
    category = 4;
    tiebreak = [straightHighOf(values)];
  } else if (trips.length === 1) {
    category = 3;
    tiebreak = [trips[0], ...kickersExcluding([trips[0]], 2)];
  } else if (pairs.length >= 2) {
    // 三对时取最高两对，踢脚为其余牌中最大者（可能是第三对的值）。
    category = 2;
    tiebreak = [pairs[0], pairs[1], ...kickersExcluding([pairs[0], pairs[1]], 1)];
  } else if (pairs.length === 1) {
    category = 1;
    tiebreak = [pairs[0], ...kickersExcluding([pairs[0]], 3)];
  } else {
    category = 0;
    tiebreak = valuesDesc.slice(0, 5);
  }
  return { category, name: HOLDEM_NAMES[category], tiebreak: pad5(tiebreak) };
}

/** 德州比较：a 胜 1 / b 胜 -1 / 平 0。 */
export function compareHoldem(a7, b7) {
  return compareEvaluated(evaluateHoldem(a7), evaluateHoldem(b7));
}

// ---------------------------------------------------------------- 边池 / 分池

function validatePlayers(players, label) {
  if (!Array.isArray(players) || players.length === 0) {
    throw new Error(`${label} 需要非空 players 数组`);
  }
  const seen = new Set();
  return players.map((player, index) => {
    if (!player || player.seat === undefined || player.seat === null) {
      throw new Error(`${label} 玩家缺少 seat`);
    }
    const key = String(player.seat);
    if (seen.has(key)) throw new Error(`${label} seat 重复: ${key}`);
    seen.add(key);
    const totalBet = Number(player.totalBet || 0);
    if (!Number.isInteger(totalBet) || totalBet < 0) {
      throw new Error(`${label} totalBet 须为非负整数（筹码/分）`);
    }
    if (
      player.buttonDistance !== undefined &&
      player.buttonDistance !== null &&
      (!Number.isFinite(Number(player.buttonDistance)) || Number(player.buttonDistance) < 0)
    ) {
      throw new Error(`${label} buttonDistance 须为非负数`);
    }
    return { ...player, totalBet, folded: Boolean(player.folded), _index: index };
  });
}

/**
 * 按投入层级切分主池/边池。players: [{ seat, totalBet, folded }]。
 * 返回 [{ amount, eligibleSeats }]，主池在前；相邻且有资格座位相同的层合并。
 * 弃牌者投入进池但不在 eligibleSeats 中；金额总和恒等于 totalBet 总和。
 * 无人可赢层的处理见文件头约定。
 */
export function buildSidePots(players) {
  const normalized = validatePlayers(players, "buildSidePots");
  const levels = [...new Set(normalized.map((p) => p.totalBet).filter((b) => b > 0))]
    .sort((a, b) => a - b);

  const pots = [];
  const pushPot = (amount, eligibleSeats) => {
    if (amount <= 0) return;
    const last = pots[pots.length - 1];
    if (
      last &&
      last.eligibleSeats.length === eligibleSeats.length &&
      last.eligibleSeats.every((seat, i) => seat === eligibleSeats[i])
    ) {
      last.amount += amount;
    } else {
      pots.push({ amount, eligibleSeats: [...eligibleSeats] });
    }
  };

  let prevLevel = 0;
  let orphanAmount = 0;
  for (const level of levels) {
    const contributors = normalized.filter((p) => p.totalBet >= level);
    const amount = (level - prevLevel) * contributors.length;
    prevLevel = level;
    const eligibleSeats = contributors.filter((p) => !p.folded).map((p) => p.seat);
    if (eligibleSeats.length > 0) {
      pushPot(amount, eligibleSeats);
    } else if (pots.length > 0) {
      // 无人可赢层并入紧邻的上一层有资格池。
      pots[pots.length - 1].amount += amount;
    } else {
      orphanAmount += amount;
    }
  }
  if (orphanAmount > 0) {
    // 没有任何有资格层：未弃牌者（哪怕投入为 0）争夺；全员弃牌则 eligibleSeats=[]。
    const aliveSeats = normalized.filter((p) => !p.folded).map((p) => p.seat);
    pushPot(orphanAmount, aliveSeats);
  }
  return pots;
}

/** 分池余数顺序：按钮后第一位优先，按钮位最后；无 buttonDistance 时 seat 升序。 */
function buttonOrderKey(player) {
  if (player.buttonDistance !== undefined && player.buttonDistance !== null) {
    const distance = Number(player.buttonDistance);
    return distance === 0 ? Number.MAX_SAFE_INTEGER : distance;
  }
  return typeof player.seat === "number" ? player.seat : player._index;
}

function sortByButtonOrder(seats, bySeat) {
  return [...seats].sort((a, b) => {
    const pa = bySeat.get(String(a));
    const pb = bySeat.get(String(b));
    const diff = buttonOrderKey(pa) - buttonOrderKey(pb);
    if (diff !== 0) return diff;
    return pa._index - pb._index;
  });
}

/**
 * 德州分池。players: [{ seat, holeCards:[2], totalBet, folded, buttonDistance? }]，
 * community5 为 5 张公共牌（只剩一人未弃牌时可传 [] 或省略，不比牌直接赢池）。
 * 返回 { awards: {seat: amount（含所有座位，输家 0）},
 *        pots: [{ amount, eligibleSeats, winnerSeats, handName, refund? }] }。
 * - 唯一最高投入者（且未弃牌）超出第二高投入的部分为未跟注返还，单独成池并标 refund:true，
 *   handName=null；最高投入者已弃牌则不返还，其投入留在池中由他人争夺。
 * - 平分时余数全给按钮后第一个赢家（winnerSeats 已按该顺序排列，首位即余数得主）。
 * - awards 总和恒等于 totalBet 总和。
 */
export function distributeHoldemPots(players, community5 = []) {
  const normalized = validatePlayers(players, "distributeHoldemPots");
  const community = community5 || [];
  if (!Array.isArray(community) || ![0, 5].includes(community.length)) {
    throw new Error("distributeHoldemPots community5 须为 5 张公共牌（单人赢池时可为 []）");
  }
  if (community.length === 5) validateCards(community, [5], "distributeHoldemPots community5");

  const bySeat = new Map(normalized.map((p) => [String(p.seat), p]));
  const awards = {};
  for (const player of normalized) awards[player.seat] = 0;

  // 未跟注返还：唯一最高投入且未弃牌者，超出第二高投入的部分。
  const sortedByBet = [...normalized].sort((a, b) => b.totalBet - a.totalBet);
  let refundSeat = null;
  let refundAmount = 0;
  if (sortedByBet[0].totalBet > 0 && !sortedByBet[0].folded) {
    const secondHighest = sortedByBet.length > 1 ? sortedByBet[1].totalBet : 0;
    if (sortedByBet[0].totalBet > secondHighest) {
      refundSeat = sortedByBet[0].seat;
      refundAmount = sortedByBet[0].totalBet - secondHighest;
    }
  }
  const adjusted = normalized.map((p) =>
    p.seat === refundSeat ? { ...p, totalBet: p.totalBet - refundAmount } : p,
  );

  const pots = [];
  for (const pot of buildSidePots(adjusted)) {
    if (pot.eligibleSeats.length === 0) {
      // 全员弃牌的异常入参：按各自（调整后）投入原样返还，保证守恒。
      const winnerSeats = sortByButtonOrder(
        adjusted.filter((p) => p.totalBet > 0).map((p) => p.seat),
        bySeat,
      );
      for (const player of adjusted) awards[player.seat] += player.totalBet;
      pots.push({ ...pot, winnerSeats, handName: null, refund: true });
      continue;
    }

    let winnerSeats;
    let handName = null;
    if (pot.eligibleSeats.length === 1) {
      winnerSeats = [...pot.eligibleSeats];
      const winner = bySeat.get(String(winnerSeats[0]));
      if (community.length === 5 && Array.isArray(winner.holeCards) && winner.holeCards.length === 2) {
        handName = evaluateHoldem([...winner.holeCards, ...community]).name;
      }
    } else {
      if (community.length !== 5) {
        throw new Error("distributeHoldemPots 多人摊牌需要 5 张公共牌");
      }
      let best = null;
      const evaluated = pot.eligibleSeats.map((seat) => {
        const player = bySeat.get(String(seat));
        const hole = validateCards(player.holeCards, [2], `distributeHoldemPots seat ${seat} holeCards`);
        const result = evaluateHoldem([...hole, ...community]);
        if (!best || compareEvaluated(result, best) > 0) best = result;
        return { seat, result };
      });
      handName = best.name;
      winnerSeats = sortByButtonOrder(
        evaluated.filter((e) => compareEvaluated(e.result, best) === 0).map((e) => e.seat),
        bySeat,
      );
    }

    const share = Math.floor(pot.amount / winnerSeats.length);
    const remainder = pot.amount - share * winnerSeats.length;
    winnerSeats.forEach((seat, i) => {
      awards[seat] += share + (i === 0 ? remainder : 0);
    });
    pots.push({ amount: pot.amount, eligibleSeats: pot.eligibleSeats, winnerSeats, handName });
  }

  if (refundAmount > 0) {
    awards[refundSeat] += refundAmount;
    pots.push({
      amount: refundAmount,
      eligibleSeats: [refundSeat],
      winnerSeats: [refundSeat],
      handName: null,
      refund: true,
    });
  }

  const totalBet = normalized.reduce((sum, p) => sum + p.totalBet, 0);
  const totalAwarded = Object.values(awards).reduce((sum, n) => sum + n, 0);
  if (totalAwarded !== totalBet) {
    throw new Error(`distributeHoldemPots 守恒失败: awards=${totalAwarded} totalBet=${totalBet}`);
  }
  return { awards, pots };
}

// ---------------------------------------------------------------- 强度（机器人）

/** 炸金花粗略强度 0..1：按牌型分带，带内按 tiebreak 微调，牌型间不重叠。 */
export function zhajinhuaStrength(cards3) {
  const { category, tiebreak } = evaluateZhajinhua(cards3);
  const bands = [
    [0.04, 0.24], // 单张
    [0.34, 0.2], // 对子
    [0.57, 0.1], // 顺子
    [0.69, 0.12], // 同花
    [0.84, 0.08], // 同花顺
    [0.94, 0.05], // 豹子
  ];
  let norm;
  if (category === 5) norm = (tiebreak[0] - 2) / 12;
  else if (category === 4 || category === 2) norm = (tiebreak[0] - 3) / 11;
  else if (category === 1) norm = ((tiebreak[0] - 2) + tiebreak[1] / 15) / 12;
  else norm = (tiebreak[0] - 2 + tiebreak[1] / 15 + tiebreak[2] / 225) / 12;
  const [base, width] = bands[category];
  return round4(clamp01(base + width * Math.min(1, Math.max(0, norm))));
}

/**
 * 德州粗略强度 0..1，供机器人决策（非精确胜率）。
 * 翻牌前用 Chen 公式映射；翻牌后按成牌牌型分带 + tiebreak 微调，
 * 转牌前另加同花听牌 / 顺子听牌加成；河牌打公共牌（与牌面同牌型同 tiebreak）封顶 0.45。
 */
export function holdemHandStrength(hole2, community = []) {
  const hole = validateCards(hole2, [2], "holdemHandStrength hole2");
  const board = validateCards(community || [], [0, 3, 4, 5], "holdemHandStrength community");

  if (board.length === 0) {
    const [hi, lo] = hole.map(valueOf).sort((a, b) => b - a);
    const highPoints = hi === 14 ? 10 : hi === 13 ? 8 : hi === 12 ? 7 : hi === 11 ? 6 : hi / 2;
    let score;
    if (hi === lo) {
      score = Math.max(5, highPoints * 2);
    } else {
      score = highPoints;
      if (hole[0].suit === hole[1].suit) score += 2;
      const gap = hi - lo - 1;
      score -= gap === 0 ? 0 : gap === 1 ? 1 : gap === 2 ? 2 : gap === 3 ? 4 : 5;
      if (gap <= 1 && hi < 12) score += 1;
    }
    return round4(clamp01(0.1 + score * 0.042));
  }

  const evaluated = evaluateHoldem([...hole, ...board]);
  const bases = [0.12, 0.38, 0.58, 0.7, 0.78, 0.84, 0.9, 0.95, 0.985];
  let strength =
    bases[evaluated.category] +
    ((evaluated.tiebreak[0] - 2) / 12) * 0.05 +
    ((evaluated.tiebreak[1] || 0) / 14) * 0.01;

  if (board.length === 5) {
    const boardOnly = evaluateHoldem(board);
    if (compareEvaluated(evaluated, boardOnly) === 0) strength = Math.min(strength, 0.45);
    return round4(clamp01(strength));
  }

  // 听牌加成（翻牌 / 转牌）。
  const all = [...hole, ...board];
  if (evaluated.category < 5) {
    for (let suit = 0; suit < 4; suit += 1) {
      const suited = all.filter((c) => c.suit === suit);
      if (suited.length === 4) {
        strength += hole.some((c) => c.suit === suit) ? 0.1 : 0.03;
        break;
      }
    }
  }
  if (evaluated.category < 4) {
    const values = all.map(valueOf);
    let outs = 0;
    for (let v = 2; v <= 14; v += 1) {
      if (!values.includes(v) && straightHighOf([...values, v]) !== null) outs += 1;
    }
    if (outs >= 2) strength += 0.08;
    else if (outs === 1) strength += 0.04;
  }
  return round4(clamp01(strength));
}
