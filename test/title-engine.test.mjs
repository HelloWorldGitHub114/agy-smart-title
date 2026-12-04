import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createDefaultConfig } from '../lib/config.mjs';
import { StateStore } from '../lib/state.mjs';
import { computeTitleSimilarity, TitleEngine } from '../lib/title-engine.mjs';

function writeTranscript(filePath, turns) {
  const lines = turns.map((t, idx) => JSON.stringify({
    step_index: idx,
    source: t.role === 'user' ? 'USER_EXPLICIT' : 'MODEL',
    type: t.role === 'user' ? 'USER_INPUT' : 'PLANNER_RESPONSE',
    content: t.role === 'user' ? `<USER_REQUEST>\n${t.text}\n</USER_REQUEST>` : t.text,
  }));
  writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
}

function createHarness({ initialTitle = '', parentConversationId = '', configPatch = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-eng-'));
  let nowMs = 1_700_000_000_000;
  const titles = new Map([['conv-1', initialTitle]]);
  let modelCalls = 0;
  let nextModelTitle = '智能标题结果';

  const cfg = {
    ...createDefaultConfig(),
    provider: 'openai-compatible',
    ...configPatch,
  };
  cfg.openai.baseUrl = 'https://api.example.com/v1';
  cfg.openai.model = 'mock-flash';
  cfg.openai.apiKey = 'sk-test';

  const apiClient = {
    isConfigured: () => true,
    async getConversation(cid) {
      return {
        id: cid,
        metadata: parentConversationId ? { parentConversationId } : {},
        annotations: titles.get(cid) ? { title: titles.get(cid) } : {},
        state: { summary: '' },
      };
    },
    async updateTitle(cid, title) {
      titles.set(cid, title);
      return { id: cid, annotations: { title } };
    },
  };

  const stateStore = new StateStore(join(dir, 'state.json'), join(dir, 'activity.jsonl'), () => nowMs);
  const engine = new TitleEngine({
    getConfig: () => cfg,
    stateStore,
    apiClient,
    env: { AGY_SMART_TITLE_DATA_DIR: dir },
    nowFn: () => nowMs,
    generateTitleImpl: async () => {
      modelCalls += 1;
      return { title: nextModelTitle, rawText: nextModelTitle, model: 'mock-flash' };
    },
  });

  const transcriptPath = join(dir, 'transcript.jsonl');
  return {
    dir,
    cfg,
    titles,
    stateStore,
    engine,
    transcriptPath,
    getModelCalls: () => modelCalls,
    setNextModelTitle: (t) => { nextModelTitle = t; },
    advanceSec: (s) => { nowMs += s * 1000; },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

test('rescues missing title, respects cooldown, and locks when user manually edits title', async () => {
  const h = createHarness({ initialTitle: '' });
  try {
    writeTranscript(h.transcriptPath, [
      { role: 'user', text: '帮我排查 DeepSeek 启动报错问题' },
      { role: 'assistant', text: '定位到动态端口冲突导致 fetch failed。' },
    ]);

    // 1. 首次空标题立即补写
    h.setNextModelTitle('DeepSeek 启动报错排查');
    const r1 = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    assert.equal(r1.action, 'updated');
    assert.equal(h.titles.get('conv-1'), 'DeepSeek 启动报错排查');
    assert.equal(h.getModelCalls(), 1);

    // 2. 冷却期内直接跳过
    writeTranscript(h.transcriptPath, [
      { role: 'user', text: '帮我排查 DeepSeek 启动报错问题' },
      { role: 'user', text: '顺便再帮我写一个插件' },
    ]);
    const r2 = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    assert.equal(r2.action, 'skipped');
    assert.equal(r2.reason, 'cooldown-throttled');
    assert.equal(h.getModelCalls(), 1);

    // 3. 模拟用户手动修改标题，推进时间后应永久锁定不覆盖
    h.titles.set('conv-1', '我手动起的名字');
    h.advanceSec(600);
    const r3 = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    assert.equal(r3.action, 'skipped');
    assert.equal(r3.reason, 'user-edited-locked');
    assert.equal(h.titles.get('conv-1'), '我手动起的名字');
    assert.equal(h.getModelCalls(), 1);
  } finally {
    h.cleanup();
  }
});

test('fixes wrong-language English auto-titles on Chinese and Japanese conversations in fallback-only mode', async () => {
  const h = createHarness({
    initialTitle: 'Debug Crash Log Issue',
    configPatch: { updateMode: 'fallback-only', language: 'auto' },
  });
  try {
    writeTranscript(h.transcriptPath, [
      { role: 'user', text: '我的桌面应用突然崩溃了，帮忙看看崩溃日志是什么原因' },
    ]);
    h.setNextModelTitle('桌面应用崩溃日志排查');
    const r = await h.engine.processConversation({ conversationId: 'conv-1', transcriptPath: h.transcriptPath });
    assert.equal(r.action, 'updated');
    assert.equal(h.titles.get('conv-1'), '桌面应用崩溃日志排查');
  } finally {
    h.cleanup();
  }

  const ja = createHarness({
    initialTitle: 'Debug Port Error',
    configPatch: { updateMode: 'fallback-only', language: 'auto' },
  });
  try {
    writeTranscript(ja.transcriptPath, [
      { role: 'user', text: 'ローカルポートの競合エラーを調査して修正してください' },
    ]);
    ja.setNextModelTitle('ローカルポート競合エラーの調査と修正');
    const rJa = await ja.engine.processConversation({ conversationId: 'conv-1', transcriptPath: ja.transcriptPath });
    assert.equal(rJa.action, 'updated');
    assert.equal(ja.titles.get('conv-1'), 'ローカルポート競合エラーの調査と修正');
  } finally {
    ja.cleanup();
  }
});

test('skips subagent conversations and enforces daily budget cap', async () => {
  const sub = createHarness({ parentConversationId: 'root-conv' });
  try {
    writeTranscript(sub.transcriptPath, [{ role: 'user', text: '子代理任务' }]);
    const r = await sub.engine.processConversation({ conversationId: 'conv-1', transcriptPath: sub.transcriptPath });
    assert.equal(r.action, 'skipped');
    assert.equal(r.reason, 'subagent-conversation');
  } finally {
    sub.cleanup();
  }

  const cap = createHarness({ configPatch: { maxCallsPerDay: 1 } });
  try {
    writeTranscript(cap.transcriptPath, [{ role: 'user', text: '第一次对话内容测试预算' }]);
    const r1 = await cap.engine.processConversation({ conversationId: 'conv-1', transcriptPath: cap.transcriptPath });
    assert.equal(r1.action, 'updated');

    cap.advanceSec(600);
    writeTranscript(cap.transcriptPath, [
      { role: 'user', text: '第一次对话内容测试预算' },
      { role: 'user', text: '第二次对话尝试超出每日预算上限' },
    ]);
    const r2 = await cap.engine.processConversation({ conversationId: 'conv-1', transcriptPath: cap.transcriptPath });
    assert.equal(r2.action, 'skipped');
    assert.equal(r2.reason, 'daily-budget-exceeded');
  } finally {
    cap.cleanup();
  }
});

test('computeTitleSimilarity suppresses minor phrasing jitter while protecting polarity and number shifts', () => {
  assert.ok(computeTitleSimilarity('Antigravity 智能标题插件开发', 'Antigravity 智能标题插件开发优化') >= 0.72);
  assert.ok(computeTitleSimilarity('DeepSeek 客户端界面与思考档位优化', 'Antigravity 智能标题插件界面优化') < 0.72);
  assert.equal(computeTitleSimilarity('Enable production database deletion', 'Disable production database deletion'), 0);
  assert.equal(computeTitleSimilarity('开启生产环境自动清理', '关闭生产环境自动清理'), 0);
  assert.equal(computeTitleSimilarity('升级至 v0.2.0', '升级至 v0.3.0'), 0);
});

test('re-checks title and user lock before writing and preserves user locks across 400-session pruning', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-race-'));
  let nowMs = 1_700_000_000_000;
  const titles = new Map([['conv-race', '']]);
  const stateStore = new StateStore(join(dir, 'state.json'), join(dir, 'activity.jsonl'), () => nowMs);
  const transcriptPath = join(dir, 'transcript.jsonl');
  writeTranscript(transcriptPath, [{ role: 'user', text: '测试生成期间用户改名不被覆盖' }]);

  const cfg = { ...createDefaultConfig(), provider: 'openai-compatible' };
  cfg.openai.baseUrl = 'https://api.example.com/v1';
  cfg.openai.model = 'mock-flash';
  cfg.openai.apiKey = 'sk-test';

  const apiClient = {
    isConfigured: () => true,
    async getConversation(cid) {
      return { id: cid, metadata: {}, annotations: titles.get(cid) ? { title: titles.get(cid) } : {}, state: {} };
    },
    async updateTitle(cid, title) {
      titles.set(cid, title);
      return { id: cid, annotations: { title } };
    },
  };

  const engine = new TitleEngine({
    getConfig: () => cfg,
    stateStore,
    apiClient,
    env: { AGY_SMART_TITLE_DATA_DIR: dir },
    nowFn: () => nowMs,
    generateTitleImpl: async () => {
      // 模拟生成耗时期间用户手动改了标题
      titles.set('conv-race', '用户中途手动定好的标题');
      return { title: '模型延迟返回的旧标题', rawText: '模型延迟返回的旧标题', model: 'mock-flash' };
    },
  });

  try {
    const r = await engine.processConversation({ conversationId: 'conv-race', transcriptPath });
    assert.equal(r.action, 'skipped');
    assert.equal(r.reason, 'user-edited-locked');
    assert.equal(titles.get('conv-race'), '用户中途手动定好的标题');
    assert.equal(stateStore.getSession('conv-race')?.userLocked, true);

    // 验证写入超过 400 个新会话后，用户手动锁定的会话依然被永久保留
    for (let i = 0; i < 420; i += 1) {
      nowMs += 1000;
      stateStore.upsertSession(`conv-bulk-${i}`, { lastAutoTitle: `title-${i}` });
    }
    assert.equal(stateStore.getSession('conv-race')?.userLocked, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
