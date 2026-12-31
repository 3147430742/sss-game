// SSS娱乐老虎机云端发牌与结算。
// 倍数/赔付表保持旧版高倍设置；通过降低中奖与连锁形成概率调低长期返奖。随机数来自服务器 Web Crypto。

export const BET_LEVELS_CENTS = [100, 200, 500, 1000, 2000, 5000, 10000];

const SYMBOLS = {
  J: { weight: 140, pay: [0.0001, 0.0002, 0.004, 0.4] },
  Q: { weight: 130, pay: [0.0001, 0.0003, 0.005, 0.5] },
  K: { weight: 120, pay: [0.0001, 0.0004, 0.006, 0.6] },
  A: { weight: 110, pay: [0.0001, 0.0005, 0.008, 0.8] },
  pistol: { weight: 90, pay: [0.0003, 0.001, 0.016, 1.6] },
  compass: { weight: 80, pay: [0.0004, 0.0015, 0.0245, 2.45] },
  map: { weight: 70, pay: [0.0005, 0.002, 0.0405, 4.05] },
  cannon: { weight: 60, pay: [0.0007, 0.0024, 0.0485, 4.85] },
  wench: { weight: 40, pay: [0.001, 0.004, 0.081, 8.1] },
  captain: { weight: 30, pay: [0.0013, 0.0065, 0.162, 16.2] },
  wild: { weight: 2, pay: [0.0017, 0.0097, 0.3035, 30.35] },
  scatter: { weight: 10, pay: [0.0001, 0.0004, 0.0016, 0.016] },
};
const NAMES = Object.keys(SYMBOLS);
const WEIGHTS = NAMES.map((key) => SYMBOLS[key].weight);
const WIN_SYMBOLS = NAMES.filter((key) => key !== "scatter");
const REELS = 6;
const ROWS = 6;
const MJ_LADDER = [1, 2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 2048];
// 麻将夺宝免费旋转连锁倍率从 x16 开始翻倍，上限 x2048。
const MJ_FREE_LADDER = [16, 32, 64, 128, 256, 512, 1024, 2048];
// 概率参数（不改变赔付倍数）：
// - chainBase 控制 3/4/5/6 列中奖形成概率；cascadeDecay 让每次连锁补位更难继续成奖；
// - freeChainScale 单独控制免费旋转成奖概率，避免酒桶倍率导致免费局返奖爆炸；
// - 金边率、百搭上限、wild/scatter 权重同步降低。
const PROBABILITY = {
  nr: {
    maxWilds: 2,
    gildRate: 0.01,
    freeGildRate: 0.03,
    // 2026-12-31 平衡上调：3 连形成率大幅提高（中奖率约15%->25%），
    // 4 连以上与连锁延续同步压低对冲，总 RTP 约94-96%（50万局模拟）。
    chainBase: { e3: 0.24, e4: 0.0015, e5: 0.0001, e6: 0.00001 },
    chainT1: 0.6,
    chainExtraDown: 200,
    cascadeDecay: 0.28,
    freeChainScale: 0.46,
    scatterWeight: 11,
  },
  mj: {
    maxWilds: 2,
    gildRate: 0.01,
    freeGildRate: 0.03,
    // 2026-12-31 平衡上调：3 连形成率提高（中奖率约21%->28.5%）、胡权重 7->8，
    // 4 连以上与连锁延续压低对冲，总 RTP 约93.5%（50万局模拟）。
    chainBase: { e3: 0.28, e4: 0.0085, e5: 0.0001, e6: 0.00001 },
    chainT1: 0.6,
    chainExtraDown: 200,
    cascadeDecay: 0.47,
    // 免费倍率 x16 起，免费局成奖概率单独调低以控制总 RTP（模拟调参）。
    freeChainScale: 0.26,
    scatterWeight: 8,
  },
};
const CAP_RATE = 3000;
const CAP_FREE_BET_CENTS = 10000; // 投注 >= ¥100 时不封顶（旧版规则）
const BARREL_VALUES = [2, 6, 12, 40];
const BARREL_WEIGHTS = [55, 28, 12, 5];
const RARE = { luckyRate: 0.0004, luckyMinMult: 20, luckyMaxMult: 60 };

