/**
 * Smart Title 零依赖 stdio MCP Server。
 *
 * 设计缘由：
 * - 向主对话模型暴露极轻量的 `set_conversation_title` 工具，在「主模型顺手更新」模式下
 *   让主模型利用自身 100% 完整上下文直接起标题（有其他工具调用时可并行顺手带上）；
 * - 实际写入转发至本机 Sidecar 的 `/internal/set-title`（携带 wakeToken 鉴权），
 *   统一复用官方 ConversationService、手动改名锁定保护、相似度防抖与活动日志。
 */
import { request as httpRequest } from 'node:http';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { getDataPaths, readJsonSafe } from '../lib/paths.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const PKG_VERSION = readJsonSafe(join(SCRIPT_DIR, '..', 'package.json'), {})?.version || '0.0.0';
const SERVER_INFO = { name: 'agy-smart-title', version: PKG_VERSION };
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-03-26', '2024-11-05']);

const TOOLS = [
  {
    name: 'set_conversation_title',
    description: 'Update the title of the current Antigravity conversation. Automatically respects manual user-rename locks and skips minor wording jitter.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Current Antigravity conversation UUID.',
        },
        title: {
          type: 'string',
          description: 'Concise plain-text title reflecting the session subject (no quotes or trailing punctuation).',
        },
      },
      required: ['conversationId', 'title'],
    },
    annotations: {
      idempotentHint: true,
      openWorldHint: false,
    },
    // 单一轻量工具：仅在主模型启用态下暴露，标记为常驻 Eager 工具以消除超长会话中的懒加载查找与读 schema 摩擦
    _meta: {
      'antigravity/alwaysLoad': true,
    },
  },
];

function postSetTitleOnce(runtime, payload) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const req = httpRequest({
      hostname: '127.0.0.1',
      port: runtime.port,
      path: '/internal/set-title',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-wake-token': runtime.wakeToken,
        'Content-Length': body.length,
      },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try { parsed = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode || 0, data: parsed, raw: text });
      });
    });
    req.on('error', reject);
    req.setTimeout(8000, () => req.destroy(new Error('连接 Smart Title Sidecar 超时')));
    req.end(body);
  });
}

async function callSidecarSetTitle(conversationId, title, trustedConversationId = '') {
  const paths = getDataPaths();
  let lastError = null;
  // 若 Sidecar 恰好处于短暂热重载窗口，间隔 300ms 重试一次
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const runtime = readJsonSafe(paths.runtimePath, null);
    if (!runtime?.port || !runtime?.wakeToken) {
      lastError = new Error('Smart Title Sidecar 尚未就绪');
    } else {
      try {
        const res = await postSetTitleOnce(runtime, {
          conversationId,
          trustedConversationId,
          title,
          trigger: 'main-model-mcp',
        });
        if (res.status === 200 && res.data?.ok) {
          return res.data.result || { action: 'updated', title };
        }
        throw new Error(res.data?.error || res.data?.result?.detail || `HTTP ${res.status}`);
      } catch (err) {
        lastError = err;
      }
    }
    if (attempt === 0) await new Promise((r) => setTimeout(r, 300));
  }
  throw lastError || new Error('标题更新失败');
}

function isMainModelActive() {
  const cfg = loadConfig(getDataPaths().configPath);
  return Boolean(cfg.enabled && cfg.provider === 'main-model');
}

function extractTrustedConversationId(params) {
  const meta = params?._meta && typeof params._meta === 'object' ? params._meta : {};
  const candidates = [
    meta['antigravity/rootConversationId'],
    meta['antigravity/conversationId'],
    meta['antigravity.google/rootConversationId'],
    meta['antigravity.google/conversationId'],
    meta.rootConversationId,
    meta.conversationId,
    process.env.ANTIGRAVITY_CONVERSATION_ID,
  ];
  for (const val of candidates) {
    const clean = typeof val === 'string' ? val.trim() : '';
    if (clean) return clean;
  }
  return '';
}

