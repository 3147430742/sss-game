// SSS娱乐「黑帮风云」老虎机云端发牌与结算（原创图案与实现）。
// 玩法机制：6 转轴行数 3-3-4-4-4-4（2304 ways），从左连续 3 列以上同图案按 ways 赔付；
// 中奖消除掉落连锁；第 3-6 转轴金框图案参与中奖后原地变为粘性百搭（sticky wild）参与后续连锁；
// 连锁全部结束后若本局有中奖，盘面百搭随机变为 x2-x100 倍数符号，倍数相加后乘本局总赢
// （免费旋转中百搭必变倍数，普通局按概率）；3 个夺宝触发 15 次免费旋转，每多 1 个 +2 次。
// 随机数来自服务器 Web Crypto；opts.random 仅供本地测试/模拟注入。

import { secureRandomFloat } from "./slot-engine.js";

export const MAFIA_ROWS = [3, 3, 4, 4, 4, 4];
export const MAFIA_REELS = 6;

// pay: [3连,4连,5连,6连] 每条 way 的赔付倍数（相对总投注），总赔付 = pay × ways。
export const MAFIA_SYMBOLS = {
  godfather: { label: "教父", weight: 22, pay: [0.8, 1.2, 2.0, 4.0] },
  chips: { label: "筹码", weight: 32, pay: [0.5, 0.8, 1.2, 2.4] },
  whiskey: { label: "威士忌雪茄", weight: 38, pay: [0.5, 0.8, 1.2, 2.4] },
  knuckles: { label: "指虎", weight: 48, pay: [0.25, 0.4, 0.7, 1.4] },
  hat: { label: "黑礼帽", weight: 54, pay: [0.25, 0.4, 0.7, 1.4] },
  rose: { label: "玫瑰", weight: 60, pay: [0.2, 0.32, 0.55, 1.1] },
  revolver: { label: "左轮手枪", weight: 68, pay: [0.16, 0.26, 0.45, 0.9] },
  moneybag: { label: "钱袋", weight: 76, pay: [0.13, 0.2, 0.36, 0.72] },
  A: { label: "A", weight: 120, pay: [0.09, 0.15, 0.27, 0.55] },
  K: { label: "K", weight: 132, pay: [0.08, 0.13, 0.23, 0.46] },
  Q: { label: "Q", weight: 144, pay: [0.07, 0.11, 0.2, 0.4] },
  J: { label: "J", weight: 158, pay: [0.06, 0.1, 0.17, 0.34] },
  wild: { label: "百搭", weight: 4, pay: [0, 0, 0, 0] },
  scatter: { label: "夺宝", weight: 15, pay: [0, 0, 0, 0] },
};
export const MAFIA_NAMES = Object.keys(MAFIA_SYMBOLS);
const WIN_NAMES = MAFIA_NAMES.filter((k) => k !== "wild" && k !== "scatter");

// 可调概率参数（模拟调参用，赔付表不动时靠这里控制 RTP）。
export const MAFIA_PARAMS = {
  // 2026-12-31 平衡上调：金框概率约翻倍（2.7%->5.5%、免费4.1%->8.5%），
  // 图案权重向低赔字母集中提高中奖率（约25%->28.5%），夺宝权重 15->17；
  // 金框翻倍单独模拟 RTP 约251%（粘性百搭连锁放大），故自然百搭权重与
  // 普通局倍数触发率下调对冲，总 RTP 约94.8%（100万局模拟）。
  goldRate: 0.055, // 第3-6转轴普通图案带金框概率
  freeGoldRate: 0.085,
  baseMultChance: 0.25, // 普通局每个百搭在局末变倍数符号的概率（免费局为 1）
  scatterWeight: 17,
  wildWeight: 1.53,
  payScale: 1,
};

export const MAFIA_CONFIG = {
  key: "mf",
  rows: MAFIA_ROWS,
  baseFree: 15,
  perExtra: 2,
  maxFree: 50,
  buyFreeMult: 50,
  capRate: 3000, // 投注 < ¥100 单局封顶 3000 倍（与现有两款一致）
  capFreeBetCents: 10000, // 投注 >= ¥100 不封顶
};

// 倍数符号取值与权重（x2-x100，越大约稀有）。
export const MAFIA_MULTIPLIERS = [
  [2, 300], [3, 220], [4, 170], [5, 130], [6, 95], [8, 70], [10, 52],
  [12, 38], [15, 27], [20, 18], [25, 12], [30, 8], [40, 5], [50, 3],
  [75, 1.4], [100, 0.7],
];

