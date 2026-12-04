/**
 * 配置模型、默认值、清洗校验、按来源隔离凭据与脱敏视图。
 *
 * 设计缘由：
 * - 支持随主模型更新（默认，零外部 Key）、Google Gemini API 与 OpenAI 兼容 API 三套纯净引擎；
 * - 默认不限制 maxOutputTokens（设为 0 表示不传该字段），避免思考模型因上限过小被截断；
 * - 代理默认采用 auto（依次复用进程环境变量与 Windows 系统代理，并自然兼容 TUN 模式）；
 * - 切换外部服务地址（origin 变化）时自动切断旧 API Key 与自定义请求头继承，防止密钥误发给新地址。
 */
import { readJsonSafe, writeJsonAtomic } from './paths.mjs';

export const PROVIDER_MODES = ['main-model', 'gemini-api', 'openai-compatible'];
export const UPDATE_MODES = ['smart-follow', 'fallback-only'];
export const LANGUAGE_MODES = ['auto', 'zh-CN', 'en'];
export const TITLE_LENGTH_MODES = ['short', 'medium', 'long'];
export const PROXY_MODES = ['auto', 'direct', 'custom'];
export const THINKING_MODES = ['default', 'off'];

export const PROVIDER_PRESETS = {
  openai: {
    label: 'OpenAI',
    provider: 'openai-compatible',
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-4.1-nano',
    fallbackModel: '',
    apiKeyEnv: 'OPENAI_API_KEY',
  },
  deepseek: {
    label: 'DeepSeek',
    provider: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com/v1',
    model: 'deepseek-chat',
    fallbackModel: '',
    apiKeyEnv: 'DEEPSEEK_API_KEY',
  },
  openrouter: {
    label: 'OpenRouter',
    provider: 'openai-compatible',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'google/gemini-2.5-flash-lite',
    fallbackModel: '',
    apiKeyEnv: 'OPENROUTER_API_KEY',
  },
  siliconflow: {
    label: '硅基流动',
    provider: 'openai-compatible',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'Qwen/Qwen2.5-7B-Instruct',
    fallbackModel: '',
    apiKeyEnv: 'SILICONFLOW_API_KEY',
  },
  ollama: {
    label: 'Ollama',
    provider: 'openai-compatible',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5:7b',
    fallbackModel: '',
    apiKeyEnv: '',
  },
  gemini: {
    label: 'Google Gemini API',
    provider: 'gemini-api',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    model: 'gemini-3.5-flash-lite',
    fallbackModel: 'gemini-3.1-flash-lite',
    apiKeyEnv: 'GEMINI_API_KEY',
  },
};

export function createDefaultConfig() {
  return {
    enabled: true,
    updateMode: 'smart-follow',
    language: 'auto',
    fixEnglishForChinese: true,
    includeAssistantReply: true,
    titleLength: 'medium',

    /** 0 表示不限制输出 token（不向模型传 max_tokens / maxOutputTokens，避免思考模型截断） */
    maxOutputTokens: 0,

    /** 代理策略：auto（自动读环境变量与系统代理）、direct（直连/TUN）、custom（手动代理） */
    proxyMode: 'auto',
    proxyUrl: '',

    /** 节流与预算护栏（maxAutoUpdatesPerSession 为 0 表示不限制单会话更新次数） */
    minIntervalSec: 120,
    maxAutoUpdatesPerSession: 0,
    freezeAfterUserTurns: 60,
    maxCallsPerHour: 30,
    maxCallsPerDay: 150,
    /** 上下文字符上限（0 表示不限制，全量发送用户与助手清洗后原文） */
    maxTranscriptChars: 16000,
    timeoutMs: 60000,

    /** 引擎选择（默认优先随主模型更新，零外部 Key 且具备完整上下文） */
    provider: 'main-model',
    openai: {
      baseUrl: '',
      model: '',
      fallbackModel: '',
      apiKey: '',
      apiKeyEnv: '',
      thinkingMode: 'default',
      extraHeaders: {},
    },
    gemini: {
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      model: 'gemini-3.5-flash-lite',
      fallbackModel: 'gemini-3.1-flash-lite',
      apiKey: '',
      apiKeyEnv: 'GEMINI_API_KEY',
      thinkingMode: 'off',
    },
  };
}

