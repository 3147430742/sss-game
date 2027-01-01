// SSS娱乐大舞台 + 爆奖公告接口。
// 未登录可看信息流与爆奖公告；发布需累计流水 >= ¥3,000；点赞/评论/打赏需登录。
// 打赏全额到作者、不抽成、不计游戏流水（防刷发布门槛与返水）。
import {
  addStageComment,
  apiError,
  bigWins,
  checkRateLimit,
  createStagePost,
  displayActivity,
  edgeCacheGet,
  edgeCacheKey,
  edgeCachePut,
  publicApiGuard,
  publicJson,
  deleteStageComment,
  deleteStagePost,
  ensureBotBoostDue,
  ensureBotStageActivity,
  getBotControl,
  botOnlineCounts,
  ensureSchema,
  getAnnouncement,
  getSessionUser,
  getUserById,
  json,
  publicUser,
  parseJsonBody,
  requireSameOrigin,
  requireNotBanned,
  requireUser,
  sendGift,
  stageFeed,
  stageMe,
  tipStagePost,
  toggleStageLike,
  validRequestId,
} from "../_lib/shared.js";

function pageParams(url) {
  const limit = Number(url.searchParams.get("limit") || 10);
  const offset = Number(url.searchParams.get("offset") || 0);
  return {
    limit: Number.isInteger(limit) ? Math.min(20, Math.max(1, limit)) : 10,
    offset: Number.isInteger(offset) ? Math.min(100000, Math.max(0, offset)) : 0,
  };
}

export async function onRequestGet({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const url = new URL(request.url);
  // 公开接口防爬+限流（在查库前拦截）；信息流含个人态只限流不缓存。
  const guard = publicApiGuard(request, url.searchParams.get("ticker") === "1" ? "stage-ticker" : "stage-feed");
  if (guard) return guard;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    // 爆奖 ticker+公告纯公开数据：边缘缓存 15s（公告随 ticker 一并 ≤15s 延迟）。
    if (url.searchParams.get("ticker") === "1") {
      const now = Date.now();
      const key = edgeCacheKey("stage-ticker", now, 15000);
      const cached = await edgeCacheGet(key);
      if (cached) return publicJson(cached, 15, true);
      await ensureSchema(env.DB);
      const [wins, announcement] = await Promise.all([bigWins(env.DB, 30), getAnnouncement(env.DB)]);
      const body = { ok: true, bigWins: wins, announcement,
        displayActivity: displayActivity(now, 20, (await getBotControl(env.DB)).activityScale) };
      await edgeCachePut(key, body, 15);
      return publicJson(body, 15, false);
    }
    await ensureSchema(env.DB);
    const user = await getSessionUser(env.DB, request);
    const { limit, offset } = pageParams(url);
    // 伪真人人机懒生成（限频幂等）；失败不影响信息流读取。
    try { await ensureBotStageActivity(env.DB, Date.now()); } catch { /* ignore */ }
    try { await ensureBotBoostDue(env.DB, Date.now()); } catch { /* ignore */ }
    const [feed, wins, me, announcement] = await Promise.all([
      stageFeed(env.DB, user, limit, offset),
      bigWins(env.DB, 30),
      stageMe(env.DB, user),
      getAnnouncement(env.DB),
    ]);
    return json({ ok: true, ...feed, bigWins: wins, displayActivity: displayActivity(Date.now(), 20, (await getBotControl(env.DB)).activityScale),
      lively: botOnlineCounts(Date.now(), await getBotControl(env.DB)), me, announcement });
  } catch {
    return apiError("SERVER_ERROR", "大舞台读取失败，请稍后再试", 500);
  }
}

export async function onRequestPost({ request, env }) {
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  if (!env?.DB) return apiError("NOT_CONFIGURED", "服务器尚未配置完成，请联系管理员", 503);
  try {
    await ensureSchema(env.DB);
    const { user, error } = await requireUser(env, request);
    if (error) return error;
    // 发帖带压缩截图，请求体上限放宽到约 512KB；服务端另有图片大小校验。
    const payload = await parseJsonBody(request, 512 * 1024);
    const action = String(payload?.action || "");
    if (["createPost", "like", "comment", "tip", "gift"].includes(action)) {
      const banError = requireNotBanned(user);
      if (banError) return banError;
    }

    if (!(await checkRateLimit(env.DB, request, "stage", 300, 10 * 60 * 1000, user.id))) {
      return apiError("RATE_LIMIT", "操作过于频繁，请稍后再试", 429);
    }

    if (action === "createPost") {
      const result = await createStagePost(env.DB, user, payload?.text, payload?.image);
      if (result.error) return result.error;
      return json({ ok: true, postId: result.postId, message: "已发布到大舞台" });
    }
    if (action === "deletePost") {
      const result = await deleteStagePost(env.DB, user, payload?.postId);
      if (result.error) return result.error;
      return json({ ok: true, message: "帖子已删除" });
    }
    if (action === "like") {
      const result = await toggleStageLike(env.DB, user, payload?.postId);
      if (result.error) return result.error;
      return json({ ok: true, liked: result.liked, likeCount: result.likeCount });
    }
    if (action === "comment") {
      const result = await addStageComment(env.DB, user, payload?.postId, payload?.text);
      if (result.error) return result.error;
      return json({ ok: true, commentId: result.commentId, message: "评论已发布" });
    }
    if (action === "deleteComment") {
      const result = await deleteStageComment(env.DB, user, payload?.commentId);
      if (result.error) return result.error;
      return json({ ok: true, message: "评论已删除" });
    }
    if (action === "tip") {
      const requestId = String(payload?.requestId || "").trim();
      if (!validRequestId(requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const result = await tipStagePost(
        env.DB, user, payload?.postId, payload?.amountCents, requestId,
      );
      if (result.error) return result.error;
      const fresh = (await getUserById(env.DB, user.id)) || user;
      return json({
        ok: true,
        duplicate: Boolean(result.duplicate),
        amountCents: result.amountCents,
        user: publicUser(fresh),
        message: result.duplicate
          ? "该打赏已处理，未重复扣款"
          : `打赏成功 ¥${(result.amountCents / 100).toFixed(0)}，已全额到作者余额`,
      });
    }
    if (action === "gift") {
      // 礼物打赏（与主页同一面板/同一逻辑）；人机帖可打赏，金额进庄家待结算。
      const requestId = String(payload?.requestId || "").trim();
      if (!validRequestId(requestId)) {
        return apiError("BAD_REQUEST", "请求编号不正确，请刷新后重试", 400);
      }
      const result = await sendGift(env.DB, user, {
        postId: payload?.postId, giftId: payload?.giftId,
        customAmountCents: payload?.customAmountCents, qty: payload?.qty, requestId,
      });
      if (result.error) return result.error;
      const fresh = (await getUserById(env.DB, user.id)) || user;
      return json({
        ok: true, duplicate: Boolean(result.duplicate),
        amountCents: result.amountCents, giftName: result.giftName, qty: result.qty,
        user: publicUser(fresh),
        message: result.duplicate ? "该打赏已处理，未重复扣款"
          : `已打赏${result.giftName}${result.qty > 1 ? ` x${result.qty}` : ""} ¥${(result.amountCents / 100).toFixed(2)}`,
      });
    }
    return apiError("BAD_ACTION", "请求类型不正确", 400);
  } catch (error) {
    if (error?.code && error?.status) return apiError(error.code, error.message, error.status);
    return apiError("SERVER_ERROR", "大舞台操作失败，请稍后再试", 500);
  }
}
