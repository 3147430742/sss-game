// SSS娱乐牌类/骰宝服务器引擎：纯结算函数可注入牌组/骰子测试，生产随机来自 Web Crypto。
import { secureRandomInt } from "./slot-engine.js";

export const CARD_GAME_CONFIG = {
  dragonTiger: {
    name: "龙虎斗",
    odds: { dragon: 1.95, tiger: 1.95, tie: 8 },
  },
  baccarat: {
    name: "百家乐",
    odds: { banker: 1.95, player: 2, tie: 8, bankerPair: 11, playerPair: 11 },
  },
  niuniu: {
    name: "牛牛",
    odds: { stake: null },
  },
  sicbo: {
    name: "骰宝",
    odds: { big: 1.95, small: 1.95, odd: 1.95, even: 1.95, triple: 24 },
  },
};

const RANK_LABELS = ["", "A", "2", "3", "4", "5", "6", "7", "8", "9", "10", "J", "Q", "K"];
const SUITS = [
  { label: "♠", name: "黑桃", color: "black", strength: 4 },
  { label: "♥", name: "红桃", color: "red", strength: 3 },
  { label: "♣", name: "梅花", color: "black", strength: 2 },
  { label: "♦", name: "方块", color: "red", strength: 1 },
];

export function makeCard(rank, suit) {
  const r = Number(rank);
  const s = Number(suit);
  return {
    rank: r,
    label: RANK_LABELS[r],
    suit: s,
    suitLabel: SUITS[s].label,
    suitName: SUITS[s].name,
    color: SUITS[s].color,
    point: Math.min(r, 10),
  };
}

