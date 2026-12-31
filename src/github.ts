import type { Project, Store } from './store.js';

async function gh(store: Store, project: Project, pathAndQuery: string): Promise<any> {
  if (!project.repo) throw new Error(`项目 ${project.name} 没有配置 repo`);
  if (project.github_account_id === null) throw new Error(`项目 ${project.name} 没有关联 GitHub 账号`);
  const cred = store.githubCredential(project.github_account_id);
  if (!cred) throw new Error('关联的 GitHub 账号不存在');
  const res = await fetch(`${cred.apiBase}/repos/${project.repo}${pathAndQuery}`, {
    headers: {
      Authorization: `Bearer ${cred.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'ops-relay-mcp',
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`GitHub API ${res.status}（账号 ${cred.name}，仓库 ${project.repo}）: ${body.slice(0, 300)}`);
  }
  return res.json();
}

export async function recentCommits(store: Store, project: Project, branch: string | undefined, limit: number) {
  const ref = branch || project.branch;
  const q = new URLSearchParams({ per_page: String(limit) });
  if (ref) q.set('sha', ref);
  const data = (await gh(store, project, `/commits?${q}`)) as any[];
  return data.map((c) => ({
    sha: String(c.sha).slice(0, 12),
    message: String(c.commit?.message ?? '').split('\n')[0].slice(0, 200),
    author: c.commit?.author?.name ?? c.author?.login ?? '',
    date: c.commit?.author?.date ?? '',
  }));
}

export async function workflowRuns(store: Store, project: Project, branch: string | undefined, limit: number) {
  const q = new URLSearchParams({ per_page: String(limit) });
  if (branch) q.set('branch', branch);
  const data = await gh(store, project, `/actions/runs?${q}`);
  return ((data.workflow_runs ?? []) as any[]).map((r) => ({
    id: r.id,
    workflow: r.name,
    branch: r.head_branch,
    sha: String(r.head_sha).slice(0, 12),
    status: r.status,
    conclusion: r.conclusion,
    started: r.run_started_at,
    url: r.html_url,
  }));
}

/** CLI 添加账号时用来验证令牌是否有效。 */
export async function checkToken(apiBase: string, token: string): Promise<string> {
  const res = await fetch(`${apiBase}/user`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ops-relay-mcp' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub 返回 ${res.status}`);
  return ((await res.json()) as any).login;
}
