// SSS娱乐老虎机云端发牌与结算。
// 规则与平衡参数沿用已确认的平衡优化版；随机数来自服务器 Web Crypto。

export const BET_LEVELS_CENTS = [100, 200, 500, 1000, 2000, 5000, 10000];

const SYMBOLS = {
  J: { weight: 14, pay: [0.06, 0.12, 0.35, 1] },
  Q: { weight: 13, pay: [0.06, 0.14, 0.4, 1.2] },
  K: { weight: 12, pay: [0.08, 0.16, 0.5, 1.5] },
  A: { weight: 11, pay: [0.08, 0.2, 0.6, 2] },
  pistol: { weight: 9, pay: [0.1, 0.25, 0.8, 2.5] },
  compass: { weight: 8, pay: [0.12, 0.3, 1, 3.5] },
  map: { weight: 7, pay: [0.15, 0.4, 1.4, 5] },
  cannon: { weight: 6, pay: [0.2, 0.5, 1.8, 6] },
  wench: { weight: 4, pay: [0.3, 0.8, 3, 10] },
  captain: { weight: 3, pay: [0.4, 1.2, 5, 18] },
  wild: { weight: 1, pay: [0.5, 2, 8, 30] },
  scatter: { weight: 1, pay: [1, 3, 10, 30] },
};
const NAMES = Object.keys(SYMBOLS);
const WEIGHTS = NAMES.map((key) => SYMBOLS[key].weight);
const WIN_SYMBOLS = NAMES.filter((key) => key !== "scatter");
const REELS = 6;
const ROWS = 6;
const MAX_WILDS = 5;
const GILD_RATE = 0.07;
const FREE_GILD_RATE = 0.16;
const MJ_LADDER = [1, 1.5, 2, 2.5, 3, 4, 5, 6];
const CHAIN_BASE = { e3: 0.3, e4: 0.06, e5: 0.008, e6: 0.0015 };
const CHAIN_T1 = 0.95;
const CHAIN_EXTRA_DOWN = 30;
const CAP_RATE = 250;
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
    baseFree: 10,
    perExtra: 4,
    maxFree: 50,
    buyFree: true,
    multLadder: null,
    payScale: 0.66,
  },
  mj: {
    key: "mj",
    noWildCols: [0],
    noGildCols: [0],
    gildTransformCols: [1, 2, 3, 4, 5],
    freeGildForceCols: [],
    freeEnabled: false,
    scatterEnabled: false,
    baseFree: 0,
    perExtra: 0,
    maxFree: 0,
    buyFree: false,
    multLadder: MJ_LADDER,
    payScale: 0.75,
  },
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

function rollChainTargets() {
  const k = 5 + secureRandomFloat() * 5;
  const e4 = CHAIN_BASE.e4 / k;
  const e5 = CHAIN_BASE.e5 / (k * CHAIN_EXTRA_DOWN);
  const e6 = CHAIN_BASE.e6 / (k * CHAIN_EXTRA_DOWN);
  const ge6 = e6;
  const ge5 = e5 + e6;
  const ge4 = e4 + ge5;
  const ge3 = CHAIN_BASE.e3 + ge4;
  return [0, CHAIN_T1, ge3 / CHAIN_T1, ge4 / ge3, ge5 / ge4, ge6 / ge5];
}

function createContext(game) {
  return {
    cfg: SLOT_CONFIG[game],
    wildPairBlock: secureRandomFloat() < 0.5 ? 1 : 2,
    chainTargets: rollChainTargets(),
  };
}

function gateTarget(ctx, column) {
  return ctx.chainTargets[column] || 0;
}

function gildChance(ctx, column, mode) {
  if ((ctx.cfg.noGildCols || []).includes(column)) return 0;
  if (mode === "free" && ctx.cfg.freeGildForceCols.includes(column)) return 1;
  return mode === "free" ? FREE_GILD_RATE : GILD_RATE;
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
  const weights = WEIGHTS.slice();
  const wildIndex = NAMES.indexOf("wild");
  const scatterIndex = NAMES.indexOf("scatter");
  if (ctx.cfg.noWildCols.includes(column)) weights[wildIndex] = 0;
  if (column === ctx.wildPairBlock) weights[wildIndex] = 0;
  if (wildCounter.n >= MAX_WILDS) weights[wildIndex] = 0;
  if (!ctx.cfg.scatterEnabled) weights[scatterIndex] = 0;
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
  if (chainSymbols && !already) {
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
    const goldColumn = Array.from({ length: ROWS }, () => secureRandomFloat() < gildChance(ctx, column, mode));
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

function stepMult(ctx, step) {
  if (ctx.cfg.multLadder) return ctx.cfg.multLadder[Math.min(step, ctx.cfg.multLadder.length - 1)];
  return Math.min(1 + step * 0.5, 4);
}

function scatterPay(ctx, count) {
  if (!ctx.cfg.scatterEnabled || count < 3) return 0;
  return SYMBOLS.scatter.pay[Math.min(count, 6) - 3];
}

function freeSpinsFor(ctx, count, mode) {
  if (!ctx.cfg.freeEnabled || count < 3) return 0;
  if (mode === "base") {
    return Math.min(ctx.cfg.maxFree, ctx.cfg.baseFree + (count - 3) * ctx.cfg.perExtra);
  }
  return Math.min(ctx.cfg.maxFree, ctx.cfg.perExtra * (count - 2));
}

function settleGrid(ctx, grid, gold, betCents, mode, step, payScatter) {
  const mult = stepMult(ctx, step);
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

export function settleSlot(game, betCents, mode) {
  const ctx = createContext(game);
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

    const newGrid = [];
    const newGold = [];
    const popped = [];
    for (let column = 0; column < REELS; column += 1) {
      const keep = [];
      const keepGold = [];
      for (let row = ROWS - 1; row >= 0; row -= 1) {
        const key = `${column},${row}`;
        if (transform[key]) {
          if (column !== ctx.wildPairBlock && wildCounter.n < MAX_WILDS) {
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
  if (secureRandomFloat() < RARE.luckyRate) {
    event = "lucky";
    eventAmtCents = Math.floor(
      betCents * (RARE.luckyMinMult + secureRandomFloat() * (RARE.luckyMaxMult - RARE.luckyMinMult)),
    );
    totalRaw += eventAmtCents;
  }

  const capCents = betCents * CAP_RATE;
  let totalCents = Math.round(totalRaw);
  let capped = false;
  if (totalCents > capCents) {
    totalCents = capCents;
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
  };
}
