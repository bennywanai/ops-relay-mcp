import { sh } from './runtime.js';
import type { Target } from './store.js';

/** 单个文件的读写上限。这些工具是给配置和小文件用的，不是用来传大文件的。 */
export const MAX_FILE_BYTES = 256 * 1024;

/** 校验并规范化相对路径。符号链接在服务器上另外检查。 */
export function normalizePath(input: string, allowRoot = false): string {
  if (/[\0\r\n]/.test(input)) throw new Error('路径里不能有换行或空字符');
  if (input.startsWith('/')) throw new Error('路径要相对于项目目录，不能以 / 开头');
  const parts = input.split('/').filter((p) => p !== '' && p !== '.');
  if (parts.includes('..')) throw new Error('路径里不能有 ..');
  // .git 里的 hooks 和 config 能让 git 执行任意命令
  if (parts.some((p) => p.toLowerCase() === '.git')) throw new Error('不能访问 .git 目录');
  if (parts.length === 0 && !allowRoot) throw new Error('需要文件路径');
  return parts.join('/');
}

/**
 * 进入目标所在的真实目录，并确认它仍在项目目录内（目录可能是指向外面的符号链接）。
 * 之后脚本里 $f 是当前目录下的文件名。
 */
function enter(t: Target, dir: string, create = false): string {
  if (!t.workdir) throw new Error('这个部署目标没有配置 workdir，不能操作文件');
  return `fail() { echo "::error $1"; exit 90; }
cd -P -- ${sh(t.workdir)} 2>/dev/null || fail "项目目录不存在或无权进入"
root=$(pwd -P)
[ "$root" != / ] || fail "项目目录是根目录，拒绝操作文件"
rest=${sh(dir)}
while [ -n "$rest" ]; do
  part=\${rest%%/*}
  case "$rest" in */*) rest=\${rest#*/} ;; *) rest="" ;; esac
  ${create ? '[ -e "./$part" ] || [ -L "./$part" ] || mkdir -- "./$part" || fail "无法创建目录 $part"\n  ' : ''}cd -P -- "./$part" 2>/dev/null || fail "目录不存在或无权进入: $part"
  here=$(pwd -P)
  case "$here/" in "$root"/*) ;; *) fail "路径指向项目目录之外" ;; esac
  case "$here/" in */.git/*) fail "不能访问 .git 目录" ;; esac
done
`;
}

function split(path: string): [dir: string, file: string] {
  const i = path.lastIndexOf('/');
  return i < 0 ? ['', path] : [path.slice(0, i), path.slice(i + 1)];
}

function regularFile(file: string): string {
  return `f=./${sh(file)}
[ ! -L "$f" ] || fail "这是符号链接，拒绝操作"
[ -e "$f" ] || fail "文件不存在"
[ -f "$f" ] || fail "不是普通文件"
`;
}

const size = (s: string | Buffer) => Buffer.byteLength(s);
const b64 = (s: string | Buffer) => Buffer.from(s).toString('base64');

export function listFilesScript(t: Target, dir: string): string {
  return `${enter(t, dir)}echo "::ok"
ls -lAp 2>&1 | grep -vE ' \\.git/$' | head -n 501`;
}

export function readFileScript(t: Target, path: string): string {
  const [dir, file] = split(path);
  return `${enter(t, dir)}${regularFile(file)}n=$(wc -c < "$f") || fail "无权读取"
[ "$n" -le ${MAX_FILE_BYTES} ] || fail "文件有 $n 字节，超过 ${MAX_FILE_BYTES} 字节的上限"
data=$(base64 < "$f") || fail "无权读取"
echo "::ok"
printf '%s\\n' "$data"`;
}

/** 先把内容完整落到临时文件再写入，传输中断不会留下半截内容。 */
function stage(content: string | Buffer): string {
  if (size(content) > MAX_FILE_BYTES) throw new Error(`内容超过 ${MAX_FILE_BYTES} 字节的上限`);
  return `tmp=$(mktemp) || fail "无法创建临时文件"
trap 'rm -f -- "$tmp"' EXIT
printf %s ${sh(b64(content))} | base64 -d > "$tmp" || fail "写临时文件失败"
[ "$(wc -c < "$tmp")" -eq ${size(content)} ] || fail "写临时文件不完整"
`;
}

export function createFileScript(t: Target, path: string, content: string): string {
  const [dir, file] = split(path);
  return `${enter(t, dir, true)}${stage(content)}f=./${sh(file)}
[ ! -e "$f" ] && [ ! -L "$f" ] || fail "文件已经存在"
( set -C; cat "$tmp" > "$f" ) || fail "写入失败"
echo "::ok"`;
}

/** 只有文件内容仍等于 expected 时才写，避免覆盖别人刚做的改动。用 cat 写回以保留权限和属主。 */
export function updateFileScript(t: Target, path: string, content: string | Buffer, expected: Buffer): string {
  const [dir, file] = split(path);
  return `${enter(t, dir)}${regularFile(file)}${stage(content)}[ "$(base64 < "$f" | tr -d '\\n')" = ${sh(b64(expected))} ] || fail "文件刚被别人改过，请重新读取"
cat "$tmp" > "$f" || fail "写入失败"
echo "::ok"`;
}

export function deleteFileScript(t: Target, path: string): string {
  const [dir, file] = split(path);
  return `${enter(t, dir)}${regularFile(file)}rm -f -- "$f" || fail "删除失败"
echo "::ok"`;
}

/** 取出脚本 ::ok 之后的输出；::error 转成异常。 */
export function parseFileOutput(output: string): string {
  const err = /^::error (.*)$/m.exec(output);
  if (err) throw new Error(err[1]);
  const m = /^::ok\n?/m.exec(output);
  if (!m) throw new Error(`操作没有完成，结果未知: ${output.trim().slice(-500) || '没有输出'}`);
  return output.slice(m.index + m[0].length);
}

export function decodeText(base64: string): { raw: Buffer; text: string } {
  const raw = Buffer.from(base64, 'base64');
  try {
    // 不是合法 UTF-8 就报错，否则写回时会损坏内容；ignoreBOM 保留文件开头的 BOM
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw);
    if (!text.includes('\0')) return { raw, text };
  } catch {
    /* 落到下面统一报错 */
  }
  throw new Error('这不是 UTF-8 文本文件');
}
