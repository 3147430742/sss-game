// SSS娱乐多人房间状态机：服务器权威、轮询推进、机器人补位。
// state 只保存在 D1，publicView 按座位脱敏后才下发。
import { shuffledDeck, settleDragonTiger, settleBaccarat, evaluateNiuniu, compareNiuniu } from "./cardgames-engine.js";
import { secureRandomInt } from "./slot-engine.js";
import {
  compareZhajinhua,
  distributeHoldemPots,
  evaluateHoldem,
  evaluateZhajinhua,
  holdemHandStrength,
  zhajinhuaStrength,
} from "./poker-engine.js";
import {
  botChooseDiscard,
  buildMahjongWall,
  canWin,
  evaluateMahjongWin,
  shanten,
  sortTiles,
  tileKey,
  winningTiles,
} from "./mahjong-engine.js";

export const ROOM_GAMES = {
  dragonTiger: { name: "龙虎斗", maxSeats: 8, targetSeats: 6, kind: "betting" },
  baccarat: { name: "百家乐", maxSeats: 8, targetSeats: 6, kind: "betting" },
  niuniu: { name: "牛牛", maxSeats: 6, targetSeats: 6, kind: "niuniu" },
  zhajinhua: { name: "炸金花", maxSeats: 6, targetSeats: 6, kind: "zhajinhua" },
  holdem: { name: "德州扑克", maxSeats: 6, targetSeats: 6, kind: "holdem" },
  mahjong: { name: "麻将", maxSeats: 4, targetSeats: 4, kind: "mahjong" },
};
export const MAHJONG_VARIANTS = {
  tuidaohu: "推倒胡",
  hongzhong: "红中麻将",
  xuezhan: "血战到底",
};
// 机器人补位名字：随机英文字母+数字（6-8 位、首位字母、至少含 1 个数字，如 k7x2p9）。
function randomBotName() {
  const letters = "abcdefghijklmnopqrstuvwxyz";
  const chars = letters + "0123456789";
  const len = 6 + randInt(3);
  let name = letters[randInt(letters.length)];
  for (let i = 1; i < len; i += 1) name += chars[randInt(chars.length)];
  if (!/[0-9]/.test(name)) {
    const pos = 1 + randInt(len - 1);
    name = name.slice(0, pos) + String(randInt(10)) + name.slice(pos + 1);
  }
  return name;
}
// 系统预设门槛档位：玩家只能选档快速匹配，不能创建房间/用房间码。
export const ROOM_TIERS = {
  experience: { key: "experience", name: "体验场", buyinCents: 10000, baseBetCents: 100, maxBetCents: 100000 },
  normal: { key: "normal", name: "普通场", buyinCents: 50000, baseBetCents: 500, maxBetCents: 500000 },
  advanced: { key: "advanced", name: "高级场", buyinCents: 200000, baseBetCents: 2000, maxBetCents: 2000000 },
  supreme: { key: "supreme", name: "至尊场", buyinCents: 1000000, baseBetCents: 10000, maxBetCents: 10000000 },
};
export const BUYIN_OPTIONS = Object.values(ROOM_TIERS).map((t) => t.buyinCents);
export function tierOf(state) { return ROOM_TIERS[state.tier] || ROOM_TIERS.experience; }
export function baseBetOf(state) { return tierOf(state).baseBetCents; }
const BETTING_MS = 20000;
const TURN_MS = 20000;
const CLAIM_MS = 8000;
const BASE_BET = 100; // ¥1
const NIU_MAX_BET = 100000;
const MJ_BASE = 100;
// 龙虎斗平台庄家系统额度：单局真人利润赔付上限、单日庄家净亏上限（分）。
export const HOUSE_SINGLE_LIMIT_CENTS = 5000000; // ¥50,000
export const HOUSE_DAILY_LOSS_LIMIT_CENTS = 20000000; // ¥200,000

function nowMs(now) { return Number(now || Date.now()); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function randInt(max) { return secureRandomInt(max); }
function pick(arr) { return arr[randInt(arr.length)]; }

export function createRoomState({ game, variant = null, tier = "experience", hostUserId, hostName, buyinCents, now }) {
  const cfg = ROOM_GAMES[game];
  if (!cfg) throw roomError("BAD_GAME", "游戏类型不正确");
  if (game === "mahjong" && !MAHJONG_VARIANTS[variant]) variant = "tuidaohu";
  const tierCfg = ROOM_TIERS[tier] || ROOM_TIERS.experience;
  const state = {
    game,
    tier: tierCfg.key,
    variant: game === "mahjong" ? variant : null,
    status: "waiting",
    hostSeat: 0,
    handNo: 0,
    dealerSeat: 0,
    bankerSeat: 0,
    players: [],
    hand: null,
    road: [],
    history: [],
    chat: [],
    lastResult: null,
    pendingRecords: [],
    createdAt: nowMs(now),
    updatedAt: nowMs(now),
  };
  state.players.push(makeHuman(0, hostUserId, hostName, buyinCents, now));
  return state;
}

function makeHuman(seat, userId, name, chips, now) {
  return {
    seat, userId, botId: null, name: String(name || "玩家").slice(0, 24),
    avatar: String(name || "玩").slice(0, 1), isBot: false,
    chips: Number(chips || 0), buyinTotal: Number(chips || 0),
    ready: false, connected: true, lastSeen: nowMs(now), leaving: false,
    personality: null,
  };
}
function makeBot(seat, usedNames, chips = 100000) {
  let name = randomBotName();
  while (usedNames.has(name)) name = randomBotName();
  usedNames.add(name);
  return {
    seat, userId: null, botId: `bot-${seat}-${name}`,
    name, avatar: name.slice(0, 1).toUpperCase(), isBot: true,
    chips, buyinTotal: chips,
    ready: true, connected: true, lastSeen: Date.now(), leaving: false,
    personality: pick(["稳健", "激进", "跟注", "谨慎"]),
  };
}
export function roomError(code, message, status = 400) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}
export function playerBySeat(state, seat) {
  return state.players.find((p) => p.seat === Number(seat)) || null;
}
export function seatOfUser(state, userId) {
  const player = state.players.find((p) => !p.isBot && p.userId === userId);
  return player ? player.seat : -1;
}
function freeSeat(state) {
  const cfg = ROOM_GAMES[state.game];
  const used = new Set(state.players.map((p) => p.seat));
  for (let seat = 0; seat < cfg.maxSeats; seat += 1) if (!used.has(seat)) return seat;
  return -1;
}
export function addHuman(state, { userId, name, buyinCents, now }) {
  const existing = seatOfUser(state, userId);
  if (existing >= 0) return existing;
  if (state.status === "playing" && state.game === "mahjong") {
    throw roomError("ROOM_PLAYING", "麻将对局进行中，请等本局结束再加入", 409);
  }
  const seat = freeSeat(state);
  if (seat < 0) throw roomError("ROOM_FULL", "房间已满", 409);
  state.players.push(makeHuman(seat, userId, name, buyinCents, now));
  state.players.sort((a, b) => a.seat - b.seat);
  return seat;
}
export function fillBots(state) {
  const cfg = ROOM_GAMES[state.game];
  const usedNames = new Set(state.players.filter((p) => p.isBot).map((p) => p.name));
  while (state.players.length < cfg.targetSeats) {
    const seat = freeSeat(state);
    if (seat < 0) break;
    state.players.push(makeBot(seat, usedNames, tierOf(state).buyinCents));
  }
  state.players.sort((a, b) => a.seat - b.seat);
}
function activePlayers(state) {
  return state.players.filter((p) => p.chips > 0 || state.hand?.players?.[p.seat]);
}
function nextSeat(state, fromSeat, predicate = () => true) {
  const seats = state.players.map((p) => p.seat).sort((a, b) => a - b);
  if (!seats.length) return -1;
  for (let i = 1; i <= seats.length; i += 1) {
    const seat = seats[(seats.indexOf(fromSeat) + i + seats.length) % seats.length];
    const player = playerBySeat(state, seat);
    if (player && predicate(player)) return seat;
  }
  return -1;
}
function recordHand(state, seat, betCents, winCents, detail) {
  const player = playerBySeat(state, seat);
  if (!player || player.isBot) return;
  state.pendingRecords.push({
    key: `${state.handNo}:${seat}`,
    seat,
    userId: player.userId,
    game: state.game === "mahjong" ? `mahjong-${state.variant}` : state.game,
    betCents: Math.max(0, Math.round(betCents || 0)),
    winCents: Math.max(0, Math.round(winCents || 0)),
    deltaCents: Math.round((winCents || 0) - (betCents || 0)),
    detail,
  });
}
function pushHistory(state, item) {
  state.history.unshift(item);
  state.history = state.history.slice(0, 20);
}
function systemChat(state, text) {
  state.chat.push({ seat: -1, name: "系统", text, at: Date.now() });
  state.chat = state.chat.slice(-30);
}

