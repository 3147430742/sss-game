// SSS娱乐多人房间：系统预设门槛档位，快速匹配加入系统房间，满员自动开新桌。
// 无创建房间/房间码。D1 轮询 + state_json + version 乐观锁 + actionId 幂等。
import {
  apiError,
  checkRateLimit,
  ensureSchema,
  getUserById,
  json,
  parseJsonBody,
  publicUser,
  randomId,
  requireCgBound,
  requireNotBanned,
  requireSameOrigin,
  requireUser,
  validRequestId,
  ensureVenueWallet,
  getWallets,
  venueBalance,
  venueInsufficientMessage,
} from "../_lib/shared.js";
import {
  MAHJONG_VARIANTS,
  ROOM_GAMES,
  ROOM_TIERS,
  addHuman,
  advanceRoom,
  applyRoomMove,
  canLeave,
  createRoomState,
  drainHouseRecords,
  drainRecords,
  HOUSE_DAILY_LOSS_LIMIT_CENTS,
  HOUSE_SINGLE_LIMIT_CENTS,
  publicView,
  removePlayer,
  roomError,
  seatOfUser,
  startHand,
} from "../_lib/rooms-engine.js";

// 房间场馆：炸金花/德州/麻将/牛牛等棋牌房走 qipai；龙虎/百家乐房走 live（真人视讯）。
function roomVenue(game) {
  return game === "dragonTiger" || game === "baccarat" ? "live" : "qipai";
}
let roomSchemaPromise = null;
async function ensureRoomSchema(db) {
  if (!roomSchemaPromise) {
    roomSchemaPromise = (async () => {
      await ensureSchema(db);
      await db.batch([
        db.prepare(`CREATE TABLE IF NOT EXISTS rooms (
          id TEXT PRIMARY KEY,
          game TEXT NOT NULL,
          variant TEXT,
          tier TEXT NOT NULL DEFAULT 'experience',
          status TEXT NOT NULL DEFAULT 'waiting',
          version INTEGER NOT NULL DEFAULT 1,
          state_json TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_rooms_game_tier_status ON rooms(game, variant, tier, status, updated_at DESC)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS room_players (
          room_id TEXT NOT NULL,
          seat INTEGER NOT NULL,
          user_id TEXT,
          name TEXT NOT NULL,
          is_bot INTEGER NOT NULL DEFAULT 0,
          chips_cents INTEGER NOT NULL DEFAULT 0,
          last_seen_at INTEGER NOT NULL,
          PRIMARY KEY (room_id, seat)
        )`),
        db.prepare("CREATE INDEX IF NOT EXISTS idx_room_players_user ON room_players(user_id)"),
        db.prepare(`CREATE TABLE IF NOT EXISTS room_actions (
          action_id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          processed INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        )`),
        db.prepare(`CREATE TABLE IF NOT EXISTS room_events (
          id TEXT PRIMARY KEY,
          room_id TEXT NOT NULL,
          user_id TEXT,
          type TEXT NOT NULL,
          detail_json TEXT,
          created_at INTEGER NOT NULL
        )`),
      ]);
    })().catch((error) => {
      roomSchemaPromise = null;
      throw error;
    });
  }
  await roomSchemaPromise;
}

