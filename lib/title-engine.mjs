/**
 * 会话智能标题核心编排引擎。
 *
 * 核心职责：
 * - 串行消费更新请求，避免并发刷接口；
 * - 严格执行手动改名保护、语言策略、冷却节流与预算上限；
 * - 支持全自动追随（smart-follow）、仅补救缺陷标题（fallback-only）以及面板手动触发。
 */
import { join } from 'node:path';
import { checkProviderReadiness } from './config.mjs';
import { cleanGeneratedTitle, generateTitle } from './providers.mjs';
import { isSafeConversationId, readJsonSafe, resolveTranscriptPath, safeFileId } from './paths.mjs';
import { parseTranscriptSummary } from './transcript.mjs';

export function normalizeTitleForCompare(title) {
  return String(title || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim();
}

const POLARITY_GROUPS = [
  ['enable', 'disable', 'enabled', 'disabled'],
  ['allow', 'deny', 'block', 'forbid'],
  ['add', 'remove', 'delete', 'drop', 'create'],
  ['start', 'stop', 'pause', 'resume'],
  ['open', 'close', 'lock', 'unlock'],
  ['on', 'off', 'true', 'false'],
  ['开启', '关闭'],
  ['启用', '禁用', '停用'],
  ['允许', '禁止', '拒绝'],
  ['新增', '添加', '移除', '删除'],
  ['加锁', '锁定', '解锁'],
  ['加密', '解密'],
  ['升级', '降级', '回滚'],
];

function extractPolaritySignature(title) {
  const low = String(title || '').toLowerCase();
  const tokens = new Set();
  for (const group of POLARITY_GROUPS) {
    for (const word of group) {
      const matched = /^[a-z]+$/.test(word)
        ? new RegExp(`\\b${word}\\b`, 'i').test(low)
        : low.includes(word);
      if (matched) tokens.add(word);
    }
  }
  const negMatched = /\b(?:not|no|without|never)\b/i.test(low) || /[不无非没禁]/.test(low);
  if (negMatched) tokens.add('__NEG__');
  const nums = low.match(/\d+(?:\.\d+)?/g) || [];
  for (const n of nums) tokens.add(`#num:${n}`);
  return [...tokens].sort().join('|');
}

/**
 * 基于字符二元组（Dice 系数）评估新旧标题的文本接近度，
 * 并保护极性反转词（如 Enable vs Disable、开启 vs 关闭）与关键数字变动不被误吞。
 */
export function computeTitleSimilarity(a, b) {
  const na = normalizeTitleForCompare(a);
  const nb = normalizeTitleForCompare(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (extractPolaritySignature(a) !== extractPolaritySignature(b)) return 0;
  if (na.length < 2 || nb.length < 2) return 0;

  const counts = new Map();
  for (let i = 0; i < na.length - 1; i += 1) {
    const bg = na.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) || 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < nb.length - 1; i += 1) {
    const bg = nb.slice(i, i + 2);
    const c = counts.get(bg) || 0;
    if (c > 0) {
      overlap += 1;
      counts.set(bg, c - 1);
    }
  }
  return (2 * overlap) / ((na.length - 1) + (nb.length - 1));
}

function isUserManuallyEdited(currentTitle, lastAutoTitle) {
  const last = String(lastAutoTitle || '').trim();
  if (!last) return false;
  return String(currentTitle || '').trim() !== last;
}

/**
 * 判断当前标题是否属于“首句原文直接兜底”的未提炼标题。
 */
export function isRawFirstMessageTitle(currentTitle, firstUserMessage) {
  const cur = String(currentTitle || '').trim();
  const first = String(firstUserMessage || '').trim();
  if (!cur || !first) return false;
  if (cur.length < 24) return false;
  const nCur = normalizeTitleForCompare(cur);
  const nFirst = normalizeTitleForCompare(first);
  if (!nCur || !nFirst) return false;
  return nFirst.startsWith(nCur.slice(0, Math.min(20, nCur.length)));
}

const HOST_ACTIVE_WINDOW_MS = 30 * 60_000;

export class TitleEngine {
  constructor({ getConfig, stateStore, apiClient, remindersDir = '', generateTitleImpl = generateTitle, env = process.env, nowFn = Date.now }) {
    this.getConfig = getConfig;
    this.stateStore = stateStore;
    this.apiClient = apiClient;
    this.remindersDir = remindersDir;
    this.generateTitleImpl = generateTitleImpl;
    this.env = env;
    this.now = nowFn;
    this.serialChain = Promise.resolve();
    this.inFlightCount = 0;
  }

  #isRecentlyHostActivated(cid) {
    if (!this.remindersDir) return false;
    const rem = readJsonSafe(join(this.remindersDir, `${safeFileId(cid)}.json`), null);
    const ts = Math.max(rem?.lastHostSeenAt || 0, rem?.lastRemindedAt || 0);
    return ts > 0 && (this.now() - ts) <= HOST_ACTIVE_WINDOW_MS;
  }

  /**
   * 将任务排入全局串行队列，保证任何时刻最多只有一个模型请求在执行。
   */
  enqueue(taskFn) {
    const run = this.serialChain.then(async () => {
      this.inFlightCount += 1;
      try {
        return await taskFn();
      } finally {
        this.inFlightCount -= 1;
      }
    });
    this.serialChain = run.catch(() => {});
    return run;
  }

  /**
   * 优雅关停前等待在途串行任务完成（带上限超时防止无限挂起）。
   */
  async waitForIdle(timeoutMs = 5000) {
    await Promise.race([
      this.serialChain,
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);
  }

  /**
   * 评估并按需更新单个会话标题。
   * @param {object} req
   * @param {string} req.conversationId
   * @param {string} [req.transcriptPath]
   * @param {boolean} [req.force=false] 用户在界面手动点「立即重命名」时为 true
   * @param {string} [req.trigger='stop-hook']
   */
  processConversation(req) {
    return this.enqueue(() => this.#processSingle(req));
  }

  /**
   * 写入由主模型 MCP 工具直接提供的标题，统一复查启用状态、引擎模式、会话归属、更新上限、手动锁与相似度。
   */
  applyDirectTitle(req) {
    return this.enqueue(() => this.#applyDirect(req));
  }

  async #applyDirect({ conversationId, trustedConversationId = '', title, trigger = 'main-model-mcp' }) {
    const cid = String(conversationId || '').trim();
    if (!isSafeConversationId(cid)) {
      return { action: 'error', reason: 'missing-conversation-id', detail: '缺少或非法的 conversationId' };
    }
    const trustedCid = String(trustedConversationId || '').trim();
    if (trustedCid) {
      if (trustedCid !== cid) {
        this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: 'conversation-mismatch' });
        return { action: 'skipped', reason: 'conversation-mismatch' };
      }
    } else if (!this.#isRecentlyHostActivated(cid)) {
      // 宿主未提供 MCP _meta 会话 ID 时，仅允许 PreInvocation Hook 近期由宿主激活过的活动会话写入，阻断跨会话伪造
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: 'conversation-unverified' });
      return { action: 'skipped', reason: 'conversation-unverified' };
    }
    if (!this.apiClient.isConfigured()) {
      return { action: 'error', reason: 'ls-not-connected', detail: 'Sidecar 未连接宿主服务' };
    }

    const config = this.getConfig();
    if (!config.enabled) {
      return { action: 'skipped', reason: 'disabled' };
    }
    if (config.provider !== 'main-model') {
      return { action: 'skipped', reason: 'provider-mismatch' };
    }

    const nextTitle = cleanGeneratedTitle(title, { titleLength: config.titleLength });
    if (!nextTitle) {
      return { action: 'skipped', reason: 'empty-or-keep' };
    }

    let conv;
    try {
      conv = await this.apiClient.getConversation(cid);
    } catch (err) {
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'error', reason: 'get-conversation-failed', detail: err.message });
      return { action: 'error', reason: 'get-conversation-failed', detail: err.message };
    }

    if (conv?.metadata?.parentConversationId) {
      return { action: 'skipped', reason: 'subagent-conversation' };
    }

    // 异步拉取会话后再次复查开关、引擎模式与锁定状态，防止飞行期间暂停或切换引擎后误写
    const freshCfg = this.getConfig();
    if (!freshCfg.enabled) return { action: 'skipped', reason: 'disabled' };
    if (freshCfg.provider !== 'main-model') return { action: 'skipped', reason: 'provider-mismatch' };

    const currentTitle = String(conv?.annotations?.title || '').trim();
    const prev = this.stateStore.getSession(cid);

    if (prev?.userLocked) {
      return { action: 'skipped', reason: 'user-locked', currentTitle };
    }
    if (isUserManuallyEdited(currentTitle, prev?.lastAutoTitle)) {
      this.stateStore.upsertSession(cid, { userLocked: true });
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: 'user-edited-locked', currentTitle });
      return { action: 'skipped', reason: 'user-edited-locked', currentTitle };
    }

    const autoCount = prev?.autoUpdateCount || 0;
    if (freshCfg.updateMode === 'fallback-only' && currentTitle && (autoCount > 0 || prev?.fallbackChecked)) {
      return { action: 'skipped', reason: 'already-has-title', currentTitle };
    }
    if (currentTitle && freshCfg.maxAutoUpdatesPerSession > 0 && autoCount >= freshCfg.maxAutoUpdatesPerSession) {
      return { action: 'skipped', reason: 'session-update-cap', autoCount };
    }

    if (currentTitle && computeTitleSimilarity(currentTitle, nextTitle) >= 0.72) {
      this.stateStore.upsertSession(cid, {
        lastAutoTitle: prev?.lastAutoTitle || currentTitle,
        lastAttemptAt: this.now(),
        fallbackChecked: true,
      });
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: 'same-title', currentTitle, model: 'main-model' });
      return { action: 'skipped', reason: 'same-title', title: currentTitle };
    }

    try {
      await this.apiClient.updateTitle(cid, nextTitle);
    } catch (err) {
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'error', reason: 'update-title-failed', detail: err.message });
      return { action: 'error', reason: 'update-title-failed', detail: err.message };
    }

    const nowMs = this.now();
    this.stateStore.upsertSession(cid, {
      baselineTitle: prev?.baselineTitle ?? currentTitle,
      lastAutoTitle: nextTitle,
      lastAttemptAt: nowMs,
      lastUpdatedAt: nowMs,
      autoUpdateCount: autoCount + 1,
      userLocked: false,
      fallbackChecked: true,
      lastModel: 'main-model',
    });
    this.stateStore.appendActivity({
      conversationId: cid,
      trigger,
      action: 'updated',
      previousTitle: currentTitle,
      title: nextTitle,
      model: 'main-model',
      provider: 'main-model',
    });
    return { action: 'updated', previousTitle: currentTitle, title: nextTitle, model: 'main-model' };
  }

  async #processSingle({ conversationId, transcriptPath, force = false, trigger = 'stop-hook' }) {
    const cid = String(conversationId || '').trim();
    if (!cid) return { action: 'skipped', reason: 'missing-conversation-id' };

    const config = this.getConfig();
    if (!force && !config.enabled) {
      return { action: 'skipped', reason: 'disabled' };
    }
    if (config.provider === 'main-model') {
      return force
        ? { action: 'error', reason: 'main-model-inline-only', detail: '随主模型更新模式在对话内直接触发，如需面板强制重命名请先切换外部 API' }
        : { action: 'skipped', reason: 'handled-by-main-model' };
    }

    const readiness = checkProviderReadiness(config, this.env);
    if (!readiness.ready) {
      return { action: 'skipped', reason: 'provider-not-ready', detail: readiness.reason };
    }

    if (!this.apiClient.isConfigured()) {
      return { action: 'skipped', reason: 'ls-not-connected' };
    }

    // 1. 拉取 Antigravity 侧真实会话状态
    let conv;
    try {
      conv = await this.apiClient.getConversation(cid);
    } catch (err) {
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'error', reason: 'get-conversation-failed', detail: err.message });
      return { action: 'error', reason: 'get-conversation-failed', detail: err.message };
    }

    // 跳过子代理会话，避免给后台子任务浪费请求
    if (conv?.metadata?.parentConversationId) {
      return { action: 'skipped', reason: 'subagent-conversation' };
    }

    const currentTitle = String(conv?.annotations?.title || '').trim();
    const prev = this.stateStore.getSession(cid);

    // 2. 手动改名保护：精确比对当前标题与上次自动写入值（保留标点、大小写与清空感知），偏离即永久锁定
    if (!force) {
      if (prev?.userLocked) {
        return { action: 'skipped', reason: 'user-locked', currentTitle };
      }
      if (isUserManuallyEdited(currentTitle, prev?.lastAutoTitle)) {
        this.stateStore.upsertSession(cid, { userLocked: true });
        this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: 'user-edited-locked', currentTitle });
        return { action: 'skipped', reason: 'user-edited-locked', currentTitle };
      }
    }

    // 3. 解析 transcript 摘录（fallback-only 首次核验独立封顶 4000 字，兼顾首轮完整发送与长老会话控费）
    const resolvedTranscript = resolveTranscriptPath(cid, transcriptPath, this.env);
    if (!resolvedTranscript) {
      return { action: 'skipped', reason: 'transcript-not-found' };
    }

    // 仅将 autoUpdateCount > 0 或 fallbackChecked 视为已完成起名/核验，与手改比对基线 lastAutoTitle 彻底分离
    const isCompleted = Boolean((prev?.autoUpdateCount || 0) > 0 || prev?.fallbackChecked);
    const isFallbackFirstCheck = Boolean(
      !force
      && config.updateMode === 'fallback-only'
      && currentTitle
      && !isCompleted,
    );
    const effectiveMaxChars = isFallbackFirstCheck
      ? (config.maxTranscriptChars > 0 ? Math.min(config.maxTranscriptChars, 4000) : 4000)
      : config.maxTranscriptChars;

    let summary;
    try {
      summary = parseTranscriptSummary(resolvedTranscript, {
        includeAssistantReply: config.includeAssistantReply,
        maxTranscriptChars: effectiveMaxChars,
      });
    } catch (err) {
      return { action: 'error', reason: 'transcript-parse-failed', detail: err.message };
    }

    if (summary.userTurns <= 0 || !summary.excerpt) {
      return { action: 'skipped', reason: 'empty-transcript' };
    }

    // 4. 目标语种直接透传用户配置（auto / zh-CN / en），由模型基于对话自然判断全语种
    const targetLanguage = config.language;
    const isMissingTitle = !currentTitle;
    const isRawFallback = isRawFirstMessageTitle(currentTitle, summary.firstUserMessage);
    // fallback-only 模式下对尚未核验过的已有宿主标题做且仅做一次模型核验，实现全语种零盲区纠偏
    const needsFallbackReview = Boolean(isFallbackFirstCheck && !isRawFallback);
    const needsRescue = isMissingTitle || isRawFallback || needsFallbackReview;

    // 5. 自动触发时的策略闸门（严格遵循用户透明配置的节流、单会话上限与全局预算）
    const minIntervalMs = config.minIntervalSec * 1000;
    const maxSessionUpdates = config.maxAutoUpdatesPerSession;
    const maxPerHour = config.maxCallsPerHour;
    const maxPerDay = config.maxCallsPerDay;

    if (!force) {
      if (config.updateMode === 'fallback-only' && !needsRescue) {
        return { action: 'skipped', reason: 'already-has-title', currentTitle };
      }
      const autoCount = prev?.autoUpdateCount || 0;
      if (!isMissingTitle && maxSessionUpdates > 0 && autoCount >= maxSessionUpdates) {
        return { action: 'skipped', reason: 'session-update-cap', autoCount };
      }
      if (!needsRescue && prev?.lastContentHash === summary.contentHash) {
        return { action: 'skipped', reason: 'content-unchanged' };
      }
      const elapsed = this.now() - (prev?.lastAttemptAt || 0);
      // 首次空标题可免冷却立即补救；但若已有过尝试（例如上游 429/超时失败），必须遵守退避冷却
      const retryBackoffMs = isMissingTitle ? Math.min(minIntervalMs, 60_000) : minIntervalMs;
      if (prev?.lastAttemptAt && elapsed < retryBackoffMs) {
        return { action: 'skipped', reason: 'cooldown-throttled', remainingSec: Math.ceil((retryBackoffMs - elapsed) / 1000) };
      }
      const budgetDeny = this.stateStore.checkBudget(maxPerHour, maxPerDay);
      if (budgetDeny) {
        this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: budgetDeny });
        return { action: 'skipped', reason: budgetDeny };
      }
    }

    // 6. 发起请求并按实际发出的上游 HTTP 请求数逐次扣减预算（失败与降档重试同样记账）
    const nowMs = this.now();
    this.stateStore.upsertSession(cid, {
      baselineTitle: prev?.baselineTitle ?? currentTitle,
      lastAttemptAt: nowMs,
    });

    let recordedHttpCalls = 0;
    const onBeforeRequest = () => {
      if (!force) {
        const deny = this.stateStore.checkBudget(maxPerHour, maxPerDay);
        if (deny) throw new Error(deny);
      }
      recordedHttpCalls += 1;
      this.stateStore.recordModelCall();
    };

    let generated;
    try {
      generated = await this.generateTitleImpl(config, {
        excerpt: summary.excerpt,
        targetLanguage,
        titleLength: config.titleLength,
        reviewCurrentTitle: needsFallbackReview ? currentTitle : '',
      }, { env: this.env, onBeforeRequest });
      // 兼容测试注入的 mock 实现未触发 onBeforeRequest 时至少记 1 笔
      if (recordedHttpCalls === 0) this.stateStore.recordModelCall();
    } catch (err) {
      if (recordedHttpCalls === 0) this.stateStore.recordModelCall();
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'error', reason: 'model-call-failed', detail: err.message });
      return { action: 'error', reason: 'model-call-failed', detail: err.message };
    }

    const isKeepDecision = Boolean(needsFallbackReview && generated.decision === 'keep');
    const nextTitle = isKeepDecision ? '' : String(generated.title || '').trim();
    if (!isKeepDecision && !nextTitle) {
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'error', reason: 'empty-title-output' });
      return { action: 'error', reason: 'empty-title-output' };
    }

    // 7. 写回前严格复查：先复读宿主最新标题（失败则安全跳过不强写），再在同步临界区复查最新开关、引擎与用户锁
    if (!force) {
      let freshConv;
      try {
        freshConv = await this.apiClient.getConversation(cid);
      } catch (err) {
        this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: 'recheck-failed', detail: err.message });
        return { action: 'skipped', reason: 'recheck-failed', detail: err.message };
      }
      const liveCfg = this.getConfig();
      if (!liveCfg.enabled) {
        return { action: 'skipped', reason: 'disabled' };
      }
      if (liveCfg.provider !== config.provider) {
        return { action: 'skipped', reason: 'provider-changed' };
      }
      const latestSession = this.stateStore.getSession(cid);
      if (latestSession?.userLocked) {
        return { action: 'skipped', reason: 'user-locked', currentTitle };
      }
      const freshTitle = String(freshConv?.annotations?.title || '').trim();
      if (freshTitle !== currentTitle) {
        this.stateStore.upsertSession(cid, { userLocked: true });
        this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: 'user-edited-locked', currentTitle: freshTitle });
        return { action: 'skipped', reason: 'user-edited-locked', currentTitle: freshTitle };
      }
    }

    // 核验模式已由模型明确做出 <keep/> 或 <title> 改写决策，不再套用 0.72 相似度防抖（防止如 React Configuration -> Configuration React 语种修正被误吞）
    const isExactSame = Boolean(!force && !isKeepDecision && currentTitle && currentTitle === nextTitle);
    const isNearlySame = Boolean(
      !force
      && !isKeepDecision
      && !isRawFallback
      && !needsFallbackReview
      && currentTitle
      && computeTitleSimilarity(currentTitle, nextTitle) >= 0.72,
    );
    if (isKeepDecision || isExactSame || isNearlySame) {
      const skipReason = isKeepDecision ? 'fallback-kept' : 'same-title';
      this.stateStore.upsertSession(cid, {
        lastContentHash: summary.contentHash,
        lastAutoTitle: prev?.lastAutoTitle || currentTitle,
        ...(needsFallbackReview ? { fallbackChecked: true } : {}),
      });
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'skipped', reason: skipReason, currentTitle, model: generated.model });
      return { action: 'skipped', reason: skipReason, title: currentTitle };
    }

    // 8. 通过官方公开接口写回新标题
    try {
      await this.apiClient.updateTitle(cid, nextTitle);
    } catch (err) {
      this.stateStore.appendActivity({ conversationId: cid, trigger, action: 'error', reason: 'update-title-failed', detail: err.message });
      return { action: 'error', reason: 'update-title-failed', detail: err.message };
    }

    const latestBeforeSave = this.stateStore.getSession(cid);
    const autoUpdateCount = force ? (latestBeforeSave?.autoUpdateCount || 0) : (latestBeforeSave?.autoUpdateCount || 0) + 1;
    this.stateStore.upsertSession(cid, {
      lastAutoTitle: nextTitle,
      lastContentHash: summary.contentHash,
      lastUpdatedAt: this.now(),
      autoUpdateCount,
      userLocked: force ? false : Boolean(latestBeforeSave?.userLocked),
      fallbackChecked: true,
      lastModel: generated.model,
    });
    this.stateStore.appendActivity({
      conversationId: cid,
      trigger,
      action: 'updated',
      previousTitle: currentTitle,
      title: nextTitle,
      model: generated.model,
      provider: config.provider,
    });

    return {
      action: 'updated',
      previousTitle: currentTitle,
      title: nextTitle,
      model: generated.model,
    };
  }
}