export const SLOT_CONFIG = {
  nr: {
    key: "nr",
    noWildCols: [0],
    noGildCols: [],
    gildTransformCols: [1, 2, 3, 4, 5],
    freeGildForceCols: [3],
    freeEnabled: true,
    scatterEnabled: true,
    baseFree: 8,
    perExtra: 3,
    maxFree: 50,
    buyFree: true,
    barrel: true,
    freeDouble: true,
    multLadder: null,
    payScale: 100,
    probability: PROBABILITY.nr,
  },
  mj: {
    key: "mj",
    noWildCols: [0],
    // 金色麻将符号只出现在第 2、3、4 转轴（索引 1,2,3）。
    noGildCols: [0, 4, 5],
    gildTransformCols: [1, 2, 3],
    freeGildForceCols: [],
    freeEnabled: true,
    scatterEnabled: true,
    // 3 个“胡”触发 12 次免费旋转；每多 1 个胡 +2 次；免费中再触发同样追加。
    baseFree: 12,
    perExtra: 2,
    maxFree: 30,
    retriggerBase: true,
    buyFree: false,
    barrel: false,
    freeDouble: false,
    multLadder: MJ_LADDER,
    freeMultLadder: MJ_FREE_LADDER,
    payScale: 50,
    probability: PROBABILITY.mj,
  },
};

export const SLOT_CONSTANTS = {
  maxWilds: PROBABILITY.nr.maxWilds,
  gildRate: PROBABILITY.nr.gildRate,
  freeGildRate: PROBABILITY.nr.freeGildRate,
  mjLadder: MJ_LADDER.slice(),
  mjFreeLadder: MJ_FREE_LADDER.slice(),
  chainBase: { ...PROBABILITY.nr.chainBase },
  chainT1: PROBABILITY.nr.chainT1,
  chainExtraDown: PROBABILITY.nr.chainExtraDown,
  probability: JSON.parse(JSON.stringify(PROBABILITY)),
  capRate: CAP_RATE,
  capFreeBetCents: CAP_FREE_BET_CENTS,
  barrelValues: BARREL_VALUES.slice(),
  barrelWeights: BARREL_WEIGHTS.slice(),
  symbols: SYMBOLS,
};

let randomPool = new Uint32Array(0);
let randomIndex = 0;

function randomUint32() {
  if (randomIndex >= randomPool.length) {
    randomPool = crypto.getRandomValues(new Uint32Array(256));
    randomIndex = 0;
  }
  return randomPool[randomIndex++];
}

export function secureRandomFloat() {
  return randomUint32() / 4294967296;
}

export function secureRandomInt(maxExclusive) {
  if (!Number.isInteger(maxExclusive) || maxExclusive <= 0) return 0;
  const limit = Math.floor(4294967296 / maxExclusive) * maxExclusive;
  let value = randomUint32();
  while (value >= limit) value = randomUint32();
  return value % maxExclusive;
}

function pick(weights) {
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) return 0;
  let value = secureRandomInt(total);
  for (let i = 0; i < weights.length; i += 1) {
    if (value < weights[i]) return i;
    value -= weights[i];
  }
  return weights.length - 1;
}

function rollChainTargets(cfg, mode, cascadeScale = 1) {
  const prob = cfg.probability;
  const chainScale = (mode === "free" ? prob.freeChainScale : 1) * cascadeScale;
  const k = 5 + secureRandomFloat() * 5;
  const e4 = (prob.chainBase.e4 * chainScale) / k;
  const e5 = (prob.chainBase.e5 * chainScale) / (k * prob.chainExtraDown);
  const e6 = (prob.chainBase.e6 * chainScale) / (k * prob.chainExtraDown);
  const ge6 = e6;
  const ge5 = e5 + e6;
  const ge4 = e4 + ge5;
  const ge3 = prob.chainBase.e3 * chainScale + ge4;
  // hit=0 等极端调控下形成率为 0，避免 0/0。
  const ratio = (a, b) => (b > 0 ? Math.min(1, a / b) : 0);
  return [0, prob.chainT1, ratio(ge3, prob.chainT1), ratio(ge4, ge3), ratio(ge5, ge4), ratio(ge6, ge5)];
}