// ---------- 开局 ----------
export function startHand(state, now) {
  const t = nowMs(now);
  if (state.status === "playing") throw roomError("ALREADY_PLAYING", "本局已经开始", 409);
  fillBots(state);
  // 筹码不足的机器人补满虚拟筹码；真人筹码为0需重新带入或离桌。
  for (const player of state.players) {
    if (player.isBot && player.chips < baseBetOf(state) * 10) player.chips = tierOf(state).buyinCents;
    player.ready = player.isBot ? true : player.ready;
  }
  const seated = state.players.filter((p) => p.chips > 0);
  if (seated.length < 2) throw roomError("NOT_ENOUGH", "至少需要2名有筹码的玩家", 409);
  state.handNo += 1;
  state.status = "playing";
  state.lastResult = null;
  const kind = ROOM_GAMES[state.game].kind;
  if (kind === "betting") startBetting(state, t);
  else if (kind === "niuniu") startNiuniu(state, t);
  else if (kind === "zhajinhua") startZhajinhua(state, t);
  else if (kind === "holdem") startHoldem(state, t);
  else if (kind === "mahjong") startMahjong(state, t);
  state.updatedAt = t;
  return state;
}
function handPlayers(state, extra = {}) {
  const players = {};
  for (const player of state.players) {
    players[player.seat] = { seat: player.seat, folded: false, bet: 0, totalBet: 0, ...clone(extra) };
  }
  return players;
}
function startBetting(state, t) {
  let bankerSeat = null;
  if (state.game === "dragonTiger") {
    // 龙虎斗平台永远坐庄（系统额度先赔付，后台结算）；真人/机器人均为闲家。
    if (state.house?.paused) {
      throw roomError("HOUSE_LIMIT", "庄家系统额度已达上限，暂停下注，请稍后再来", 409);
    }
    systemChat(state, "平台庄家赔付，请下注龙/虎/和");
  }
  state.hand = {
    phase: "betting",
    deadline: t + BETTING_MS,
    bankerSeat,
    players: handPlayers(state, { bets: {}, botBetAt: t + 800 + randInt(6000) }),
    result: null,
  };
}
function startNiuniu(state, t) {
  state.bankerSeat = nextSeat(state, state.bankerSeat - 1, (p) => p.chips > 0);
  if (state.bankerSeat < 0) state.bankerSeat = state.players[0].seat;
  state.hand = {
    phase: "betting",
    deadline: t + BETTING_MS,
    bankerSeat: state.bankerSeat,
    players: handPlayers(state, { stake: 0, cards: [], handName: "", botBetAt: t + 800 + randInt(5000) }),
    result: null,
  };
  systemChat(state, `${playerBySeat(state, state.bankerSeat).name} 坐庄，请下注`);
}
function startZhajinhua(state, t) {
  const deck = shuffledDeck();
  const players = handPlayers(state, { cards: [], looked: false, acted: false });
  let pot = 0;
  for (const player of state.players) {
    const hp = players[player.seat];
    const ante = baseBetOf(state);
    if (player.chips < ante) { hp.folded = true; continue; }
    player.chips -= ante;
    hp.totalBet = ante;
    hp.cards = [deck.pop(), deck.pop(), deck.pop()];
    pot += ante;
  }
  state.dealerSeat = nextSeat(state, state.dealerSeat - 1, (p) => !players[p.seat].folded);
  state.hand = {
    phase: "betting", pot, currentBet: baseBetOf(state), round: 1,
    turnSeat: state.dealerSeat, turnDeadline: t + TURN_MS, botDueAt: t + 900,
    players, result: null, special235: false, capBet: baseBetOf(state) * 50,
  };
}
function startHoldem(state, t) {
  const deck = shuffledDeck();
  const players = handPlayers(state, { cards: [], acted: false, allIn: false });
  const eligible = state.players.filter((p) => p.chips > 0);
  state.dealerSeat = nextSeat(state, state.dealerSeat - 1, (p) => p.chips > 0);
  for (const player of state.players) {
    const hp = players[player.seat];
    if (player.chips <= 0) { hp.folded = true; continue; }
    hp.cards = [deck.pop(), deck.pop()];
  }
  const headsUp = eligible.length === 2;
  const sbSeat = headsUp ? state.dealerSeat : nextSeat(state, state.dealerSeat, (p) => p.chips > 0);
  const bbSeat = nextSeat(state, sbSeat, (p) => p.chips > 0);
  const hand = {
    phase: "preflop", street: "preflop", pot: 0, currentBet: 0, minRaise: baseBetOf(state),
    community: [], deck, dealerSeat: state.dealerSeat, sbSeat, bbSeat,
    turnSeat: -1, turnDeadline: t + TURN_MS, botDueAt: t + 900,
    players, result: null,
  };
  state.hand = hand;
  postBlind(state, sbSeat, Math.floor(baseBetOf(state) / 2));
  postBlind(state, bbSeat, baseBetOf(state));
  hand.currentBet = Math.max(...Object.values(players).map((p) => p.bet));
  hand.turnSeat = headsUp ? sbSeat : nextSeat(state, bbSeat, (p) => canActHoldem(state, p.seat));
  if (hand.turnSeat < 0) advanceHoldemStreet(state, t);
}
function postBlind(state, seat, amount) {
  const player = playerBySeat(state, seat);
  const hp = state.hand.players[seat];
  const pay = Math.min(amount, player.chips);
  player.chips -= pay;
  hp.bet += pay;
  hp.totalBet += pay;
  state.hand.pot += pay;
  if (player.chips === 0) hp.allIn = true;
}
function mjWildCount(state, tiles) {
  if (state.variant !== "hongzhong") return 0;
  return tiles.filter((tile) => tile.suit === "jian" && tile.rank === 1).length;
}
function mjHandTilesForWin(state, hp) {
  const meldTiles = (hp.melds || []).flatMap((meld) => meld.tiles);
  const all = [...hp.tiles, ...meldTiles];
  if (state.variant !== "hongzhong") return { tiles: all, wildCount: 0 };
  const wildCount = mjWildCount(state, all);
  return { tiles: all.filter((tile) => !(tile.suit === "jian" && tile.rank === 1)), wildCount };
}
function startMahjong(state, t) {
  const wall = buildMahjongWall(state.variant);
  const players = handPlayers(state, {
    tiles: [], melds: [], discards: [], hu: false, huInfo: null,
    gangIncome: 0, net: 0, drawnTileId: null,
  });
  const seats = state.players.map((p) => p.seat).sort((a, b) => a - b).slice(0, 4);
  for (const seat of seats) {
    players[seat].tiles = sortTiles(wall.splice(0, 13));
  }
  state.dealerSeat = seats.includes(state.dealerSeat) ? state.dealerSeat : seats[0];
  const dealerHp = players[state.dealerSeat];
  const drawn = wall.pop();
  dealerHp.tiles = sortTiles([...dealerHp.tiles, drawn]);
  dealerHp.drawnTileId = drawn.id;
  state.hand = {
    phase: "discard", wall, players, seats,
    turnSeat: state.dealerSeat, turnDeadline: t + TURN_MS, botDueAt: t + 1000,
    lastDiscard: null, claim: null, winners: [], result: null,
    gangFromDiscard: false,
  };
  systemChat(state, `${MAHJONG_VARIANTS[state.variant]}开始，${playerBySeat(state, state.dealerSeat).name} 坐庄`);
}

// ---------- 通用推进：机器人、超时、阶段结束 ----------
export function advanceRoom(state, now) {
  const t = nowMs(now);
  let guard = 0;
  while (state.status === "playing" && state.hand && guard < 80) {
    guard += 1;
    const before = JSON.stringify([state.status, state.hand.phase, state.hand.turnSeat, state.hand.round, state.hand.street]);
    const progressed = advanceOnce(state, t);
    const after = state.hand ? JSON.stringify([state.status, state.hand.phase, state.hand.turnSeat, state.hand.round, state.hand.street]) : "done";
    if (!progressed && before === after) break;
    if (!state.hand) break;
    // 机器人有延迟感：每轮询最多推进一个机器人动作（下注房除外，可批量展示）。
    if (ROOM_GAMES[state.game].kind !== "betting" && state.game !== "niuniu") break;
  }
  state.updatedAt = t;
  return state;
}
function advanceOnce(state, t) {
  const kind = ROOM_GAMES[state.game].kind;
  if (kind === "betting") return advanceBetting(state, t);
  if (kind === "niuniu") return advanceNiuniu(state, t);
  if (kind === "zhajinhua") return advanceTurnGame(state, t, botZhajinhua, timeoutZhajinhua);
  if (kind === "holdem") return advanceTurnGame(state, t, botHoldem, timeoutHoldem);
  if (kind === "mahjong") return advanceMahjong(state, t);
  return false;
}
function finishHand(state, result, t) {
  state.status = "waiting";
  state.lastResult = result;
  state.hand = null;
  for (const player of state.players) player.ready = player.isBot;
  pushHistory(state, { handNo: state.handNo, at: t, summary: result?.summary || "" });
}
function botBetAmount(player, max) {
  const unit = Math.max(100, Math.round(max / 50));
  const options = [1, 5, 10, 20, 50].map((n) => n * unit).filter((v) => v <= Math.min(max, player.chips));
  if (!options.length) return 0;
  const weight = player.personality === "激进" ? options.length - 1 : player.personality === "谨慎" ? 0 : randInt(options.length);
  return options[Math.max(0, weight)];
}

