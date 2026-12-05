import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  compactAssistantReply,
  detectDominantLanguage,
  extractUserRequestText,
  parseTranscriptSummary,
} from '../lib/transcript.mjs';

test('extractUserRequestText strips host metadata tags cleanly', () => {
  const raw = `<USER_REQUEST>
帮我排查一下本地端口冲突问题
</USER_REQUEST>
<ADDITIONAL_METADATA>
The current local time is: 2026-12-04T01:00:00+08:00.
</ADDITIONAL_METADATA>`;
  assert.equal(extractUserRequestText(raw), '帮我排查一下本地端口冲突问题');
});

test('compactAssistantReply collapses fenced code blocks', () => {
  const reply = '先看代码：\n```js\nconsole.log(123);\n```\n这就是根因。';
  const out = compactAssistantReply(reply, 120);
  assert.match(out, /\[code\]/);
  assert.ok(!out.includes('console.log'));
});

test('detectDominantLanguage selects zh-CN only for Chinese chats and leaves all other scripts as auto/en', () => {
  assert.equal(detectDominantLanguage(['帮我看一下 DeepSeek Harness 报错']), 'zh-CN');
  assert.equal(detectDominantLanguage(['帮我算一下 α 参数的拟合误差']), 'zh-CN');
  assert.equal(detectDominantLanguage(['Fix the broken OAuth callback redirect']), 'en');
  assert.equal(detectDominantLanguage(['Bonjour, peux-tu corriger le bug OAuth']), 'en');
  assert.equal(detectDominantLanguage(['Please fix the OAuth callback redirect and add unit tests for token refresh error handling with 中文测试 note']), 'en');
  assert.equal(detectDominantLanguage(['ポート競合のエラーを調査してください']), 'auto');
  assert.equal(detectDominantLanguage(['로컬 포트 충돌 오류를 해결해 주세요']), 'auto');
  assert.equal(detectDominantLanguage(['ช่วยตรวจสอบปัญหาพอร์ตชนกันในระบบด้วย']), 'auto');
  assert.equal(detectDominantLanguage(['कृपया इस लॉगिन त्रुटि की जांच करें']), 'auto');
});

test('parseTranscriptSummary extracts user & assistant turns and preserves first request', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-tr-'));
  try {
    const file = join(dir, 'transcript.jsonl');
    const records = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n实现一个 Antigravity 智能标题插件\n</USER_REQUEST>\n<ADDITIONAL_METADATA>meta</ADDITIONAL_METADATA>' },
      { step_index: 1, source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: 'hidden system info' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '好的，我们采用 Stop Hook 加 Sidecar 架构来实现。' },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n需要同时支持外部 API 和官方 agy -p 模式\n</USER_REQUEST>' },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '已补充双引擎和频控护栏。' },
    ];
    writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    const res = parseTranscriptSummary(file, { includeAssistantReply: true, maxTranscriptChars: 2000 });
    assert.equal(res.userTurns, 2);
    assert.equal(res.dominantLanguage, 'zh-CN');
    assert.equal(res.firstUserMessage, '实现一个 Antigravity 智能标题插件');
    assert.ok(res.excerpt.includes('实现一个 Antigravity 智能标题插件'));
    assert.ok(res.excerpt.includes('Stop Hook 加 Sidecar'));
    assert.ok(!res.excerpt.includes('hidden system info'));
    assert.ok(res.contentHash.length >= 16);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseTranscriptSummary preserves mid-session topic shifts and strips markdown file URLs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-st-tr-long-'));
  try {
    const file = join(dir, 'transcript.jsonl');
    const records = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\nDeepSeek Harness 启动报错，帮我查下日志\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '定位到端口冲突已修复。' },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n我们从零开发一个 Antigravity 智能标题插件 agy-smart-title 吧\n</USER_REQUEST>' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '好的，搭建插件脚手架。' },
      { step_index: 4, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n支持 Gemini 免费层 Key 和自动拉取模型列表\n</USER_REQUEST>' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '已实现模型拉取。' },
      { step_index: 6, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n去掉设置面板里的括号说明\n</USER_REQUEST>' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: '"E:\\\\Projects\\\\agy-smart-title\\\\sidecars\\\\smart_title\\\\ui.html"' } }], content: '' },
      { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '已修改 [ui.html](file:///E:/Projects/agy-smart-title/sidecars/smart_title/ui.html) 文案。' },
      { step_index: 9, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '<USER_REQUEST>\n把拉取模型放进模型配置分区栏，思考档位做成下拉框\n</USER_REQUEST>' },
      { step_index: 10, source: 'MODEL', type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'edit_file', args: { Path: '"E:\\\\Projects\\\\agy-smart-title\\\\lib\\\\providers.mjs"' } }], content: '' },
      { step_index: 11, source: 'MODEL', type: 'PLANNER_RESPONSE', content: '已按方案 A 完成改造。' },
    ];
    writeFileSync(file, records.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

    // 窄预算下：严格守住序列化后字符上限，且不泄露本地 file:/// 路径
    const tightRes = parseTranscriptSummary(file, { includeAssistantReply: true, maxTranscriptChars: 340 });
    assert.equal(tightRes.userTurns, 5);
    assert.ok(tightRes.excerpt.length <= 340);
    const tightParsed = JSON.parse(tightRes.excerpt);
    assert.equal(tightParsed.totalUserTurns, 5);
    assert.equal(tightParsed.editedProjects, undefined);
    assert.ok(Array.isArray(tightParsed.recent) && tightParsed.recent.length >= 2);
    assert.ok(tightRes.excerpt.includes('ui.html'));
    assert.ok(!tightRes.excerpt.includes('file:///E:/Projects/'));

    // 极窄预算（100 字）下同样严格不超过上限
    const microRes = parseTranscriptSummary(file, { includeAssistantReply: true, maxTranscriptChars: 100 });
    assert.ok(microRes.excerpt.length <= 100);
    assert.doesNotThrow(() => JSON.parse(microRes.excerpt));

    // 预算为 0（不限）时：完整保留全部历史用户与助手回复
    const fullRes = parseTranscriptSummary(file, { includeAssistantReply: true, maxTranscriptChars: 0 });
    const fullParsed = JSON.parse(fullRes.excerpt);
    assert.ok(Array.isArray(fullParsed.messages) && fullParsed.messages.length === 10);
    assert.ok(fullRes.excerpt.includes('定位到端口冲突已修复'));
    assert.ok(fullRes.excerpt.includes('Antigravity 智能标题插件 agy-smart-title'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