export function mafiaFreeSpinsFor(scatterCount) {
  if (scatterCount < 3) return 0;
  return Math.min(
    MAFIA_CONFIG.maxFree,
    MAFIA_CONFIG.baseFree + (scatterCount - 3) * MAFIA_CONFIG.perExtra,
  );
}

function makeRng(opts) {
  if (opts && typeof opts.random === "function") return opts.random;
  return secureRandomFloat;
}

function pickWeighted(rng, entries) {
  let total = 0;
  for (const [, w] of entries) total += w;
  let v = rng() * total;
  for (const [key, w] of entries) {
    if (v < w) return key;
    v -= w;
  }
  return entries[entries.length - 1][0];
}

function drawSymbol(rng, column) {
  const entries = [];
  for (const name of MAFIA_NAMES) {
    let w = MAFIA_SYMBOLS[name].weight;
    if (name === "wild") {
      if (column === 0) continue; // 第一列不出百搭
      if (MAFIA_PARAMS.wildWeight != null) w = MAFIA_PARAMS.wildWeight;
    }
    if (name === "scatter" && MAFIA_PARAMS.scatterWeight != null) {
      w = MAFIA_PARAMS.scatterWeight;
    }
    if (w > 0) entries.push([name, w]);
  }
  return pickWeighted(rng, entries);
}

function isGoldable(column, symbol) {
  return column >= 2 && symbol !== "wild" && symbol !== "scatter";
}

function rollGold(rng, column, symbol, mode) {
  if (!isGoldable(column, symbol)) return false;
  const rate = mode === "free" ? MAFIA_PARAMS.freeGoldRate : MAFIA_PARAMS.goldRate;
  return rng() < rate;
}

function dealGrid(rng, mode) {
  const grid = [];
  const gold = [];
  for (let c = 0; c < MAFIA_REELS; c += 1) {
    const col = [];
    const goldCol = [];
    for (let r = 0; r < MAFIA_ROWS[c]; r += 1) {
      const sym = drawSymbol(rng, c);
      col.push(sym);
      goldCol.push(rollGold(rng, c, sym, mode));
    }
    grid.push(col);
    gold.push(goldCol);
  }
  return { grid, gold };
}

// 纯 ways 评估：返回 wins 数组（不含倍数符号结算）。
export function evaluateMafiaWays(grid, gold, betCents) {
  const wins = [];
  for (const symbol of WIN_NAMES) {
    const colRows = [];
    for (let c = 0; c < MAFIA_REELS; c += 1) {
      const rows = [];
      for (let r = 0; r < grid[c].length; r += 1) {
        if (grid[c][r] === symbol || grid[c][r] === "wild") rows.push(r);
      }
      colRows.push(rows);
    }
    if (!colRows[0].length || !colRows[1].length || !colRows[2].length) continue;
    let count = 3;
    if (colRows[3].length) {
      count = 4;
      if (colRows[4].length) {
        count = 5;
        if (colRows[5].length) count = 6;
      }
    }
    let ways = 1;
    for (let c = 0; c < count; c += 1) ways *= colRows[c].length;
    const pay = MAFIA_SYMBOLS[symbol].pay[count - 3] * MAFIA_PARAMS.payScale;
    const cells = [];
    const remove = [];
    const transform = [];
    const sticky = [];
    for (let c = 0; c < count; c += 1) {
      for (const r of colRows[c]) {
        cells.push([c, r]);
        if (grid[c][r] === "wild") sticky.push([c, r]);
        else if (gold[c][r] && isGoldable(c, symbol)) transform.push([c, r]);
        else remove.push([c, r]);
      }
    }
    wins.push({
      symbol,
      count,
      ways,
      mult: 1,
      pay,
      paidCents: Math.round(pay * ways * betCents),
      cells,
      remove,
      transform,
      sticky,
    });
  }
  wins.sort((a, b) => b.paidCents - a.paidCents);
  return wins;
}

function countScatter(grid) {
  let n = 0;
  for (const col of grid) for (const v of col) if (v === "scatter") n += 1;
  return n;
}

function rollMultiplier(rng) {
  return pickWeighted(rng, MAFIA_MULTIPLIERS);
}

