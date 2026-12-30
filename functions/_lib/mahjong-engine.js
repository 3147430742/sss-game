// SSS娱乐多人房间麻将纯引擎：无状态、无 I/O，可在 Cloudflare Pages Functions 与 Node 测试中直接使用。
//
// 牌编码：tile = { id, suit: 'wan'|'tong'|'tiao'|'feng'|'jian', rank, label }
//   wan/tong/tiao rank 1-9；feng rank 1-4 = 东南西北；jian rank 1-3 = 中发白。
//   id 唯一，形如 'wan-1-0'（同种牌的第 0..3 张）。
// 玩法 variant：'tuidaohu'（推倒胡）|'hongzhong'（红中）|'xuezhan'（血战）。
//   三种玩法牌墙均为 136 张：万/筒/条各 1-9×4、风 4 种×4、箭 3 种×4。
//   红中玩法中红中（jian-1）为癞子，可代替任意牌。
//
// 癞子约定（重要）：
//   canWin / winningTiles / shanten / botChooseDiscard 的 tiles 默认【不含】癞子，
//   癞子张数单独用 options.wildCount 传入，函数用癞子补任意牌。
//   容错：若 tiles 里仍留有红中且（variant==='hongzhong' 或 wildCount>0），
//   函数会把其中的红中按癞子处理，有效癞子数取 max(wildCount, tiles 中红中张数)，
//   不会重复计数。因此推倒胡/血战里普通的红中（wildCount=0 且非红中玩法）仍是普通牌。
//
// 含碰/杠时的等效牌约定：
//   canWin 传入的 tiles 应为全部等效牌，即 手牌 + melds×3 = 14 张
//   （杠按 3 张等效计，不要把杠的第 4 张也传进来）。
//   若已碰/杠，请同时传 options.meldCount>0，此时不判七对（七对必须门清无副露）。
//   函数也接受 2/5/8/11 张等效牌（3n+2）判标准胡。
//
// 番型表（evaluateMahjongWin，基础 1 番，封顶 8 番，multiplier = 2^(fan-1)，封顶 128）：
//   平胡（无加番）      1 番
//   门清                +1（无碰/明杠；暗杠不破门清）
//   自摸                +1
//   杠上花              +1（调用方传 kongDraw:true 表示杠后补牌自摸）
//   碰碰胡              +2（全刻子/杠 + 将，七对不叠加碰碰胡）
//   七对                +2（无副露，含癞子补对；四张同牌按两对计，不另设豪华七对）
//   混一色              +2（一门数牌 + 字牌）
//   清一色              +3（一门数牌，无字牌）
//   字一色              +3（全字牌）
//   红中玩法：无红中 +1（硬胡）；1 张红中不加番；2 张 +1（双红中）；
//             3 张 +2（三红中）；4 张 +3（四红中）。即 max(0, 红中张数-1)，无红中特例 +1。
//   清一色/混一色判定时癞子不计花色（癞子可变成该门牌）。

export const MAHJONG_VARIANTS = ["tuidaohu", "hongzhong", "xuezhan"];