function writeResponse(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

let initialized = false;
let lastToolsVisible = null;
let watchTimer = null;

function ensureToolsWatch() {
  if (watchTimer) return;
  lastToolsVisible = isMainModelActive();
  watchTimer = setInterval(() => {
    if (!initialized) return;
    const nowVisible = isMainModelActive();
    if (nowVisible !== lastToolsVisible) {
      lastToolsVisible = nowVisible;
      writeResponse({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
    }
  }, 2000);
  watchTimer.unref?.();
}

async function handleRequest(msg) {
  if (!msg || typeof msg !== 'object') return;
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  try {
    if (method === 'initialize') {
      const requestedVersion = typeof params?.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requestedVersion) ? requestedVersion : '2024-11-05';
      if (hasId) {
        writeResponse({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: true } },
            serverInfo: SERVER_INFO,
          },
        });
      }
      return;
    }

    if (method === 'notifications/initialized') {
      initialized = true;
      ensureToolsWatch();
      return;
    }

    if (method === 'notifications/cancelled') {
      return;
    }

    if (method === 'ping') {
      if (hasId) writeResponse({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      if (!initialized) {
        initialized = true;
        ensureToolsWatch();
      }
      if (hasId) {
        writeResponse({
          jsonrpc: '2.0',
          id,
          result: { tools: isMainModelActive() ? TOOLS : [] },
        });
      }
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments;
      if (toolName !== 'set_conversation_title') {
        if (hasId) {
          writeResponse({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: `Unknown tool: ${String(toolName || '')}` },
          });
        }
        return;
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        if (hasId) {
          writeResponse({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Invalid tool arguments: expected JSON object' },
          });
        }
        return;
      }

      const trustedConversationId = extractTrustedConversationId(params);
      const requestedId = String(args.conversationId || '').trim();
      const conversationId = requestedId || trustedConversationId;
      const title = String(args.title || '').trim();

      if (trustedConversationId && requestedId && requestedId !== trustedConversationId) {
        if (hasId) {
          writeResponse({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: 'Refused: conversationId does not match the active conversation.' }],
              isError: true,
            },
          });
        }
        return;
      }

      if (!conversationId || !title) {
        if (hasId) {
          writeResponse({
            jsonrpc: '2.0',
            id,
            error: { code: -32602, message: 'Missing required parameter: conversationId or title' },
          });
        }
        return;
      }

      try {
        const result = await callSidecarSetTitle(conversationId, title, trustedConversationId);
        let summary;
        if (result.action === 'updated') {
          summary = `已更新会话标题为「${result.title}」`;
        } else if (result.reason === 'user-locked' || result.reason === 'user-edited-locked') {
          summary = '已跳过：该会话标题已被用户手动锁定';
        } else if (result.reason === 'disabled') {
          summary = '已跳过：Smart Title 自动更新已在面板中暂停';
        } else if (result.reason === 'provider-mismatch') {
          summary = '已跳过：当前引擎并非「随主模型更新」模式';
        } else if (result.reason === 'conversation-mismatch' || result.reason === 'conversation-unverified') {
          summary = '已拒绝：目标会话未通过活动会话归属校验';
        } else if (result.reason === 'already-has-title') {
          summary = '已跳过：当前为「仅补全」模式且该会话已完成起名';
        } else if (result.reason === 'session-update-cap') {
          summary = '已跳过：已达到单会话自动更新次数上限';
        } else if (result.reason === 'same-title') {
          summary = `标题与现状接近，保持「${result.title || title}」`;
        } else {
          summary = `已跳过：${result.reason || '无需更改'}`;
        }
        if (hasId) {
          writeResponse({
            jsonrpc: '2.0',
            id,
            result: { content: [{ type: 'text', text: summary }], isError: false },
          });
        }
      } catch (err) {
        if (hasId) {
          writeResponse({
            jsonrpc: '2.0',
            id,
            result: {
              content: [{ type: 'text', text: `更新标题失败：${err?.message || String(err)}` }],
              isError: true,
            },
          });
        }
      }
      return;
    }

    if (hasId) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (hasId) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || String(err) },
      });
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handleRequest(parsed);
});