function clampInt(val, fallback, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function cleanStr(val, fallback = '') {
  return typeof val === 'string' ? val.trim() : fallback;
}

function cleanHeaders(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out = {};
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim();
    if (!key || /[\r\n]/.test(key)) continue;
    const val = String(v ?? '').trim();
    if (/[\r\n]/.test(val)) continue;
    if (val) out[key] = val;
  }
  return out;
}

function normalizeThinkingMode(sectionSrc, fallback) {
  if (THINKING_MODES.includes(sectionSrc?.thinkingMode)) return sectionSrc.thinkingMode;
  // 平滑迁移旧版字段（thinkingLevel / lowThinking）
  if (sectionSrc?.thinkingLevel === 'none') return 'off';
  if (typeof sectionSrc?.thinkingLevel === 'string') return 'default';
  if (typeof sectionSrc?.lowThinking === 'boolean') return sectionSrc.lowThinking ? 'off' : 'default';
  return fallback;
}

export function sanitizeConfig(raw, base = createDefaultConfig()) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const d = base;
  const oSrc = src.openai && typeof src.openai === 'object' ? src.openai : {};
  const gSrc = src.gemini && typeof src.gemini === 'object' ? src.gemini : {};

  return {
    enabled: typeof src.enabled === 'boolean' ? src.enabled : d.enabled,
    updateMode: UPDATE_MODES.includes(src.updateMode) ? src.updateMode : d.updateMode,
    language: LANGUAGE_MODES.includes(src.language) ? src.language : d.language,
    fixEnglishForChinese: typeof src.fixEnglishForChinese === 'boolean'
      ? src.fixEnglishForChinese : d.fixEnglishForChinese,
    includeAssistantReply: typeof src.includeAssistantReply === 'boolean'
      ? src.includeAssistantReply : d.includeAssistantReply,
    titleLength: TITLE_LENGTH_MODES.includes(src.titleLength) ? src.titleLength : d.titleLength,
    maxOutputTokens: clampInt(src.maxOutputTokens, d.maxOutputTokens, 0, 16384),
    proxyMode: PROXY_MODES.includes(src.proxyMode) ? src.proxyMode : d.proxyMode,
    proxyUrl: cleanStr(src.proxyUrl, d.proxyUrl),
    minIntervalSec: clampInt(src.minIntervalSec, d.minIntervalSec, 15, 3600),
    maxAutoUpdatesPerSession: clampInt(src.maxAutoUpdatesPerSession, d.maxAutoUpdatesPerSession, 0, 100),
    freezeAfterUserTurns: clampInt(src.freezeAfterUserTurns, d.freezeAfterUserTurns, 3, 200),
    maxCallsPerHour: clampInt(src.maxCallsPerHour, d.maxCallsPerHour, 1, 200),
    maxCallsPerDay: clampInt(src.maxCallsPerDay, d.maxCallsPerDay, 1, 1000),
    maxTranscriptChars: src.contextMode === 'full' && src.maxTranscriptChars === undefined
      ? 0
      : clampInt(src.maxTranscriptChars, d.maxTranscriptChars, 0, 500000),
    timeoutMs: clampInt(src.timeoutMs, d.timeoutMs, 5000, 180000),
    provider: PROVIDER_MODES.includes(src.provider) ? src.provider : d.provider,
    openai: {
      baseUrl: cleanStr(oSrc.baseUrl, d.openai.baseUrl).replace(/\/+$/, ''),
      model: cleanStr(oSrc.model, d.openai.model),
      fallbackModel: cleanStr(oSrc.fallbackModel, d.openai.fallbackModel),
      apiKey: typeof oSrc.apiKey === 'string' ? oSrc.apiKey.trim() : d.openai.apiKey,
      apiKeyEnv: cleanStr(oSrc.apiKeyEnv, d.openai.apiKeyEnv),
      thinkingMode: normalizeThinkingMode(oSrc, d.openai.thinkingMode),
      extraHeaders: cleanHeaders(oSrc.extraHeaders ?? d.openai.extraHeaders),
    },
    gemini: {
      baseUrl: cleanStr(gSrc.baseUrl, d.gemini.baseUrl).replace(/\/+$/, ''),
      model: cleanStr(gSrc.model, d.gemini.model),
      fallbackModel: cleanStr(gSrc.fallbackModel, d.gemini.fallbackModel),
      apiKey: typeof gSrc.apiKey === 'string' ? gSrc.apiKey.trim() : d.gemini.apiKey,
      apiKeyEnv: cleanStr(gSrc.apiKeyEnv, d.gemini.apiKeyEnv),
      thinkingMode: normalizeThinkingMode(gSrc, d.gemini.thinkingMode),
    },
  };
}

