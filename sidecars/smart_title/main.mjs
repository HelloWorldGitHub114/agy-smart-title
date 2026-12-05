/**
 * Smart Title 官方 Sidecar 守护进程与 Aux Pane 轻量配置面板服务端。
 *
 * 设计缘由：
 * - 宿主启动时自动拉起 Sidecar 并注入官方 ANTIGRAVITY_LS_ADDRESS、ANTIGRAVITY_CSRF_TOKEN、
 *   ANTIGRAVITY_SIDECAR_WEB_PORT 与 ANTIGRAVITY_SIDECAR_UI_TOKEN；
 * - 后端同时承担「消费 Stop Hook 队列」与「提供极简侧边栏设置页」两项职责，
 *   全链路零外部 npm 依赖，只调用官方公开 ConversationService 接口。
 */
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, renameSync, unlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PROVIDER_PRESETS,
  checkProviderReadiness,
  loadConfig,
  mergeConfigPatch,
  saveConfigPatch,
  toPublicConfig,
} from '../../lib/config.mjs';
import { ConversationApiClient } from '../../lib/conversation-api.mjs';
import { ensureDir, getDataPaths, isSafeConversationId, readJsonSafe, writeJsonAtomic } from '../../lib/paths.mjs';
import { fetchAvailableModels, generateTitle } from '../../lib/providers.mjs';
import { isLoopbackHost, resolveProxyForUrl } from '../../lib/proxy-fetch.mjs';
import { StateStore } from '../../lib/state.mjs';
import { TitleEngine } from '../../lib/title-engine.mjs';

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url));
const UI_HTML_PATH = join(SCRIPT_DIR, 'ui.html');
const LOGO_SVG_PATH = join(SCRIPT_DIR, '..', '..', 'assets', 'logo.svg');
const PKG_VERSION = readJsonSafe(join(SCRIPT_DIR, '..', '..', 'package.json'), {})?.version || '0.0.0';

function safeEqual(a, b) {
  const left = Buffer.from(String(a || ''), 'utf8');
  const right = Buffer.from(String(b || ''), 'utf8');
  return left.length > 0 && left.length === right.length && timingSafeEqual(left, right);
}

function readBodyJson(req, maxBytes = 256 * 1024) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy(new Error('请求体超过大小限制'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolvePromise({});
      try {
        resolvePromise(JSON.parse(text));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': body.length,
  });
  res.end(body);
}

