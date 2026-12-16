// settle-gate.test.mjs — 零依赖测试：node --test test/settle-gate.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { shouldConsolidate, FILLER_WORDS, SIGNAL_LIST } from '../src/settle-gate.mjs';

/** 造一轮输入，省略项走默认值 */
function turn(userText, extra = {}) {
  return { userText, assistantText: '', toolCalls: [], turnIndex: 1, ...extra };
}

// ---------------------------------------------------------------- 1-5 纯填充 → skip/filler
test('1 「好」→ skip / filler', () => {
  const r = shouldConsolidate(turn('好'));
  assert.equal(r.go, false);
  assert.equal(r.channel, 'skip');
  assert.equal(r.reason, 'filler');
});

test('2 「继续」→ skip / filler', () => {
  const r = shouldConsolidate(turn('继续'));
  assert.equal(r.channel, 'skip');
  assert.equal(r.reason, 'filler');
});

test('3 「嗯，可以」→ skip / filler（按标点拼成的纯填充）', () => {
  const r = shouldConsolidate(turn('嗯，可以'));
  assert.equal(r.channel, 'skip');
  assert.equal(r.reason, 'filler');
});

test('4 「谢谢」→ skip / filler', () => {
  assert.equal(shouldConsolidate(turn('谢谢')).reason, 'filler');
});

test('5 填充词表里每一条单独出现都 skip；带标点、大小写、夹空白也 skip', () => {
  for (const word of FILLER_WORDS) {
    assert.equal(shouldConsolidate(turn(word)).channel, 'skip', `应 skip: ${word}`);
    assert.equal(shouldConsolidate(turn(` ${word}。`)).channel, 'skip', `应 skip: 「 ${word}。」`);
  }
  assert.equal(shouldConsolidate(turn('OK')).channel, 'skip');
  assert.equal(shouldConsolidate(turn('Okay!')).channel, 'skip');
  assert.equal(shouldConsolidate(turn('收到，谢谢')).channel, 'skip');
  assert.equal(shouldConsolidate(turn('好嘞！')).channel, 'skip');
});

// ---------------------------------------------------------------- 6-7 短但有实义 → batch
test('6 「这个函数怎么写的」→ batch（8 字但有实义）', () => {
  const r = shouldConsolidate(turn('这个函数怎么写的'));
  assert.equal(r.go, true);
  assert.equal(r.channel, 'batch');
  assert.equal(r.reason, 'default-batch');
});

test('7 「孔蚀」→ batch（两个字也是有效提问）', () => {
  const r = shouldConsolidate(turn('孔蚀'));
  assert.equal(r.go, true);
  assert.equal(r.channel, 'batch');
  assert.equal(r.reason, 'default-batch');
});

test('7b 其它有实义的短句都不 skip', () => {
  for (const text of ['1+1等于几', '端口多少', '为什么打不开', '中文', '再来']) {
    const r = shouldConsolidate(turn(text));
    assert.equal(r.go, true, `不应 skip: ${text}（实得 ${r.channel}/${r.reason}）`);
    assert.equal(r.channel, 'batch');
  }
});

test('7c 「报错了」因含「错了」走 fast（宁可多提一次，记录这是已知行为）', () => {
  const r = shouldConsolidate(turn('报错了'));
  assert.equal(r.go, true);
  assert.equal(r.channel, 'fast');
  assert.equal(r.matched, '错了');
});

// ---------------------------------------------------------------- 8-13 信号词 → fast
test('8 「以后所有文档都用统一格式」→ fast（以后）', () => {
  const r = shouldConsolidate(turn('以后所有文档都用统一格式'));
  assert.equal(r.go, true);
  assert.equal(r.channel, 'fast');
  assert.equal(r.matched, '以后');
});

test('9 「改成统一格式」→ fast（改成）', () => {
  const r = shouldConsolidate(turn('改成统一格式'));
  assert.equal(r.channel, 'fast');
  assert.equal(r.matched, '改成');
});

test('10 「不要再给我加额外说明」→ fast（不要再）', () => {
  const r = shouldConsolidate(turn('不要再给我加额外说明'));
  assert.equal(r.channel, 'fast');
  assert.equal(r.matched, '不要再');
});

test('11 「我决定用 Markdown 不用数据库」→ fast（决定）', () => {
  const r = shouldConsolidate(turn('我决定用 Markdown 不用数据库'));
  assert.equal(r.channel, 'fast');
  assert.equal(r.matched, '决定');
});