// 概率实时调控：tuning 为倍率因子 {hit,wild,high,free}，全 1 时与定版完全一致。
function tunedConfig(game, tuning) {
  const base = SLOT_CONFIG[game];
  const t = { hit: 1, wild: 1, high: 1, free: 1, ...(tuning || {}) };
  for (const key of Object.keys(t)) {
    const v = Number(t[key]);
    t[key] = Number.isFinite(v) ? Math.max(0, Math.min(3, v)) : 1;
  }
  if (t.hit === 1 && t.wild === 1 && t.high === 1 && t.free === 1) {
    return { cfg: base, tuning: t };
  }
  const p = base.probability;
  const clamp = (v, max) => Math.max(0, Math.min(max, v));
  const cfg = {
    ...base,
    probability: {
      ...p,
      // hit：缩放中奖形成率（3/4/5/6 连）
      chainBase: {
        e3: clamp(p.chainBase.e3 * t.hit, 0.9),
        e4: clamp(p.chainBase.e4 * t.hit, 0.5),
        e5: clamp(p.chainBase.e5 * t.hit, 0.2),
        e6: clamp(p.chainBase.e6 * t.hit, 0.1),
      },
      // wild：金边/金色牌率与百搭上限
      gildRate: clamp(p.gildRate * t.wild, 0.4),
      freeGildRate: clamp(p.freeGildRate * t.wild, 0.4),
      maxWilds: t.wild === 0 ? 0 : Math.max(p.maxWilds, Math.min(6, Math.round(p.maxWilds * t.wild))),
      // high：连锁延续衰减 + 免费成奖（高倍阶梯到达率）
      cascadeDecay: clamp(p.cascadeDecay * t.high, 0.95),
      freeChainScale: clamp(p.freeChainScale * t.high, 3),
      // free：scatter/胡权重
      scatterWeight: (p.scatterWeight ?? SYMBOLS.scatter.weight) * t.free,
    },
  };
  return { cfg, tuning: t };
}

function createContext(game, mode, tuning) {
  const { cfg, tuning: t } = tunedConfig(game, tuning);
  // high 调控酒桶高倍权重：high>1 时 x12/x40 更常见，high=0 只出 x2。
  const barrelWeights = BARREL_WEIGHTS.map((w, i) => Math.round(w * Math.pow(t.high, i * 0.9) * 100));
  return {
    cfg,
    tuning: t,
    wildPairBlock: secureRandomFloat() < 0.5 ? 1 : 2,
    chainTargets: rollChainTargets(cfg, mode),
    barrel: cfg.barrel ? BARREL_VALUES[pick(barrelWeights)] : 2,
  };
}

function gateTarget(ctx, column) {
  return ctx.chainTargets[column] || 0;
}

function gildChance(ctx, column, mode) {
  if ((ctx.cfg.noGildCols || []).includes(column)) return 0;
  if (mode === "free" && ctx.cfg.freeGildForceCols.includes(column)) {
    return ctx.tuning && ctx.tuning.wild === 0 ? 0 : 1;
  }
  return mode === "free" ? ctx.cfg.probability.freeGildRate : ctx.cfg.probability.gildRate;
}

function matchRows(grid, column, symbol) {
  const rows = [];
  for (let row = 0; row < ROWS; row += 1) {
    const value = grid[column][row];
    if (value === symbol || (symbol !== "wild" && value === "wild")) rows.push(row);
  }
  return rows;
}

function chainSet(grid, column) {
  if (column < 1) return null;
  const set = {};
  let any = false;
  for (const symbol of WIN_SYMBOLS) {
    let ok = true;
    for (let c = 0; c < column; c += 1) {
      if (!matchRows(grid, c, symbol).length) {
        ok = false;
        break;
      }
    }
    if (ok) {
      set[symbol] = true;
      any = true;
    }
  }
  return any ? set : null;
}