function parseState(row) {
  return JSON.parse(row.state_json);
}
async function loadRoom(db, roomId) {
  return db.prepare("SELECT * FROM rooms WHERE id = ?").bind(roomId).first();
}
async function syncRoomPlayers(db, roomId, state, now) {
  const statements = [db.prepare("DELETE FROM room_players WHERE room_id = ?").bind(roomId)];
  for (const player of state.players) {
    statements.push(
      db.prepare(
        `INSERT INTO room_players (room_id, seat, user_id, name, is_bot, chips_cents, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).bind(roomId, player.seat, player.isBot ? null : player.userId, player.name, player.isBot ? 1 : 0, player.chips, now),
    );
  }
  await db.batch(statements);
}
async function recordHandResults(db, roomId, state, records, now) {
  for (const record of records) {
    const requestId = `room:${roomId}:${record.key}:${record.userId}`.slice(0, 120);
    const venue = roomVenue(record.game);
    const balanceAfter = await venueBalance(db, record.userId, venue);
    await db.prepare(
      `INSERT INTO game_rounds
        (request_id, user_id, game, bet_cents, win_cents, delta_cents, balance_after_cents, status, applied, result_json, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'applied', 1, ?, ?, ?)
       ON CONFLICT(request_id) DO NOTHING`,
    ).bind(
      requestId, record.userId, record.game, record.betCents, record.winCents, record.deltaCents,
      balanceAfter,
      JSON.stringify({ ...record.detail, roomId, tier: state.tier, venue, outcomeName: record.detail?.outcomeName || "" }),
      now, now,
    ).run();
  }
}

/**
 * 提交房间状态变更：actionId 幂等 + version 乐观锁 + 余额变动同批。
 * moneyOps: [{type:'buyin'|'cashout', amountCents, note}]
 */
async function commitRoom(db, { roomId, expectedVersion, state, user, actionId, moneyOps = [], now }) {
  const newVersion = expectedVersion + 1;
  const venue = roomVenue(state.game);
  if (moneyOps.length) await ensureVenueWallet(db, user.id, venue);
  const statements = [
    db.prepare(
      `INSERT INTO room_actions (action_id, room_id, user_id, processed, created_at)
       VALUES (?, ?, ?, 0, ?) ON CONFLICT(action_id) DO NOTHING`,
    ).bind(actionId, roomId, user.id, now),
  ];
  for (const op of moneyOps) {
    if (op.type === "buyin") {
      statements.push(
        db.prepare(
          `UPDATE venue_wallets SET balance_cents = balance_cents - ?, updated_at = ?
           WHERE user_id = ? AND venue = ? AND balance_cents >= ?
             AND EXISTS (SELECT 1 FROM room_actions WHERE action_id = ? AND processed = 0)`,
        ).bind(op.amountCents, now, user.id, venue, op.amountCents, actionId),
        db.prepare(
          `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
           SELECT ?, ?, 'room_buyin', ?, balance_cents, ?, ?, ?
           FROM venue_wallets WHERE user_id = ? AND venue = ?
             AND EXISTS (SELECT 1 FROM room_actions WHERE action_id = ? AND processed = 0)
           ON CONFLICT(id) DO NOTHING`,
        ).bind(`buyin:${actionId}`, user.id, -op.amountCents, roomId,
          JSON.stringify({ note: op.note || "房间带入", roomId, game: state.game, tier: state.tier, venue }), now, user.id, venue, actionId),
      );
    } else if (op.type === "cashout") {
      statements.push(
        db.prepare(
          `UPDATE venue_wallets SET balance_cents = balance_cents + ?, updated_at = ?
           WHERE user_id = ? AND venue = ?
             AND EXISTS (SELECT 1 FROM room_actions WHERE action_id = ? AND processed = 0)`,
        ).bind(op.amountCents, now, user.id, venue, actionId),
        db.prepare(
          `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
           SELECT ?, ?, 'room_cashout', ?, balance_cents, ?, ?, ?
           FROM venue_wallets WHERE user_id = ? AND venue = ?
             AND EXISTS (SELECT 1 FROM room_actions WHERE action_id = ? AND processed = 0)
           ON CONFLICT(id) DO NOTHING`,
        ).bind(`cashout:${actionId}`, user.id, op.amountCents, roomId,
          JSON.stringify({ note: op.note || "房间带出", roomId, game: state.game, tier: state.tier, venue }), now, user.id, venue, actionId),
      );
    }
  }
  statements.push(
    db.prepare(
      `UPDATE rooms SET state_json = ?, status = ?, version = ?, updated_at = ?
       WHERE id = ? AND version = ?
         AND EXISTS (SELECT 1 FROM room_actions WHERE action_id = ? AND processed = 0)`,
    ).bind(JSON.stringify(state), state.status, newVersion, now, roomId, expectedVersion, actionId),
    db.prepare(
      `UPDATE room_actions SET processed = 1
       WHERE action_id = ? AND processed = 0
         AND EXISTS (SELECT 1 FROM rooms WHERE id = ? AND version = ?)`,
    ).bind(actionId, roomId, newVersion),
  );
  await db.batch(statements);
  const room = await loadRoom(db, roomId);
  if (!room || Number(room.version) !== newVersion) {
    // 版本冲突或重复 action：检查是否已处理
    const action = await db.prepare("SELECT processed FROM room_actions WHERE action_id = ?").bind(actionId).first();
    if (action && Number(action.processed) === 1) return { duplicate: true, room };
    return { conflict: true, room };
  }
  await syncRoomPlayers(db, roomId, state, now);
  const records = drainRecords(state);
  const houseRecords = drainHouseRecords(state);
  if (records.length || houseRecords.length) {
    // records 已在 state 中清空，需要把清空后的 state 写回（同版本覆盖，仅内部字段）。
    await db.prepare("UPDATE rooms SET state_json = ? WHERE id = ? AND version = ?")
      .bind(JSON.stringify(state), roomId, newVersion).run();
    await recordHandResults(db, roomId, state, records, now);
    if (houseRecords.length) await applyHouseRecords(db, roomId, state, houseRecords, now);
  }
  return { ok: true, room: await loadRoom(db, roomId), version: newVersion };
}

async function loadHouseStatus(db, now) {
  const dayStart = new Date(now);
  dayStart.setHours(0, 0, 0, 0);
  const [house, daily] = await db.batch([
    db.prepare("SELECT balance_cents FROM house_banker WHERE id = 1"),
    db.prepare(
      `SELECT COALESCE(SUM(delta_cents),0) AS net FROM house_banker_ledger
       WHERE created_at >= ? AND (detail_json IS NULL OR detail_json NOT LIKE '%"settlement":true%')`,
    ).bind(dayStart.getTime()),
  ]);
  const dailyNetCents = Number(daily?.results?.[0]?.net || 0);
  return {
    netCents: Number(house?.results?.[0]?.balance_cents || 0),
    dailyNetCents,
    singleLimitCents: HOUSE_SINGLE_LIMIT_CENTS,
    dailyLossLimitCents: HOUSE_DAILY_LOSS_LIMIT_CENTS,
    paused: dailyNetCents <= -HOUSE_DAILY_LOSS_LIMIT_CENTS,
  };
}
async function applyHouseRecords(db, roomId, state, records, now) {
  for (const record of records) {
    const ledgerId = `house:${roomId}:${record.handNo}`;
    const existing = await db.prepare("SELECT id FROM house_banker_ledger WHERE id = ?").bind(ledgerId).first();
    if (existing) continue;
    const humanDelta = Number(record.humanDeltaCents || 0);
    const income = Math.max(0, humanDelta);
    const payout = Math.max(0, -humanDelta);
    await db.batch([
      db.prepare(
        `UPDATE house_banker
         SET balance_cents = balance_cents + ?,
             total_income_cents = total_income_cents + ?,
             total_payout_cents = total_payout_cents + ?,
             updated_at = ?
         WHERE id = 1`,
      ).bind(humanDelta, income, payout, now),
      db.prepare(
        `INSERT INTO house_banker_ledger
          (id, room_id, hand_no, delta_cents, balance_after_cents, detail_json, created_at)
         SELECT ?, ?, ?, ?, balance_cents, ?, ? FROM house_banker WHERE id = 1
         ON CONFLICT(id) DO NOTHING`,
      ).bind(ledgerId, roomId, record.handNo, humanDelta,
        JSON.stringify({ ...record.detail, humanDeltaCents: humanDelta, botDeltaCents: Number(record.botDeltaCents || 0) }), now),
    ]);
  }
}
async function roomResponse(db, user, roomRow, extra = {}) {
  const state = parseState(roomRow);
  const mySeat = seatOfUser(state, user.id);
  const freshUser = await getUserById(db, user.id);
  const wallets = await getWallets(db, freshUser || user);
  const venue = roomVenue(state.game);
  return json({
    ok: true,
    roomId: roomRow.id,
    version: Number(roomRow.version),
    room: publicView(state, mySeat, Date.now()),
    user: { ...publicUser(freshUser), wallets },
    wallets,
    venue,
    balanceCents: wallets.venues[venue].balanceCents,
    ...extra,
  });
}

function tierList(game) {
  return Object.values(ROOM_TIERS).map((tier) => ({
    ...tier,
    game,
    gameName: ROOM_GAMES[game].name,
    maxSeats: ROOM_GAMES[game].maxSeats,
  }));
}

async function listLobby(db, user, game, variant) {
  const rows = await db.prepare(
    `SELECT r.id, r.tier, r.status, r.updated_at,
       (SELECT COUNT(*) FROM room_players rp WHERE rp.room_id = r.id AND rp.is_bot = 0) AS humans,
       (SELECT COUNT(*) FROM room_players rp WHERE rp.room_id = r.id) AS seated
     FROM rooms r
     WHERE r.game = ? AND (r.variant IS ? OR r.variant = ?)
       AND r.updated_at > ?
     ORDER BY r.updated_at DESC LIMIT 60`,
  ).bind(game, variant || null, variant || null, Date.now() - 30 * 60 * 1000).all();
  const byTier = {};
  for (const row of rows?.results || []) {
    byTier[row.tier] = byTier[row.tier] || { rooms: 0, humans: 0, playing: 0 };
    byTier[row.tier].rooms += 1;
    byTier[row.tier].humans += Number(row.humans || 0);
    if (row.status === "playing") byTier[row.tier].playing += 1;
  }
  // 本人所在房间（断线重连）
  const mine = await db.prepare(
    `SELECT r.id, r.game, r.variant, r.tier FROM rooms r
     JOIN room_players rp ON rp.room_id = r.id
     WHERE rp.user_id = ? ORDER BY r.updated_at DESC LIMIT 5`,
  ).bind(user.id).all();
  return {
    tiers: tierList(game).map((tier) => ({ ...tier, ...(byTier[tier.key] || { rooms: 0, humans: 0, playing: 0 }) })),
    myRooms: (mine?.results || []).map((row) => ({ roomId: row.id, game: row.game, variant: row.variant, tier: row.tier })),
  };
}

async function quickJoin(db, user, payload, now) {
  const game = String(payload.game || "");
  if (!ROOM_GAMES[game]) return apiError("BAD_GAME", "游戏类型不正确", 400);
  const variant = game === "mahjong" ? String(payload.variant || "tuidaohu") : null;
  if (game === "mahjong" && !MAHJONG_VARIANTS[variant]) return apiError("BAD_VARIANT", "麻将玩法不正确", 400);
  const tier = ROOM_TIERS[String(payload.tier || "experience")];
  if (!tier) return apiError("BAD_TIER", "房间档位不正确", 400);
  if (!validRequestId(payload.actionId)) return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);

  // 已在同游戏同档房间：直接重连
  const mine = await db.prepare(
    `SELECT r.* FROM rooms r JOIN room_players rp ON rp.room_id = r.id
     WHERE rp.user_id = ? AND r.game = ? AND r.tier = ? AND (r.variant IS ? OR r.variant = ?)
     ORDER BY r.updated_at DESC LIMIT 1`,
  ).bind(user.id, game, tier.key, variant, variant).first();
  if (mine) {
    const state = parseState(mine);
    if (game === "dragonTiger") state.house = await loadHouseStatus(db, now);
    advanceRoom(state, now);
    const seat = seatOfUser(state, user.id);
    const player = state.players.find((p) => p.seat === seat);
    if (player) { player.connected = true; player.lastSeen = now; }
    const committed = await commitRoom(db, {
      roomId: mine.id, expectedVersion: Number(mine.version), state, user,
      actionId: payload.actionId, now,
    });
    if (committed.conflict) return roomResponse(db, user, committed.room, { conflict: true });
    return roomResponse(db, user, committed.room);
  }

  const venue = roomVenue(game);
  if ((await venueBalance(db, user.id, venue)) < tier.buyinCents) {
    return apiError("INSUFFICIENT_BALANCE", `${tier.name}需带入 ¥${tier.buyinCents / 100}，${venueInsufficientMessage(venue)}`, 402);
  }
  // 找未满的系统房间（真人座位未满、非麻将进行中）
  const candidates = await db.prepare(
    `SELECT r.* FROM rooms r
     WHERE r.game = ? AND r.tier = ? AND (r.variant IS ? OR r.variant = ?)
       AND r.updated_at > ?
     ORDER BY r.created_at ASC LIMIT 20`,
  ).bind(game, tier.key, variant, variant, now - 30 * 60 * 1000).all();
  for (const row of candidates?.results || []) {
    const state = parseState(row);
    const humans = state.players.filter((p) => !p.isBot).length;
    if (humans >= ROOM_GAMES[game].maxSeats) continue;
    if (game === "mahjong" && state.status === "playing") continue;
    try {
      addHuman(state, { userId: user.id, name: user.username, buyinCents: tier.buyinCents, now });
    } catch {
      continue;
    }
    advanceRoom(state, now);
    const committed = await commitRoom(db, {
      roomId: row.id, expectedVersion: Number(row.version), state, user,
      actionId: payload.actionId, now,
      moneyOps: [{ type: "buyin", amountCents: tier.buyinCents, note: `${ROOM_GAMES[game].name}${tier.name}带入` }],
    });
    if (committed.conflict) continue;
    return roomResponse(db, user, committed.room);
  }
  // 满员/无房：系统自动开新桌
  const roomId = randomId("room_");
  const state = createRoomState({
    game, variant, tier: tier.key, hostUserId: user.id, hostName: user.username,
    buyinCents: tier.buyinCents, now,
  });
  const actionId = payload.actionId;
  await ensureVenueWallet(db, user.id, venue);
  await db.batch([
    db.prepare(
      `INSERT INTO room_actions (action_id, room_id, user_id, processed, created_at)
       VALUES (?, ?, ?, 0, ?) ON CONFLICT(action_id) DO NOTHING`,
    ).bind(actionId, roomId, user.id, now),
    db.prepare(
      `UPDATE venue_wallets SET balance_cents = balance_cents - ?, updated_at = ?
       WHERE user_id = ? AND venue = ? AND balance_cents >= ?
         AND EXISTS (SELECT 1 FROM room_actions WHERE action_id = ? AND processed = 0)`,
    ).bind(tier.buyinCents, now, user.id, venue, tier.buyinCents, actionId),
    db.prepare(
      `INSERT INTO ledger (id, user_id, type, amount_cents, balance_after_cents, ref_id, metadata_json, created_at)
       SELECT ?, ?, 'room_buyin', ?, balance_cents, ?, ?, ?
       FROM venue_wallets WHERE user_id = ? AND venue = ?
         AND EXISTS (SELECT 1 FROM room_actions WHERE action_id = ? AND processed = 0)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(`buyin:${actionId}`, user.id, -tier.buyinCents, roomId,
      JSON.stringify({ note: `${ROOM_GAMES[game].name}${tier.name}带入`, roomId, game, tier: tier.key, venue }), now, user.id, venue, actionId),
    db.prepare(
      `INSERT INTO rooms (id, game, variant, tier, status, version, state_json, created_at, updated_at)
       SELECT ?, ?, ?, ?, 'waiting', 1, ?, ?, ?
       WHERE EXISTS (SELECT 1 FROM room_actions WHERE action_id = ? AND processed = 0)
       ON CONFLICT(id) DO NOTHING`,
    ).bind(roomId, game, variant, tier.key, JSON.stringify(state), now, now, actionId),
    db.prepare(
      `UPDATE room_actions SET processed = 1 WHERE action_id = ? AND processed = 0
         AND EXISTS (SELECT 1 FROM rooms WHERE id = ?)`,
    ).bind(actionId, roomId),
  ]);
  const room = await loadRoom(db, roomId);
  if (!room) return apiError("STATE_CONFLICT", "进入房间失败，请重试", 409);
  await syncRoomPlayers(db, roomId, state, now);
  return roomResponse(db, user, room);
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureRoomSchema(env.DB);
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    const payload = await parseJsonBody(request, 16384);
    const action = String(payload?.action || "");
    const now = Date.now();

    if (action === "lobby") {
      const game = String(payload.game || "");
      if (!ROOM_GAMES[game]) return apiError("BAD_GAME", "游戏类型不正确", 400);
      const variant = game === "mahjong" ? String(payload.variant || "tuidaohu") : null;
      const freshUser = await getUserById(env.DB, user.id);
      const wallets = await getWallets(env.DB, freshUser || user);
      const venue = roomVenue(game);
      return json({ ok: true, game, variant, user: { ...publicUser(freshUser), wallets }, wallets, venue, balanceCents: wallets.venues[venue].balanceCents, ...(await listLobby(env.DB, user, game, variant)) });
    }

    const cgError = requireCgBound(user);
    if (cgError) return cgError;
    if (["quick", "ready", "start", "chat", "rebuy"].includes(action)) {
      const banError = requireNotBanned(user);
      if (banError) return banError;
    }
    if (!(await checkRateLimit(env.DB, request, "rooms", 1800, 10 * 60 * 1000, user.id))) {
      return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
    }
    if (action === "quick") return quickJoin(env.DB, user, payload, now);

    const roomId = String(payload.roomId || "");
    if (!roomId) return apiError("BAD_ROOM", "房间不正确", 400);
    if (!validRequestId(payload.actionId)) return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
    const row = await loadRoom(env.DB, roomId);
    if (!row) return apiError("ROOM_NOT_FOUND", "房间不存在或已解散", 404);
    const state = parseState(row);
    if (state.game === "dragonTiger") state.house = await loadHouseStatus(env.DB, now);
    const mySeat = seatOfUser(state, user.id);
    if (mySeat < 0) return apiError("NOT_IN_ROOM", "你不在这个房间", 403);
    const me = state.players.find((p) => p.seat === mySeat);
    me.connected = true;
    me.lastSeen = now;
    advanceRoom(state, now);

    const moneyOps = [];
    let leftRoom = false;
    if (action === "state") {
      // 仅推进机器人/超时
    } else if (action === "ready") {
      if (state.status === "playing") return apiError("ALREADY_PLAYING", "本局已经开始", 409);
      me.ready = payload.ready !== false;
    } else if (action === "start") {
      if (state.hostSeat !== mySeat) return apiError("NOT_HOST", "只有房主可以开始", 403);
      startHand(state, now);
    } else if (action === "move") {
      applyRoomMove(state, mySeat, payload.move || {}, now);
      advanceRoom(state, now);
    } else if (action === "chat") {
      const text = String(payload.text || "").trim().slice(0, 40);
      if (!text) return apiError("BAD_CHAT", "消息不能为空", 400);
      state.chat.push({ seat: mySeat, name: me.name, text, at: now });
      state.chat = state.chat.slice(-30);
    } else if (action === "leave") {
      const leaveCheck = canLeave(state, mySeat);
      if (!leaveCheck.ok) return apiError("CANNOT_LEAVE", leaveCheck.message, 409);
      const chips = me.chips;
      removePlayer(state, mySeat);
      if (chips > 0) moneyOps.push({ type: "cashout", amountCents: chips, note: `${ROOM_GAMES[state.game].name}离桌带出` });
      leftRoom = true;
      if (!state.players.some((p) => !p.isBot)) {
        state.status = "waiting";
        state.hand = null;
      }
    } else if (action === "rebuy") {
      if (state.status === "playing") return apiError("ALREADY_PLAYING", "本局进行中不能补筹码", 409);
      const tier = ROOM_TIERS[state.tier];
      if ((await venueBalance(env.DB, user.id, roomVenue(state.game))) < tier.buyinCents) {
        return apiError("INSUFFICIENT_BALANCE", `${venueInsufficientMessage(roomVenue(state.game))}，无法补筹码`, 402);
      }
      me.chips += tier.buyinCents;
      me.buyinTotal += tier.buyinCents;
      moneyOps.push({ type: "buyin", amountCents: tier.buyinCents, note: `${ROOM_GAMES[state.game].name}补筹码` });
    } else {
      return apiError("BAD_ACTION", "请求类型不正确", 400);
    }

    const committed = await commitRoom(env.DB, {
      roomId, expectedVersion: Number(row.version), state, user,
      actionId: payload.actionId, moneyOps, now,
    });
    if (committed.conflict) {
      return roomResponse(env.DB, user, committed.room, { conflict: true, message: "状态已更新，请重试" });
    }
    if (leftRoom) {
      const freshUser = await getUserById(env.DB, user.id);
      const wallets = await getWallets(env.DB, freshUser || user);
      const venue = roomVenue(state.game);
      return json({ ok: true, left: true, user: { ...publicUser(freshUser), wallets }, wallets, venue, balanceCents: wallets.venues[venue].balanceCents });
    }
    return roomResponse(env.DB, user, committed.room);
  } catch (caught) {
    if (caught?.code && caught?.status) return apiError(caught.code, caught.message, caught.status);
    return apiError("SERVER_ERROR", "房间服务暂时不可用，请稍后再试", 500);
  }
}

export async function onRequestGet() {
  return apiError("METHOD_NOT_ALLOWED", "请求方式不正确", 405);
}