export function shuffledDeck(randomInt = secureRandomInt) {
  const deck = [];
  for (let suit = 0; suit < 4; suit += 1) {
    for (let rank = 1; rank <= 13; rank += 1) deck.push(makeCard(rank, suit));
  }
  for (let i = deck.length - 1; i > 0; i -= 1) {
    const j = randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function payoutFor(bets, key, odds) {
  return Math.round(Number(bets[key] || 0) * odds);
}

export function settleDragonTiger(betsCents, deck = shuffledDeck()) {
  const dragonCard = deck[0];
  const tigerCard = deck[1];
  const outcome =
    dragonCard.rank > tigerCard.rank ? "dragon" : tigerCard.rank > dragonCard.rank ? "tiger" : "tie";
  let payoutCents = 0;
  if (outcome === "tie") {
    payoutCents += Math.round(Number(betsCents.dragon || 0) / 2);
    payoutCents += Math.round(Number(betsCents.tiger || 0) / 2);
    payoutCents += payoutFor(betsCents, "tie", CARD_GAME_CONFIG.dragonTiger.odds.tie);
  } else {
    payoutCents += payoutFor(betsCents, outcome, CARD_GAME_CONFIG.dragonTiger.odds[outcome]);
  }
  return {
    game: "dragonTiger",
    dragonCard,
    tigerCard,
    outcome,
    outcomeName: outcome === "dragon" ? "龙胜" : outcome === "tiger" ? "虎胜" : "和局",
    winKeys: outcome === "tie" ? ["tie"] : [outcome],
    betsCents,
    payoutCents,
  };
}

function baccaratPoint(cards) {
  return cards.reduce((sum, card) => sum + card.point, 0) % 10;
}

export function settleBaccarat(betsCents, deck = shuffledDeck()) {
  let cursor = 0;
  const playerCards = [deck[cursor++]];
  const bankerCards = [deck[cursor++]];
  playerCards.push(deck[cursor++]);
  bankerCards.push(deck[cursor++]);

  const playerPair = playerCards[0].rank === playerCards[1].rank;
  const bankerPair = bankerCards[0].rank === bankerCards[1].rank;
  let playerPoint = baccaratPoint(playerCards);
  let bankerPoint = baccaratPoint(bankerCards);
  const natural = playerPoint >= 8 || bankerPoint >= 8;
  let playerThirdPoint = null;

  if (!natural) {
    if (playerPoint <= 5) {
      const third = deck[cursor++];
      playerCards.push(third);
      playerThirdPoint = third.point;
      playerPoint = baccaratPoint(playerCards);
      const bankerDraw =
        bankerPoint <= 2 ||
        (bankerPoint === 3 && playerThirdPoint !== 8) ||
        (bankerPoint === 4 && playerThirdPoint >= 2 && playerThirdPoint <= 7) ||
        (bankerPoint === 5 && playerThirdPoint >= 4 && playerThirdPoint <= 7) ||
        (bankerPoint === 6 && playerThirdPoint >= 6 && playerThirdPoint <= 7);
      if (bankerDraw) bankerCards.push(deck[cursor++]);
    } else if (bankerPoint <= 5) {
      bankerCards.push(deck[cursor++]);
    }
    bankerPoint = baccaratPoint(bankerCards);
  }

  const outcome = bankerPoint > playerPoint ? "banker" : playerPoint > bankerPoint ? "player" : "tie";
  const winKeys = [outcome];
  if (bankerPair) winKeys.push("bankerPair");
  if (playerPair) winKeys.push("playerPair");

  let payoutCents = 0;
  if (outcome === "tie") {
    payoutCents += Number(betsCents.banker || 0) + Number(betsCents.player || 0);
    payoutCents += payoutFor(betsCents, "tie", CARD_GAME_CONFIG.baccarat.odds.tie);
  } else {
    payoutCents += payoutFor(betsCents, outcome, CARD_GAME_CONFIG.baccarat.odds[outcome]);
  }
  if (bankerPair) {
    payoutCents += payoutFor(betsCents, "bankerPair", CARD_GAME_CONFIG.baccarat.odds.bankerPair);
  }
  if (playerPair) {
    payoutCents += payoutFor(betsCents, "playerPair", CARD_GAME_CONFIG.baccarat.odds.playerPair);
  }

  return {
    game: "baccarat",
    playerCards,
    bankerCards,
    playerPoint,
    bankerPoint,
    playerPair,
    bankerPair,
    natural,
    outcome,
    outcomeName: outcome === "banker" ? "庄胜" : outcome === "player" ? "闲胜" : "和局",
    winKeys,
    betsCents,
    payoutCents,
  };
}

function niuniuMultiplier(level) {
  if (level <= 6) return 1;
  if (level <= 9) return 2;
  if (level === 10) return 3;
  if (level === 11) return 4;
  if (level === 12) return 5;
  return 6;
}

export function evaluateNiuniu(cards) {
  const points = cards.map((card) => card.point);
  const totalPoint = points.reduce((sum, point) => sum + point, 0);
  const rankCounts = new Map();
  for (const card of cards) rankCounts.set(card.rank, (rankCounts.get(card.rank) || 0) + 1);
  const maxCard = [...cards].sort((a, b) => {
    if (b.rank !== a.rank) return b.rank - a.rank;
    return SUITS[b.suit].strength - SUITS[a.suit].strength;
  })[0];

  let level = 0;
  let name = "无牛";
  let type = "none";
  if (cards.every((card) => card.rank <= 5) && totalPoint <= 10) {
    level = 13;
    name = "五小牛";
    type = "fiveSmall";
  } else if ([...rankCounts.values()].some((count) => count === 4)) {
    level = 12;
    name = "炸弹";
    type = "bomb";
  } else if (cards.every((card) => card.rank >= 11)) {
    level = 11;
    name = "五花牛";
    type = "fiveFlower";
  } else {
    let best = 0;
    for (let i = 0; i < 3; i += 1) {
      for (let j = i + 1; j < 4; j += 1) {
        for (let k = j + 1; k < 5; k += 1) {
          if ((points[i] + points[j] + points[k]) % 10 !== 0) continue;
          const rest = totalPoint - points[i] - points[j] - points[k];
          const niu = rest % 10 === 0 ? 10 : rest % 10;
          best = Math.max(best, niu);
        }
      }
    }
    level = best;
    type = best === 10 ? "niuniu" : best > 0 ? `niu${best}` : "none";
    name = best === 10 ? "牛牛" : best > 0 ? `牛${best}` : "无牛";
  }

  return {
    cards,
    type,
    name,
    level,
    multiplier: niuniuMultiplier(level),
    maxCard,
    totalPoint,
  };
}

export function compareNiuniu(player, banker) {
  if (player.level !== banker.level) return player.level > banker.level ? 1 : -1;
  if (player.maxCard.rank !== banker.maxCard.rank) {
    return player.maxCard.rank > banker.maxCard.rank ? 1 : -1;
  }
  const playerSuit = SUITS[player.maxCard.suit].strength;
  const bankerSuit = SUITS[banker.maxCard.suit].strength;
  if (playerSuit !== bankerSuit) return playerSuit > bankerSuit ? 1 : -1;
  return 0;
}

export function settleNiuniu(betsCents, deck = shuffledDeck()) {
  const stakeCents = Number(betsCents.stake || 0);
  const player = evaluateNiuniu(deck.slice(0, 5));
  const banker = evaluateNiuniu(deck.slice(5, 10));
  const comparison = compareNiuniu(player, banker);
  const outcome = comparison > 0 ? "player" : comparison < 0 ? "banker" : "tie";
  const payoutCents =
    outcome === "player"
      ? stakeCents + stakeCents * player.multiplier
      : outcome === "tie"
        ? stakeCents
        : 0;
  return {
    game: "niuniu",
    playerCards: player.cards,
    bankerCards: banker.cards,
    playerHand: { type: player.type, name: player.name, level: player.level, multiplier: player.multiplier, maxCard: player.maxCard },
    bankerHand: { type: banker.type, name: banker.name, level: banker.level, multiplier: banker.multiplier, maxCard: banker.maxCard },
    outcome,
    outcomeName: outcome === "player" ? "玩家胜" : outcome === "banker" ? "庄家胜" : "平局退还",
    multiplier: outcome === "player" ? player.multiplier : 0,
    winKeys: outcome === "player" ? ["stake"] : [],
    betsCents,
    payoutCents,
  };
}

export function settleSicbo(betsCents, dice = [secureRandomInt(6) + 1, secureRandomInt(6) + 1, secureRandomInt(6) + 1]) {
  const sum = dice.reduce((total, value) => total + value, 0);
  const triple = dice[0] === dice[1] && dice[1] === dice[2];
  const size = sum >= 11 ? "big" : "small";
  const parity = sum % 2 === 1 ? "odd" : "even";
  const winKeys = triple ? ["triple"] : [size, parity];
  let payoutCents = 0;
  for (const key of winKeys) {
    payoutCents += payoutFor(betsCents, key, CARD_GAME_CONFIG.sicbo.odds[key]);
  }
  return {
    game: "sicbo",
    dice,
    sum,
    triple,
    outcome: triple ? "triple" : `${size}-${parity}`,
    outcomeName: triple
      ? `豹子 ${dice[0]}`
      : `${size === "big" ? "大" : "小"} · ${parity === "odd" ? "单" : "双"}`,
    winKeys,
    betsCents,
    payoutCents,
  };
}

export function settleCardGame(game, betsCents) {
  if (game === "dragonTiger") return settleDragonTiger(betsCents);
  if (game === "baccarat") return settleBaccarat(betsCents);
  if (game === "niuniu") return settleNiuniu(betsCents);
  if (game === "sicbo") return settleSicbo(betsCents);
  throw new Error("unknown card game");
}