export function loadConfig(configPath) {
  const saved = readJsonSafe(configPath, null);
  return sanitizeConfig(saved, createDefaultConfig());
}

export function extractUrlOrigin(rawUrl) {
  const text = String(rawUrl || '').trim();
  if (!text) return '';
  try {
    const parsed = new URL(text);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin.toLowerCase();
  } catch {
    return '';
  }
}

/**
 * 在内存中安全合并配置草稿：
 * - 同一服务 origin 下密钥框留空时保留已保存密钥；
 * - 一旦 baseUrl 的 origin 发生变化，自动切断旧 apiKey、apiKeyEnv 与 extraHeaders 的继承，
 *   只接受明确为新地址提供的新凭据，防止任何旧密钥误发给新服务商。
 */
export function mergeConfigPatch(current, patch) {
  const incoming = patch && typeof patch === 'object' ? structuredClone(patch) : {};

  for (const sec of ['openai', 'gemini']) {
    if (!incoming[sec] || typeof incoming[sec] !== 'object') continue;
    const prevSec = current[sec] || {};
    const prevOrigin = extractUrlOrigin(prevSec.baseUrl);
    const nextBaseUrl = typeof incoming[sec].baseUrl === 'string'
      ? incoming[sec].baseUrl.trim()
      : (prevSec.baseUrl || '');
    const nextOrigin = extractUrlOrigin(nextBaseUrl);
    const originChanged = Boolean(prevOrigin && nextOrigin !== prevOrigin);

    if (originChanged) {
      if (!incoming[sec].apiKey) incoming[sec].apiKey = '';
      // 换源时不再继承旧的环境变量引用，除非本次明确改成了不同的新环境变量名
      const incomingEnv = typeof incoming[sec].apiKeyEnv === 'string' ? incoming[sec].apiKeyEnv.trim() : '';
      if (!incomingEnv || incomingEnv === (prevSec.apiKeyEnv || '')) {
        incoming[sec].apiKeyEnv = '';
      }
      // 换源时即使提供了新 Key，也默认切断旧自定义请求头，仅采纳本次显式提交的新 headers
      if (sec === 'openai' && !Object.prototype.hasOwnProperty.call(incoming[sec], 'extraHeaders')) {
        incoming[sec].extraHeaders = {};
      }
    } else if (incoming[sec].clearApiKey) {
      incoming[sec].apiKey = '';
      if (sec === 'openai' && !Object.prototype.hasOwnProperty.call(incoming[sec], 'extraHeaders')) {
        incoming[sec].extraHeaders = {};
      }
    } else if (!incoming[sec].apiKey) {
      incoming[sec].apiKey = prevSec.apiKey || '';
    }
    delete incoming[sec].clearApiKey;
  }

  return sanitizeConfig(incoming, current);
}