test('12 「我不喜欢卡片式的动画」→ fast（我不喜欢）', () => {
  const r = shouldConsolidate(turn('我不喜欢卡片式的动画'));
  assert.equal(r.channel, 'fast');
  assert.equal(r.matched, '我不喜欢');
});

test('13 「你记错了，我说的是 42」→ fast（你记错了）', () => {
  const r = shouldConsolidate(turn('你记错了，我说的是 42'));
  assert.equal(r.channel, 'fast');
  assert.equal(r.matched, '你记错了');
});

test('13b 四类信号词每一条都能命中 fast', () => {
  for (const { word, kind } of SIGNAL_LIST) {
    const r = shouldConsolidate(turn(`补一句，这里${word}照着来`));
    assert.equal(r.channel, 'fast', `信号词 ${kind}/${word} 未命中 fast（实得 ${r.channel}/${r.reason}）`);
  }
});

test('13c 最长命中优先：「别再」与「别再给我」同在时取长的', () => {
  assert.equal(shouldConsolidate(turn('别再给我加风险提示了')).matched, '别再给我');
});

// ---------------------------------------------------------------- 14 长段落 → batch
test('14 200 字以上的自我描述 → batch', () => {
  const body = `我在准备毕业设计，${'这段是凑字数的自我描述内容。'.repeat(20)}`;
  assert.ok(Array.from(body).length > 200);
  const r = shouldConsolidate(turn(body));
  assert.equal(r.channel, 'batch');
  assert.equal(r.reason, 'default-batch');
});

// ---------------------------------------------------------------- 15-16 空轮次 → skip
test('15 空消息无工具 → skip / empty', () => {
  const r = shouldConsolidate(turn(''));
  assert.equal(r.go, false);
  assert.equal(r.channel, 'skip');
  assert.equal(r.reason, 'empty');
});

test('15b 纯空白消息无工具 → skip / empty', () => {
  assert.equal(shouldConsolidate(turn('  \n\t ')).reason, 'empty');
});

test('16 无用户输入但有工具调用 → skip / no-user-text', () => {
  const r = shouldConsolidate(turn('', { toolCalls: [{ name: 'read' }, { name: 'bash' }] }));
  assert.equal(r.channel, 'skip');
  assert.equal(r.reason, 'no-user-text');
  assert.equal(shouldConsolidate({ userText: '', toolCalls: 2 }).reason, 'no-user-text');
});

// ---------------------------------------------------------------- 17 只看用户文本
test('17 信号词只出现在 assistantText 里 → batch，不是 fast', () => {
  const r = shouldConsolidate({
    userText: '这个函数怎么写的',
    assistantText: '以后所有文档都用统一格式，我决定改成统一格式。',
    toolCalls: [],
    turnIndex: 3,
  });
  assert.equal(r.channel, 'batch');
});

test('17b 用户只说填充词、助手说了「以后」→ 仍 skip', () => {
  const r = shouldConsolidate({ userText: '嗯', assistantText: '以后我会注意，决定改成统一格式。' });
  assert.equal(r.channel, 'skip');
  assert.equal(r.reason, 'filler');
});

// ---------------------------------------------------------------- 18 混填 + 信号 → fast
test('18 「好的，以后都这样」→ fast（填充词不挡住信号词）', () => {
  const r = shouldConsolidate(turn('好的，以后都这样'));
  assert.equal(r.go, true);
  assert.equal(r.channel, 'fast');
  assert.equal(r.matched, '以后');
});

// ---------------------------------------------------------------- 19 契约
test('19 reason 字段非空、channel 三选一、go 与 channel 自洽', () => {
  const samples = ['', '好', '嗯，可以', '以后都这样', '孔蚀', '这个函数怎么写的', '随便聊聊今天天气不错'];
  for (const text of samples) {
    const r = shouldConsolidate(turn(text));
    assert.equal(typeof r.reason, 'string');
    assert.ok(r.reason.trim().length > 0, `reason 不许为空: 「${text}」`);
    assert.ok(['fast', 'batch', 'skip'].includes(r.channel), `非法 channel: ${r.channel}`);
    assert.equal(r.go, r.channel !== 'skip', `go 与 channel 不一致: 「${text}」`);
  }
});

test('19b 空参数调用不抛错', () => {
  const r = shouldConsolidate();
  assert.equal(r.channel, 'skip');
  assert.equal(r.reason, 'empty');
});