// 龙虎/百家乐
function advanceBetting(state, t) {
  const hand = state.hand;
  let progressed = false;
  for (const player of state.players) {
    if (!player.isBot) continue;
    const hp = hand.players[player.seat];
    if (hp.botBetAt && t >= hp.botBetAt && !Object.keys(hp.bets).length) {
      const keys = state.game === "dragonTiger" ? ["dragon", "tiger", "tie"] : ["banker", "player", "tie", "bankerPair", "playerPair"];
      const key = pick(keys.slice(0, 3));
      const amount = botBetAmount(player, baseBetOf(state) * 50);
      if (amount > 0 && player.chips >= amount) {
        player.chips -= amount;
        hp.bets[key] = amount;
        hp.totalBet = amount;
      }
      hp.botBetAt = null;
      progressed = true;
    }
  }
  if (t >= hand.deadline) {
    settleBetting(state, t);
    return true;
  }
  return progressed;
}
function settleBetting(state, t) {
  if (state.game === "dragonTiger") return settleDragonTigerRoom(state, t);
  const hand = state.hand;
  const deck = shuffledDeck();
  // 用零注结算拿到牌面，再逐人按各自注单结算。
  const probe = state.game === "dragonTiger" ? settleDragonTiger({}, deck) : settleBaccarat({}, deck);
  const settlements = [];
  for (const player of state.players) {
    const hp = hand.players[player.seat];
    const bet = Object.values(hp.bets).reduce((s, v) => s + v, 0);
    const settled = state.game === "dragonTiger"
      ? settleDragonTiger(hp.bets, cloneDeckForProbe(state, probe))
      : settleBaccarat(hp.bets, cloneDeckForProbe(state, probe));
    player.chips += settled.payoutCents;
    settlements.push({ seat: player.seat, name: player.name, betCents: bet, payoutCents: settled.payoutCents, deltaCents: settled.payoutCents - bet, bets: hp.bets });
    recordHand(state, player.seat, bet, settled.payoutCents, {
      room: true, outcome: probe.outcome, outcomeName: probe.outcomeName,
      dragonCard: probe.dragonCard || null, tigerCard: probe.tigerCard || null,
      playerCards: probe.playerCards || [], bankerCards: probe.bankerCards || [],
      playerPoint: probe.playerPoint ?? null, bankerPoint: probe.bankerPoint ?? null,
      betsCents: hp.bets, payoutCents: settled.payoutCents,
    });
  }
  state.road.unshift({ outcome: probe.outcome, label: probe.outcomeName });
  state.road = state.road.slice(0, 30);
  finishHand(state, { ...probe, settlements, summary: probe.outcomeName }, t);
}
function settleDragonTigerRoom(state, t) {
  const hand = state.hand;
  const deck = shuffledDeck();
  const probe = settleDragonTiger({}, deck);
  const settlements = [];
  let humanHouseDelta = 0; // 庄家视角：正=庄家赢，负=庄家亏（Xin 需补）
  let botHouseDelta = 0;
  for (const player of state.players) {
    const hp = hand.players[player.seat];
    const bet = Object.values(hp.bets).reduce((sum, v) => sum + v, 0);
    let payout = 0;
    if (probe.outcome === "tie") {
      payout = Math.round((hp.bets.dragon || 0) / 2) + Math.round((hp.bets.tiger || 0) / 2)
        + (hp.bets.tie || 0) * 8;
    } else {
      payout = Math.round((hp.bets[probe.outcome] || 0) * 1.95);
    }
    // 系统额度先赔付到筹码；输注归庄家。真人/机器人分开记庄家净额。
    player.chips += payout;
    const playerDelta = payout - bet;
    if (player.isBot) botHouseDelta -= playerDelta;
    else humanHouseDelta -= playerDelta;
    settlements.push({ seat: player.seat, name: player.name, isBot: player.isBot, betCents: bet, payoutCents: payout, deltaCents: playerDelta, bets: hp.bets });
    recordHand(state, player.seat, bet, payout, {
      room: true, role: "闲家", banker: "平台庄家", outcome: probe.outcome, outcomeName: probe.outcomeName,
      dragonCard: probe.dragonCard, tigerCard: probe.tigerCard, betsCents: hp.bets, payoutCents: payout,
    });
  }
  state.pendingHouseRecords = state.pendingHouseRecords || [];
  state.pendingHouseRecords.push({
    handNo: state.handNo,
    humanDeltaCents: humanHouseDelta,
    botDeltaCents: botHouseDelta,
    detail: { outcome: probe.outcome, outcomeName: probe.outcomeName, tier: state.tier },
  });
  state.road.unshift({ outcome: probe.outcome, label: probe.outcomeName });
  state.road = state.road.slice(0, 30);
  finishHand(state, {
    ...probe, bankerSeat: null, settlements,
    houseHumanDeltaCents: humanHouseDelta, houseBotDeltaCents: botHouseDelta,
    summary: `${probe.outcomeName} · 平台庄家赔付`,
  }, t);
}
function cloneDeckForProbe(state, probe) {
  // settle* 从 deck 头部取牌；按 probe 牌面重组等价牌序。
  if (state.game === "dragonTiger") return [probe.dragonCard, probe.tigerCard];
  // 百家乐发牌序：闲1 庄1 闲2 庄2 [闲3] [庄3]
  const deck = [probe.playerCards[0], probe.bankerCards[0], probe.playerCards[1], probe.bankerCards[1]];
  if (probe.playerCards[2]) deck.push(probe.playerCards[2]);
  if (probe.bankerCards[2]) deck.push(probe.bankerCards[2]);
  return deck;
}

// 牛牛轮庄
function advanceNiuniu(state, t) {
  const hand = state.hand;
  let progressed = false;
  for (const player of state.players) {
    if (!player.isBot || player.seat === hand.bankerSeat) continue;
    const hp = hand.players[player.seat];
    if (hp.botBetAt && t >= hp.botBetAt && !hp.stake) {
      const amount = botBetAmount(player, baseBetOf(state) * 50);
      if (amount > 0) {
        player.chips -= amount;
        hp.stake = amount;
        hp.totalBet = amount;
      }
      hp.botBetAt = null;
      progressed = true;
    }
  }
  if (t >= hand.deadline) {
    settleNiuniuRoom(state, t);
    return true;
  }
  return progressed;
}
function settleNiuniuRoom(state, t) {
  const hand = state.hand;
  const deck = shuffledDeck();
  const banker = playerBySeat(state, hand.bankerSeat);
  const bankerHp = hand.players[hand.bankerSeat];
  bankerHp.cards = deck.splice(0, 5);
  const bankerEval = evaluateNiuniu(bankerHp.cards);
  bankerHp.handName = bankerEval.name;
  const rows = [];
  let totalOwedProfit = 0;
  for (const player of state.players) {
    if (player.seat === hand.bankerSeat) continue;
    const hp = hand.players[player.seat];
    hp.cards = deck.splice(0, 5);
    const ev = evaluateNiuniu(hp.cards);
    hp.handName = ev.name;
    const cmp = compareNiuniu(ev, bankerEval);
    let delta = 0;
    if (hp.stake > 0) {
      if (cmp > 0) { delta = hp.stake * ev.multiplier; totalOwedProfit += delta; }
      else if (cmp < 0) delta = -hp.stake;
    }
    rows.push({ player, hp, ev, cmp, delta });
  }
  // 庄家赔付不足按比例赔付利润。
  let scale = 1;
  const bankerAvailable = banker.chips + rows.filter((r) => r.delta < 0).reduce((s, r) => s - r.delta, 0);
  if (totalOwedProfit > bankerAvailable && totalOwedProfit > 0) scale = bankerAvailable / totalOwedProfit;
  const settlements = [];
  let bankerDelta = 0;
  for (const row of rows) {
    let payout = 0;
    if (row.hp.stake > 0) {
      if (row.cmp > 0) payout = row.hp.stake + Math.floor(row.delta * scale);
      else if (row.cmp === 0) payout = row.hp.stake;
      row.player.chips += payout;
      bankerDelta -= payout - row.hp.stake;
    }
    settlements.push({
      seat: row.player.seat, name: row.player.name, cards: row.hp.cards, handName: row.ev.name,
      betCents: row.hp.stake, payoutCents: payout, deltaCents: payout - row.hp.stake,
    });
    recordHand(state, row.player.seat, row.hp.stake, payout, {
      room: true, bankerSeat: hand.bankerSeat, playerHand: { name: row.ev.name, multiplier: row.ev.multiplier },
      bankerHand: { name: bankerEval.name }, outcomeName: row.cmp > 0 ? "闲家胜" : row.cmp < 0 ? "庄家胜" : "平局",
      payoutCents: payout, scaled: scale < 1,
    });
  }
  banker.chips += bankerDelta;
  settlements.push({ seat: banker.seat, name: banker.name, cards: bankerHp.cards, handName: bankerEval.name, betCents: 0, payoutCents: Math.max(0, bankerDelta), deltaCents: bankerDelta });
  recordHand(state, banker.seat, Math.max(0, -bankerDelta), Math.max(0, bankerDelta), {
    room: true, banker: true, bankerHand: { name: bankerEval.name }, outcomeName: "坐庄结算", payoutCents: Math.max(0, bankerDelta),
  });
  state.road.unshift({ outcome: bankerEval.name, label: `庄${bankerEval.name}` });
  state.road = state.road.slice(0, 30);
  finishHand(state, {
    summary: `庄家 ${bankerEval.name}${scale < 1 ? "（赔付不足按比例赔付）" : ""}`,
    bankerSeat: hand.bankerSeat, bankerCards: bankerHp.cards, bankerHandName: bankerEval.name,
    settlements, scaled: scale < 1,
  }, t);
}