/**
 * 合并更新配置并以 0600 权限原子落盘。
 */
export function saveConfigPatch(configPath, patch) {
  const current = loadConfig(configPath);
  const next = mergeConfigPatch(current, patch);
  writeJsonAtomic(configPath, next, { mode: 0o600 });
  return next;
}

export function maskSecret(secret) {
  const s = String(secret || '').trim();
  if (!s) return '';
  if (s.length <= 8) return '***';
  return `${s.slice(0, 3)}***${s.slice(-4)}`;
}

export function resolveApiKey(section, env = process.env) {
  if (!section) return '';
  if (section.apiKey) return section.apiKey;
  if (section.apiKeyEnv && env[section.apiKeyEnv]) return String(env[section.apiKeyEnv]).trim();
  return '';
}

export function checkProviderReadiness(config, env = process.env) {
  if (config.provider === 'main-model') {
    return { ready: true, code: 'ready', reason: '' };
  }

  if (config.provider === 'openai-compatible') {
    if (!config.openai.baseUrl || !config.openai.model) {
      return { ready: false, code: 'openai-missing-endpoint', reason: '请填写 OpenAI 兼容接口地址与模型名' };
    }
    const isLocal = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(config.openai.baseUrl);
    const key = resolveApiKey(config.openai, env);
    if (!key && !isLocal) {
      return {
        ready: false,
        code: 'openai-missing-key',
        envName: config.openai.apiKeyEnv || '',
        reason: config.openai.apiKeyEnv
          ? `未检测到 API Key（请填写密钥或设置环境变量 ${config.openai.apiKeyEnv}）`
          : '请填写 API Key',
      };
    }
    return { ready: true, code: 'ready', reason: '' };
  }

  if (config.provider === 'gemini-api') {
    if (!config.gemini.baseUrl || !config.gemini.model) {
      return { ready: false, code: 'gemini-missing-endpoint', reason: '请填写 Gemini API 地址与模型名' };
    }
    const key = resolveApiKey(config.gemini, env);
    if (!key) {
      return {
        ready: false,
        code: 'gemini-missing-key',
        envName: config.gemini.apiKeyEnv || '',
        reason: config.gemini.apiKeyEnv
          ? `未检测到 Gemini API Key（请填写密钥或设置环境变量 ${config.gemini.apiKeyEnv}）`
          : '请填写 Gemini API Key',
      };
    }
    return { ready: true, code: 'ready', reason: '' };
  }

  return { ready: false, code: 'unknown-provider', reason: '未知引擎类型' };
}

export function toPublicConfig(config, env = process.env) {
  const openaiKey = resolveApiKey(config.openai, env);
  const geminiKey = resolveApiKey(config.gemini, env);
  return {
    ...config,
    openai: {
      baseUrl: config.openai.baseUrl,
      model: config.openai.model,
      fallbackModel: config.openai.fallbackModel,
      apiKeyEnv: config.openai.apiKeyEnv,
      thinkingMode: config.openai.thinkingMode,
      extraHeaders: config.openai.extraHeaders,
      hasSavedApiKey: Boolean(config.openai.apiKey),
      hasEnvApiKey: Boolean(config.openai.apiKeyEnv && env[config.openai.apiKeyEnv]),
      apiKeyMasked: maskSecret(openaiKey),
    },
    gemini: {
      baseUrl: config.gemini.baseUrl,
      model: config.gemini.model,
      fallbackModel: config.gemini.fallbackModel,
      apiKeyEnv: config.gemini.apiKeyEnv,
      thinkingMode: config.gemini.thinkingMode,
      hasSavedApiKey: Boolean(config.gemini.apiKey),
      hasEnvApiKey: Boolean(config.gemini.apiKeyEnv && env[config.gemini.apiKeyEnv]),
      apiKeyMasked: maskSecret(geminiKey),
    },
  };
}
