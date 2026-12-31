import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const say = (text: string) => ({ messages: [{ role: 'user' as const, content: { type: 'text' as const, text } }] });

/** 常用流程做成 MCP prompt，支持的客户端会显示成斜杠命令。 */
export function registerPrompts(server: McpServer) {
  server.registerPrompt(
    'troubleshoot',
    { title: '排查项目故障', description: '诊断一个项目并给出原因和建议，不做任何改动', argsSchema: { project: z.string().describe('项目名'), symptom: z.string().optional().describe('现象，如“接口 502”') } },
    ({ project, symptom }) =>
      say(`排查项目 ${project} 的线上问题${symptom ? `，现象是：${symptom}` : ''}。
先调用 diagnose_project，再按线索用 get_logs（带 grep）、server_health、list_deployments 深入。
最后告诉我：最可能的原因和证据、影响范围、建议怎么处理。证据不足就直说还缺什么。只查不改，不要部署、重启或回滚。`),
  );
  server.registerPrompt(
    'safe_deploy',
    { title: '稳妥地部署', description: '检查 CI 和线上状态，给出计划，等我确认后再部署并验证', argsSchema: { project: z.string().describe('项目名'), ref: z.string().optional().describe('分支、标签或提交，默认用项目配置的分支') } },
    ({ project, ref }) =>
      say(`部署项目 ${project}${ref ? ` 的 ${ref}` : ''}。
1. 用 github_workflow_runs 确认要部署的版本 CI 通过，用 project_status 看线上现在是哪个提交，列出这次会上线的提交。
2. 用 get_project 看部署命令，把要执行的步骤给我看，等我明确同意。
3. 同意后调用 deploy，它会立即执行，用 get_deployment 跟到结束。
4. 成功后用 diagnose_project 验证；失败就说明原因、每台服务器现在是什么版本，并问我要不要 rollback。`),
  );
  server.registerPrompt('estate_check', { title: '全局巡检', description: '检查所有项目和服务器，按紧急程度汇总问题' }, () =>
    say('调用 find_issues 检查全部项目和服务器。按紧急程度汇总，同一个原因造成的问题合并成一条，每条给出建议的下一步。没查到的服务器也要列出来。只查不改。'),
  );
}