function drawSymbol(ctx, column, wildCounter, exclude) {
  // 权重放大 100 倍取整，支持调控后的小数权重（wild/scatter）。
  const weights = WEIGHTS.map((w) => w * 100);
  const wildIndex = NAMES.indexOf("wild");
  const scatterIndex = NAMES.indexOf("scatter");
  weights[wildIndex] = Math.round(SYMBOLS.wild.weight * 100 * (ctx.tuning ? ctx.tuning.wild : 1));
  if (ctx.cfg.noWildCols.includes(column)) weights[wildIndex] = 0;
  if (column === ctx.wildPairBlock) weights[wildIndex] = 0;
  if (wildCounter.n >= ctx.cfg.probability.maxWilds) weights[wildIndex] = 0;
  if (!ctx.cfg.scatterEnabled) weights[scatterIndex] = 0;
  else if (ctx.cfg.probability.scatterWeight != null) {
    weights[scatterIndex] = Math.round(ctx.cfg.probability.scatterWeight * 100);
  }
  if (exclude) {
    NAMES.forEach((name, index) => {
      if (exclude[name]) weights[index] = 0;
    });
  }
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) return drawSymbol(ctx, column, wildCounter, null);
  return NAMES[pick(weights)];
}

function fillColumn(ctx, column, cells, wildCounter, target, chainSymbols, mode) {
  const need = [];
  for (let row = 0; row < ROWS; row += 1) {
    if (cells[row] === null) need.push(row);
  }
  if (!need.length) return;

  let already = false;
  if (chainSymbols) {
    for (let row = 0; row < ROWS; row += 1) {
      const value = cells[row];
      if (value === null) continue;
      if (value === "wild" || chainSymbols[value] === true) {
        already = true;
        break;
      }
    }
  }

  let exclude = null;
  if (chainSymbols && already && secureRandomFloat() >= target) {
    // 即使保留格/自然发牌已形成连锁，也按目标概率拦截，避免补位后轻易升级为 5/6 连。
    exclude = { wild: true };
    for (const key of Object.keys(chainSymbols)) exclude[key] = true;
    for (let row = 0; row < ROWS; row += 1) {
      const value = cells[row];
      if (value === "wild" || chainSymbols[value] === true) cells[row] = null;
    }
    need.length = 0;
    for (let row = 0; row < ROWS; row += 1) {
      if (cells[row] === null) need.push(row);
    }
  } else if (chainSymbols && !already) {
    if (secureRandomFloat() < target) {
      const keys = Object.keys(chainSymbols);
      const weights = keys.map((key) => SYMBOLS[key].weight);
      const symbol = keys[pick(weights)];
      const row = need[secureRandomInt(need.length)];
      cells[row] = symbol;
    } else {
      exclude = { wild: true };
      for (const key of Object.keys(chainSymbols)) exclude[key] = true;
    }
  }

  for (const row of need) {
    if (cells[row] !== null) continue;
    const key = drawSymbol(ctx, column, wildCounter, exclude);
    if (key === "wild") wildCounter.n += 1;
    cells[row] = key;
  }
}

function dealGrid(ctx, mode) {
  const grid = [];
  const gold = [];
  const wildCounter = { n: 0 };
  for (let column = 0; column < REELS; column += 1) {
    const cells = Array(ROWS).fill(null);
    const chainSymbols = chainSet(grid, column);
    fillColumn(ctx, column, cells, wildCounter, gateTarget(ctx, column), chainSymbols, mode);
    const goldColumn = cells.map(
      (value) =>
        value !== "wild" && value !== "scatter" && secureRandomFloat() < gildChance(ctx, column, mode),
    );
    grid.push(cells);
    gold.push(goldColumn);
  }
  return { grid, gold };
}

function evalSymbol(ctx, grid, gold, symbol) {
  const colRows = [];
  for (let column = 0; column < REELS; column += 1) {
    const rows = matchRows(grid, column, symbol);
    colRows.push(rows.length ? rows : null);
  }
  if (!colRows[0] || !colRows[1] || !colRows[2]) return null;

  let count = 3;
  if (colRows[3]) {
    count = 4;
    if (colRows[4]) {
      count = 5;
      if (colRows[5]) count = 6;
    }
  }

  const cells = [];
  const remove = [];
  const transform = [];
  for (let column = 0; column < count; column += 1) {
    for (const row of colRows[column]) {
      const value = grid[column][row];
      cells.push([column, row]);
      if (value === symbol) {
        if (symbol === "wild") remove.push([column, row]);
        else if (gold[column][row] && ctx.cfg.gildTransformCols.includes(column)) {
          transform.push([column, row]);
        } else remove.push([column, row]);
      } else if (value === "wild") {
        remove.push([column, row]);
      }
    }
  }
  return { symbol, count, cells, remove, transform };
}