// 轮次游戏通用推进
function advanceTurnGame(state, t, botFn, timeoutFn) {
  const hand = state.hand;
  if (!hand || hand.turnSeat < 0) return false;
  const player = playerBySeat(state, hand.turnSeat);
  if (!player) return false;
  if (player.isBot) {
    if (t >= (hand.botDueAt || 0)) {
      botFn(state, player, t);
      return true;
    }
    return false;
  }
  if (t >= hand.turnDeadline) {
    timeoutFn(state, player, t);
    return true;
  }
  return false;
}
function setTurn(state, seat, t) {
  state.hand.turnSeat = seat;
  state.hand.turnDeadline = t + TURN_MS;
  state.hand.botDueAt = t + 800 + randInt(900);
}

// 炸金花
function zhaActive(state) {
  return state.players.filter((p) => !state.hand.players[p.seat].folded);
}
function zhaCallCost(state, seat) {
  const hp = state.hand.players[seat];
  return state.hand.currentBet * (hp.looked ? 2 : 1);
}
function zhaNextTurn(state, t) {
  const active = zhaActive(state);
  if (active.length <= 1) return settleZhajinhua(state, active[0]?.seat, t, "其他玩家弃牌");
  if (state.hand.round > 10) return showdownZhajinhua(state, t);
  const next = nextSeat(state, state.hand.turnSeat, (p) => !state.hand.players[p.seat].folded);
  if (next === state.dealerSeat) state.hand.round += 1;
  setTurn(state, next, t);
}
function payToPot(state, player, amount) {
  const hp = state.hand.players[player.seat];
  const pay = Math.min(amount, player.chips);
  player.chips -= pay;
  hp.totalBet += pay;
  state.hand.pot += pay;
  return pay;
}
function applyZhajinhuaMove(state, seat, move, t) {
  const hand = state.hand;
  const player = playerBySeat(state, seat);
  const hp = hand.players[seat];
  if (!player || hp.folded) throw roomError("NOT_IN_HAND", "你不在本局中", 409);
  if (move.type === "look") {
    hp.looked = true;
    return;
  }
  if (hand.turnSeat !== seat) throw roomError("NOT_YOUR_TURN", "还没轮到你", 409);
  if (move.type === "fold") {
    hp.folded = true;
  } else if (move.type === "call") {
    payToPot(state, player, zhaCallCost(state, seat));
  } else if (move.type === "raise") {
    const to = Number(move.toCents || 0);
    if (!Number.isSafeInteger(to) || to <= hand.currentBet || to > hand.capBet) {
      throw roomError("BAD_RAISE", `加注需高于当前单注且不超过封顶 ¥${hand.capBet / 100}`);
    }
    hand.currentBet = to;
    payToPot(state, player, zhaCallCost(state, seat));
  } else if (move.type === "compare") {
    if (hand.round < 2 && zhaActive(state).length > 2) throw roomError("COMPARE_EARLY", "第二轮起才能比牌", 409);
    const targetSeat = Number(move.targetSeat);
    const target = playerBySeat(state, targetSeat);
    if (!target || targetSeat === seat || hand.players[targetSeat].folded) {
      throw roomError("BAD_TARGET", "比牌对象不正确");
    }
    payToPot(state, player, zhaCallCost(state, seat));
    const cmp = compareZhajinhua(hp.cards, hand.players[targetSeat].cards, { special235: hand.special235 });
    const loserSeat = cmp >= 0 ? targetSeat : seat;
    hand.players[loserSeat].folded = true;
    systemChat(state, `${player.name} 与 ${target.name} 比牌，${playerBySeat(state, loserSeat).name} 落败`);
    if (loserSeat === seat) { zhaNextTurn(state, t); return; }
  } else {
    throw roomError("BAD_MOVE", "操作不正确");
  }
  zhaNextTurn(state, t);
}
function botZhajinhua(state, player, t) {
  const hp = state.hand.players[player.seat];
  if (!hp.looked && randInt(100) < 70) hp.looked = true;
  const strength = zhajinhuaStrength(hp.cards);
  const cost = zhaCallCost(state, player.seat);
  const active = zhaActive(state);
  try {
    if (strength > 0.82 && state.hand.currentBet < state.hand.capBet && randInt(100) < 55) {
      applyZhajinhuaMove(state, player.seat, { type: "raise", toCents: Math.min(state.hand.capBet, state.hand.currentBet * 2) }, t);
    } else if (strength > 0.62 && active.length === 2 && state.hand.round >= 2 && randInt(100) < 45) {
      const target = active.find((p) => p.seat !== player.seat);
      applyZhajinhuaMove(state, player.seat, { type: "compare", targetSeat: target.seat }, t);
    } else if (strength < 0.22 && hp.looked && cost > baseBetOf(state) * 2 && randInt(100) < 75) {
      applyZhajinhuaMove(state, player.seat, { type: "fold" }, t);
    } else if (player.chips >= cost) {
      applyZhajinhuaMove(state, player.seat, { type: "call" }, t);
    } else {
      applyZhajinhuaMove(state, player.seat, { type: "fold" }, t);
    }
  } catch {
    applyZhajinhuaMove(state, player.seat, { type: "fold" }, t);
  }
}
function timeoutZhajinhua(state, player, t) {
  systemChat(state, `${player.name} 超时托管弃牌`);
  applyZhajinhuaMove(state, player.seat, { type: "fold" }, t);
}
function showdownZhajinhua(state, t) {
  const active = zhaActive(state);
  let winner = active[0];
  for (const player of active.slice(1)) {
    if (compareZhajinhua(state.hand.players[player.seat].cards, state.hand.players[winner.seat].cards, { special235: state.hand.special235 }) > 0) winner = player;
  }
  settleZhajinhua(state, winner.seat, t, "封顶轮次摊牌");
}
function settleZhajinhua(state, winnerSeat, t, reason) {
  const hand = state.hand;
  const winner = playerBySeat(state, winnerSeat);
  const pot = hand.pot;
  if (winner) winner.chips += pot;
  const settlements = state.players.map((player) => {
    const hp = hand.players[player.seat];
    const payout = player.seat === winnerSeat ? pot : 0;
    recordHand(state, player.seat, hp.totalBet, payout, {
      room: true, outcomeName: player.seat === winnerSeat ? "获胜" : hp.folded ? "弃牌" : "落败",
      handName: hp.cards.length ? evaluateZhajinhua(hp.cards).name : "", potCents: pot, payoutCents: payout,
    });
    return { seat: player.seat, name: player.name, cards: hp.cards, handName: hp.cards.length ? evaluateZhajinhua(hp.cards).name : "", betCents: hp.totalBet, payoutCents: payout, deltaCents: payout - hp.totalBet, folded: hp.folded };
  });
  finishHand(state, { summary: `${winner?.name || ""} 获胜 · ${reason} · 底池 ¥${(pot / 100).toFixed(2)}`, winnerSeat, potCents: pot, settlements }, t);
}

