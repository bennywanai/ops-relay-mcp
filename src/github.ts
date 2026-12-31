/** 添加账号时用来验证令牌是否有效。 */
export async function checkToken(apiBase: string, token: string): Promise<string> {
  const res = await fetch(`${apiBase}/user`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'ops-relay-mcp' },
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new Error(`GitHub 返回 ${res.status}`);
  return ((await res.json()) as any).login;
}