function countScatter(grid) {
  let count = 0;
  for (let column = 0; column < REELS; column += 1) {
    for (let row = 0; row < ROWS; row += 1) {
      if (grid[column][row] === "scatter") count += 1;
    }
  }
  return count;
}

function stepMult(ctx, step, mode) {
  const ladder = mode === "free" && ctx.cfg.freeMultLadder ? ctx.cfg.freeMultLadder : ctx.cfg.multLadder;
  if (ladder) return ladder[Math.min(step, ladder.length - 1)];
  return step + 1;
}

function freeFactor(ctx, mode) {
  if (mode !== "free" || !ctx.cfg.freeDouble) return 1;
  // 旧版界面展示酒桶 x2/x6/x12/x40，免费旋转再双倍。
  return ctx.barrel * 2;
}

function scatterPay(ctx, count) {
  if (!ctx.cfg.scatterEnabled || count < 3) return 0;
  return SYMBOLS.scatter.pay[Math.min(count, 6) - 3];
}

function freeSpinsFor(ctx, count, mode) {
  if (!ctx.cfg.freeEnabled || count < 3) return 0;
  if (mode === "base" || ctx.cfg.retriggerBase) {
    return Math.min(ctx.cfg.maxFree, ctx.cfg.baseFree + (count - 3) * ctx.cfg.perExtra);
  }
  return Math.min(ctx.cfg.maxFree, ctx.cfg.perExtra * (count - 2));
}

function settleGrid(ctx, grid, gold, betCents, mode, step, payScatter) {
  const mult = stepMult(ctx, step, mode) * freeFactor(ctx, mode);
  const scale = ctx.cfg.payScale || 1;
  const wins = [];
  let lineTotal = 0;

  for (const symbol of WIN_SYMBOLS) {
    const match = evalSymbol(ctx, grid, gold, symbol);
    if (!match) continue;
    const pay = (SYMBOLS[symbol].pay[match.count - 3] || 0) * scale;
    const paid = pay * betCents * mult;
    wins.push({
      symbol,
      count: match.count,
      mult,
      pay,
      paidCents: Math.round(paid),
      cells: match.cells,
      remove: match.remove,
      transform: match.transform,
    });
    lineTotal += paid;
  }

  const scatters = countScatter(grid);
  const scatterWin = payScatter ? scatterPay(ctx, scatters) * betCents * mult * scale : 0;
  wins.sort((a, b) => b.paidCents - a.paidCents);
  return {
    wins,
    lineTotal,
    scatterWin,
    total: lineTotal + scatterWin,
    scatters,
    mult,
  };
}

