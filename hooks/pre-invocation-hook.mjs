/**
 * Antigravity PreInvocation 生命周期钩子（随主模型更新模式的按需提醒器）。
 *
 * 设计缘由：
 * - 仅在用户启用且选择 `main-model` 模式时生效；其他引擎模式直接返回 `{}`，零上下文开销；
 * - 严格在历史轨迹末尾以 systemMessage 形式 append-only 追加提醒，不修改头部系统提示词，
 *   因此不会破坏 Transformer KV Cache 前缀缓存；
 * - 不将不可信的旧标题原文拼入系统指令，避免提示词注入提权；
 * - 按会话分文件写入 reminders/<safeId>.json，避免多会话并发写同一文件相互覆盖。
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from '../lib/config.mjs';
import { getDataPaths, isSafeConversationId, readJsonSafe, safeFileId, writeJsonAtomic } from '../lib/paths.mjs';
import { extractUserRequestText } from '../lib/transcript.mjs';

const SAME_TURN_DUP_WINDOW_MS = 30_000;

function hashText(text) {
  return createHash('sha1').update(String(text || '')).digest('hex').slice(0, 12);
}

const LENGTH_HINTS = {
  short: {
    zh: '简短凝练的短语（只抓核心对象与动作）',
    en: 'Keep it very brief (a compact phrase capturing only the core subject and action).',
  },
  medium: {
    zh: '适中精炼的单行标题（兼顾简洁与信息完整）',
    en: 'Keep it concise (a clear single-line title summarizing the main work without being wordy).',
  },
  long: {
    zh: '信息更充实的单行标题（便于覆盖多阶段重点，仍保持标题体）',
    en: 'Allow a slightly more detailed single-line title to cover multiple phases clearly while remaining title-style.',
  },
};

function buildReminderText(conversationId, config, { isFirstTime = false } = {}) {
  const lenHint = LENGTH_HINTS[config.titleLength] || LENGTH_HINTS.medium;
  const directSet = config.updateMode === 'fallback-only' || isFirstTime;

  if (config.language === 'zh-CN') {
    const lead = directSet
      ? `[Smart Title] 本会话尚未由 Smart Title 设置过标题，请结合迄今为止的全部主要工作，调用 set_conversation_title(conversationId="${conversationId}", title="...") 设置一条合适标题。`
      : `[Smart Title] 请结合本会话迄今为止的全部主要内容判断是否需要更新标题；若新增了重要内容需要补充或综合提炼，请调用 set_conversation_title(conversationId="${conversationId}", title="...") 更新标题；若会话核心内容与此前无明显变化则直接忽略。`;
    return `${lead}\n要求：综合概括整场会话的主要内容，新增内容时自然补充或提炼上位主题，保留仍有价值的前文核心；使用简体中文，${lenHint.zh}；单行纯文本，不含引号及末尾标点；若需更新请在本步与其他工具并行调用，避免拖到最后遗忘。`;
  }

  const langRule = config.language === 'en'
    ? 'Use natural English (Title Case).'
    : "Match the user's primary natural language in this conversation (do not translate non-English chats into English even when code or logs are in English).";

  const lead = directSet
    ? `[Smart Title] This conversation has not been titled by Smart Title yet. Please call set_conversation_title(conversationId="${conversationId}", title="...") to set a concise, accurate title summarizing the work so far.`
    : `[Smart Title] Check whether this conversation needs a title update based on the overall work so far. If significant new topics should be incorporated, call set_conversation_title(conversationId="${conversationId}", title="...") to update it; otherwise ignore this notice.`;

  return `${lead}\nGuidelines: Summarize the overall work across the session, preserving valuable earlier context and incorporating new progress rather than discarding prior work. ${langRule} ${lenHint.en} Single-line plain text with no quotes or trailing punctuation. If updating, invoke it right away in parallel with other tools rather than deferring to the end.`;
}

function main() {
  let raw = '';
  try {
    raw = readFileSync(0, 'utf8');
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw || '{}');
  } catch {
    process.stdout.write('{}\n');
    return;
  }

  const conversationId = String(payload.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
  if (!isSafeConversationId(conversationId)) {
    process.stdout.write('{}\n');
    return;
  }

  try {
    const paths = getDataPaths();
    const config = loadConfig(paths.configPath);
    if (!config.enabled || config.provider !== 'main-model') {
      process.stdout.write('{}\n');
      return;
    }

    const reminderFile = join(paths.remindersDir, `${safeFileId(conversationId)}.json`);
    const prevRem = readJsonSafe(reminderFile, null);
    const now = Date.now();

    // 记录宿主可信的活跃会话心跳（用于宿主暂未在 MCP _meta 注入会话 ID 时防止跨会话改名）
    const recordHostHeartbeat = (extra = {}) => {
      writeJsonAtomic(reminderFile, {
        ...(prevRem || {}),
        conversationId,
        lastHostSeenAt: now,
        ...extra,
      }, { mode: 0o600 });
    };

    // 同一用户轮次的后续工具回传轮（invocationNum > 1）不重复提醒
    if (Number.isInteger(payload.invocationNum) && payload.invocationNum > 1) {
      recordHostHeartbeat();
      process.stdout.write('{}\n');
      return;
    }

    // /compact（含纯压缩与 /compact 后接发言）触发的 PreInvocation 落在 CHECKPOINT 压缩前，
    // 此时注入不仅会被压缩直接吞掉，还会白白消耗冷却时间，因此仅刷新心跳、不注入提醒
    const normalizedInput = extractUserRequestText(payload.lastUserInput || '');
    if (/^\/compact(?:\s|$)/i.test(normalizedInput)) {
      recordHostHeartbeat();
      process.stdout.write('{}\n');
      return;
    }

    const state = readJsonSafe(paths.statePath, null);
    const session = state?.sessions?.[conversationId] || null;
    if (session?.userLocked) {
      recordHostHeartbeat();
      process.stdout.write('{}\n');
      return;
    }
    const autoCount = session?.autoUpdateCount || 0;
    // 仅补全模式下：只要已成功自动起过标题（或已标记核验完成），后续轮次彻底不再注入
    if (config.updateMode === 'fallback-only' && (autoCount > 0 || session?.fallbackChecked)) {
      recordHostHeartbeat();
      process.stdout.write('{}\n');
      return;
    }
    if (config.maxAutoUpdatesPerSession > 0 && autoCount >= config.maxAutoUpdatesPerSession) {
      recordHostHeartbeat();
      process.stdout.write('{}\n');
      return;
    }

    const turnKey = String(payload.messageId ?? payload.turnId ?? payload.stepIndex ?? '').trim();
    const inputHash = hashText(payload.lastUserInput || '');

    // 同轮重入去重：优先比对宿主轮次标识，缺省时仅在短时间窗内按输入哈希去重，避免隔很久发相同短词被误判
    if (turnKey && prevRem?.lastTurnKey === turnKey) {
      recordHostHeartbeat();
      process.stdout.write('{}\n');
      return;
    }
    if (
      !turnKey
      && prevRem?.lastInputHash
      && inputHash
      && prevRem.lastInputHash === inputHash
      && (now - (prevRem.lastRemindedAt || 0)) < SAME_TURN_DUP_WINDOW_MS
    ) {
      recordHostHeartbeat();
      process.stdout.write('{}\n');
      return;
    }

    const lastTouch = Math.max(
      session?.lastUpdatedAt || 0,
      session?.lastAttemptAt || 0,
      prevRem?.lastRemindedAt || 0,
    );
    if (lastTouch > 0 && (now - lastTouch) < config.minIntervalSec * 1000) {
      recordHostHeartbeat();
      process.stdout.write('{}\n');
      return;
    }

    recordHostHeartbeat({
      lastRemindedAt: now,
      lastTurnKey: turnKey,
      lastInputHash: inputHash,
    });

    const isFirstTime = autoCount === 0 && !session?.fallbackChecked;
    const out = {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: buildReminderText(conversationId, config, { isFirstTime }),
          },
        },
      ],
    };
    process.stdout.write(`${JSON.stringify(out)}\n`);
    return;
  } catch {
    // Hook 遵循 fail-open，不因辅助插件故障阻塞主对话
  }

  process.stdout.write('{}\n');
}

main();