const SUITS = ["wan", "tong", "tiao", "feng", "jian"];
const SUIT_ORDER = { wan: 0, tong: 1, tiao: 2, feng: 3, jian: 4 };
const NUMBERED_SUITS = ["wan", "tong", "tiao"];
const RANK_CN = ["", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
const FENG_LABELS = ["", "东", "南", "西", "北"];
const JIAN_LABELS = ["", "中", "发", "白"];

// 34 种牌的 key，顺序即内部计数数组下标：万1-9、筒1-9、条1-9、风1-4、箭1-3。
export const TILE_KINDS = (() => {
  const kinds = [];
  for (const suit of NUMBERED_SUITS) for (let rank = 1; rank <= 9; rank += 1) kinds.push(`${suit}-${rank}`);
  for (let rank = 1; rank <= 4; rank += 1) kinds.push(`feng-${rank}`);
  for (let rank = 1; rank <= 3; rank += 1) kinds.push(`jian-${rank}`);
  return kinds;
})();

const KIND_INDEX = new Map(TILE_KINDS.map((key, index) => [key, index]));
const HONGZHONG_KEY = "jian-1";
const HONGZHONG_INDEX = KIND_INDEX.get(HONGZHONG_KEY);

export function tileKey(tile) {
  return `${tile.suit}-${tile.rank}`;
}

export function tileLabel(tile) {
  if (!tile) return "";
  const rank = Number(tile.rank);
  if (tile.suit === "wan") return `${RANK_CN[rank]}万`;
  if (tile.suit === "tong") return `${RANK_CN[rank]}筒`;
  if (tile.suit === "tiao") return `${RANK_CN[rank]}条`;
  if (tile.suit === "feng") return FENG_LABELS[rank] || "";
  if (tile.suit === "jian") return JIAN_LABELS[rank] || "";
  return tile.label || "";
}

export function makeTile(suit, rank, copy = 0) {
  const tile = { id: `${suit}-${rank}-${copy}`, suit, rank: Number(rank), label: "" };
  tile.label = tileLabel(tile);
  return tile;
}

export function isWildTile(tile, variant) {
  return variant === "hongzhong" && tile && tileKey(tile) === HONGZHONG_KEY;
}

function defaultRandomInt(maxExclusive) {
  // Web Crypto 无偏随机（拒绝采样），Node 与 Cloudflare Workers 均可用。
  const limit = Math.floor(4294967296 / maxExclusive) * maxExclusive;
  const buf = new Uint32Array(1);
  let value;
  do {
    crypto.getRandomValues(buf);
    value = buf[0];
  } while (value >= limit);
  return value % maxExclusive;
}

/**
 * 构建并洗好的 136 张牌墙。
 * @param {string} variant 'tuidaohu'|'hongzhong'|'xuezhan'（三者构成相同，红中玩法仅红中为癞子）
 * @param {(maxExclusive:number)=>number} [randomInt] 可注入随机源（测试用），返回 [0, maxExclusive) 整数
 */
export function buildMahjongWall(variant = "tuidaohu", randomInt = defaultRandomInt) {
  if (!MAHJONG_VARIANTS.includes(variant)) throw new Error(`unknown mahjong variant: ${variant}`);
  const wall = [];
  for (const suit of NUMBERED_SUITS) {
    for (let rank = 1; rank <= 9; rank += 1) {
      for (let copy = 0; copy < 4; copy += 1) wall.push(makeTile(suit, rank, copy));
    }
  }
  for (let rank = 1; rank <= 4; rank += 1) {
    for (let copy = 0; copy < 4; copy += 1) wall.push(makeTile("feng", rank, copy));
  }
  for (let rank = 1; rank <= 3; rank += 1) {
    for (let copy = 0; copy < 4; copy += 1) wall.push(makeTile("jian", rank, copy));
  }
  for (let i = wall.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    if (!Number.isInteger(j) || j < 0 || j > i) throw new Error("randomInt must return integer in [0, maxExclusive)");
    [wall[i], wall[j]] = [wall[j], wall[i]];
  }
  return wall;
}

/** 返回排序后的新数组（万→筒→条→风→箭，同花色按 rank），不修改入参。 */
export function sortTiles(tiles) {
  return [...tiles].sort((a, b) => {
    const suitDiff = SUIT_ORDER[a.suit] - SUIT_ORDER[b.suit];
    if (suitDiff !== 0) return suitDiff;
    if (a.rank !== b.rank) return a.rank - b.rank;
    return String(a.id).localeCompare(String(b.id));
  });
}

/** @returns {Map<string, number>} key 为 `${suit}-${rank}` */
export function countTiles(tiles) {
  const counts = new Map();
  for (const tile of tiles) {
    const key = tileKey(tile);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

// ---- 内部：计数数组与癞子归一化 ----

function clampWild(value) {
  const n = Math.trunc(Number(value) || 0);
  return Math.min(4, Math.max(0, n));
}

/**
 * 把 tiles + options 归一化为 counts[34]（不含癞子）与有效癞子数。
 * tiles 中残留的红中在红中语境下按癞子处理（见文件头约定）。
 */
function normalize(tiles, options = {}) {
  const opts = options || {};
  const declaredWild = clampWild(opts.wildCount);
  const hongzhongContext = opts.variant === "hongzhong" || declaredWild > 0;
  const counts = new Array(34).fill(0);
  const nonWildTiles = [];
  let hongzhongInTiles = 0;
  for (const tile of tiles || []) {
    const key = tileKey(tile);
    if (hongzhongContext && key === HONGZHONG_KEY) {
      hongzhongInTiles += 1;
      continue;
    }
    const index = KIND_INDEX.get(key);
    if (index === undefined) throw new Error(`unknown tile: ${key}`);
    counts[index] += 1;
    nonWildTiles.push(tile);
  }
  const wild = hongzhongContext ? Math.max(declaredWild, hongzhongInTiles) : 0;
  const total = nonWildTiles.length + wild;
  return { counts, wild, total, nonWildTiles, hongzhongInTiles };
}

function isNumberedIndex(index) {
  return index < 27;
}
function rankOfIndex(index) {
  return (index % 9) + 1;
}

// ---- 胡牌判定 ----

/** counts（不含将）能否全部拆成面子，wild 张癞子可补任意牌。
 * 优化依据（交换论证）：癞子比任何本牌都灵活，若某面子用癞子占位而同种本牌
 * 用在别处/闲置，互换后仍是合法拆分。故只需考虑：刻子尽量用本牌、
 * 顺子空位有本牌时用本牌、仅无本牌时用癞子。分支因此大幅减少。 */
function canFormMelds(counts, wild, memo) {
  let first = -1;
  let sum = 0;
  for (let i = 0; i < 34; i += 1) {
    sum += counts[i];
    if (first < 0 && counts[i] > 0) first = i;
  }
  if (first < 0) return wild % 3 === 0; // 纯癞子面子
  if ((sum + wild) % 3 !== 0) return false;
  const memoKey = `${counts.join(",")}|${wild}`;
  if (memo.has(memoKey)) return memo.get(memoKey);

  let result = false;
  const i = first;

  // 刻子：尽量用本牌，缺口用癞子。
  const tripletTiles = Math.min(3, counts[i]);
  if (3 - tripletTiles <= wild) {
    counts[i] -= tripletTiles;
    result = canFormMelds(counts, wild - (3 - tripletTiles), memo);
    counts[i] += tripletTiles;
  }

  // 顺子：包含 i 的三种位置（i 为头/中/尾），其余位置有本牌用本牌、无则用癞子。
  if (!result && isNumberedIndex(i)) {
    const suitStart = Math.floor(i / 9) * 9;
    for (const start of [i - 2, i - 1, i]) {
      if (result) break;
      if (start < suitStart || start + 2 > suitStart + 8) continue;
      const slots = [start, start + 1, start + 2].filter((slot) => slot !== i);
      const needWild = slots.filter((slot) => counts[slot] === 0).length;
      if (needWild > wild) continue;
      const usedSlots = slots.filter((slot) => counts[slot] > 0);
      counts[i] -= 1;
      for (const slot of usedSlots) counts[slot] -= 1;
      result = canFormMelds(counts, wild - needWild, memo);
      counts[i] += 1;
      for (const slot of usedSlots) counts[slot] += 1;
    }
  }

  memo.set(memoKey, result);
  return result;
}

/** 标准型：4 面子 + 1 将（等效牌 3n+2 张时为 n 面子 + 1 将）。 */
function canWinStandard(countsInput, wild) {
  const counts = [...countsInput];
  const memo = new Map();
  // 将牌候选：已有对子 / 单张+癞子 / 两张癞子（将牌种类不影响其余拆分，只需试一次）。
  for (let i = 0; i < 34; i += 1) {
    if (counts[i] >= 2) {
      counts[i] -= 2;
      const ok = canFormMelds(counts, wild, memo);
      counts[i] += 2;
      if (ok) return true;
    }
    if (counts[i] === 1 && wild >= 1) {
      counts[i] -= 1;
      const ok = canFormMelds(counts, wild - 1, memo);
      counts[i] += 1;
      if (ok) return true;
    }
  }
  if (wild >= 2 && canFormMelds(counts, wild - 2, memo)) return true;
  return false;
}

/** 七对：癞子优先补单张成对，剩余癞子两两成对；四张同牌按两对计。 */
function canWinSevenPairs(counts, wild) {
  let pairs = 0;
  let singles = 0;
  for (let i = 0; i < 34; i += 1) {
    pairs += Math.floor(counts[i] / 2);
    singles += counts[i] % 2;
  }
  const pairedSingles = Math.min(singles, wild);
  const restWild = wild - pairedSingles;
  return pairs + pairedSingles + Math.floor(restWild / 2) >= 7;
}

/**
 * 是否胡牌。tiles 为全部等效牌（不含癞子，见文件头约定），长度 3n+2（通常 14）。
 * @param {object} [options] { wildCount, variant, meldCount } meldCount>0 时不判七对。
 */
export function canWin(tiles, options = {}) {
  const { counts, wild, total } = normalize(tiles, options);
  if (total % 3 !== 2) return false;
  if (canWinStandard(counts, wild)) return true;
  const meldCount = Math.trunc(Number(options?.meldCount) || 0);
  if (total === 14 && meldCount === 0 && canWinSevenPairs(counts, wild)) return true;
  return false;
}

/**
 * 听牌判断：13 张（3n+1）时返回所有能胡的牌 key 列表（遍历 34 种）。
 * 红中语境下摸到红中按多一张癞子计算，'jian-1' 也会出现在结果中（若能胡）。
 * 已有 4 张的种类不会返回（牌墙里没有第 5 张）。
 */
export function winningTiles(tiles, options = {}) {
  const { counts, wild, total, nonWildTiles } = normalize(tiles, options);
  if (total % 3 !== 1) return [];
  const hongzhongContext = options?.variant === "hongzhong" || wild > 0;
  const result = [];
  for (let i = 0; i < 34; i += 1) {
    const key = TILE_KINDS[i];
    if (i === HONGZHONG_INDEX && hongzhongContext) {
      if (wild >= 4) continue;
      if (canWin(nonWildTiles, { wildCount: wild + 1, meldCount: options?.meldCount })) result.push(key);
      continue;
    }
    if (counts[i] >= 4) continue;
    const [suit, rank] = key.split("-");
    const candidate = makeTile(suit, Number(rank), counts[i]);
    if (canWin([...nonWildTiles, candidate], { wildCount: wild, meldCount: options?.meldCount })) {
      result.push(key);
    }
  }
  return result;
}

// ---- 向听数 ----

/**
 * 标准型向听 DFS：最大化 2*面子 + min(搭子, 目标面子-面子) + 将。
 * 癞子可参与刻子/顺子/将/搭子，也可单独留作浮张（叶节点结算）。
 * 同 canFormMelds 的交换论证：癞子只补无本牌的空位，刻子/对子尽量用本牌。
 * 记忆化返回 (面子,搭子,将) 的 Pareto 前沿，与到达该状态的路径无关。
 */
function standardShanten(countsInput, wild, targetMelds) {
  const counts = [...countsInput];
  const memo = new Map();

  function pruneFrontier(list) {
    const capped = list.map(([m, t, p]) => [
      Math.min(m, targetMelds),
      Math.min(t, targetMelds),
      p ? 1 : 0,
    ]);
    return capped.filter(
      (a, idx) =>
        !capped.some(
          (b, j) => j !== idx && b[0] >= a[0] && b[1] >= a[1] && b[2] >= a[2] &&
            (b[0] > a[0] || b[1] > a[1] || b[2] > a[2] || j < idx),
        ),
    );
  }

  function leafFrontier(restWild) {
    // 剩余癞子可组成面子(3)/将(2)/搭子浮张(1)，枚举分配。
    const list = [];
    for (let dm = 0; dm * 3 <= restWild; dm += 1) {
      for (let dp = 0; dp <= 1; dp += 1) {
        for (let dt = 0; dt <= restWild; dt += 1) {
          if (dm * 3 + dp * 2 + dt > restWild) continue;
          list.push([dm, dt, dp]);
        }
      }
    }
    return pruneFrontier(list);
  }

  function dfs(wildLeft) {
    let first = -1;
    for (let i = 0; i < 34; i += 1) {
      if (counts[i] > 0) { first = i; break; }
    }
    if (first < 0) return leafFrontier(wildLeft);
    const memoKey = `${counts.join(",")}|${wildLeft}`;
    if (memo.has(memoKey)) return memo.get(memoKey);

    const i = first;
    const results = [];
    const branch = (wildUsed, dm, dt, dp, apply) => {
      if (wildUsed > wildLeft) return;
      const undo = apply();
      for (const [m, t, p] of dfs(wildLeft - wildUsed)) {
        results.push([m + dm, t + dt, p || dp ? 1 : 0]);
      }
      undo();
    };
    const take = (slots) => () => {
      for (const slot of slots) counts[slot] -= 1;
      return () => { for (const slot of slots) counts[slot] += 1; };
    };

    // 1) 把一张 i 当孤张跳过。
    branch(0, 0, 0, 0, take([i]));

    // 2) 刻子面子：尽量用本牌，缺口用癞子。
    const tripletTiles = Math.min(3, counts[i]);
    branch(3 - tripletTiles, 1, 0, 0, take(new Array(tripletTiles).fill(i)));

    // 3) 将牌与对子型搭子：有对子用对子，单张则配癞子。
    if (counts[i] >= 2) {
      branch(0, 0, 0, 1, take([i, i]));
      branch(0, 0, 1, 0, take([i, i]));
    } else if (wildLeft >= 1) {
      branch(1, 0, 0, 1, take([i]));
      branch(1, 0, 1, 0, take([i]));
    }

    // 4) 顺子面子与顺子型搭子（两面/边张与嵌张，空位无本牌时用癞子）。
    if (isNumberedIndex(i)) {
      const suitStart = Math.floor(i / 9) * 9;
      const shapes = [
        { slots: [i, i + 1, i + 2], meld: true },
        { slots: [i - 1, i, i + 1], meld: true },
        { slots: [i - 2, i - 1, i], meld: true },
        { slots: [i, i + 1], meld: false },
        { slots: [i - 1, i], meld: false },
        { slots: [i, i + 2], meld: false },
        { slots: [i - 2, i], meld: false },
      ];
      for (const shape of shapes) {
        if (shape.slots.some((slot) => slot < suitStart || slot > suitStart + 8)) continue;
        const others = shape.slots.filter((slot) => slot !== i);
        const usedSlots = others.filter((slot) => counts[slot] > 0);
        const needWild = others.length - usedSlots.length;
        branch(needWild, shape.meld ? 1 : 0, shape.meld ? 0 : 1, 0, take([i, ...usedSlots]));
      }
    }

    const frontier = pruneFrontier(results);
    memo.set(memoKey, frontier);
    return frontier;
  }

  let bestScore = -Infinity;
  for (const [melds, taatsu, pair] of dfs(wild)) {
    const t = Math.min(taatsu, Math.max(0, targetMelds - melds));
    bestScore = Math.max(bestScore, 2 * melds + t + pair);
  }
  return 2 * targetMelds - bestScore;
}

/** 七对向听：6 - 对子数 + max(0, 7 - 种类数)，癞子可补单张/自成对/作新种类浮张。 */
function sevenPairsShanten(counts, wild) {
  let pairs = 0;
  let singles = 0;
  let kinds = 0;
  for (let i = 0; i < 34; i += 1) {
    if (counts[i] > 0) kinds += 1;
    pairs += Math.floor(counts[i] / 2);
    singles += counts[i] % 2;
  }
  let best = Infinity;
  for (let pairSingles = 0; pairSingles <= Math.min(singles, wild); pairSingles += 1) {
    for (let wildPairs = 0; wildPairs * 2 <= wild - pairSingles; wildPairs += 1) {
      for (let wildKind = 0; wildKind <= 1; wildKind += 1) {
        if (pairSingles + wildPairs * 2 + wildKind > wild) continue;
        const p = pairs + pairSingles + wildPairs;
        const d = kinds + wildPairs + wildKind;
        best = Math.min(best, 6 - p + Math.max(0, 7 - d));
      }
    }
  }
  return best;
}

/**
 * 向听数：-1 = 已胡，0 = 听牌，n = n 向听。标准型与七对取小（有副露时不算七对）。
 * tiles 通常 13 张（3n+1），也接受 14 张（3n+2，胡牌返回 -1）。
 * options: { wildCount, variant, meldCount }
 */
export function shanten(tiles, options = {}) {
  const { counts, wild, total } = normalize(tiles, options);
  const targetMelds = Math.floor((total - 1) / 3);
  let result = standardShanten(counts, wild, Math.max(0, targetMelds));
  const meldCount = Math.trunc(Number(options?.meldCount) || 0);
  if ((total === 13 || total === 14) && meldCount === 0) {
    result = Math.min(result, sevenPairsShanten(counts, wild));
  }
  return result;
}

// ---- 番型结算 ----

/** 全刻子判定（碰碰胡）：手牌部分（等效 3n+2）只能拆成刻子 + 将。 */
function canWinAllTriplets(countsInput, wild) {
  const counts = [...countsInput];
  function formTriplets(wildLeft) {
    let first = -1;
    for (let i = 0; i < 34; i += 1) {
      if (counts[i] > 0) { first = i; break; }
    }
    if (first < 0) return wildLeft % 3 === 0;
    const k = Math.min(3, counts[first]);
    if (3 - k > wildLeft) return false;
    counts[first] -= k;
    const ok = formTriplets(wildLeft - (3 - k));
    counts[first] += k;
    return ok;
  }
  for (let i = 0; i < 34; i += 1) {
    if (counts[i] >= 2) {
      counts[i] -= 2;
      const ok = formTriplets(wild);
      counts[i] += 2;
      if (ok) return true;
    }
    if (counts[i] === 1 && wild >= 1) {
      counts[i] -= 1;
      const ok = formTriplets(wild - 1);
      counts[i] += 1;
      if (ok) return true;
    }
  }
  if (wild >= 2 && formTriplets(wild - 2)) return true;
  return false;
}

/**
 * 胡牌番型结算。番型表见文件头。
 * @param {object} input
 * @param {Array} input.handTiles 手牌；若为 3n+1 张且传了 winTile，winTile 会被并入手牌；
 *                                若为 3n+2 张，视为已包含 winTile，不再重复添加。
 * @param {Array} [input.melds] [{ type:'pong'|'kong'|'concealedKong', tiles }]
 * @param {object} [input.winTile] 胡的那张牌
 * @param {boolean} [input.selfDrawn] 自摸
 * @param {boolean} [input.kongDraw] 杠上花（杠后补牌自摸，调用方标记）
 * @param {string} [input.variant]
 * @param {number} [input.wildCount] 红中张数；不传则按 handTiles 中的红中张数计（红中玩法）
 * @returns {{fan:number, multiplier:number, patterns:string[], isWin:boolean}}
 *   fan 1..8，multiplier = 2^(fan-1)（1..128）。isWin 为等效牌是否真的构成胡牌，
 *   调用方应先确认 isWin 再按 fan 结算。
 */
export function evaluateMahjongWin(input = {}) {
  const {
    handTiles = [],
    melds = [],
    winTile = null,
    selfDrawn = false,
    kongDraw = false,
    afterKong = false,
    variant = "tuidaohu",
  } = input;
  const gangShangHua = Boolean(kongDraw || afterKong);

  const hand = [...handTiles];
  if (winTile && hand.length % 3 === 1) hand.push(winTile);

  const { counts, wild, nonWildTiles } = normalize(hand, {
    variant,
    wildCount: input.wildCount,
  });
  const effectiveWild = variant === "hongzhong" ? wild : 0;

  // 副露等效牌：杠按 3 张计。
  const meldEquivalentTiles = [];
  for (const meld of melds) {
    const tiles = meld?.tiles || [];
    meldEquivalentTiles.push(...tiles.slice(0, 3));
  }
  const isWin = canWin([...nonWildTiles, ...meldEquivalentTiles], {
    wildCount: effectiveWild,
    meldCount: melds.length,
  });

  const patterns = [];
  let fan = 1;

  const isSevenPairs =
    melds.length === 0 &&
    nonWildTiles.length + effectiveWild === 14 &&
    canWinSevenPairs(counts, effectiveWild);

  // 门清：无碰/明杠（暗杠不破门清）。
  const concealed = melds.every((meld) => meld?.type === "concealedKong");
  if (concealed) {
    patterns.push("门清");
    fan += 1;
  }
  if (selfDrawn) {
    patterns.push("自摸");
    fan += 1;
  }
  if (gangShangHua) {
    patterns.push("杠上花");
    fan += 1;
  }
  if (isSevenPairs) {
    patterns.push("七对");
    fan += 2;
  } else if (canWinAllTriplets(counts, effectiveWild)) {
    // 副露均为碰/杠（刻子型），手牌全刻子即碰碰胡；七对不叠加。
    patterns.push("碰碰胡");
    fan += 2;
  }

  // 花色：癞子不计花色。
  const numberedSuits = new Set();
  let hasHonors = false;
  for (const tile of [...nonWildTiles, ...meldEquivalentTiles]) {
    if (NUMBERED_SUITS.includes(tile.suit)) numberedSuits.add(tile.suit);
    else hasHonors = true;
  }
  if (numberedSuits.size === 1 && !hasHonors) {
    patterns.push("清一色");
    fan += 3;
  } else if (numberedSuits.size === 1 && hasHonors) {
    patterns.push("混一色");
    fan += 2;
  } else if (numberedSuits.size === 0 && hasHonors) {
    patterns.push("字一色");
    fan += 3;
  }

  if (variant === "hongzhong") {
    if (effectiveWild === 0) {
      patterns.push("无红中");
      fan += 1;
    } else if (effectiveWild === 2) {
      patterns.push("双红中");
      fan += 1;
    } else if (effectiveWild === 3) {
      patterns.push("三红中");
      fan += 2;
    } else if (effectiveWild >= 4) {
      patterns.push("四红中");
      fan += 3;
    }
    // 1 张红中不加番。
  }

  if (patterns.length === 0) patterns.push("平胡");
  fan = Math.min(8, Math.max(1, fan));
  const multiplier = Math.min(128, 2 ** (fan - 1));
  return { fan, multiplier, patterns, isWin };
}

// ---- 机器人出牌 ----

/** 保留价值启发式：对子/搭子连接越多越值得留，孤张字牌/边张价值最低。 */
function keepValue(counts) {
  let value = 0;
  for (let i = 0; i < 34; i += 1) {
    const c = counts[i];
    if (c === 0) continue;
    value += c * (c - 1) * 3; // 对子/刻子连接
    if (isNumberedIndex(i)) {
      const rank = rankOfIndex(i);
      const suitStart = Math.floor(i / 9) * 9;
      for (const [offset, weight] of [[1, 2], [2, 1]]) {
        if (i + offset <= suitStart + 8) value += Math.min(c, counts[i + offset]) * weight;
      }
      if (rank === 1 || rank === 9) value -= c * 0.5;
    } else if (c === 1) {
      value -= 1; // 孤张字牌
    }
  }
  return value;
}

/**
 * 机器人选一张打出，返回 tileId。永不打癞子（红中）。
 * 策略：先比打出后向听（小者优），再比进张种类/张数（多者优，听牌时即胡牌张数），
 * 最后比保留价值（对子/搭子多者优），同分优先打孤张字牌、边张。
 * tiles 通常 14 张；癞子约定同 canWin（tiles 可含红中，见文件头）。
 * options: { wildCount, variant, meldCount }
 */
export function botChooseDiscard(tiles, options = {}) {
  const { counts, wild, nonWildTiles } = normalize(tiles, options);
  const candidates = nonWildTiles.length > 0 ? nonWildTiles : [...tiles];
  if (candidates.length === 0) return null;

  // 按种类去重评估（同种牌打哪张结果相同，最后取该种第一张的 id）。
  const kinds = [...new Set(candidates.map(tileKey))];
  const hongzhongContext = options?.variant === "hongzhong" || wild > 0;

  const evaluated = kinds.map((key) => {
    const index = KIND_INDEX.get(key);
    const afterCounts = [...counts];
    afterCounts[index] -= 1;
    const afterTiles = [];
    for (let i = 0; i < 34; i += 1) {
      const [suit, rank] = TILE_KINDS[i].split("-");
      for (let c = 0; c < afterCounts[i]; c += 1) afterTiles.push(makeTile(suit, Number(rank), c));
    }
    const shantenAfter = shanten(afterTiles, {
      wildCount: wild,
      variant: options?.variant,
      meldCount: options?.meldCount,
    });
    return { key, index, afterCounts, afterTiles, shantenAfter, ukeire: 0 };
  });

  const bestShanten = Math.min(...evaluated.map((e) => e.shantenAfter));
  const finalists = evaluated.filter((e) => e.shantenAfter === bestShanten);
  for (const finalist of finalists) {
    finalist.keep = keepValue(finalist.afterCounts);
    // 同分打牌偏好：字牌 > 边张(1/9) > 2/8 > 中张。
    finalist.discardBias = !isNumberedIndex(finalist.index)
      ? 3
      : [1, 9].includes(rankOfIndex(finalist.index))
        ? 2
        : [2, 8].includes(rankOfIndex(finalist.index))
          ? 1
          : 0;
    finalist.ukeire = 0;
  }

  // 进张计算（摸到后向听变小、听牌时即胡牌的牌，按剩余张数加权）只在接近听牌时做：
  // 向听 >=2 时收益不明显且计算贵，只比保留价值；候选过多时只算保留价值最高的 6 个。
  if (bestShanten <= 1) {
    const contenders = [...finalists].sort((a, b) => b.keep - a.keep).slice(0, 6);
    for (const finalist of contenders) {
      let ukeire = 0;
      // 与手牌相关的种类：已有种类、同花色 ±2 邻张；其余缺席种类摸到后都是孤张
      // （或与癞子成对），效果等价，只算一个代表并按总剩余张数加权。
      const related = new Set();
      for (let i = 0; i < 34; i += 1) {
        if (finalist.afterCounts[i] === 0) continue;
        related.add(i);
        if (isNumberedIndex(i)) {
          const suitStart = Math.floor(i / 9) * 9;
          for (const offset of [-2, -1, 1, 2]) {
            const j = i + offset;
            if (j >= suitStart && j <= suitStart + 8) related.add(j);
          }
        }
      }
      let unrelatedRepresentative = -1;
      let unrelatedRemaining = 0;
      for (let i = 0; i < 34; i += 1) {
        if (i === HONGZHONG_INDEX && hongzhongContext) {
          if (wild < 4) {
            const drawn = shanten(finalist.afterTiles, {
              wildCount: wild + 1,
              variant: options?.variant,
              meldCount: options?.meldCount,
            });
            if (drawn < bestShanten) ukeire += 4 - wild;
          }
          continue;
        }
        if (finalist.afterCounts[i] >= 4) continue;
        if (!related.has(i)) {
          if (unrelatedRepresentative < 0) unrelatedRepresentative = i;
          unrelatedRemaining += 4 - finalist.afterCounts[i];
          continue;
        }
        const [suit, rank] = TILE_KINDS[i].split("-");
        const drawn = shanten(
          [...finalist.afterTiles, makeTile(suit, Number(rank), finalist.afterCounts[i])],
          { wildCount: wild, variant: options?.variant, meldCount: options?.meldCount },
        );
        if (drawn < bestShanten) ukeire += 4 - finalist.afterCounts[i];
      }
      if (unrelatedRepresentative >= 0) {
        const [suit, rank] = TILE_KINDS[unrelatedRepresentative].split("-");
        const drawn = shanten(
          [...finalist.afterTiles, makeTile(suit, Number(rank), 0)],
          { wildCount: wild, variant: options?.variant, meldCount: options?.meldCount },
        );
        if (drawn < bestShanten) ukeire += unrelatedRemaining;
      }
      finalist.ukeire = ukeire;
    }
    // 未算进张的候选排在算过的之后（ukeire 记 -1），避免误选。
    for (const finalist of finalists) {
      if (!contenders.includes(finalist)) finalist.ukeire = -1;
    }
  }

  finalists.sort((a, b) => {
    if (b.ukeire !== a.ukeire) return b.ukeire - a.ukeire;
    if (b.keep !== a.keep) return b.keep - a.keep;
    if (b.discardBias !== a.discardBias) return b.discardBias - a.discardBias;
    return a.index - b.index;
  });

  const chosenKey = finalists[0].key;
  return candidates.find((tile) => tileKey(tile) === chosenKey).id;
}
