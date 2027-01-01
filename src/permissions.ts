/** 每条授权由下面这些权限点组成，网页后台按 group 分组显示。 */
export const PERMISSIONS = [
  { id: 'view', group: '运行', label: '查看', hint: '日志、运行状态、部署历史、GitHub 提交' },
  { id: 'deploy', group: '运行', label: '更新', hint: '部署新版本、回滚' },
  { id: 'restart', group: '运行', label: '重启', hint: '重启服务' },
  { id: 'file_read', group: '文件', label: '查', hint: '列出和读取项目目录里的文件' },
  { id: 'file_create', group: '文件', label: '增', hint: '新建文件' },
  { id: 'file_update', group: '文件', label: '改', hint: '修改已有文件' },
  { id: 'file_delete', group: '文件', label: '删', hint: '删除文件' },
  { id: 'data_read', group: '数据', label: '查', hint: '查询数据库' },
  { id: 'data_create', group: '数据', label: '增', hint: '新增记录' },
  { id: 'data_update', group: '数据', label: '改', hint: '修改记录' },
  { id: 'data_delete', group: '数据', label: '删', hint: '删除记录' },
  { id: 'run_command', group: '命令', label: '执行任意命令', hint: '能做 SSH 登录用户能做的任何事；用 root 登录就等于交出整台服务器' },
] as const;

export type Permission = (typeof PERMISSIONS)[number]['id'];

const IDS = PERMISSIONS.map((p) => p.id);

/** 后台的快捷按钮。执行命令的权限太大，不放进任何组合，要单独勾选。 */
export const PRESETS: Record<'read' | 'deploy' | 'all', Permission[]> = {
  read: ['view'],
  deploy: ['view', 'deploy', 'restart'],
  all: IDS.filter((id) => id !== 'run_command'),
};

/** 校验、去重、按固定顺序排列。有任何权限就一定能看到项目，所以总是带上 view。 */
export function normalizePermissions(input: readonly string[]): Permission[] {
  const unknown = input.filter((p) => !IDS.includes(p as Permission));
  if (unknown.length) throw new Error(`未知的权限: ${unknown.join('、')}。可选: ${IDS.join('、')}`);
  if (input.length === 0) throw new Error('至少要选一个权限');
  return IDS.filter((id) => id === 'view' || input.includes(id));
}

export function permissionLabel(id: Permission): string {
  const p = PERMISSIONS.find((x) => x.id === id)!;
  return `${p.group}-${p.label}`;
}