// 德州
function canActHoldem(state, seat) {
  const hp = state.hand.players[seat];
  const player = playerBySeat(state, seat);
  return player && !hp.folded && !hp.allIn && player.chips > 0;
}
function holdemActive(state) {
  return state.players.filter((p) => !state.hand.players[p.seat].folded && state.hand.players[p.seat].cards.length);
}
function applyHoldemMove(state, seat, move, t) {
  const hand = state.hand;
  const player = playerBySeat(state, seat);
  const hp = hand.players[seat];
  if (!player || hp.folded || !hp.cards.length) throw roomError("NOT_IN_HAND", "你不在本局中", 409);
  if (hand.turnSeat !== seat) throw roomError("NOT_YOUR_TURN", "还没轮到你", 409);
  const toCall = hand.currentBet - hp.bet;
  if (move.type === "fold") {
    hp.folded = true;
    hp.acted = true;
  } else if (move.type === "check") {
    if (toCall > 0) throw roomError("CANNOT_CHECK", "有人下注，不能过牌", 409);
    hp.acted = true;
  } else if (move.type === "call") {
    payHoldem(state, player, Math.min(toCall, player.chips));
    hp.acted = true;
  } else if (move.type === "raise" || move.type === "allin") {
    const target = move.type === "allin" ? hp.bet + player.chips : Number(move.toCents || 0);
    if (!Number.isSafeInteger(target) || target <= hp.bet) throw roomError("BAD_RAISE", "加注金额不正确");
    const maxTarget = hp.bet + player.chips;
    const finalTarget = Math.min(target, maxTarget);
    const raiseSize = finalTarget - hand.currentBet;
    const isAllIn = finalTarget === maxTarget;
    if (finalTarget <= hand.currentBet && !isAllIn) throw roomError("BAD_RAISE", "加注需高于当前注");
    if (raiseSize > 0 && raiseSize < hand.minRaise && !isAllIn) {
      throw roomError("BAD_RAISE", `最小加注到 ¥${(hand.currentBet + hand.minRaise) / 100}`);
    }
    payHoldem(state, player, finalTarget - hp.bet);
    if (raiseSize >= hand.minRaise) {
      hand.minRaise = raiseSize;
      for (const other of state.players) {
        if (other.seat !== seat && canActHoldem(state, other.seat)) hand.players[other.seat].acted = false;
      }
    }
    if (finalTarget > hand.currentBet) hand.currentBet = finalTarget;
    hp.acted = true;
  } else {
    throw roomError("BAD_MOVE", "操作不正确");
  }
  nextHoldemTurn(state, t);
}
function payHoldem(state, player, amount) {
  const hp = state.hand.players[player.seat];
  const pay = Math.min(Math.max(0, amount), player.chips);
  player.chips -= pay;
  hp.bet += pay;
  hp.totalBet += pay;
  state.hand.pot += pay;
  if (player.chips === 0) hp.allIn = true;
  return pay;
}
function nextHoldemTurn(state, t) {
  const hand = state.hand;
  const active = holdemActive(state);
  if (active.length <= 1) return settleHoldem(state, t, "其他玩家弃牌");
  const needAct = active.filter((p) => canActHoldem(state, p.seat) && (!hand.players[p.seat].acted || hand.players[p.seat].bet < hand.currentBet));
  if (!needAct.length) return advanceHoldemStreet(state, t);
  const next = nextSeat(state, hand.turnSeat, (p) => needAct.some((n) => n.seat === p.seat));
  setTurn(state, next, t);
}
function advanceHoldemStreet(state, t) {
  const hand = state.hand;
  for (const hp of Object.values(hand.players)) { hp.bet = 0; hp.acted = false; }
  hand.currentBet = 0;
  hand.minRaise = baseBetOf(state);
  const order = ["preflop", "flop", "turn", "river", "showdown"];
  const nextStreet = order[order.indexOf(hand.street) + 1] || "showdown";
  hand.street = nextStreet;
  hand.phase = nextStreet;
  if (nextStreet === "flop") hand.community.push(hand.deck.pop(), hand.deck.pop(), hand.deck.pop());
  else if (nextStreet === "turn" || nextStreet === "river") hand.community.push(hand.deck.pop());
  const active = holdemActive(state);
  const canAct = active.filter((p) => canActHoldem(state, p.seat));
  if (nextStreet === "showdown" || canAct.length <= 1) {
    while (hand.community.length < 5) hand.community.push(hand.deck.pop());
    return settleHoldem(state, t, "摊牌");
  }
  const first = nextSeat(state, hand.dealerSeat, (p) => canActHoldem(state, p.seat));
  setTurn(state, first, t);
}
function settleHoldem(state, t, reason) {
  const hand = state.hand;
  while (hand.community.length < 5 && holdemActive(state).length > 1) hand.community.push(hand.deck.pop());
  const seats = state.players.map((p) => p.seat).sort((a, b) => a - b);
  const dealerIdx = seats.indexOf(hand.dealerSeat);
  const entrants = state.players
    .filter((p) => hand.players[p.seat].totalBet > 0)
    .map((p) => ({
      seat: p.seat,
      totalBet: hand.players[p.seat].totalBet,
      folded: hand.players[p.seat].folded,
      holeCards: hand.players[p.seat].cards,
      buttonDistance: (seats.indexOf(p.seat) - dealerIdx + seats.length) % seats.length,
    }));
  const { awards, pots } = distributeHoldemPots(entrants, hand.community);
  const settlements = state.players.map((player) => {
    const hp = hand.players[player.seat];
    const payout = awards[player.seat] || 0;
    player.chips += payout;
    const handName = !hp.folded && hp.cards.length && hand.community.length === 5
      ? evaluateHoldem([...hp.cards, ...hand.community]).name : "";
    recordHand(state, player.seat, hp.totalBet, payout, {
      room: true, outcomeName: payout > hp.totalBet ? "获胜" : payout > 0 ? "分池/返还" : hp.folded ? "弃牌" : "落败",
      handName, community: hand.community, potCents: hand.pot, payoutCents: payout,
    });
    return { seat: player.seat, name: player.name, cards: hp.folded ? [] : hp.cards, handName, betCents: hp.totalBet, payoutCents: payout, deltaCents: payout - hp.totalBet, folded: hp.folded };
  });
  const winners = settlements.filter((s) => s.payoutCents > s.betCents).map((s) => s.name).join("、");
  finishHand(state, {
    summary: `${reason}${winners ? ` · ${winners} 获胜` : ""} · 底池 ¥${(hand.pot / 100).toFixed(2)}`,
    community: hand.community, pots, settlements,
  }, t);
}
function botHoldem(state, player, t) {
  const hand = state.hand;
  const hp = hand.players[player.seat];
  const strength = holdemHandStrength(hp.cards, hand.community);
  const toCall = hand.currentBet - hp.bet;
  const aggression = player.personality === "激进" ? 0.12 : player.personality === "谨慎" ? -0.1 : 0;
  try {
    if (strength + aggression > 0.78 && player.chips > toCall && randInt(100) < 60) {
      const raiseTo = Math.min(hp.bet + player.chips, hand.currentBet + Math.max(hand.minRaise, Math.round(hand.pot * 0.5 / baseBetOf(state)) * baseBetOf(state)));
      applyHoldemMove(state, player.seat, { type: "raise", toCents: raiseTo }, t);
    } else if (toCall === 0) {
      if (strength > 0.62 && randInt(100) < 45) {
        applyHoldemMove(state, player.seat, { type: "raise", toCents: Math.min(hp.bet + player.chips, Math.max(baseBetOf(state), Math.round(hand.pot * 0.5 / baseBetOf(state)) * baseBetOf(state))) }, t);
      } else applyHoldemMove(state, player.seat, { type: "check" }, t);
    } else if (strength + aggression > 0.38 || toCall <= baseBetOf(state)) {
      applyHoldemMove(state, player.seat, { type: "call" }, t);
    } else {
      applyHoldemMove(state, player.seat, { type: "fold" }, t);
    }
  } catch {
    try { applyHoldemMove(state, player.seat, { type: toCall > 0 ? "fold" : "check" }, t); } catch {}
  }
}
function timeoutHoldem(state, player, t) {
  const toCall = state.hand.currentBet - state.hand.players[player.seat].bet;
  systemChat(state, `${player.name} 超时托管${toCall > 0 ? "弃牌" : "过牌"}`);
  applyHoldemMove(state, player.seat, { type: toCall > 0 ? "fold" : "check" }, t);
}