// settleMafia(betCents, mode, opts)
// mode: "base" | "free"；opts.random 注入随机（测试/模拟）；opts.initialGrid/initialGold 注入首帧（测试）。
export function settleMafia(betCents, mode, opts = {}) {
  const rng = makeRng(opts);
  let grid;
  let gold;
  if (opts.initialGrid) {
    grid = opts.initialGrid.map((col) => col.slice());
    gold = (opts.initialGold || grid.map((col) => col.map(() => false))).map((col) =>
      col.slice(),
    );
  } else {
    ({ grid, gold } = dealGrid(rng, mode));
  }
  const firstScatters = countScatter(grid);
  const frames = [];
  let previousPopped = [];
  let baseWinRaw = 0; // 倍数符号应用前的总赢（分，未取整累计按每帧取整）
  let cascadeSteps = 0;

  for (let step = 0; step < 30; step += 1) {
    const wins = evaluateMafiaWays(grid, gold, betCents);
    const winCents = wins.reduce((s, w) => s + w.paidCents, 0);
    frames.push({
      grid: grid.map((col) => col.slice()),
      gold: gold.map((col) => col.slice()),
      wins,
      winCents,
      mult: 1,
      scatters: countScatter(grid),
      popped: previousPopped,
    });
    baseWinRaw += winCents;
    if (!wins.length) break;
    cascadeSteps += 1;

    const removeSet = new Set();
    const transformSet = new Set();
    for (const w of wins) {
      for (const [c, r] of w.remove) removeSet.add(`${c},${r}`);
      for (const [c, r] of w.transform) transformSet.add(`${c},${r}`);
    }
    // 金框中奖格原地变粘性百搭；已有百搭粘住不掉落；其余中奖格消除、上方掉落、顶部补位。
    const newGrid = [];
    const newGold = [];
    const popped = [];
    for (let c = 0; c < MAFIA_REELS; c += 1) {
      const rows = MAFIA_ROWS[c];
      const next = Array(rows).fill(null);
      const nextGold = Array(rows).fill(false);
      // 先固定粘性百搭与金框转化格（位置不变）
      for (let r = 0; r < rows; r += 1) {
        const key = `${c},${r}`;
        if (transformSet.has(key)) {
          next[r] = "wild";
          popped.push([c, r]);
        } else if (grid[c][r] === "wild") {
          next[r] = "wild";
        }
      }
      // 其余保留格按原顺序压到底部空位
      const keep = [];
      for (let r = 0; r < rows; r += 1) {
        const key = `${c},${r}`;
        if (next[r] !== null) continue;
        if (removeSet.has(key)) continue;
        keep.push([grid[c][r], gold[c][r]]);
      }
      const freeSlots = [];
      for (let r = 0; r < rows; r += 1) if (next[r] === null) freeSlots.push(r);
      const fillCount = freeSlots.length - keep.length;
      let ki = 0;
      freeSlots.forEach((r, idx) => {
        if (idx < fillCount) {
          const sym = drawSymbol(rng, c);
          next[r] = sym;
          nextGold[r] = rollGold(rng, c, sym, mode);
          popped.push([c, r]);
        } else {
          const [sym, g] = keep[ki];
          ki += 1;
          next[r] = sym;
          nextGold[r] = g;
          if (grid[c][r] !== sym) popped.push([c, r]);
        }
      });
      newGrid.push(next);
      newGold.push(nextGold);
    }
    grid = newGrid;
    gold = newGold;
    previousPopped = popped;
  }

  // 粘性百搭倍数：连锁结束、本局有中奖时，盘面百搭变倍数符号，倍数相加乘总赢。
  const multipliers = [];
  let multiplierTotal = 0;
  if (baseWinRaw > 0) {
    for (let c = 0; c < MAFIA_REELS; c += 1) {
      for (let r = 0; r < grid[c].length; r += 1) {
        if (grid[c][r] !== "wild") continue;
        const convert =
          mode === "free" || rng() < MAFIA_PARAMS.baseMultChance;
        if (!convert) continue;
        const value = rollMultiplier(rng);
        multipliers.push({ col: c, row: r, value });
        multiplierTotal += value;
      }
    }
  }
  let totalRaw = baseWinRaw;
  if (multiplierTotal > 0) totalRaw = baseWinRaw * multiplierTotal;

  const capCents =
    betCents >= MAFIA_CONFIG.capFreeBetCents ? null : betCents * MAFIA_CONFIG.capRate;
  let totalCents = Math.round(totalRaw);
  let capped = false;
  if (capCents !== null && totalCents > capCents) {
    totalCents = capCents;
    capped = true;
  }
  if (!Number.isSafeInteger(totalCents)) {
    totalCents = Number.MAX_SAFE_INTEGER;
    capped = true;
  }

  return {
    game: "mf",
    mode,
    betCents,
    frames,
    totalCents,
    winCents: totalCents,
    baseWinCents: Math.round(baseWinRaw),
    multipliers,
    multiplierTotal,
    cascadeSteps,
    firstScatters,
    maxScatters: firstScatters,
    freeSpins: mafiaFreeSpinsFor(firstScatters),
    event: null,
    eventAmtCents: 0,
    capped,
    capCents,
    barrel: 0,
    freeFactor: 1,
  };
}