export function settleSlot(game, betCents, mode, tuning) {
  const ctx = createContext(game, mode, tuning);
  const deal = dealGrid(ctx, mode);
  let grid = deal.grid;
  let gold = deal.gold;
  let totalRaw = 0;
  const frames = [];
  let previousPopped = [];
  let firstScatters = 0;
  let maxScatters = 0;

  for (let step = 0; step < 25; step += 1) {
    const result = settleGrid(ctx, grid, gold, betCents, mode, step, step === 0);
    if (step === 0) firstScatters = result.scatters;
    maxScatters = Math.max(maxScatters, result.scatters);
    frames.push({
      grid: grid.map((column) => column.slice()),
      gold: gold.map((column) => column.slice()),
      wins: result.wins,
      winCents: Math.round(result.total),
      mult: result.mult,
      scatters: result.scatters,
      popped: previousPopped,
    });
    totalRaw += result.total;
    if (!result.wins.length) break;

    const hit = {};
    const transform = {};
    let removeCount = 0;
    let transformCount = 0;
    for (const win of result.wins) {
      for (const [column, row] of win.remove) {
        const key = `${column},${row}`;
        if (!hit[key]) {
          hit[key] = true;
          removeCount += 1;
        }
      }
      for (const [column, row] of win.transform) {
        const key = `${column},${row}`;
        if (!transform[key]) {
          transform[key] = true;
          transformCount += 1;
        }
      }
    }
    if (!removeCount && !transformCount) break;

    const wildCounter = { n: 0 };
    for (let column = 0; column < REELS; column += 1) {
      for (let row = 0; row < ROWS; row += 1) {
        if (!hit[`${column},${row}`] && grid[column][row] === "wild") wildCounter.n += 1;
      }
    }

    ctx.chainTargets = rollChainTargets(ctx.cfg, mode, Math.pow(ctx.cfg.probability.cascadeDecay, step + 1));
    const newGrid = [];
    const newGold = [];
    const popped = [];
    for (let column = 0; column < REELS; column += 1) {
      const keep = [];
      const keepGold = [];
      for (let row = ROWS - 1; row >= 0; row -= 1) {
        const key = `${column},${row}`;
        if (transform[key]) {
          if (column !== ctx.wildPairBlock && wildCounter.n < ctx.cfg.probability.maxWilds) {
            keep.unshift("wild");
            keepGold.unshift(false);
            wildCounter.n += 1;
          }
          continue;
        }
        if (hit[key]) continue;
        keep.unshift(grid[column][row]);
        keepGold.unshift(gold[column][row]);
      }

      const missing = ROWS - keep.length;
      const cells = Array(missing).fill(null).concat(keep);
      const chainSymbols = chainSet(newGrid, column);
      fillColumn(ctx, column, cells, wildCounter, gateTarget(ctx, column), chainSymbols, mode);
      let goldColumn = Array.from(
        { length: missing },
        () => secureRandomFloat() < gildChance(ctx, column, mode),
      ).concat(keepGold);
      goldColumn = goldColumn.map(
        (value, row) => Boolean(value) && cells[row] !== "wild" && cells[row] !== "scatter",
      );
      if (mode === "free" && ctx.cfg.freeGildForceCols.includes(column)) {
        goldColumn = goldColumn.map((value, row) =>
          cells[row] !== "wild" && cells[row] !== "scatter" ? true : value,
        );
      }
      newGrid.push(cells);
      newGold.push(goldColumn);
      for (let row = 0; row < ROWS; row += 1) {
        if (
          hit[`${column},${row}`] ||
          transform[`${column},${row}`] ||
          cells[row] !== grid[column][row] ||
          goldColumn[row] !== gold[column][row]
        ) {
          popped.push([column, row]);
        }
      }
    }
    grid = newGrid;
    gold = newGold;
    previousPopped = popped;
  }

  let event = null;
  let eventAmtCents = 0;
  if (secureRandomFloat() < Math.min(0.05, RARE.luckyRate * (ctx.tuning ? ctx.tuning.high : 1))) {
    event = "lucky";
    eventAmtCents = Math.floor(
      betCents * (RARE.luckyMinMult + secureRandomFloat() * (RARE.luckyMaxMult - RARE.luckyMinMult)),
    );
    totalRaw += eventAmtCents;
  }

  const capCents = betCents >= CAP_FREE_BET_CENTS ? null : betCents * CAP_RATE;
  let totalCents = Math.round(totalRaw);
  let capped = false;
  if (capCents !== null && totalCents > capCents) {
    totalCents = capCents;
    capped = true;
  }
  if (!Number.isSafeInteger(totalCents)) {
    // 极端大倍率下避免把不安全整数写入 D1；正常投注档位不会触及此保护。
    totalCents = Number.MAX_SAFE_INTEGER;
    capped = true;
  }

  return {
    game,
    mode,
    betCents,
    frames,
    totalCents,
    winCents: totalCents,
    firstScatters,
    maxScatters,
    freeSpins: freeSpinsFor(ctx, maxScatters, mode),
    event,
    eventAmtCents,
    capped,
    capCents,
    barrel: ctx.barrel,
    freeFactor: freeFactor(ctx, mode),
  };
}