// 麻将
function mjActiveSeats(state) {
  return state.hand.seats.filter((seat) => !state.hand.players[seat].hu);
}
function mjCanHu(state, seat, extraTile = null) {
  const hp = state.hand.players[seat];
  const tiles = extraTile ? [...hp.tiles, extraTile] : hp.tiles;
  const meldTiles = hp.melds.flatMap((m) => m.tiles);
  const all = [...tiles, ...meldTiles];
  if (state.variant === "hongzhong") {
    const wild = mjWildCount(state, all);
    return canWin(all.filter((tile) => !(tile.suit === "jian" && tile.rank === 1)), { wildCount: wild });
  }
  return canWin(all, { wildCount: 0 });
}
function mjTransfer(state, fromSeat, toSeat, amount, reason) {
  const from = playerBySeat(state, fromSeat);
  const to = playerBySeat(state, toSeat);
  const pay = Math.min(Math.max(0, amount), Math.max(0, from.chips));
  from.chips -= pay;
  to.chips += pay;
  state.hand.players[fromSeat].net -= pay;
  state.hand.players[toSeat].net += pay;
  if (reason) systemChat(state, reason);
  return pay;
}
function mjGangPayment(state, seat, type, fromSeat = null) {
  const base = baseBetOf(state); const per = type === "concealedKong" ? base * 2 : base;
  let total = 0;
  if (type === "directKong" && fromSeat !== null) {
    total += mjTransfer(state, fromSeat, seat, per * 2, "");
  } else {
    for (const otherSeat of mjActiveSeats(state)) {
      if (otherSeat === seat) continue;
      total += mjTransfer(state, otherSeat, seat, per, "");
    }
  }
  state.hand.players[seat].gangIncome += total;
  return total;
}
function mjDraw(state, seat, t) {
  const hp = state.hand.players[seat];
  if (!state.hand.wall.length) return settleMahjongDraw(state, t);
  const tile = state.hand.wall.pop();
  hp.tiles = sortTiles([...hp.tiles, tile]);
  hp.drawnTileId = tile.id;
  state.hand.phase = "discard";
  setTurn(state, seat, t);
  return true;
}
function mjNextActive(state, fromSeat) {
  const seats = state.hand.seats;
  for (let i = 1; i <= seats.length; i += 1) {
    const seat = seats[(seats.indexOf(fromSeat) + i) % seats.length];
    if (!state.hand.players[seat].hu) return seat;
  }
  return -1;
}
function applyMahjongMove(state, seat, move, t) {
  const hand = state.hand;
  const hp = hand.players[seat];
  if (!hp || hp.hu) throw roomError("NOT_IN_HAND", "你不在本局中", 409);
  if (hand.phase === "claim") return applyMahjongClaim(state, seat, move, t);
  if (hand.turnSeat !== seat) throw roomError("NOT_YOUR_TURN", "还没轮到你", 409);
  if (move.type === "hu") {
    if (!mjCanHu(state, seat)) throw roomError("CANNOT_HU", "当前不能胡牌", 409);
    return mjSettleHu(state, seat, null, true, t);
  }
  if (move.type === "kong") {
    return mjSelfKong(state, seat, move, t);
  }
  if (move.type !== "discard") throw roomError("BAD_MOVE", "操作不正确");
  const tile = hp.tiles.find((item) => item.id === move.tileId);
  if (!tile) throw roomError("BAD_TILE", "手牌中没有这张牌");
  if (state.variant === "hongzhong" && tile.suit === "jian" && tile.rank === 1) {
    throw roomError("WILD_TILE", "红中是癞子，不能打出");
  }
  hp.tiles = hp.tiles.filter((item) => item.id !== tile.id);
  hp.discards.push(tile);
  hp.drawnTileId = null;
  hand.lastDiscard = { seat, tile };
  // 计算可响应者
  const claimants = [];
  for (const otherSeat of mjActiveSeats(state)) {
    if (otherSeat === seat) continue;
    const other = hand.players[otherSeat];
    const same = other.tiles.filter((item) => tileKey(item) === tileKey(tile)).length;
    const canHu = mjCanHu(state, otherSeat, tile);
    if (canHu || same >= 2) claimants.push(otherSeat);
  }
  if (!claimants.length) {
    const next = mjNextActive(state, seat);
    return mjDraw(state, next, t);
  }
  hand.phase = "claim";
  hand.claim = { tile, fromSeat: seat, pending: claimants, responses: {}, deadline: t + CLAIM_MS, botDueAt: t + 700 };
  hand.turnSeat = -1;
}
function mjSelfKong(state, seat, move, t) {
  const hp = state.hand.players[seat];
  const key = move.tileKey;
  const same = hp.tiles.filter((tile) => tileKey(tile) === key);
  const pongMeld = hp.melds.find((meld) => meld.type === "pong" && tileKey(meld.tiles[0]) === key);
  if (same.length === 4) {
    hp.tiles = hp.tiles.filter((tile) => tileKey(tile) !== key);
    hp.melds.push({ type: "concealedKong", tiles: same });
    mjGangPayment(state, seat, "concealedKong");
    systemChat(state, `${playerBySeat(state, seat).name} 暗杠`);
    return mjDraw(state, seat, t);
  }
  if (pongMeld && same.length >= 1) {
    hp.tiles = hp.tiles.filter((tile) => tile.id !== same[0].id);
    pongMeld.type = "addedKong";
    pongMeld.tiles.push(same[0]);
    mjGangPayment(state, seat, "addedKong");
    systemChat(state, `${playerBySeat(state, seat).name} 弯杠`);
    return mjDraw(state, seat, t);
  }
  throw roomError("CANNOT_KONG", "当前不能杠", 409);
}
function applyMahjongClaim(state, seat, move, t) {
  const hand = state.hand;
  const claim = hand.claim;
  if (!claim || !claim.pending.includes(seat)) throw roomError("NO_CLAIM", "当前无需你响应", 409);
  if (!["hu", "pong", "kong", "pass"].includes(move.type)) throw roomError("BAD_MOVE", "操作不正确");
  claim.responses[seat] = move.type;
  claim.pending = claim.pending.filter((s) => s !== seat);
  // 胡优先：有人胡立即结算（血战也立即记录该家胡）。
  if (move.type === "hu") {
    if (!mjCanHu(state, seat, claim.tile)) throw roomError("CANNOT_HU", "这张牌不能胡", 409);
    hand.claim = null;
    return mjSettleHu(state, seat, claim.fromSeat, false, t, claim.tile);
  }
  if (claim.pending.length) return;
  resolveMahjongClaim(state, t);
}
function resolveMahjongClaim(state, t) {
  const hand = state.hand;
  const claim = hand.claim;
  hand.claim = null;
  const entries = Object.entries(claim.responses).map(([seat, type]) => ({ seat: Number(seat), type }));
  const kong = entries.find((e) => e.type === "kong");
  const pong = entries.find((e) => e.type === "pong");
  const chosen = kong || pong;
  if (!chosen) {
    const next = mjNextActive(state, claim.fromSeat);
    return mjDraw(state, next, t);
  }
  const hp = hand.players[chosen.seat];
  const same = hp.tiles.filter((tile) => tileKey(tile) === tileKey(claim.tile));
  if (chosen.type === "kong") {
    if (same.length < 3) return mjDraw(state, mjNextActive(state, claim.fromSeat), t);
    const used = same.slice(0, 3);
    hp.tiles = hp.tiles.filter((tile) => !used.some((u) => u.id === tile.id));
    hp.melds.push({ type: "directKong", tiles: [...used, claim.tile] });
    mjGangPayment(state, chosen.seat, "directKong", claim.fromSeat);
    systemChat(state, `${playerBySeat(state, chosen.seat).name} 直杠`);
    return mjDraw(state, chosen.seat, t);
  }
  if (same.length < 2) return mjDraw(state, mjNextActive(state, claim.fromSeat), t);
  const used = same.slice(0, 2);
  hp.tiles = hp.tiles.filter((tile) => !used.some((u) => u.id === tile.id));
  hp.melds.push({ type: "pong", tiles: [...used, claim.tile] });
  systemChat(state, `${playerBySeat(state, chosen.seat).name} 碰牌`);
  hand.phase = "discard";
  hp.drawnTileId = null;
  setTurn(state, chosen.seat, t);
}
function mjSettleHu(state, seat, fromSeat, selfDrawn, t, winTile = null) {
  const hand = state.hand;
  const hp = hand.players[seat];
  if (winTile) hp.tiles = sortTiles([...hp.tiles, winTile]);
  const { tiles, wildCount } = mjHandTilesForWin(state, hp);
  const evaluation = evaluateMahjongWin({
    handTiles: tiles,
    melds: hp.melds,
    winTile,
    selfDrawn,
    variant: state.variant,
    wildCount,
  });
  const amount = baseBetOf(state) * evaluation.multiplier;
  if (selfDrawn) {
    for (const otherSeat of mjActiveSeats(state)) {
      if (otherSeat !== seat) mjTransfer(state, otherSeat, seat, amount, "");
    }
  } else {
    mjTransfer(state, fromSeat, seat, amount, "");
  }
  hp.hu = true;
  hp.huInfo = { ...evaluation, selfDrawn, fromSeat };
  hand.winners.push(seat);
  systemChat(state, `${playerBySeat(state, seat).name} ${selfDrawn ? "自摸" : "胡牌"} · ${evaluation.patterns.join("、") || "平胡"} · ${evaluation.fan}番`);
  if (state.variant === "xuezhan" && hand.winners.length < 3 && mjActiveSeats(state).length > 1 && hand.wall.length) {
    const next = mjNextActive(state, seat);
    return mjDraw(state, next, t);
  }
  return finishMahjong(state, t, false);
}
function settleMahjongDraw(state, t) {
  if (state.variant === "xuezhan") {
    // 查叫：未听牌者向听牌者付底分×2；退税：未听牌者杠分退回给付款者（简化为退回池中均分给其他未胡者）。
    const active = mjActiveSeats(state);
    const tenpai = active.filter((seat) => {
      const hp = state.hand.players[seat];
      const { tiles, wildCount } = mjHandTilesForWin(state, hp);
      return winningTiles(tiles, { wildCount }).length > 0;
    });
    const notTenpai = active.filter((seat) => !tenpai.includes(seat));
    for (const seat of notTenpai) {
      for (const target of tenpai) mjTransfer(state, seat, target, baseBetOf(state) * 2, "");
      const gangIncome = state.hand.players[seat].gangIncome;
      if (gangIncome > 0 && active.length > 1) {
        const others = active.filter((s) => s !== seat);
        const each = Math.floor(gangIncome / others.length);
        for (const target of others) mjTransfer(state, seat, target, each, "");
        state.hand.players[seat].gangIncome = 0;
      }
    }
    systemChat(state, "血战到底流局，已查叫/退税");
  }
  return finishMahjong(state, t, true);
}
function finishMahjong(state, t, drawn) {
  const hand = state.hand;
  const settlements = state.players.map((player) => {
    const hp = hand.players[player.seat] || { net: 0, tiles: [], melds: [], huInfo: null };
    const bet = Math.max(0, -hp.net);
    const win = Math.max(0, hp.net);
    recordHand(state, player.seat, bet, win, {
      room: true, variant: state.variant, outcomeName: hp.huInfo ? "胡牌" : drawn ? "流局" : "未胡",
      patterns: hp.huInfo?.patterns || [], fan: hp.huInfo?.fan || 0, payoutCents: win,
    });
    return {
      seat: player.seat, name: player.name, tiles: hp.tiles, melds: hp.melds,
      hu: Boolean(hp.hu), huInfo: hp.huInfo, betCents: bet, payoutCents: win, deltaCents: hp.net,
    };
  });
  const winnerNames = hand.winners.map((seat) => playerBySeat(state, seat).name).join("、");
  finishHand(state, {
    summary: drawn ? "流局" : `${winnerNames} 胡牌`,
    variant: state.variant, settlements,
  }, t);
  return true;
}
function advanceMahjong(state, t) {
  const hand = state.hand;
  if (hand.phase === "claim" && hand.claim) {
    // 机器人响应
    const botPending = hand.claim.pending.filter((seat) => playerBySeat(state, seat).isBot);
    if (botPending.length && t >= (hand.claim.botDueAt || 0)) {
      const seat = botPending[0];
      const hp = hand.players[seat];
      const same = hp.tiles.filter((tile) => tileKey(tile) === tileKey(hand.claim.tile)).length;
      let type = "pass";
      if (mjCanHu(state, seat, hand.claim.tile)) type = "hu";
      else if (same >= 3) type = "kong";
      else if (same === 2 && randInt(100) < 65) type = "pong";
      applyMahjongClaim(state, seat, { type }, t);
      return true;
    }
    if (t >= hand.claim.deadline) {
      for (const seat of [...hand.claim.pending]) {
        hand.claim.responses[seat] = "pass";
      }
      hand.claim.pending = [];
      resolveMahjongClaim(state, t);
      return true;
    }
    return false;
  }
  if (hand.phase === "discard" && hand.turnSeat >= 0) {
    const player = playerBySeat(state, hand.turnSeat);
    if (!player) return false;
    if (player.isBot) {
      if (t < (hand.botDueAt || 0)) return false;
      botMahjongDiscard(state, player, t);
      return true;
    }
    if (t >= hand.turnDeadline) {
      systemChat(state, `${player.name} 超时托管自动出牌`);
      botMahjongDiscard(state, player, t);
      return true;
    }
  }
  return false;
}
function botMahjongDiscard(state, player, t) {
  const seat = player.seat;
  const hp = state.hand.players[seat];
  if (mjCanHu(state, seat)) {
    mjSettleHu(state, seat, null, true, t);
    return;
  }
  // 暗杠/弯杠
  const counts = new Map();
  for (const tile of hp.tiles) counts.set(tileKey(tile), (counts.get(tileKey(tile)) || 0) + 1);
  for (const [key, count] of counts) {
    if (count === 4 && randInt(100) < 80) {
      try { mjSelfKong(state, seat, { type: "kong", tileKey: key }, t); return; } catch {}
    }
  }
  for (const meld of hp.melds) {
    if (meld.type === "pong" && hp.tiles.some((tile) => tileKey(tile) === tileKey(meld.tiles[0]))) {
      try { mjSelfKong(state, seat, { type: "kong", tileKey: tileKey(meld.tiles[0]) }, t); return; } catch {}
    }
  }
  const wildCount = mjWildCount(state, hp.tiles);
  const tileId = botChooseDiscard(hp.tiles, { wildCount });
  applyMahjongMove(state, seat, { type: "discard", tileId }, t);
}

