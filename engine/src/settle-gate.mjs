// settle-gate.mjs — 每轮对话后的本地粗筛（零依赖，纯函数，只读）
//
// 目的：绝大多数轮次不值得提炼，先用本地规则剔掉没内容的，省钱省时。
//
// 判定顺序（顺序是规则的一部分，不要随手调换）：
//   0. 去空白后为空且无 toolCalls              → skip / empty
//   1. 去空白后为空但有 toolCalls（助手在干活）→ skip / no-user-text
//   2. 纯填充词（见 FILLER_WORDS）             → skip / filler
//   3. 命中信号词（只认 userText）             → fast
//   4. 其它一律                                 → batch / default-batch
//
// 核心口径：skip 的标准是「这轮不可能产生记忆」，不是「这轮短」。
//   「示例词」三个字是有效提问；「好」一个字也是短，但它没有信息。长度切不开这两者，
//   所以这里干脆不做长度判断，只做「是不是纯填充」的判断。
//   真正的成本闸门在下游——攒批 10 轮 + 模型判 NO_CHANGE——不在粗筛。
//   粗筛宁可多跑一次，也别漏记。
//
// 为什么填充词用「完全相等」而不是子串包含：
//   「好的，以后都这样」里既有填充词又有信号词，如果按子串判填充就会误判成 skip。
//   完全相等（或整条由填充词按标点拼成）才叫纯填充，这样信号词才有机会在后面命中。
//
// 为什么信号词只看 userText：
//   助手自己说的话不构成用户的偏好或决定，assistantText 只留作调试参考。

/** 纯填充词：去空白去标点后「整条等于其中某一项」才判 filler */
export const FILLER_WORDS = new Set([
  '好', '好的', '嗯', '嗯嗯', '继续', '行', '可以', '对', '是的', '谢谢',
  '收到', '明白', '知道了', '了解', '没问题', '好嘞', 'ok', 'okay', '行吧',
  '算了', '不用了',
]);

/** 信号词表：命中任一即 fast。顺序无意义，按词长降序匹配，长词优先（「别再给我」先于「别再」） */
export const SIGNALS = {
  // A 确定性改写：用户在订正规矩，将来要照着做
  directive: [
    '以后', '今后', '下次', '从现在起', '改成', '改为',
    '不要再', '别再', '不许', '禁止',
  ],
  // B 决策：已经拍板的事，不该再被重新讨论
  decision: [
    '决定', '定下来', '就这么办', '确定', '口径是',
  ],
  // C 偏好表达
  preference: [
    '我不喜欢', '我更喜欢', '我要的是', '别再给我',
  ],
  // D 纠正：说之前的说法错了，旧记忆需要被推翻
  correction: [
    '不对', '错了', '你记错了', '不是这样', '我说的是',
  ],
};

/** 拍平成 [{ word, kind }]，长词在前 */
export const SIGNAL_LIST = Object.entries(SIGNALS)
  .flatMap(([kind, words]) => words.map((word) => ({ word, kind })))
  .sort((a, b) => b.word.length - a.word.length);

/** 去掉所有空白，中英文都算 */
function squeeze(text) {
  return String(text ?? '').replace(/\s+/g, '');
}

/** 按标点/符号切成段，去掉空段，并转小写（「OK」→「ok」） */
function segments(squashed) {
  return String(squashed)
    .toLowerCase()
    .split(/[\p{P}\p{S}]+/u)
    .map((s) => s.trim())
    .filter((s) => s !== '');
}

/**
 * 是不是纯填充词：整条消息没有新信息。
 * 只满足两种形态之一才算：去空白去标点后整条等于白名单某项；
 * 或按标点切开后每一段都是白名单项（「嗯，可以」「收到，谢谢」）。
 * 「好的，以后都这样」不满足（「以后都这样」不是填充词），会落到信号词那一步。
 * @param {string} squashed 已去空白的用户文本
 */
function isFiller(squashed) {
  const lower = String(squashed).toLowerCase();
  const bare = lower.replace(/[\p{P}\p{S}]+/gu, '');
  if (bare === '') return true;
  if (FILLER_WORDS.has(bare) || FILLER_WORDS.has(lower)) return true;
  const segs = segments(lower);
  if (segs.length === 0) return true;
  return segs.every((s) => FILLER_WORDS.has(s));
}

/**
 * 找出 userText 里第一个命中的信号词（长词优先）。
 * @param {string} squashed 已去空白的用户文本
 * @returns {{word:string, kind:string}|null}
 */
function matchSignal(squashed) {
  for (const sig of SIGNAL_LIST) {
    if (squashed.includes(sig.word)) return sig;
  }
  return null;
}

/**
 * 本地粗筛：这一轮该不该提炼，走哪条通道。
 *
 * @param {object} input
 * @param {string} [input.userText]        本轮用户消息原文
 * @param {string} [input.assistantText]   本轮助手回复原文（不参与判定，只作调试参考）
 * @param {any[]|number} [input.toolCalls] 本轮工具调用，只用于区分「空轮次」与「有动作的空轮次」
 * @param {number} [input.turnIndex]       轮次序号，透传供日志对齐
 * @returns {{go:boolean, reason:string, channel:'fast'|'batch'|'skip', matched?:string}}
 */
export function shouldConsolidate({ userText, assistantText, toolCalls, turnIndex } = {}) {
  const squashed = squeeze(userText);
  const nTools = Array.isArray(toolCalls)
    ? toolCalls.length
    : typeof toolCalls === 'number' ? toolCalls : 0;

  // 0. 用户没说话，也没有工具调用
  if (squashed === '') {
    if (nTools > 0) {
      // 只有工具调用的轮次：助手在干活，用户没说新东西
      return { go: false, reason: 'no-user-text', channel: 'skip' };
    }
    return { go: false, reason: 'empty', channel: 'skip' };
  }

  // 1. 纯填充词（「好」「继续」「嗯，可以」）
  if (isFiller(squashed)) {
    return { go: false, reason: 'filler', channel: 'skip' };
  }

  // 2. 信号词 —— 只认 userText，assistantText 一律不看
  const hit = matchSignal(squashed);
  if (hit) {
    return { go: true, reason: `signal:${hit.kind}:${hit.word}`, channel: 'fast', matched: hit.word };
  }

  // 3. 其余一律进攒批队列（不是丢弃）
  return { go: true, reason: 'default-batch', channel: 'batch' };
}

export default shouldConsolidate;