function readRecentActivities(logPath, limit = 25) {
  try {
    if (!existsSync(logPath)) return [];
    const lines = readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    return lines
      .slice(-limit)
      .reverse()
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function isAllowedLoopbackHostHeader(hostHeader) {
  const raw = String(hostHeader || '').trim();
  if (!raw) return true;
  try {
    const parsed = new URL(`http://${raw}`);
    return isLoopbackHost(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * 构建可独立测试的 Sidecar 运行实例。
 */
export function createSidecarRuntime({
  env = process.env,
  apiClient,
  generateTitleImpl = generateTitle,
  fetchModelsImpl = fetchAvailableModels,
  uiToken = env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '',
  wakeToken = randomBytes(16).toString('hex'),
  nowFn = Date.now,
} = {}) {
  const paths = getDataPaths(env);
  ensureDir(paths.dataDir);
  ensureDir(paths.queueDir);

  const client = apiClient || new ConversationApiClient({
    address: env.ANTIGRAVITY_LS_ADDRESS,
    csrfToken: env.ANTIGRAVITY_CSRF_TOKEN,
  });
  const stateStore = new StateStore(paths.statePath, paths.logPath, nowFn);
  const getConfig = () => loadConfig(paths.configPath);
  const engine = new TitleEngine({
    getConfig,
    stateStore,
    apiClient: client,
    remindersDir: paths.remindersDir,
    generateTitleImpl,
    env,
    nowFn,
  });

  // 安全策略：仅当收到宿主注入（或测试显式提供）的 UI_TOKEN 时开放 Web UI 与管理 API，绝不把自造令牌暴露在无鉴权首页
  const normalizedUiToken = String(uiToken || '').trim();
  const hasUiAuth = Boolean(normalizedUiToken);
  const instanceToken = `${process.pid}:${nowFn()}:${randomBytes(4).toString('hex')}`;
  let drainingQueue = false;
  let stopping = false;

  // 仅回收超时超过 90 秒的僵尸 .processing.* 文件，避免热重载窗口期抢占旧实例仍在处理的活跃任务
  const STALE_PROCESSING_MS = 90_000;
  function recoverOrphanQueueFiles() {
    try {
      const now = nowFn();
      const files = readdirSync(paths.queueDir).filter((name) => name.includes('.json.processing.'));
      for (const name of files) {
        const match = name.match(/^(.+\.json)\.processing\.(\d+)\.(\d+)$/);
        if (!match) continue;
        const claimedAt = Number.parseInt(match[3], 10);
        if (Number.isFinite(claimedAt) && (now - claimedAt) < STALE_PROCESSING_MS) continue;
        const original = join(paths.queueDir, match[1]);
        const orphan = join(paths.queueDir, name);
        try {
          if (existsSync(original)) unlinkSync(orphan);
          else renameSync(orphan, original);
        } catch {}
      }
    } catch {}
  }

  async function drainQueue() {
    if (drainingQueue || stopping) return;
    drainingQueue = true;
    try {
      ensureDir(paths.queueDir);
      const files = readdirSync(paths.queueDir)
        .filter((name) => name.endsWith('.json'))
        .sort();
      for (const name of files) {
        if (stopping) break;
        const full = join(paths.queueDir, name);
        const claimed = `${full}.processing.${process.pid}.${nowFn()}`;
        try {
          renameSync(full, claimed);
        } catch {
          continue;
        }
        try {
          const item = readJsonSafe(claimed, null);
          if (item?.conversationId) {
            await engine.processConversation({
              conversationId: item.conversationId,
              transcriptPath: item.transcriptPath || '',
              force: false,
              trigger: 'stop-hook',
            });
          }
        } finally {
          try { unlinkSync(claimed); } catch {}
        }
      }
    } catch (err) {
      console.error(`[agy-smart-title] queue drain error: ${err.message}`);
    } finally {
      drainingQueue = false;
    }
  }

  async function buildStatus() {
    const config = getConfig();
    let detectedProxy = '';
    try {
      const sampleUrl = config.provider === 'gemini-api'
        ? (config.gemini.baseUrl || 'https://generativelanguage.googleapis.com')
        : (config.openai.baseUrl || 'https://api.openai.com');
      const resolved = await resolveProxyForUrl(sampleUrl, {
        proxyMode: config.proxyMode,
        proxyUrl: config.proxyUrl,
        env,
      });
      if (resolved) detectedProxy = `${resolved.protocol}//${resolved.host}`;
    } catch {}

    return {
      ok: true,
      version: PKG_VERSION,
      lsConnected: client.isConfigured(),
      inFlight: engine.inFlightCount > 0,
      readiness: checkProviderReadiness(config, env),
      detectedProxy,
      config: toPublicConfig(config, env),
      cachedModels: readJsonSafe(join(paths.dataDir, 'models-cache.json'), {}),
      presets: PROVIDER_PRESETS,
      budget: stateStore.getBudgetSnapshot(),
      activities: readRecentActivities(paths.logPath, 25),
      dataDir: paths.dataDir,
    };
  }

  function checkApiAuth(req) {
    return hasUiAuth && safeEqual(req.headers['x-sidecar-token'], normalizedUiToken);
  }

  const server = createServer(async (req, res) => {
    if (!isAllowedLoopbackHostHeader(req.headers.host)) {
      return sendJson(res, 403, { ok: false, error: 'forbidden host' });
    }
    let parsed;
    try {
      parsed = new URL(req.url || '/', 'http://127.0.0.1');
    } catch {
      return sendJson(res, 400, { ok: false, error: 'invalid url' });
    }
    const method = req.method || 'GET';

    // 1. 内部队列唤醒与优雅重启端点（仅允许携带本地 wakeToken 的 Hook / 安装器访问）
    if (method === 'POST' && parsed.pathname === '/internal/wake') {
      if (!safeEqual(req.headers['x-wake-token'], wakeToken)) {
        return sendJson(res, 403, { ok: false, error: 'invalid wake token' });
      }
      sendJson(res, 200, { ok: true });
      void drainQueue();
      return;
    }

    if (method === 'POST' && parsed.pathname === '/internal/restart') {
      if (!safeEqual(req.headers['x-wake-token'], wakeToken)) {
        return sendJson(res, 403, { ok: false, error: 'invalid wake token' });
      }
      sendJson(res, 200, { ok: true, restarting: true });
      setTimeout(() => {
        void stop().finally(() => process.exit(0));
      }, 60);
      return;
    }

    if (method === 'POST' && parsed.pathname === '/internal/set-title') {
      if (!safeEqual(req.headers['x-wake-token'], wakeToken)) {
        return sendJson(res, 403, { ok: false, error: 'invalid wake token' });
      }
      try {
        const body = await readBodyJson(req);
        const result = await engine.applyDirectTitle({
          conversationId: body?.conversationId,
          trustedConversationId: body?.trustedConversationId || '',
          title: body?.title,
          trigger: body?.trigger || 'main-model-mcp',
        });
        return sendJson(res, result.action === 'error' ? 400 : 200, {
          ok: result.action !== 'error',
          result,
        });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err?.message || String(err) });
      }
    }

    if ((method === 'GET' || method === 'HEAD') && (parsed.pathname === '/logo.svg' || parsed.pathname === '/favicon.ico')) {
      if (existsSync(LOGO_SVG_PATH)) {
        const svg = readFileSync(LOGO_SVG_PATH);
        res.writeHead(200, {
          'Content-Type': 'image/svg+xml; charset=utf-8',
          'Cache-Control': 'public, max-age=3600',
          'Content-Length': svg.length,
        });
        res.end(method === 'HEAD' ? undefined : svg);
        return;
      }
      res.writeHead(204);
      res.end();
      return;
    }

    // 2. Aux Pane 主界面（缺宿主 UI_TOKEN 时拒绝开放管理页面，避免暴露本机管理能力）
    if ((method === 'GET' || method === 'HEAD') && parsed.pathname === '/') {
      if (!hasUiAuth) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('UI disabled: missing host UI token');
        return;
      }
      if (!safeEqual(parsed.searchParams.get('token'), normalizedUiToken)) {
        res.writeHead(401, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('unauthorized');
        return;
      }
      if (method === 'HEAD') {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end();
        return;
      }
      const activeCid = parsed.searchParams.get('conversationId') || '';
      const bootData = JSON.stringify({
        token: normalizedUiToken,
        activeConversationId: activeCid,
      }).replace(/</g, '\\u003c');
      const html = readFileSync(UI_HTML_PATH, 'utf8')
        .replace('/*__BOOT_BOOTSTRAP__*/', `window.__AGY_SMART_TITLE__ = ${bootData};`);
      const buf = Buffer.from(html, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': buf.length,
      });
      res.end(buf);
      return;
    }

    // 3. 受令牌保护的管理 API
    if (parsed.pathname.startsWith('/api/')) {
      if (!checkApiAuth(req)) {
        return sendJson(res, 403, { ok: false, error: '未授权的面板请求' });
      }

      try {
        if (method === 'GET' && parsed.pathname === '/api/status') {
          return sendJson(res, 200, await buildStatus());
        }

        if (method === 'POST' && parsed.pathname === '/api/config') {
          const patch = await readBodyJson(req);
          saveConfigPatch(paths.configPath, patch);
          return sendJson(res, 200, await buildStatus());
        }

        if (method === 'POST' && parsed.pathname === '/api/models') {
          const body = await readBodyJson(req);
          const effectiveConfig = mergeConfigPatch(getConfig(), body?.config);
          const models = await fetchModelsImpl(effectiveConfig, { env });
          const cachePath = join(paths.dataDir, 'models-cache.json');
          const cache = readJsonSafe(cachePath, {}) || {};
          cache[effectiveConfig.provider] = models;
          writeJsonAtomic(cachePath, cache, { mode: 0o600 });
          return sendJson(res, 200, { ok: true, provider: effectiveConfig.provider, models });
        }

        if (method === 'POST' && parsed.pathname === '/api/test') {
          const body = await readBodyJson(req);
          // 仅在内存中合并草稿，不因测试提前覆盖磁盘正式配置
          const effectiveConfig = body?.config
            ? mergeConfigPatch(getConfig(), body.config)
            : getConfig();
          const isEnUi = typeof body?.uiLang === 'string' && !/^zh\b/i.test(body.uiLang);
          if (effectiveConfig.provider === 'main-model') {
            if (!client.isConfigured()) {
              return sendJson(res, 400, { ok: false, error: isEnUi ? 'Sidecar not connected to host' : 'Sidecar 未连接宿主服务，暂时无法写入标题' });
            }
            return sendJson(res, 200, {
              ok: true,
              title: isEnUi ? 'MCP channel ready' : 'MCP 通道就绪，对话内将按间隔随主模型更新标题',
              model: 'main-model',
              usedFallback: false,
              durationMs: 0,
            });
          }
          const readiness = checkProviderReadiness(effectiveConfig, env);
          if (!readiness.ready) {
            return sendJson(res, 400, { ok: false, code: readiness.code, error: readiness.reason });
          }
          const t0 = nowFn();
          const targetLanguage = effectiveConfig.language === 'auto'
            ? (isEnUi ? 'en' : 'zh-CN')
            : effectiveConfig.language;
          const sampleExcerpt = targetLanguage === 'en'
            ? '{"messages":[{"role":"user","text":"My desktop app crashed on startup with fetch failed bad port."},{"role":"assistant","text":"Found Windows dynamic port range 1024-15000 colliding with Node fetch bad port list."}]}'
            : '{"messages":[{"role":"user","text":"我的桌面端应用启动报错 fetch failed bad port，帮忙排查一下。"},{"role":"assistant","text":"定位到本机 Windows 动态端口段偏低，随机端口撞上了 Node fetch 禁止端口列表，建议恢复默认高端口段。"}]}';
          const result = await generateTitleImpl(effectiveConfig, {
            excerpt: sampleExcerpt,
            targetLanguage,
            titleLength: effectiveConfig.titleLength,
          }, { env });
          return sendJson(res, 200, {
            ok: true,
            title: result.title,
            model: result.model,
            usedFallback: Boolean(result.usedFallback),
            durationMs: nowFn() - t0,
          });
        }

        if (method === 'GET' && parsed.pathname === '/api/conversations') {
          if (!client.isConfigured()) {
            return sendJson(res, 200, { ok: true, conversations: [], lsConnected: false });
          }
          const listRes = await client.listConversations({ pageSize: 20, includeArchived: false });
          const rawList = Array.isArray(listRes?.conversations) ? listRes.conversations : [];
          const conversations = rawList.map((conv) => {
            const title = String(conv?.annotations?.title || '').trim();
            const summary = String(conv?.state?.summary || '').trim();
            const session = stateStore.getSession(conv.id);
            let badge = 'native';
            if (!title) badge = 'missing';
            else if (session?.userLocked) badge = 'locked';
            else if ((session?.autoUpdateCount || 0) > 0 || session?.fallbackChecked) badge = 'auto';
            return {
              id: conv.id,
              title,
              summary: summary.slice(0, 120),
              updateTime: conv?.state?.updateTime || conv?.metadata?.createTime || '',
              runState: conv?.state?.runState || '',
              badge,
              userLocked: Boolean(session?.userLocked),
              autoUpdateCount: session?.autoUpdateCount || 0,
            };
          });
          return sendJson(res, 200, { ok: true, conversations, lsConnected: true });
        }

        if (method === 'POST' && parsed.pathname === '/api/rename') {
          const body = await readBodyJson(req);
          const cid = String(body?.conversationId || '').trim();
          if (!isSafeConversationId(cid)) return sendJson(res, 400, { ok: false, error: '缺少或非法的 conversationId' });
          const result = await engine.processConversation({
            conversationId: cid,
            force: true,
            trigger: 'manual-ui',
          });
          return sendJson(res, result.action === 'error' ? 500 : 200, {
            ok: result.action !== 'error',
            result,
            budget: stateStore.getBudgetSnapshot(),
          });
        }

        if (method === 'POST' && parsed.pathname === '/api/lock') {
          const body = await readBodyJson(req);
          const cid = String(body?.conversationId || '').trim();
          if (!isSafeConversationId(cid)) return sendJson(res, 400, { ok: false, error: '缺少或非法的 conversationId' });
          const locked = Boolean(body?.locked);
          const patch = { userLocked: locked };
          // 解锁时同步刷新当前真实标题作为手改比对基线；若读取宿主失败则报错并保留原锁，避免旧基线导致下一轮立刻重锁
          if (!locked && client.isConfigured()) {
            try {
              const fresh = await client.getConversation(cid);
              patch.lastAutoTitle = String(fresh?.annotations?.title || '').trim();
            } catch (err) {
              return sendJson(res, 502, {
                ok: false,
                error: `读取最新会话标题失败，已保留锁定状态：${err.message}`,
              });
            }
          }
          stateStore.upsertSession(cid, patch);
          return sendJson(res, 200, { ok: true, conversationId: cid, userLocked: locked });
        }

        if (method === 'POST' && parsed.pathname === '/api/backfill') {
          const config = getConfig();
          if (config.provider === 'main-model') {
            return sendJson(res, 400, {
              ok: false,
              error: '随主模型更新模式在对话内实时触发；如需批量补全历史空标题，请先切换至 Gemini / OpenAI 外部 API。',
            });
          }
          const readiness = checkProviderReadiness(config, env);
          if (!readiness.ready) {
            return sendJson(res, 400, { ok: false, error: readiness.reason });
          }
          if (!client.isConfigured()) {
            return sendJson(res, 400, { ok: false, error: '未连接到 Antigravity 语言服务器' });
          }

          const body = await readBodyJson(req);
          const limit = Math.max(1, Math.min(10, Number(body?.limit) || 5));
          const listRes = await client.listConversations({ pageSize: 30, includeArchived: false });
          const candidates = (listRes?.conversations || [])
            .filter((c) => !c?.metadata?.parentConversationId && !String(c?.annotations?.title || '').trim())
            .slice(0, limit);

          const results = [];
          for (const conv of candidates) {
            const liveCfg = getConfig();
            if (liveCfg.provider === 'main-model' || !checkProviderReadiness(liveCfg, env).ready) break;
            const r = await engine.processConversation({
              conversationId: conv.id,
              force: false,
              trigger: 'manual-backfill',
            });
            results.push({ conversationId: conv.id, ...r });
          }
          return sendJson(res, 200, {
            ok: true,
            scanned: candidates.length,
            updated: results.filter((r) => r.action === 'updated').length,
            results,
            budget: stateStore.getBudgetSnapshot(),
          });
        }

        return sendJson(res, 404, { ok: false, error: '未知接口' });
      } catch (err) {
        return sendJson(res, 500, { ok: false, error: err.message || '内部错误' });
      }
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  });

  function isLatestInstance() {
    const rt = readJsonSafe(paths.runtimePath, null);
    return !rt?.instanceToken || rt.instanceToken === instanceToken;
  }

  let pollTimer = null;

  async function start(listenPort = Number.parseInt(env.ANTIGRAVITY_SIDECAR_WEB_PORT || '0', 10)) {
    const port = Number.isInteger(listenPort) && listenPort >= 0 ? listenPort : 0;
    await new Promise((resolvePromise, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', () => {
        server.off('error', reject);
        resolvePromise();
      });
    });

    const actualPort = server.address().port;
    writeJsonAtomic(paths.runtimePath, {
      pid: process.pid,
      instanceToken,
      port: actualPort,
      wakeToken,
      startedAt: new Date(nowFn()).toISOString(),
    }, { mode: 0o600 });

    recoverOrphanQueueFiles();
    void drainQueue();
    pollTimer = setInterval(() => {
      if (!isLatestInstance()) {
        void stop();
        return;
      }
      void drainQueue();
    }, 3000);
    pollTimer.unref?.();

    return { port: actualPort, apiToken: normalizedUiToken, wakeToken, paths };
  }

  async function stop() {
    stopping = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    await new Promise((resolvePromise) => {
      server.close(() => resolvePromise());
    });
    await engine.waitForIdle(5000);
  }

  return { server, engine, stateStore, paths, start, stop, drainQueue };
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    const a = realpathSync(resolve(process.argv[1]));
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    const a = resolve(process.argv[1]);
    const b = fileURLToPath(import.meta.url);
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  }
}

if (isMainEntry()) {
  const runtime = createSidecarRuntime();
  runtime.start()
    .then(({ port }) => {
      console.log(`[agy-smart-title] sidecar ready on 127.0.0.1:${port}`);
    })
    .catch((err) => {
      console.error(`[agy-smart-title] failed to start sidecar: ${err.message}`);
      process.exit(1);
    });

  const shutdown = () => {
    runtime.stop().finally(() => process.exit(0));
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
