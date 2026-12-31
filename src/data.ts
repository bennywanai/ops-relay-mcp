import { sh } from './runtime.js';
import type { Target } from './store.js';

export const DB_ENGINES = ['postgres', 'mysql', 'sqlite'] as const;
export type DbEngine = (typeof DB_ENGINES)[number];

export const OPERATORS = ['=', '!=', '>', '>=', '<', '<=', 'like', 'in', 'is_null', 'not_null'] as const;
export type Scalar = string | number | boolean | null;
export type Value = Scalar | Record<string, unknown> | unknown[];
export interface Condition {
  column: string;
  op: (typeof OPERATORS)[number];
  value?: Scalar | Scalar[];
}

/**
 * 不接受 SQL 原文，只接受结构化参数，由这里拼出单表语句。
 * 这样「只能查」「只能增」是由语句本身保证的，不需要去猜一段 SQL 会不会改数据。
 */
export type DataRequest =
  | { kind: 'schema' }
  | { kind: 'select'; table: string; columns?: string[]; where?: Condition[]; orderBy?: { column: string; desc?: boolean }[]; limit: number; offset: number }
  | { kind: 'count'; table: string; where?: Condition[] }
  | { kind: 'insert'; table: string; rows: Record<string, Value>[] }
  | { kind: 'update'; table: string; set: Record<string, Value>; where: Condition[]; maxRows: number }
  | { kind: 'delete'; table: string; where: Condition[]; maxRows: number };