// ---------- 动作入口 ----------
export function applyRoomMove(state, seat, move, now) {
  const t = nowMs(now);
  if (state.status !== "playing" || !state.hand) throw roomError("NOT_PLAYING", "本局尚未开始", 409);
  const kind = ROOM_GAMES[state.game].kind;
  if (kind === "betting") {
    if (state.hand.phase !== "betting" || t > state.hand.deadline) throw roomError("BETTING_CLOSED", "下注已截止", 409);
    if (move.type !== "bet") throw roomError("BAD_MOVE", "操作不正确");
    const player = playerBySeat(state, seat);
    const hp = state.hand.players[seat];
    if (state.game === "dragonTiger" && state.house?.paused) {
      throw roomError("HOUSE_LIMIT", "庄家系统额度已达上限，暂停下注", 409);
    }
    const bets = validateBets(state.game, move.betsCents, tierOf(state).maxBetCents);
    const total = Object.values(bets).reduce((s, v) => s + v, 0);
    const already = Object.values(hp.bets).reduce((s, v) => s + v, 0);
    if (total > player.chips + already) throw roomError("INSUFFICIENT_CHIPS", "筹码不足", 402);
    if (state.game === "dragonTiger") {
      // 单局真人最大利润敞口（和注7倍利润最危险）不得超过系统单局额度。
      const humanBets = state.players.filter((p) => !p.isBot).map((p) => (
        p.seat === seat ? bets : (state.hand.players[p.seat].bets || {})
      ));
      const maxProfit = Math.max(
        humanBets.reduce((sum, b) => sum + Math.round((b.dragon || 0) * 0.95) - (b.tiger || 0) - (b.tie || 0), 0),
        humanBets.reduce((sum, b) => sum + Math.round((b.tiger || 0) * 0.95) - (b.dragon || 0) - (b.tie || 0), 0),
        humanBets.reduce((sum, b) => sum + (b.tie || 0) * 7 - Math.round(((b.dragon || 0) + (b.tiger || 0)) / 2), 0),
      );
      const singleLimit = state.house?.singleLimitCents || HOUSE_SINGLE_LIMIT_CENTS;
      if (maxProfit > singleLimit) {
        throw roomError("HOUSE_LIMIT", `本局下注超过庄家单局额度 ¥${singleLimit / 100}，请降低下注`, 409);
      }
    }
    player.chips += already - total;
    hp.bets = bets;
    hp.totalBet = total;
    return state;
  }
  if (kind === "niuniu") {
    if (state.hand.phase !== "betting" || t > state.hand.deadline) throw roomError("BETTING_CLOSED", "下注已截止", 409);
    if (seat === state.hand.bankerSeat) throw roomError("BANKER_NO_BET", "庄家无需下注", 409);
    if (move.type !== "bet") throw roomError("BAD_MOVE", "操作不正确");
    const amount = Number(move.amountCents || 0);
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount % 100 !== 0 || amount > tierOf(state).maxBetCents) {
      throw roomError("BAD_BETS", `下注须为整元且不超过 ¥${tierOf(state).maxBetCents / 100}`);
    }
    const player = playerBySeat(state, seat);
    const hp = state.hand.players[seat];
    if (amount > player.chips + hp.stake) throw roomError("INSUFFICIENT_CHIPS", "筹码不足", 402);
    player.chips += hp.stake - amount;
    hp.stake = amount;
    hp.totalBet = amount;
    return state;
  }
  if (kind === "zhajinhua") { applyZhajinhuaMove(state, seat, move, t); return state; }
  if (kind === "holdem") { applyHoldemMove(state, seat, move, t); return state; }
  if (kind === "mahjong") { applyMahjongMove(state, seat, move, t); return state; }
  throw roomError("BAD_GAME", "游戏类型不正确");
}
function validateBets(game, raw, maxTotal = 1000000) {
  const allowed = game === "dragonTiger"
    ? ["dragon", "tiger", "tie"]
    : ["banker", "player", "tie", "bankerPair", "playerPair"];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw roomError("BAD_BETS", "投注内容不正确");
  const bets = {};
  let total = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (!allowed.includes(key)) throw roomError("BAD_BETS", "投注区域不正确");
    const amount = Number(value);
    if (!Number.isSafeInteger(amount) || amount < 0 || amount % 100 !== 0) {
      throw roomError("BAD_BETS", "投注金额必须是整元");
    }
    if (amount > 0) { bets[key] = amount; total += amount; }
  }
  if (total <= 0) throw roomError("BAD_BETS", "请先下注");
  if (total > maxTotal) throw roomError("BET_TOO_LARGE", `单局投注不能超过 ¥${maxTotal / 100}`);
  return bets;
}
export function canLeave(state, seat) {
  if (state.status !== "playing" || !state.hand) return { ok: true };
  const hp = state.hand.players?.[seat];
  if (!hp) return { ok: true };
  const kind = ROOM_GAMES[state.game].kind;
  if (kind === "betting" || kind === "niuniu") {
    const bet = kind === "niuniu" ? hp.stake : Object.values(hp.bets || {}).reduce((s, v) => s + v, 0);
    return bet > 0 ? { ok: false, message: "本局已下注，请等结算后离桌" } : { ok: true };
  }
  if (kind === "mahjong") return { ok: false, message: "麻将对局中不能离桌，请等本局结束" };
  return hp.folded ? { ok: true } : { ok: false, message: "请先弃牌再离桌" };
}
export function removePlayer(state, seat) {
  const player = playerBySeat(state, seat);
  if (!player) return null;
  state.players = state.players.filter((p) => p.seat !== seat);
  if (state.hostSeat === seat) {
    const nextHuman = state.players.find((p) => !p.isBot);
    state.hostSeat = nextHuman ? nextHuman.seat : (state.players[0]?.seat ?? 0);
  }
  return player;
}

