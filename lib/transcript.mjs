/**
 * Antigravity transcript.jsonl / transcript_full.jsonl 摘录解析器。
 *
 * 设计缘由：
 * - 长会话日志可能达到数 MB，为避免每次轮次结束吃爆内存，超过阈值的文件采用
 *   「头部 256 KB（保留首条原始诉求）+ 尾部 2 MB（保留最新对话焦点）」分段读取；
 * - 精准剥离 <ADDITIONAL_METADATA> / <USER_SETTINGS_CHANGE> 等宿主注入块，
 *   只保留干净的用户原话与助手最终文本回复，将发给标题模型的体积压在几百 tokens 内。
 */
import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';

const MAX_FULL_READ_BYTES = 16 * 1024 * 1024;
const HEAD_SLICE_BYTES = 512 * 1024;
const TAIL_SLICE_BYTES = 4 * 1024 * 1024;
const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/g;
const LATIN_RE = /[A-Za-z]/g;

function readBoundedLines(filePath) {
  const stat = statSync(filePath);
  const size = stat.size;
  if (size <= 0) return [];

  const fd = openSync(filePath, 'r');
  try {
    if (size <= MAX_FULL_READ_BYTES) {
      const buf = Buffer.allocUnsafe(size);
      readSync(fd, buf, 0, size, 0);
      return buf.toString('utf8').split(/\r?\n/).filter(Boolean);
    }

    const headBuf = Buffer.allocUnsafe(HEAD_SLICE_BYTES);
    const headBytes = readSync(fd, headBuf, 0, HEAD_SLICE_BYTES, 0);
    const headText = headBuf.subarray(0, headBytes).toString('utf8');
    const headLines = headText.split(/\r?\n/);
    // 丢弃头切片末尾可能被截断的半行
    headLines.pop();

    const tailStart = Math.max(HEAD_SLICE_BYTES, size - TAIL_SLICE_BYTES);
    const tailLen = size - tailStart;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    const tailBytes = readSync(fd, tailBuf, 0, tailLen, tailStart);
    const tailText = tailBuf.subarray(0, tailBytes).toString('utf8');
    const tailLines = tailText.split(/\r?\n/);
    // 丢弃尾切片开头可能被截断的半行
    tailLines.shift();

    return [...headLines, ...tailLines].filter(Boolean);
  } finally {
    closeSync(fd);
  }
}

/**
 * 从 Antigravity USER_INPUT 的 content 中提取纯用户输入正文。
 */
