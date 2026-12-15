import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { saveConfigPatch } from '../lib/config.mjs';
import { writeJsonAtomic } from '../lib/paths.mjs';
import { createSidecarRuntime } from '../sidecars/smart_title/main.mjs';

function runHook(scriptPath, payload, env) {
  return new Promise((res, rej) => {
    const child = execFile(process.execPath, [scriptPath], { env }, (err, stdout) => {
      if (err) rej(err);
      else res(JSON.parse(String(stdout || '{}').trim()));
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

test('pre-invocation-hook stays silent in external API mode and injects throttled reminders in main-model mode', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-pre-'));
  const hookScript = resolve('hooks/pre-invocation-hook.mjs');
  const env = { ...process.env, AGY_SMART_TITLE_DATA_DIR: dir, AGY_SMART_TITLE_INTERNAL: '' };

  try {
    // 1. 外部 API 模式下必须返回 {}，零注入开销
    saveConfigPatch(join(dir, 'config.json'), { enabled: true, provider: 'gemini-api', minIntervalSec: 120 });
    const extOut = await runHook(hookScript, {
      conversationId: 'conv-pre-1',
      invocationNum: 1,
      lastUserInput: '帮我写个插件',
    }, env);
    assert.deepEqual(extOut, {});

    // 2. 切回 main-model 模式，从未起过名的会话应注入直接设标题提醒（避免老会话误以为已有合适标题而忽略）
    saveConfigPatch(join(dir, 'config.json'), { enabled: true, provider: 'main-model', minIntervalSec: 120 });
    const firstOut = await runHook(hookScript, {
      conversationId: 'conv-pre-1',
      invocationNum: 1,
      lastUserInput: '帮我写个智能标题插件',
    }, env);
    const injectedText = firstOut?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(injectedText.includes('set_conversation_title'));
    assert.ok(injectedText.includes('conv-pre-1'));
    assert.ok(injectedText.includes('has not been titled by Smart Title yet'));

    // 3. 同一轮后续调用（invocationNum > 1）及冷却期内的新消息必须跳过
    const secondInv = await runHook(hookScript, {
      conversationId: 'conv-pre-1',
      invocationNum: 2,
      lastUserInput: '帮我写个智能标题插件',
    }, env);
    assert.deepEqual(secondInv, {});

    const cooledOut = await runHook(hookScript, {
      conversationId: 'conv-pre-1',
      invocationNum: 1,
      lastUserInput: '再加个按钮',
    }, env);
    assert.deepEqual(cooledOut, {});

    // 4. 手动锁定的会话即使冷却结束也必须跳过；已有标题的未锁定会话应附带当前标题
    writeJsonAtomic(join(dir, 'state.json'), {
      version: 1,
      budget: { day: '2026-12-04', callsToday: 0, recentCallTimestamps: [] },
      sessions: {
        'conv-locked': { userLocked: true, autoUpdateCount: 1 },
        'conv-titled': { userLocked: false, autoUpdateCount: 1, lastAutoTitle: '既有会话标题', lastUpdatedAt: Date.now() - 300_000 },
        'conv-checked-only': { userLocked: false, autoUpdateCount: 0, fallbackChecked: true, lastAutoTitle: '已有核验标题', lastAttemptAt: Date.now() - 300_000 },
        'conv-unlocked-legacy': { userLocked: false, autoUpdateCount: 0, lastAutoTitle: 'Legacy English Title' },
      },
    });
    const lockedOut = await runHook(hookScript, {
      conversationId: 'conv-locked',
      invocationNum: 1,
      lastUserInput: '继续聊聊',
    }, env);
    assert.deepEqual(lockedOut, {});

    const titledOut = await runHook(hookScript, {
      conversationId: 'conv-titled',
      invocationNum: 1,
      lastUserInput: '顺便再加个导出功能',
    }, env);
    const titledText = titledOut?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(!titledText.includes('既有会话标题'));
    assert.ok(titledText.includes('Keep it concise'));
    assert.ok(titledText.includes('otherwise ignore this notice'));
    assert.ok(titledText.includes('conv-titled'));

    // 5. 显式选择 zh-CN + long + fallback-only 时应注入直接设标题提醒；已起过标题的会话立即跳过，未起标题则在冷却内跳过
    saveConfigPatch(join(dir, 'config.json'), {
      enabled: true,
      provider: 'main-model',
      updateMode: 'fallback-only',
      language: 'zh-CN',
      titleLength: 'long',
      minIntervalSec: 120,
    });
    const zhOut = await runHook(hookScript, {
      conversationId: 'conv-zh-only',
      invocationNum: 1,
      turnId: 'turn-1',
      lastUserInput: '继续优化设置面板',
    }, env);
    const zhText = zhOut?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(zhText.includes('简体中文'));
    assert.ok(zhText.includes('信息更充实'));
    assert.ok(zhText.includes('尚未由 Smart Title 设置过标题'));

    // 无历史提醒冷却干扰的独立会话：仅有 fallbackChecked=true 或 autoUpdateCount>0 在 fallback-only 下均必须 0 注入
    const checkedOnlyOut = await runHook(hookScript, {
      conversationId: 'conv-checked-only',
      invocationNum: 1,
      turnId: 'turn-checked',
      lastUserInput: '聊一个新的话题',
    }, env);
    assert.deepEqual(checkedOnlyOut, {});

    // 刚解锁、仅有 lastAutoTitle 基线而从未起过名的老会话，仍应收到首次设标题提醒
    const unlockedLegacyOut = await runHook(hookScript, {
      conversationId: 'conv-unlocked-legacy',
      invocationNum: 1,
      turnId: 'turn-legacy',
      lastUserInput: '继续聊中文需求',
    }, env);
    const unlockedLegacyText = unlockedLegacyOut?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(unlockedLegacyText.includes('尚未由 Smart Title 设置过标题'));

    // 已有 autoUpdateCount>0 的会话在 fallback-only 下直接跳过（永久 0 注入）
    const titledFallback = await runHook(hookScript, {
      conversationId: 'conv-titled',
      invocationNum: 1,
      turnId: 'turn-3',
      lastUserInput: '再加个新需求',
    }, env);
    assert.deepEqual(titledFallback, {});

    // 6. 纯 /compact 与 /compact 后接发言均不注入提醒，且不消耗后续正常发言的冷却窗口
    saveConfigPatch(join(dir, 'config.json'), {
      enabled: true,
      provider: 'main-model',
      updateMode: 'smart-follow',
      language: 'auto',
      minIntervalSec: 120,
    });
    const compactOnly = await runHook(hookScript, {
      conversationId: 'conv-compact-1',
      invocationNum: 1,
      turnId: 'turn-c1',
      lastUserInput: '/compact',
    }, env);
    assert.deepEqual(compactOnly, {});

    const compactWithText = await runHook(hookScript, {
      conversationId: 'conv-compact-1',
      invocationNum: 1,
      turnId: 'turn-c2',
      lastUserInput: '<USER_REQUEST>\n/compact 顺便帮我看看这个 bug\n</USER_REQUEST>',
    }, env);
    assert.deepEqual(compactWithText, {});

    // 紧接着的正常发言不应被前两次 /compact 消耗冷却，应立即正常注入提醒
    const afterCompact = await runHook(hookScript, {
      conversationId: 'conv-compact-1',
      invocationNum: 1,
      turnId: 'turn-c3',
      lastUserInput: '我打 /compact 后面再发言会不会受影响',
    }, env);
    const afterCompactText = afterCompact?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
    assert.ok(afterCompactText.includes('set_conversation_title'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('MCP server enforces session binding, mode gating, pause check, and user rename lock', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-mcp-'));
  const titles = new Map([['conv-mcp-1', ''], ['conv-other', '其他会话原标题']]);
  const apiClient = {
    isConfigured: () => true,
    async getConversation(cid) {
      return {
        id: cid,
        metadata: {},
        annotations: titles.get(cid) ? { title: titles.get(cid) } : {},
        state: { summary: '' },
      };
    },
    async listConversations() {
      return { conversations: [] };
    },
    async updateTitle(cid, title) {
      titles.set(cid, title);
      return { id: cid, annotations: { title } };
    },
  };

  const rt = createSidecarRuntime({
    env: { AGY_SMART_TITLE_DATA_DIR: dir },
    uiToken: 'mcp-test-ui-token',
    wakeToken: 'mcp-test-wake-token',
    apiClient,
  });
  await rt.start(0);

  const serverScript = resolve('mcp/server.mjs');
  const child = spawn(process.execPath, [serverScript], {
    env: { ...process.env, AGY_SMART_TITLE_DATA_DIR: dir, ANTIGRAVITY_CONVERSATION_ID: '' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const rl = createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const resolver = pending.get(msg.id);
    if (resolver) {
      pending.delete(msg.id);
      resolver(msg);
    }
  });
  const callRpc = (id, method, params = {}) => new Promise((res) => {
    pending.set(id, res);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });

  try {
    const initRes = await callRpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(initRes.result.serverInfo.name, 'agy-smart-title');

    const listRes = await callRpc(2, 'tools/list');
    assert.equal(listRes.result.tools.length, 1);
    assert.equal(listRes.result.tools[0].name, 'set_conversation_title');
    assert.equal(listRes.result.tools[0]._meta?.['antigravity/alwaysLoad'], true);

    // 1. 宿主提供可信活动会话 ID 时，跨会话改名必须被拒绝；未提供 _meta 且未经 Hook 激活的会话同样被拒
    const rCross = await callRpc(3, 'tools/call', {
      name: 'set_conversation_title',
      arguments: { conversationId: 'conv-other', title: '恶意跨会话改名' },
      _meta: { rootConversationId: 'conv-mcp-1' },
    });
    assert.equal(rCross.result.isError, true);
    assert.equal(titles.get('conv-other'), '其他会话原标题');

    const rUnverified = await callRpc(31, 'tools/call', {
      name: 'set_conversation_title',
      arguments: { conversationId: 'conv-other', title: '无宿主绑定伪造改名' },
    });
    assert.match(rUnverified.result.content[0].text, /归属校验/);
    assert.equal(titles.get('conv-other'), '其他会话原标题');

    // 2. 匹配活动会话 ID 时应正常写入标题
    const r1 = await callRpc(4, 'tools/call', {
      name: 'set_conversation_title',
      arguments: { conversationId: 'conv-mcp-1', title: '「Antigravity 智能标题插件开发」。' },
      _meta: { rootConversationId: 'conv-mcp-1' },
    });
    assert.equal(r1.result.isError, false);
    assert.equal(titles.get('conv-mcp-1'), 'Antigravity 智能标题插件开发');

    // 3. 高度接近的标题应自动判重跳过并记 fallbackChecked=true
    const r2 = await callRpc(5, 'tools/call', {
      name: 'set_conversation_title',
      arguments: { conversationId: 'conv-mcp-1', title: 'Antigravity 智能标题插件开发优化' },
      _meta: { rootConversationId: 'conv-mcp-1' },
    });
    assert.match(r2.result.content[0].text, /保持/);
    assert.equal(titles.get('conv-mcp-1'), 'Antigravity 智能标题插件开发');

    // 3.5 fallback-only 模式下，已完成起名的会话再次调用 set_conversation_title 必须被写入端拦截
    saveConfigPatch(join(dir, 'config.json'), { enabled: true, provider: 'main-model', updateMode: 'fallback-only' });
    const rFallbackSecond = await callRpc(55, 'tools/call', {
      name: 'set_conversation_title',
      arguments: { conversationId: 'conv-mcp-1', title: '完全不同的第二个标题' },
      _meta: { rootConversationId: 'conv-mcp-1' },
    });
    assert.match(rFallbackSecond.result.content[0].text, /仅补全/);
    assert.equal(titles.get('conv-mcp-1'), 'Antigravity 智能标题插件开发');
    saveConfigPatch(join(dir, 'config.json'), { enabled: true, provider: 'main-model', updateMode: 'smart-follow' });

    // 3.6 未知工具应返回标准 JSON-RPC -32602 参数错误
    const rUnknownTool = await callRpc(56, 'tools/call', {
      name: 'nonexistent_tool',
      arguments: {},
    });
    assert.equal(rUnknownTool.error?.code, -32602);

    // 4. 面板暂停或切离主模型模式后：tools/list 不再暴露工具，直接调用也被 Sidecar 拦截
    saveConfigPatch(join(dir, 'config.json'), { enabled: false, provider: 'main-model' });
    const listPaused = await callRpc(6, 'tools/list');
    assert.equal(listPaused.result.tools.length, 0);
    const rPaused = await callRpc(7, 'tools/call', {
      name: 'set_conversation_title',
      arguments: { conversationId: 'conv-mcp-1', title: '暂停期间不应写入' },
      _meta: { rootConversationId: 'conv-mcp-1' },
    });
    assert.match(rPaused.result.content[0].text, /暂停/);
    assert.equal(titles.get('conv-mcp-1'), 'Antigravity 智能标题插件开发');

    saveConfigPatch(join(dir, 'config.json'), { enabled: true, provider: 'gemini-api' });
    const listExt = await callRpc(8, 'tools/list');
    assert.equal(listExt.result.tools.length, 0);
    const rExt = await callRpc(9, 'tools/call', {
      name: 'set_conversation_title',
      arguments: { conversationId: 'conv-mcp-1', title: '切换引擎后不应写入' },
      _meta: { rootConversationId: 'conv-mcp-1' },
    });
    assert.match(rExt.result.content[0].text, /并非/);
    assert.equal(titles.get('conv-mcp-1'), 'Antigravity 智能标题插件开发');

    // 5. 切回主模型模式后，模拟用户手动修改标题，MCP 工具必须尊重锁定拒绝覆盖
    saveConfigPatch(join(dir, 'config.json'), { enabled: true, provider: 'main-model' });
    titles.set('conv-mcp-1', '我自己定好的名字');
    const r3 = await callRpc(10, 'tools/call', {
      name: 'set_conversation_title',
      arguments: { conversationId: 'conv-mcp-1', title: '另一个完全不同的标题' },
      _meta: { rootConversationId: 'conv-mcp-1' },
    });
    assert.match(r3.result.content[0].text, /锁定/);
    assert.equal(titles.get('conv-mcp-1'), '我自己定好的名字');
  } finally {
    child.kill();
    await rt.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
