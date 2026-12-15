import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { uninstallPlugin } from '../lib/install-cli.mjs';
import { loadConfig } from '../lib/config.mjs';
import { writeJsonAtomic } from '../lib/paths.mjs';
import { createSidecarRuntime } from '../sidecars/smart_title/main.mjs';

test('stop-hook stays silent in default main-model mode and queues normal Stop events in external API mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-hook-'));
  const hookScript = resolve('hooks/stop-hook.mjs');
  const payload = JSON.stringify({
    conversationId: 'conv-hook-1',
    transcriptPath: join(dir, 't.jsonl'),
    terminationReason: 'NO_TOOL_CALL',
  });

  try {
    // 1. 默认 main-model 模式下（尚未保存 config.json）应直接跳过不落盘队列
    const rDefault = await new Promise((res, rej) => {
      const child = execFile(process.execPath, [hookScript], {
        env: { ...process.env, AGY_SMART_TITLE_DATA_DIR: dir },
      }, (err, stdout) => (err ? rej(err) : res(stdout)));
      child.stdin.end(payload);
    });
    assert.equal(rDefault.trim(), '{}');
    assert.equal(existsSync(join(dir, 'queue')), false);

    // 2. 切到外部 API 模式后，纯 /compact 应跳过不入队；/compact 后接发言或正常轮次应落盘队列文件
    writeJsonAtomic(join(dir, 'config.json'), { enabled: true, provider: 'gemini-api' });
    const rPureCompact = await new Promise((res, rej) => {
      const child = execFile(process.execPath, [hookScript], {
        env: { ...process.env, AGY_SMART_TITLE_DATA_DIR: dir },
      }, (err, stdout) => (err ? rej(err) : res(stdout)));
      child.stdin.end(JSON.stringify({
        conversationId: 'conv-hook-compact',
        transcriptPath: join(dir, 't.jsonl'),
        lastUserInput: '/compact',
        terminationReason: 'NO_TOOL_CALL',
      }));
    });
    assert.equal(rPureCompact.trim(), '{}');
    assert.equal(existsSync(join(dir, 'queue')), false);

    const r2 = await new Promise((res, rej) => {
      const child = execFile(process.execPath, [hookScript], {
        env: { ...process.env, AGY_SMART_TITLE_DATA_DIR: dir },
      }, (err, stdout) => (err ? rej(err) : res(stdout)));
      child.stdin.end(payload);
    });
    assert.equal(r2.trim(), '{}');
    const files = readdirSync(join(dir, 'queue'));
    assert.deepEqual(files, ['conv-hook-1.json']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sidecar enforces UI token, isolates keys by origin, keeps /api/test draft-only, and refreshes unlock baseline', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-sc-'));
  const titles = new Map([['conv-a', ''], ['conv-b', '已有中文标题']]);
  let failNextGetConv = false;
  const transcriptA = join(dir, 'conv-a.jsonl');
  writeFileSync(transcriptA, JSON.stringify({
    step_index: 0,
    source: 'USER_EXPLICIT',
    type: 'USER_INPUT',
    content: '<USER_REQUEST>\n帮我整理下 Antigravity 插件架构\n</USER_REQUEST>',
  }) + '\n', 'utf8');

  const apiClient = {
    isConfigured: () => true,
    async getConversation(cid) {
      if (failNextGetConv) {
        failNextGetConv = false;
        throw new Error('host ls unavailable');
      }
      return {
        id: cid,
        metadata: {},
        annotations: titles.get(cid) ? { title: titles.get(cid) } : {},
        state: { summary: '首句原文' },
      };
    },
    async listConversations() {
      return {
        conversations: [...titles.entries()].map(([id, title]) => ({
          id,
          metadata: {},
          annotations: title ? { title } : {},
          state: { summary: '首句摘要', updateTime: new Date().toISOString() },
        })),
      };
    },
    async updateTitle(cid, title) {
      titles.set(cid, title);
      return { id: cid, annotations: { title } };
    },
  };

  const rt = createSidecarRuntime({
    env: { AGY_SMART_TITLE_DATA_DIR: dir },
    uiToken: 'secret-ui-token',
    wakeToken: 'secret-wake-token',
    apiClient,
    generateTitleImpl: async () => ({ title: 'Antigravity 插件架构梳理', rawText: 'Antigravity 插件架构梳理', model: 'mock-flash' }),
    fetchModelsImpl: async () => ([
      { id: 'gemini-3.5-flash-lite', label: 'Gemini 3.5 Flash-Lite (gemini-3.5-flash-lite)' },
      { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen (gemini-4-hydrogen)' },
    ]),
  });

  const started = await rt.start(0);
  const base = `http://127.0.0.1:${started.port}`;

  try {
    // 1. 未带 UI_TOKEN 访问首页与 API 均应被拒
    const rUnauth = await fetch(`${base}/`);
    assert.equal(rUnauth.status, 401);
    const rApiUnauth = await fetch(`${base}/api/status`);
    assert.equal(rApiUnauth.status, 403);

    // 2. 带正确 token 可正常加载面板 HTML，且 /logo.svg 与 /favicon.ico 正常返回矢量图标
    const rOkPage = await fetch(`${base}/?token=secret-ui-token&conversationId=conv-a`);
    assert.equal(rOkPage.status, 200);
    const html = await rOkPage.text();
    assert.ok(html.includes('Smart Title'));
    assert.ok(html.includes('conv-a'));

    const rLogo = await fetch(`${base}/logo.svg`);
    assert.equal(rLogo.status, 200);
    assert.ok((rLogo.headers.get('content-type') || '').includes('image/svg+xml'));
    const logoSvg = await rLogo.text();
    assert.ok(logoSvg.includes('<svg'));

    const rFavicon = await fetch(`${base}/favicon.ico`);
    assert.equal(rFavicon.status, 200);
    assert.ok((rFavicon.headers.get('content-type') || '').includes('image/svg+xml'));

    // 3. 保存含密钥的配置，确认返回脱敏，且下次留空保存不丢密钥
    const headers = { 'Content-Type': 'application/json', 'x-sidecar-token': 'secret-ui-token' };
    const rSave1 = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        provider: 'openai-compatible',
        openai: { baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', apiKey: 'sk-super-secret-9876' },
      }),
    });
    const d1 = await rSave1.json();
    assert.equal(d1.config.openai.hasSavedApiKey, true);
    assert.equal(d1.config.openai.apiKeyMasked, 'sk-***9876');
    assert.equal(d1.config.openai.apiKey, undefined);

    const rSave2 = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ updateMode: 'smart-follow', openai: { model: 'deepseek-chat' } }),
    });
    const d2 = await rSave2.json();
    assert.equal(d2.config.openai.apiKeyMasked, 'sk-***9876');

    // 4. 模拟 Stop Hook 投递队列文件 + wake 唤醒，验证自动改名闭环
    writeJsonAtomic(join(started.paths.queueDir, 'conv-a.json'), {
      conversationId: 'conv-a',
      transcriptPath: transcriptA,
      queuedAt: Date.now(),
    });
    const rWake = await fetch(`${base}/internal/wake`, {
      method: 'POST',
      headers: { 'x-wake-token': 'secret-wake-token' },
    });
    assert.equal(rWake.status, 200);
    await rt.drainQueue();
    assert.equal(titles.get('conv-a'), 'Antigravity 插件架构梳理');

    // 4.5 测试 /api/models 拉取模型端点
    const rModels = await fetch(`${base}/api/models`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ config: { provider: 'gemini-api' } }),
    });
    assert.equal(rModels.status, 200);
    const dModels = await rModels.json();
    assert.equal(dModels.models.length, 2);
    assert.equal(dModels.models[0].id, 'gemini-3.5-flash-lite');

    // 5. 切换 baseUrl 到不同 origin 时必须同时切断旧 Key、旧 apiKeyEnv 与旧 extraHeaders 继承
    await fetch(`${base}/api/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        provider: 'openai-compatible',
        openai: {
          baseUrl: 'https://api.deepseek.com/v1',
          apiKeyEnv: 'DEEPSEEK_API_KEY',
          extraHeaders: { 'X-Vendor-Token': 'vendor-secret' },
        },
      }),
    });
    const rSwitchOrigin = await fetch(`${base}/api/config`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        provider: 'openai-compatible',
        openai: { baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-4.1-nano', apiKeyEnv: 'DEEPSEEK_API_KEY' },
      }),
    });
    const dSwitch = await rSwitchOrigin.json();
    assert.equal(dSwitch.config.openai.hasSavedApiKey, false);
    assert.equal(dSwitch.config.openai.apiKeyMasked, '');
    assert.equal(dSwitch.config.openai.apiKeyEnv, '');
    assert.deepEqual(dSwitch.config.openai.extraHeaders, {});

    // 6. /api/test 仅在内存中合并草稿，不得覆写已保存的磁盘配置
    const beforeTestCfg = loadConfig(started.paths.configPath);
    const rTestDraft = await fetch(`${base}/api/test`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        config: {
          provider: 'openai-compatible',
          openai: { baseUrl: 'https://api.openai.com/v1', model: 'draft-only-model', apiKey: 'sk-draft-only-1234' },
        },
        uiLang: 'en',
      }),
    });
    assert.equal(rTestDraft.status, 200);
    const afterTestCfg = loadConfig(started.paths.configPath);
    assert.equal(afterTestCfg.openai.model, beforeTestCfg.openai.model);
    assert.equal(afterTestCfg.openai.apiKey, beforeTestCfg.openai.apiKey);

    // 7. 面板解锁时同步刷新当前真实标题基线，且读宿主失败时应返回 502 并保留原锁
    rt.stateStore.upsertSession('conv-a', { userLocked: true });
    failNextGetConv = true;
    const rUnlockFail = await fetch(`${base}/api/lock`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ conversationId: 'conv-a', locked: false }),
    });
    assert.equal(rUnlockFail.status, 502);
    assert.equal(rt.stateStore.getSession('conv-a')?.userLocked, true);

    titles.set('conv-a', '手动调整后的标题');
    const rUnlock = await fetch(`${base}/api/lock`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ conversationId: 'conv-a', locked: false }),
    });
    assert.equal(rUnlock.status, 200);
    assert.equal(rt.stateStore.getSession('conv-a')?.userLocked, false);
    assert.equal(rt.stateStore.getSession('conv-a')?.lastAutoTitle, '手动调整后的标题');
  } finally {
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Sidecar disables UI/API when UI_TOKEN is missing and link-uninstall preserves source files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-sec-'));
  const rt = createSidecarRuntime({
    env: { AGY_SMART_TITLE_DATA_DIR: dir },
    uiToken: '',
    wakeToken: 'wake-only',
  });
  const started = await rt.start(0);
  const base = `http://127.0.0.1:${started.port}`;

  try {
    const rPage = await fetch(`${base}/`);
    assert.equal(rPage.status, 403);
    const rApi = await fetch(`${base}/api/status`);
    assert.equal(rApi.status, 403);

    // 验证 --link 卸载仅移除符号链接本身，绝不删除源仓库 plugin.json
    const srcRepo = join(dir, 'fake-repo');
    const targetLink = join(dir, 'installed-link');
    mkdirSync(srcRepo, { recursive: true });
    writeFileSync(join(srcRepo, 'plugin.json'), '{"name":"agy-smart-title"}', 'utf8');
    symlinkSync(srcRepo, targetLink, process.platform === 'win32' ? 'junction' : 'dir');

    await uninstallPlugin({
      targetDir: targetLink,
      paths: started.paths,
      purgeData: false,
      notifyImpl: async () => false,
    });
    assert.equal(existsSync(targetLink), false);
    assert.equal(existsSync(join(srcRepo, 'plugin.json')), true);

    // 验证 --purge-data 拒绝清理只包含通用 config.json 的无关目录
    const foreignDir = join(dir, 'other-app');
    mkdirSync(foreignDir, { recursive: true });
    writeFileSync(join(foreignDir, 'config.json'), '{"other":true}', 'utf8');
    await assert.rejects(() => uninstallPlugin({
      targetDir: join(dir, 'nonexistent'),
      paths: { dataDir: foreignDir, runtimePath: join(foreignDir, 'sidecar-runtime.json') },
      purgeData: true,
      notifyImpl: async () => false,
    }), /拒绝清理未确认归属/);
    assert.equal(existsSync(join(foreignDir, 'config.json')), true);
  } finally {
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
