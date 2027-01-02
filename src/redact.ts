/**
 * 把日志和命令输出里看起来像密钥的内容打码，再交给 AI。
 * 这是按常见格式匹配的兜底，不能保证覆盖所有写法；真正的机密仍然不应该写进日志。
 */
const MASK = '***';

const RULES: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[私钥已隐藏]'],
  // postgres://user:pass@host；协议名限长，否则遇到很长的单行日志会卡住整个进程
  [/\b([a-z][a-z0-9+.-]{0,30}:\/\/[^\s:/@"']*):[^\s/@"']+@/gi, `$1:${MASK}@`],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|glpat-[\w-]{16,}|npm_[A-Za-z0-9]{20,})/g, MASK],
  [/\b(?:sk|pk|rk)[-_][A-Za-z0-9_-]{20,}/g, MASK],
  [/\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g, MASK],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, MASK],
  [/\bAIza[\w-]{30,}/g, MASK],
  [/\bops[ar]?_[\w-]{20,}/g, MASK],
  // 不用 \b：- 也算边界，遇到很长的一串 eyJ-eyJ-… 会反复重试，卡住整个进程
  [/(?<![\w-])eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g, MASK],
];

/** password=… 、"api_key": "…" 、DB_PASSWORD: … */
const KEY_VALUE =
  /((?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|secret[_-]?key|private[_-]?key)["']?)(\s*[:=]\s*)("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|[^\s"',;&)}\]]+)/gi;
/** 空值对排查问题有用，而且不泄露任何东西 */
const EMPTY = /^(?:null|undefined|none|nil|true|false|\*+)?$/i;

export function redact(s: string): string {
  let out = s;
  for (const [re, to] of RULES) out = out.replace(re, to);
  return out.replace(KEY_VALUE, (all, key: string, sep: string, value: string) => {
    const quote = /^["']/.test(value) ? value[0] : '';
    const inner = quote ? value.slice(1, -1) : value;
    if (EMPTY.test(inner)) return all;
    // "token: expired" 这类普通句子保留；带引号、用等号、或含数字的才当成真的值
    if (!quote && !sep.includes('=') && !/\d/.test(inner)) return all;
    return `${key}${sep}${quote}${MASK}${quote}`;
  });
}