export function extractUserRequestText(rawContent) {
  const text = String(rawContent || '');
  const match = text.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  const body = match ? match[1] : text.replace(/<ADDITIONAL_METADATA>[\s\S]*$/i, '');
  return body
    .replace(/@\[Quote\]\s*/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 清洗助手最终回复，去掉代码块、冗长本地文件链接与格式符号，保留高密度语义。
 * maxChars <= 0 表示不截断。
 */
export function compactAssistantReply(rawContent, maxChars = 0) {
  const cleaned = String(rawContent || '')
    .replace(/```[\s\S]*?```/g, ' [code] ')
    .replace(/\[([^\]]+)\]\((?:file:\/\/|https?:\/\/)[^)]+\)/g, '$1')
    .replace(/#{1,6}\s+/g, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\r\n/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (!(maxChars > 0) || cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trim()}…`;
}

export function compactUserMessage(rawText, maxChars = 0) {
  const cleaned = String(rawText || '').replace(/\s+/g, ' ').trim();
  if (!(maxChars > 0) || cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars).trim()}…`;
}

/**
 * 粗判文本主语种：
 * - 含日语假名、韩语谚文或西里尔/阿拉伯等非拉丁非中文脚本时返回 auto，交由模型按原语种生成；
 * - 中文汉字达到一定占比（避免大段英文偶夹 4 个汉字被误判）时视为 zh-CN；
 * - 其余拉丁文本视为 en。
 */
export function detectDominantLanguage(texts) {
  const joined = (Array.isArray(texts) ? texts : [texts]).join(' ');
  if (/[\u3040-\u30ff\uac00-\ud7af\u0400-\u04ff\u0600-\u06ff]/.test(joined)) return 'auto';
  const cjkCount = (joined.match(CJK_RE) || []).length;
  const latinCount = (joined.match(LATIN_RE) || []).length;
  if (cjkCount >= 2 && latinCount === 0) return 'zh-CN';
  if (cjkCount >= 4 && cjkCount * 4 >= latinCount) return 'zh-CN';
  return 'en';
}

export function containsCjk(text) {
  return /[\u4e00-\u9fff\u3400-\u4dbf]/.test(String(text || ''));
}

/**
 * 识别文本的主要非拉丁文字脚本族（供全语种错语种标题自动纠偏使用）：
 * - 返回 'ja' / 'ko' / 'zh-CN' / 'cyrillic' / 'arabic' / 'latin'。
 */
export function detectScriptFamily(texts) {
  const joined = (Array.isArray(texts) ? texts : [texts]).join(' ');
  const latinCount = (joined.match(LATIN_RE) || []).length;
  const jaKana = (joined.match(/[\u3040-\u30ff]/g) || []).length;
  if (jaKana >= 3 && jaKana * 4 >= latinCount) return 'ja';
  const koHangul = (joined.match(/[\uac00-\ud7af]/g) || []).length;
  if (koHangul >= 3 && koHangul * 4 >= latinCount) return 'ko';
  const cyrillic = (joined.match(/[\u0400-\u04ff]/g) || []).length;
  if (cyrillic >= 6 && cyrillic * 2 >= latinCount) return 'cyrillic';
  const arabic = (joined.match(/[\u0600-\u06ff]/g) || []).length;
  if (arabic >= 6 && arabic * 2 >= latinCount) return 'arabic';
  if (detectDominantLanguage(joined) === 'zh-CN') return 'zh-CN';
  return 'latin';
}

export function isTitleScriptMismatched(title, expectedScript) {
  const t = String(title || '').trim();
  if (!t) return false;
  if (expectedScript === 'zh-CN') return !containsCjk(t);
  if (expectedScript === 'ja') return !/[\u3040-\u30ff\u4e00-\u9fff]/.test(t);
  if (expectedScript === 'ko') return !/[\uac00-\ud7af]/.test(t);
  if (expectedScript === 'cyrillic') return !/[\u0400-\u04ff]/.test(t);
  if (expectedScript === 'arabic') return !/[\u0600-\u06ff]/.test(t);
  return false;
}

const TRIVIAL_ACK_RE = /^(?:可以|好的?|行|嗯+|收到|明白|继续|开始吧?|就这样吧?|没问题|ok|okay|yes|yep|sure|go|done)[。！!～~.]*$/i;

/**
 * 从历史用户发言中均匀采样里程碑，先滤除纯确认短词（如“可以”“好的”），
 * 避免无信息轮次挤占采样名额导致关键主题转折被跳过。
 */
function sampleHistoryTurns(items, maxItems = 18) {
  const informative = items.length > maxItems
    ? items.filter((it, idx) => idx === 0 || (it.text.trim().length > 6 && !TRIVIAL_ACK_RE.test(it.text.trim())))
    : items;
  const pool = informative.length >= Math.min(4, items.length) ? informative : items;
  if (pool.length <= maxItems) return pool;
  const pickedIdx = new Set();
  // 保留最早 2 条 + 最近 4 条历史，中间均匀抽样补足
  for (let i = 0; i < Math.min(2, pool.length); i += 1) pickedIdx.add(i);
  for (let i = Math.max(0, pool.length - 4); i < pool.length; i += 1) pickedIdx.add(i);
  const remain = maxItems - pickedIdx.size;
  const midStart = 2;
  const midEnd = pool.length - 4;
  if (remain > 0 && midEnd > midStart) {
    for (let k = 0; k < remain; k += 1) {
      const idx = midStart + Math.floor(((k + 0.5) * (midEnd - midStart)) / remain);
      pickedIdx.add(idx);
    }
  }
  return [...pickedIdx].sort((a, b) => a - b).map((idx) => pool[idx]);
}

/**
 * 解析 transcript.jsonl 并构建发给标题模型的 JSON 结构化上下文。
 *
 * 填充策略（maxTranscriptChars 为 0 表示不限制，全量发送）：
 * - 当全量清洗后的问答总长未超上限（或上限为 0）时，完整保留全部消息；
 * - 超过上限时，在填满预算前从最新消息往前贪心塞入尽可能多的完整问答（不限固定轮数），
 *   并把未放进完整问答区的早期用户提问压缩进 timeline 保留主题演变脉络。
 */
export function parseTranscriptSummary(filePath, options = {}) {
  const includeAssistantReply = options.includeAssistantReply !== false;
  const maxTranscriptChars = Number.isFinite(options.maxTranscriptChars)
    ? Math.max(0, Math.round(options.maxTranscriptChars)) : 16000;

  const lines = readBoundedLines(filePath);
  const messages = [];
  const seenStep = new Set();

  for (const line of lines) {
    let item;
    try {
      item = JSON.parse(line);
    } catch {
      continue;
    }
    if (!item || typeof item !== 'object') continue;
    if (Number.isInteger(item.step_index)) {
      if (seenStep.has(item.step_index)) continue;
      seenStep.add(item.step_index);
    }

    if (item.source === 'USER_EXPLICIT' && item.type === 'USER_INPUT' && typeof item.content === 'string') {
      const text = extractUserRequestText(item.content);
      if (text) messages.push({ role: 'user', text });
    } else if (
      includeAssistantReply
      && item.source === 'MODEL'
      && item.type === 'PLANNER_RESPONSE'
      && typeof item.content === 'string'
      && item.content.trim()
    ) {
      messages.push({ role: 'assistant', text: item.content.trim() });
    }
  }

  const userIndices = [];
  for (let i = 0; i < messages.length; i += 1) {
    if (messages[i].role === 'user') userIndices.push(i);
  }
  if (!userIndices.length) {
    return {
      userTurns: 0,
      firstUserMessage: '',
      dominantLanguage: 'en',
      excerpt: '',
      contentHash: '',
    };
  }

  const userMessages = userIndices.map((idx) => messages[idx]);
  const cleanedAll = messages.map((msg) => ({
    role: msg.role,
    text: msg.role === 'user' ? compactUserMessage(msg.text, 0) : compactAssistantReply(msg.text, 0),
  }));

  const fullPayload = {
    totalUserTurns: userIndices.length,
    messages: cleanedAll,
  };
  const fullJson = JSON.stringify(fullPayload);

  let excerpt;
  if (maxTranscriptChars === 0 || fullJson.length <= maxTranscriptChars) {
    // 上限为 0 或整场会话总长本来就在预算内：完整原样发送
    excerpt = fullJson;
  } else {
    // 严格遵守序列化后的字符上限：75% 留给近期完整问答，剩余预算留给更早期的用户脉络
    const hardCap = Math.max(64, maxTranscriptChars);
    const envelopeOverhead = 48;
    const recentBudget = Math.max(32, Math.floor((hardCap - envelopeOverhead) * 0.75));
    const singleMsgCap = Math.max(16, Math.floor(recentBudget * 0.55));
    const recent = [];
    let recentUsed = 0;
    let firstKeptMsgIdx = cleanedAll.length;

    for (let i = cleanedAll.length - 1; i >= 0; i -= 1) {
      const src = cleanedAll[i];
      const text = src.text.length > singleMsgCap ? `${src.text.slice(0, Math.max(8, singleMsgCap - 1)).trim()}…` : src.text;
      const entry = { role: src.role, text };
      const cost = JSON.stringify(entry).length + 2;
      if (recentUsed + cost > recentBudget) {
        if (recent.length === 0) {
          const tinyCap = Math.max(8, recentBudget - 28);
          const tinyText = src.text.length > tinyCap ? `${src.text.slice(0, tinyCap).trim()}…` : src.text;
          recent.unshift({ role: src.role, text: tinyText });
          recentUsed = JSON.stringify(recent[0]).length + 2;
          firstKeptMsgIdx = i;
        }
        break;
      }
      recent.unshift(entry);
      recentUsed += cost;
      firstKeptMsgIdx = i;
    }

    // 收集落在 recent 之前的早期用户轮次，用剩余预算保留演进脉络
    const earlierUsers = [];
    let turnNo = 0;
    for (let i = 0; i < firstKeptMsgIdx; i += 1) {
      if (cleanedAll[i].role === 'user') {
        turnNo += 1;
        earlierUsers.push({ turn: turnNo, text: cleanedAll[i].text });
      }
    }

    const baseJsonLen = JSON.stringify({ totalUserTurns: userIndices.length, recent }).length;
    const remainBudget = Math.max(0, hardCap - baseJsonLen - 16);
    const timeline = [];
    if (earlierUsers.length && remainBudget >= 48) {
      const maxSlots = Math.max(2, Math.min(36, Math.floor(remainBudget / 56)));
      const sampled = sampleHistoryTurns(earlierUsers, maxSlots);
      const perUserCap = Math.max(16, Math.min(240, Math.floor(remainBudget / sampled.length) - 22));
      let tlUsed = 0;
      for (const h of sampled) {
        const entry = { turn: h.turn, user: compactUserMessage(h.text, perUserCap) };
        const cost = JSON.stringify(entry).length + 2;
        if (tlUsed + cost > remainBudget) break;
        timeline.push(entry);
        tlUsed += cost;
      }
    }

    const payload = {
      totalUserTurns: userIndices.length,
      ...(timeline.length ? { timeline } : {}),
      recent,
    };
    // 最终序列化校验：严格保证不超过 maxTranscriptChars
    excerpt = JSON.stringify(payload);
    while (excerpt.length > hardCap && payload.timeline && payload.timeline.length > 0) {
      payload.timeline.pop();
      if (!payload.timeline.length) delete payload.timeline;
      excerpt = JSON.stringify(payload);
    }
    while (excerpt.length > hardCap && payload.recent.length > 1) {
      payload.recent.shift();
      excerpt = JSON.stringify(payload);
    }
    while (excerpt.length > hardCap && payload.recent.length === 1 && payload.recent[0].text.length > 1) {
      const curText = payload.recent[0].text;
      const step = Math.max(1, Math.min(curText.length - 1, excerpt.length - hardCap));
      const nextLen = Math.max(1, curText.length - step - 1);
      payload.recent[0].text = `${curText.slice(0, nextLen).trim()}…`;
      excerpt = JSON.stringify(payload);
    }
  }

  const hashInput = userMessages
    .slice(-4)
    .map((m) => compactUserMessage(m.text, 200))
    .join('\n');
  const contentHash = createHash('sha1').update(`${userMessages.length}|${hashInput}`).digest('hex');

  return {
    userTurns: userMessages.length,
    firstUserMessage: userMessages[0].text,
    dominantLanguage: detectDominantLanguage(userMessages.map((m) => m.text)),
    dominantScript: detectScriptFamily(userMessages.map((m) => m.text)),
    excerpt,
    contentHash,
  };
}