// ---------- 脱敏视图 ----------
export function publicView(state, mySeat, now) {
  const t = nowMs(now);
  const hand = state.hand;
  const kind = ROOM_GAMES[state.game].kind;
  const players = state.players.map((player) => {
    const hp = hand?.players?.[player.seat] || {};
    const view = {
      seat: player.seat, name: player.name, avatar: player.avatar, isBot: player.isBot,
      chips: player.chips, ready: player.ready, connected: player.connected,
      isHost: player.seat === state.hostSeat, isMe: player.seat === mySeat,
      folded: Boolean(hp.folded), bet: hp.bet || 0, totalBet: hp.totalBet || 0,
      bets: hp.bets || {}, stake: hp.stake || 0,
      handCount: hp.cards?.length || hp.tiles?.length || 0,
      melds: hp.melds || [], discards: hp.discards || [],
      hu: Boolean(hp.hu), looked: Boolean(hp.looked), allIn: Boolean(hp.allIn),
      handName: hp.handName || "",
    };
    const mine = player.seat === mySeat;
    if (kind === "holdem" && mine) view.cards = hp.cards || [];
    if (kind === "zhajinhua" && mine && hp.looked) view.cards = hp.cards || [];
    if (kind === "mahjong" && mine) {
      view.tiles = hp.tiles || [];
      view.drawnTileId = hp.drawnTileId || null;
    }
    return view;
  });
  const legal = legalActions(state, mySeat, t);
  return {
    game: state.game,
    tier: state.tier,
    tierName: tierOf(state).name,
    buyinCents: tierOf(state).buyinCents,
    baseBetCents: tierOf(state).baseBetCents,
    maxBetCents: tierOf(state).maxBetCents,
    gameName: ROOM_GAMES[state.game].name,
    variant: state.variant,
    variantName: state.variant ? MAHJONG_VARIANTS[state.variant] : null,
    status: state.status,
    handNo: state.handNo,
    hostSeat: state.hostSeat,
    mySeat,
    dealerSeat: state.dealerSeat,
    bankerSeat: hand?.bankerSeat ?? state.bankerSeat,
    players,
    phase: hand?.phase || "waiting",
    street: hand?.street || null,
    deadline: hand?.deadline || hand?.turnDeadline || hand?.claim?.deadline || null,
    serverNow: t,
    turnSeat: hand?.turnSeat ?? -1,
    pot: hand?.pot || 0,
    currentBet: hand?.currentBet || 0,
    minRaise: hand?.minRaise || 0,
    round: hand?.round || 0,
    community: hand?.community || [],
    wallCount: hand?.wall?.length ?? null,
    lastDiscard: hand?.lastDiscard || null,
    claimPending: hand?.claim?.pending || [],
    road: state.road,
    history: state.history,
    chat: state.chat.slice(-20),
    lastResult: state.lastResult,
    legal,
    maxSeats: ROOM_GAMES[state.game].maxSeats,
  };
}
function legalActions(state, mySeat, t) {
  const hand = state.hand;
  const legal = { canReady: state.status !== "playing", canStart: false, canLeave: canLeave(state, mySeat).ok, moves: [] };
  const me = playerBySeat(state, mySeat);
  if (!me) return legal;
  legal.canStart = state.status !== "playing" && state.hostSeat === mySeat;
  if (state.status !== "playing" || !hand) return legal;
  const kind = ROOM_GAMES[state.game].kind;
  const hp = hand.players[mySeat] || {};
  if (kind === "betting" && hand.phase === "betting" && t <= hand.deadline) legal.moves.push("bet");
  if (kind === "niuniu" && hand.phase === "betting" && mySeat !== hand.bankerSeat && t <= hand.deadline) legal.moves.push("bet");
  if (kind === "zhajinhua" && !hp.folded) {
    if (!hp.looked) legal.moves.push("look");
    if (hand.turnSeat === mySeat) {
      legal.moves.push("fold", "call");
      if (hand.currentBet < hand.capBet) legal.moves.push("raise");
      if (hand.round >= 2 || zhaActive(state).length === 2) legal.moves.push("compare");
      legal.callCost = zhaCallCost(state, mySeat);
      legal.capBet = hand.capBet;
    }
  }
  if (kind === "holdem" && hand.turnSeat === mySeat && !hp.folded) {
    const toCall = hand.currentBet - hp.bet;
    legal.toCall = Math.max(0, toCall);
    legal.minRaiseTo = hand.currentBet + hand.minRaise;
    legal.maxRaiseTo = hp.bet + me.chips;
    legal.moves.push("fold", toCall > 0 ? "call" : "check");
    if (me.chips > toCall) legal.moves.push("raise", "allin");
  }
  if (kind === "mahjong") {
    if (hand.phase === "claim" && hand.claim?.pending.includes(mySeat)) {
      legal.moves.push("pass");
      const same = hp.tiles.filter((tile) => tileKey(tile) === tileKey(hand.claim.tile)).length;
      if (mjCanHu(state, mySeat, hand.claim.tile)) legal.moves.push("hu");
      if (same >= 3) legal.moves.push("kong");
      else if (same === 2) legal.moves.push("pong");
      legal.claimTile = hand.claim.tile;
    } else if (hand.phase === "discard" && hand.turnSeat === mySeat) {
      legal.moves.push("discard");
      if (mjCanHu(state, mySeat)) legal.moves.push("hu");
      const counts = new Map();
      for (const tile of hp.tiles) counts.set(tileKey(tile), (counts.get(tileKey(tile)) || 0) + 1);
      const kongKeys = [...counts.entries()].filter(([, c]) => c === 4).map(([k]) => k);
      for (const meld of hp.melds) {
        if (meld.type === "pong" && hp.tiles.some((tile) => tileKey(tile) === tileKey(meld.tiles[0]))) {
          kongKeys.push(tileKey(meld.tiles[0]));
        }
      }
      if (kongKeys.length) { legal.moves.push("kong"); legal.kongKeys = kongKeys; }
      const { tiles, wildCount } = mjHandTilesForWin(state, hp);
      legal.shanten = shanten(tiles, { wildCount });
    }
  }
  return legal;
}
export function drainHouseRecords(state) {
  const records = state.pendingHouseRecords || [];
  state.pendingHouseRecords = [];
  return records;
}
export function drainRecords(state) {
  const records = state.pendingRecords || [];
  state.pendingRecords = [];
  return records;
}
export { clone as cloneState };