function ident(engine: DbEngine, name: string): string {
  if (!/^[^\0-\x1f"`\\.[\]]{1,64}$/.test(name)) throw new Error(`名字不合法: ${JSON.stringify(name)}`);
  return engine === 'mysql' ? `\`${name}\`` : `"${name}"`;
}

function tableName(engine: DbEngine, name: string): string {
  const parts = name.split('.');
  // MySQL 的前缀是另一个数据库，会越过项目边界；SQLite 没有必要
  if (parts.length > (engine === 'postgres' ? 2 : 1)) throw new Error(engine === 'postgres' ? '表名格式是 table 或 schema.table' : '只能访问当前数据库里的表，表名不要带前缀');
  if (parts.some((p) => /^(pg_|sqlite_|information_schema$)/i.test(p))) throw new Error('不能访问数据库的系统表');
  return parts.map((p) => ident(engine, p)).join('.');
}

function literal(engine: DbEngine, v: Value | undefined): string {
  if (v === null) return 'NULL';
  if (v === undefined) throw new Error('缺少 value');
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('数字不合法');
    if (Number.isInteger(v) && !Number.isSafeInteger(v)) throw new Error('这个整数太大，会丢精度，请用字符串传');
    return String(v);
  }
  if (typeof v === 'boolean') return engine === 'sqlite' ? (v ? '1' : '0') : String(v);
  const s = typeof v === 'string' ? v : JSON.stringify(v);
  if (s.includes('\0')) throw new Error('字符串里不能有空字符');
  // MySQL 的转义规则随 sql_mode 变化，用十六进制字面量就完全不涉及转义
  if (engine === 'mysql') return s === '' ? `''` : `_utf8mb4 X'${Buffer.from(s, 'utf8').toString('hex')}'`;
  return `'${s.replace(/'/g, `''`)}'`;
}

function where(engine: DbEngine, conditions: Condition[] | undefined): string {
  if (!conditions?.length) return '';
  const parts = conditions.map(({ column, op, value }) => {
    const c = ident(engine, column);
    if (op === 'is_null') return `${c} IS NULL`;
    if (op === 'not_null') return `${c} IS NOT NULL`;
    if (op === 'in') {
      if (!Array.isArray(value) || value.length === 0) throw new Error('op=in 的 value 必须是非空数组');
      if (value.includes(null)) throw new Error('in 里不能有 null，请用 is_null');
      return `${c} IN (${value.map((v) => literal(engine, v)).join(', ')})`;
    }
    if (Array.isArray(value)) throw new Error(`op=${op} 的 value 不能是数组`);
    if (value === null) throw new Error('和 null 比较请用 is_null 或 not_null');
    return `${c} ${op === 'like' ? 'LIKE' : op === '!=' ? '<>' : op} ${literal(engine, value)}`;
  });
  return ` WHERE ${parts.join(' AND ')}`;
}

function requireWhere(engine: DbEngine, conditions: Condition[]): string {
  if (!conditions.length) throw new Error('修改和删除必须带 where 条件');
  return where(engine, conditions);
}

const SCHEMA_SQL: Record<DbEngine, string> = {
  postgres: `SELECT table_schema || '.' || table_name AS "table", column_name AS "column", data_type AS "type", is_nullable AS "nullable" FROM information_schema.columns WHERE table_schema NOT IN ('pg_catalog', 'information_schema') ORDER BY table_schema, table_name, ordinal_position LIMIT 3000`,
  mysql: 'SELECT table_name AS `table`, column_name AS `column`, column_type AS `type`, is_nullable AS `nullable` FROM information_schema.columns WHERE table_schema = DATABASE() ORDER BY table_name, ordinal_position LIMIT 3000',
  sqlite: `SELECT m.name AS "table", p.name AS "column", p.type AS "type", CASE WHEN p."notnull" OR p.pk THEN 'NO' ELSE 'YES' END AS "nullable" FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite_%' ORDER BY m.name, p.cid LIMIT 3000`,
};

function statement(engine: DbEngine, r: DataRequest): { sql: string; write: boolean; maxRows?: number } {
  switch (r.kind) {
    case 'schema':
      return { sql: SCHEMA_SQL[engine], write: false };
    case 'count':
      return { sql: `SELECT COUNT(*) AS ${ident(engine, 'count')} FROM ${tableName(engine, r.table)}${where(engine, r.where)}`, write: false };
    case 'select': {
      const cols = r.columns?.length ? r.columns.map((c) => ident(engine, c)).join(', ') : '*';
      const order = r.orderBy?.length ? ` ORDER BY ${r.orderBy.map((o) => `${ident(engine, o.column)}${o.desc ? ' DESC' : ''}`).join(', ')}` : '';
      return { sql: `SELECT ${cols} FROM ${tableName(engine, r.table)}${where(engine, r.where)}${order} LIMIT ${Number(r.limit)} OFFSET ${Number(r.offset)}`, write: false };
    }
    case 'insert': {
      const cols = Object.keys(r.rows[0] ?? {});
      if (!cols.length) throw new Error('rows 不能为空');
      if (r.rows.some((row) => Object.keys(row).length !== cols.length || !cols.every((c) => Object.hasOwn(row, c)))) throw new Error('每一行的列必须相同');
      const values = r.rows.map((row) => `(${cols.map((c) => literal(engine, row[c])).join(', ')})`).join(', ');
      return { sql: `INSERT INTO ${tableName(engine, r.table)} (${cols.map((c) => ident(engine, c)).join(', ')}) VALUES ${values}`, write: true };
    }
    case 'update': {
      const sets = Object.entries(r.set).map(([c, v]) => `${ident(engine, c)} = ${literal(engine, v)}`);
      if (!sets.length) throw new Error('set 不能为空');
      return { sql: `UPDATE ${tableName(engine, r.table)} SET ${sets.join(', ')}${requireWhere(engine, r.where)}`, write: true, maxRows: r.maxRows };
    }
    case 'delete':
      return { sql: `DELETE FROM ${tableName(engine, r.table)}${requireWhere(engine, r.where)}`, write: true, maxRows: r.maxRows };
  }
}

/** 生成喂给数据库客户端的完整输入。超过 maxRows 时语句报错，整个事务回滚。 */
export function buildSql(engine: DbEngine, r: DataRequest): string {
  const { sql, write, maxRows } = statement(engine, r);
  if (engine === 'postgres') {
    // SET 各占一行：psql 逐行解析，后面的字面量要按新的设置来
    const head = `\\set ON_ERROR_STOP on
\\set QUIET on
\\pset format unaligned
\\pset tuples_only on
\\pset pager off
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SET statement_timeout = '30s';
`;
    if (!write) return `${head}SET default_transaction_read_only = on;\nSELECT '::row ' || to_jsonb(t)::text FROM (${sql}) t;\n`;
    const n = maxRows === undefined ? 'COUNT(*)' : `CASE WHEN COUNT(*) > ${maxRows} THEN CAST('ops_too_many_rows:' || COUNT(*) AS bigint) ELSE COUNT(*) END`;
    return `${head}WITH d AS (${sql} RETURNING 1) SELECT '::row {"affected":' || ${n} || '}' FROM d;\n`;
  }
  if (engine === 'mysql') {
    if (!write) return `START TRANSACTION READ ONLY;\n${sql};\nCOMMIT;\n`;
    // MySQL 没法在语句里主动报错，所以调用方先数一遍，这里再用 LIMIT 兜底
    return `START TRANSACTION;\n${sql}${maxRows === undefined ? '' : ` LIMIT ${maxRows}`};\nSELECT ROW_COUNT() AS affected;\nCOMMIT;\n`;
  }
  const head = `.bail on\n.timeout 5000\n.mode json\n`;
  if (!write) return `${head}PRAGMA query_only = 1;\n.print ::begin\n${sql};\n.print ::end\n`;
  // abs(最小的 int64) 会触发 integer overflow，借它中止事务
  const n = maxRows === undefined ? 'changes()' : `CASE WHEN changes() > ${maxRows} THEN abs(-9223372036854775807 - 1) ELSE changes() END`;
  return `${head}BEGIN IMMEDIATE;\n${sql};\n.print ::begin\nSELECT ${n} AS affected;\n.print ::end\nCOMMIT;\n.print ::committed\n`;
}

export function dataScript(t: Target, r: DataRequest): string {
  if (!t.db_engine || !t.db_command) throw new Error('这个部署目标没有配置数据库，请管理员在网页后台填写');
  const cd = t.workdir ? `cd -- ${sh(t.workdir)} || { echo "工作目录不存在"; exit 97; }\n` : '';
  const flags = t.db_engine === 'mysql' ? ' --xml --default-character-set=utf8mb4' : '';
  return `${cd}printf %s ${sh(buildSql(t.db_engine, r))} | {
${t.db_command.trim()}${flags}
}`;
}

/** 超出安全范围的整数保留成字符串，否则雪花 ID 之类会被悄悄改掉。 */
function parseJson(s: string): any {
  return JSON.parse(s, ((_k: string, v: unknown, ctx?: { source?: string }) =>
    typeof v === 'number' && Number.isInteger(v) && !Number.isSafeInteger(v) && ctx?.source ? ctx.source : v) as any);
}

const unescapeXml = (s: string) => s.replace(/&(lt|gt|quot|apos|amp);/g, (_, e: string) => ({ lt: '<', gt: '>', quot: '"', apos: "'", amp: '&' })[e]!);

export function parseRows(engine: DbEngine, output: string): Record<string, any>[] {
  if (engine === 'postgres') return [...output.matchAll(/^::row (.*)$/gm)].map((m) => parseJson(m[1]));
  if (engine === 'sqlite') {
    const m = /^::begin\n([\s\S]*?)^::end$/m.exec(output);
    if (!m) throw new Error(`看不懂数据库客户端的输出: ${output.trim().slice(-500)}`);
    return m[1].trim() ? parseJson(m[1]) : [];
  }
  return [...output.matchAll(/<row>([\s\S]*?)<\/row>/g)].map((row) =>
    Object.fromEntries(
      [...row[1].matchAll(/<field name="([^"]*)"(?: xsi:nil="true" ?\/>|>([\s\S]*?)<\/field>)/g)].map((f) => [unescapeXml(f[1]), f[2] === undefined ? null : unescapeXml(f[2])]),
    ),
  );
}

export function explainDbError(output: string): string {
  const many = /ops_too_many_rows:(\d+)/.exec(output);
  if (many) return `会影响 ${many[1]} 行，超过 max_rows，已全部撤销`;
  if (/integer overflow/.test(output)) return '影响的行数超过 max_rows，已全部撤销';
  return output.trim().slice(-1500) || '没有输出';
}
