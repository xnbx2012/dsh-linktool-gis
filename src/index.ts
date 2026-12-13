import { AsyncLocalStorage } from 'node:async_hooks';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type {} from '@deepseek-ai/dsh-user-questions';
import type { SessionId } from '@deepseek-ai/dsh-session';
import type { Context, Fiber } from '@deepseek-ai/cordis';
// Types-only: pulls the loader's `loader/volatile-update` event augmentation
// into cordis Events (erased at runtime; the loader itself is Host-owned).
import type {} from '@deepseek-ai/cordis-plugin-loader';
import type { Agent, AgentOptions } from '@deepseek-ai/dsh-agent';
import type { SubagentRun, SubagentActivation, ResolvedSubagentStartRequest, SubagentStartRequest, SubagentActivationSpec } from '@deepseek-ai/dsh-subagent';
import { renderSkillContent } from '@deepseek-ai/dsh-skill';
import { resolvedServers } from './mcp.js';
import * as McpClient from '@deepseek-ai/dsh-mcp-client';
import { HookBridge } from './hooks.js';
import { benchmarkPolicy, catalog, guardFields, packageRoot, resourceRoot, loadRuntime, readJson, body, getAgent, getSkill, agentName, sessionKey, skillAllowed, skillProvider, definition, workspace, inside, type AgentRecord, type SkillRecord, type RuntimeConfig, type HookGuardConfig } from './catalog.js';
import { textTool, registerTasks, aliasDefinition, builtins, mcpTarget, mapArguments, toolAllowed, atomicJson } from './tools.js';
import { registerWorkflow } from './workflow.js';
import { switchesOf, type HookSwitch, type HookSwitches } from './guard.js';
import { ENGINE_FIELDS, createEngineManager, engineStatus, writeEngineSwitches } from './engines.js';
import z from '@deepseek-ai/schemastery';

export const name = 'linktool-plugin';
export const inject = ['tools', 'skills', 'systemPrompt', 'subagents', 'agents'];
/** 工具面枚举的双端形状：dsh 0.2.x 为 tools.schemas()（投影克隆），0.3.x 移除后改为 tools.getAll()（经 root registry 解析的完整定义）。适配层只需要 name/description。 */
interface ToolSchemaEntry { name: string; description?: string }
type ToolServiceLike = { schemas?(scope?: unknown): readonly ToolSchemaEntry[]; getAll?(scope?: unknown): readonly ToolSchemaEntry[] };
/**
 * dsh 0.2.x/0.3.x 双端兼容的工具面枚举。0.3.x 的 getAll()/get() 会解析 scope 选择的
 * root registry，root 未挂载（ToolRegistryUnavailableError）或同名冲突
 * （ToolCompositionError）时抛错而非返回空；tools/change 观察者抛错会让宿主的
 * root 选择失败回滚，系统提示词段抛错会打断每轮组装——这里统一降级为空列表。
 */
function listTools(service: ToolServiceLike, scope?: unknown, warn?: (message: string) => void): readonly ToolSchemaEntry[] {
  try {
    if (typeof service.getAll === 'function') return service.getAll(scope) ?? [];
    if (typeof service.schemas === 'function') return service.schemas(scope) ?? [];
  } catch (error) {
    warn?.(`[linktool] tool enumeration failed: ${error instanceof Error ? error.message : error}`);
  }
  return [];
}
export interface Config {
  hooksEnabled?: boolean; mcpEnabled?: boolean; enabledServers?: string[]; hookGuard?: HookGuardConfig;
  engineArcgis?: boolean; engineQgis?: boolean; engineWhitebox?: boolean; engineGdal?: boolean; engineInner?: boolean;
  engineStatus?: string; engineDetectRequest?: number;
}
// Settings-page switch surface: every hookGuard field is volatile, so toggles
// commit into the running fiber without remounting the plugin (hooks would
// otherwise miss tool calls during the restart window).
export const Config = z.object({
  hooksEnabled: z.boolean().volatile().default(true),
  mcpEnabled: z.boolean().default(true),
  enabledServers: z.array(z.string()).default([]),
  // Flat top-level switches: settings-path writes address one schema dict key
  // per segment, and ConfigForm.set sends single-segment paths, so every
  // toggle must live at the namespace root (matches the official pages).
  guardPathRestrict: z.boolean().volatile().default(false).description('输出路径严格限制：仅允许 01_DataBackup（只读）/02_WorkSpace/03_Result'),
  guardMcpRestrict: z.boolean().volatile().default(true).description('MCP 执行限制：拦截 GIS 类命令行/代码并引导使用 GIS MCP'),
  guardGisToolLog: z.boolean().volatile().default(true).description('GIS 工具日志：记录每次 execute_gis_tool 调用'),
  guardParamValidate: z.boolean().volatile().default(true).description('参数校验：execute_gis_tool 必填参数与输入路径预检'),
  guardDataBackup: z.boolean().volatile().default(true).description('数据备份：破坏性 GIS 工具执行前自动备份只读数据'),
  guardResultValidate: z.boolean().volatile().default(true).description('结果验证：GIS 输出的属性/几何自动检查'),
  guardFailurePattern: z.boolean().volatile().default(true).description('失败模式检测：连续失败时建议停止重试'),
  guardContextCompress: z.boolean().volatile().default(true).description('上下文压缩摘要：压缩后重新注入 GIS 操作历史'),
  guardAntiBypass: z.boolean().volatile().default(true).description('绕过防护：禁止经 Write/Edit/包装脚本产出 arcpy 执行'),
  guardSkillMd: z.boolean().volatile().default(true).description('SKILL.md 保护：禁止 Read 直读技能定义文件'),
  // GIS 引擎分组：execute_gis_tool 的五引擎调度开关。MCP 侧经 .runtime/engine-switches.json
  // 每次调用实时读取；探测状态由宿主回写 engineStatus（设置页显示可用性徽标）。
  engineArcgis: z.boolean().volatile().default(false).description('ArcGIS Pro 引擎（arcpy_* 工具，Windows 专属；默认关闭）'),
  engineQgis: z.boolean().volatile().default(true).description('QGIS 引擎（qgis_* 处理算法；环境不可用时自动关闭）'),
  engineWhitebox: z.boolean().volatile().default(true).description('WhiteboxTools 引擎（wbt_* 工具）'),
  engineGdal: z.boolean().volatile().default(true).description('GDAL 引擎（gdal_* 工具）'),
  engineInner: z.boolean().volatile().default(true).description('内置引擎（buffer 等纯 Python 工具，零外部依赖）'),
  engineStatus: z.string().volatile().default('').description('引擎可用性探测结果（JSON；由设置页刷新按钮更新）'),
  engineDetectRequest: z.natural().volatile().default(0).description('引擎探测请求计数（刷新按钮递增触发重新探测）'),
});
interface AgentState { agent: AgentRecord; parent?: Agent; activeSkill?: SkillRecord; skillArgs?: string; steps: number; approved?: boolean; registrations: Map<string, () => void>; releaseRestriction?: () => void; preparingAliases?: boolean }
interface McpConfig { type?: string; command?: string; args?: string[]; env?: Record<string, string>; cwd?: string; url?: string; headers?: Record<string, string> }
// 0.2.1-rc.5: startActivation returns a SubagentActivation; adapt it to the SubagentRun shape the rest of the adapter consumes.
// The inner activation's childId is already registered with the subagent manager, so the wrapping
// provider must surface a fresh run id — the manager rejects provider runs whose id collides with a live session.
const toRun = (activation: SubagentActivation): SubagentRun => ({ id: randomUUID() as SessionId, result: activation.result, dispose: () => activation.dispose() });

export function apply(ctx: Context, overrides: Config = {}): void {
  const runtime = loadRuntime();
  const config: RuntimeConfig = { ...runtime, ...overrides };
  const pending = new AsyncLocalStorage<AgentState>();
  const states = new WeakMap<Agent, AgentState>();
  const live = new Set<Agent>();
  const initializedRoots = new WeakSet<Agent>();
  const rootSkills = new WeakMap<Agent, SkillRecord>();
  const identity = (agent?: Agent) => agent ? states.get(agent)?.agent.name ?? 'main' : '';
  // Volatile config writes commit into the running fiber's flat field refs, so
  // settings-page toggles apply to live hooks without an entry remount.
  // runtime.json hookGuard stays the shipped fallback for non-DSH runtimes.
  const readLiveSwitch = (field: string): boolean | undefined => {
    const value = (overrides as Record<string, unknown>)[field];
    if (value && typeof value === 'object' && typeof (value as { get?: unknown }).get === 'function') {
      const resolved = (value as { get(): unknown }).get();
      if (typeof resolved === 'boolean') return resolved;
    }
    if (typeof value === 'boolean') return value;
    return undefined;
  };
  const switches: HookSwitches = {
    get: (name: HookSwitch) => {
      const live = readLiveSwitch(guardFields[name]);
      return live === undefined ? switchesOf(config.hookGuard).get(name) : live;
    },
  };
  const hooks = new HookBridge(ctx, config, identity, agent => agent ? states.get(agent)?.activeSkill ?? rootSkills.get(agent) : undefined, { switches });
  // ArcGIS Pro 引擎活开关：设置页 volatile 提交后实时生效；配置缺失时与 shipped 默认一致（关闭）。
  const engineArcgisLive = (): boolean => readLiveSwitch('engineArcgis') ?? (overrides as Record<string, unknown>).engineArcgis === true;
  // 全局拦截（主会话与所有子智能体一致）：ArcGIS Pro 关闭时，execute_gis_tool 一律
  // 拒绝 arcpy 工具并给出替代指引——MCP 服务端已有同名闸门，这里是宿主侧双保险。
  ctx.tools.guard(exec => {
    if (!exec.name.endsWith('__execute_gis_tool') || engineArcgisLive()) return undefined;
    const toolName = String((exec.arguments as { tool_name?: unknown } | undefined)?.tool_name ?? '');
    if (/^arcpy/i.test(toolName)) return `ArcGIS Pro 引擎已在设置中关闭（engineArcgis=false）：禁止调用 arcpy 工具 '${toolName}'。请改用 qgis_*（QGIS 处理算法）、wbt_*（WhiteboxTools）、gdal_* 或内置引擎的等价工具。`;
    return undefined;
  });
  registerTasks(ctx);
  // 旧 MCP Resources/Prompts 面已废弃：现代 MCP 实际只使用 Tools 面，
  // list/read MCP resource 调用必然为空，只浪费轮次与 Token——不再注册。
  const refs = new Set<string>();
  for (const doc of [...catalog.agents, ...catalog.skills]) for (const match of body(doc).matchAll(/mcp__[A-Za-z0-9_-]+__[A-Za-z0-9_]+/g)) refs.add(match[0]);
  for (const agent of catalog.agents) for (const tool of agent.tools) if (tool.startsWith('mcp__')) refs.add(tool);
  for (const skill of catalog.skills) for (const tool of skill.allowedTools) if (tool.startsWith('mcp__')) refs.add(tool);

  const skillGrants = (name: string, state: AgentState): boolean => (state.activeSkill?.allowedTools ?? []).some(allowed => {
    if (allowed === name || mcpTarget(allowed, config) === mcpTarget(name, config)) return true;
    return name.startsWith(`mcp__${config.serverAliases[allowed] ?? allowed}__`) || name.startsWith(`mcp__plugin_linktool-plugin_${config.serverAliases[allowed] ?? allowed}__`) || (allowed === 'officecli' && ['Bash', 'Read'].includes(name));
  });
  const allowed = (name: string, state: AgentState): boolean => {
    const target = mcpTarget(name, config);
    if (state.agent.disallowedTools.some(n => n === name || mcpTarget(n, config) === target)) return false;
    if (target.endsWith('__execute_gis_tool') && ['task-plan', 'report', 'data-retrieval'].includes(state.agent.name)) return false;
    return toolAllowed(name, state.agent, config) || skillGrants(name, state) || (name === 'skill' && state.agent.tools.includes('Skill')) || (name === 'linktool_memory' && state.agent.metadata.memory === 'project');
  };
  function refresh(agent: Agent): void {
    const state = states.get(agent); if (!state || state.preparingAliases) return;
    state.preparingAliases = true;
    try {
      state.releaseRestriction?.(); state.releaseRestriction = undefined;
      for (const dispose of state.registrations.values()) dispose();
      state.registrations.clear();
      const scoped = agent.ctx;
      const wanted = new Set([...state.agent.tools, ...Object.keys(builtins).filter(n => allowed(n, state)), ...refs].filter(n => allowed(n, state)));
      for (const schema of listTools(ctx.tools as ToolServiceLike, agent, ctx.logger?.warn?.bind(ctx.logger))) if (schema.name.startsWith('mcp__') && allowed(schema.name, state)) wanted.add(schema.name);
      for (const alias of wanted) {
        if (['ListMcpResourcesTool', 'ReadMcpResourceTool'].includes(alias)) continue;
        // DeepSeek function names are limited to 64 characters. Legacy MCP
        // identifiers remain metadata; expose only native server-qualified names.
        if (alias.startsWith('mcp__plugin_linktool-plugin_')) continue;
        if (state.registrations.has(alias) || ['Skill', 'skill', 'Agent', 'Workflow', 'ToolSearch', 'linktool_memory'].includes(alias) || alias.startsWith('Task')) continue;
        let target = mcpTarget(alias, config);
        // 0.3.x 的 scoped get() 经 root registry 解析并套用本作用域限制（allow 名单是
        // 模型名，glob/grep 等原生小写名不在其中）；dispose 限制的生效窗口内取目标会
        // 得 undefined 并丢别名。别名包装的是全局定义，这里一律走非作用域视图。
        if (target === 'bash' && !ctx.tools.get('bash')) target = 'pwsh';
        const tool = ctx.tools.get(target);
        if (!tool || alias === target) continue;
        state.registrations.set(alias, scoped.get('tools')!.register(aliasDefinition(alias, target, tool, () => state.activeSkill)));
      }
      // Scoped aliases are exact allowed capabilities; filter every inherited tool too.
      // run_code 是 0.3.x PTC 根注册表保留名，restrict({allow}) 携带它会直接抛错。
      const globalAllowed = listTools(ctx.tools as ToolServiceLike, undefined, ctx.logger?.warn?.bind(ctx.logger)).map(t => t.name).filter(n => allowed(n, state) && n !== 'run_code');
      state.releaseRestriction = scoped.get('tools')!.restrict({ allow: globalAllowed });
    } catch (error) {
      // 0.3.x：getAll/get/restrict 经 root registry 解析，root 缺失或同名冲突会抛错；
      // refresh 挂在 tools/change 观察者与 agent/created 处理器上，异常逸出会让宿主
      // root 选择失败回滚（tools/change）或成为 unhandled rejection（agent/created）。
      // 逐工具放行仍由 agent 作用域的 guard 兜底，降级只损失白名单收紧。
      ctx.logger?.warn?.(`[linktool] refresh(${identity(agent)}) failed: ${error instanceof Error ? error.message : error}`);
    } finally { state.preparingAliases = false; }
  }

  async function dispatch(name: string, request: ResolvedSubagentStartRequest, skill?: SkillRecord, carryContext = false): Promise<SubagentRun> {
    const record = getAgent(name);
    if (benchmarkPolicy(request.parent).agents?.includes(record.name)) throw new Error(`Benchmark ablation: agent ${record.name} removed`);
    const options: AgentOptions = { ...request.agentOptions };
    const alias = record.metadata.model ? config.modelAliases[String(record.metadata.model)] : undefined;
    if (alias?.mode === 'route') Object.assign(options, { provider: alias.provider, model: alias.model, ...(alias.reasoningEffort ? { reasoningEffort: alias.reasoningEffort } : {}) });
    const providerName = carryContext ? 'fork' : 'spawn';
    const runtime = request.parent.ctx.get('subagents')!;
    if (!runtime.getProvider(providerName)) throw new Error(`ENV_ERROR: native ${providerName} provider unavailable`);
    const state: AgentState = { agent: record, parent: request.parent, activeSkill: skill, skillArgs: skill ? request.prompt.filter(b => b.type === 'text').map(b => b.type === 'text' ? b.text : '').join('\n') : undefined, steps: 0, registrations: new Map() };
    // dsh ≥0.2.2 桌面运行时在 manager 内校验 spec.parent 为「确切的存活父 Agent」，
  // 且直接读取 spec.prompt（0.2.1 只读 spec.request.prompt）；prompt/parent 必须位于
  // spec 顶层，老运行时忽略顶层字段，两处都带上以同时兼容 web 与 desktop 宿主。
  // 字段在 pin 的旧类型里不存在，断言展开。
  return pending.run(state, async () => toRun(await runtime.startActivation({ provider: providerName, label: request.label ?? record.name, delivery: 'caller', signal: request.signal, parent: request.parent, prompt: request.prompt, request: { ...request, agentOptions: options, maxDepth: config.maxAgentDepth } } as SubagentActivationSpec)));
  }
  function start(name: string, request: SubagentStartRequest): Promise<SubagentRun> { return ctx.subagents.startActivation({ provider: 'linktool:' + agentName(name), label: request.label ?? agentName(name), delivery: 'caller', signal: request.signal, parent: request.parent, prompt: request.prompt, request } as SubagentActivationSpec).then(toRun); }
  const providerCapabilities = { agentOptions: true, agentPreset: true, outputSchema: true, depthLimit: true };
  for (const record of catalog.agents) ctx.subagents.registerProvider({ name: 'linktool:' + record.name, capabilities: providerCapabilities, inheritsParentContext: false, start: request => dispatch(record.name, request) });
  registerWorkflow(ctx, dispatch, async exec => {
    if (!exec.agent) throw new Error('Workflow requires a caller');
    if (benchmarkPolicy(exec.agent).workflow) throw new Error('Benchmark ablation: Workflow removed');
    const state = states.get(exec.agent);
    if (state?.agent.metadata.permissionMode !== 'plan') return;
    const planPath = join(workspace(exec.agent), '02_WorkSpace', 'task_plan.md');
    if (!existsSync(planPath)) throw new Error('PLAN_REQUIRED: Write task_plan.md before executing the Workflow');
    const plan = readFileSync(planPath, 'utf8'); const digest = createHash('sha256').update(plan).digest('hex');
    const approvalPath = join(workspace(exec.agent), '.dsh', 'linktool-plan-approval.json');
    if (existsSync(approvalPath) && readJson<{ digest: string }>(approvalPath).digest === digest) { state.approved = true; return; }
    // Explicit controller authorization for unattended benchmark runs only.
    if (process.env.LINKTOOL_BENCH_AUTO_APPROVE === '1' && process.env.LINKTOOL_BENCH_RUN_ID) {
      atomicJson(approvalPath, { digest, approvedBy: 'benchmark-controller', runId: process.env.LINKTOOL_BENCH_RUN_ID });
      state.approved = true; return;
    }
    const benchmarkAuthorizations = (globalThis as Record<symbol, unknown>)[Symbol.for('linktool.benchmark.authorization')] as Map<string, string> | undefined;
    const benchmarkRun = benchmarkAuthorizations?.get(sessionKey(exec.agent));
    if (benchmarkRun) {
      atomicJson(approvalPath, { digest, approvedBy: 'native-benchmark-controller', runId: benchmarkRun });
      state.approved = true; return;
    }
    let root = exec.agent;
    while (states.get(root)?.parent) root = states.get(root)!.parent!;
    const questions = root.ctx.get('userQuestions');
    if (!questions) throw new Error('APPROVAL_REQUIRED: user question service is unavailable; plan remains unapproved');
    const result = await questions.ask({ agent: root, signal: exec.signal, questions: [{ id: 'linktool-plan', header: 'GIS 任务计划', question: '批准以下 GIS 任务计划并执行完整 Workflow？', detail: plan, options: [{ label: '批准执行', description: '执行计划中的 GIS 操作并生成交付物。' }, { label: '暂不执行', description: '保持规划状态并返回修改意见。' }] }] });
    if (!result.answers.find(a => a.id === 'linktool-plan')?.selected.includes('批准执行')) throw new Error('PLAN_NOT_APPROVED: execution was not approved');
    atomicJson(approvalPath, { digest, approvedBy: sessionKey(root) }); state.approved = true;
  });

  const agentTool = textTool('Agent', 'Delegate to a registered LinkTool agent. Choose subagent_type from the original linktool-plugin:<agent> names. Named agents start with no parent conversation; prompt must contain all required inputs.', { subagent_type: { type: 'string', required: true, enum: catalog.agents.map(a => 'linktool-plugin:' + a.name) }, prompt: { type: 'string', required: true }, description: { type: 'string' } }, async (args, exec) => {
    if (!exec.agent) throw new Error('Agent requires a live caller');
    const state = states.get(exec.agent);
    if (state?.agent.disallowedTools.includes('Agent') || state?.agent.name === 'task-plan') throw new Error('This agent cannot directly delegate; use its Workflow contract');
    const run = await start(args.subagent_type, { parent: exec.agent, prompt: [{ type: 'text', text: args.prompt }], label: args.description, signal: exec.signal });
    try { const result = await run.result; if (result.stopReason !== 'completed') throw new Error(`LinkTool agent stopped: ${result.stopReason}${result.diagnostic ? ': ' + result.diagnostic : ''}`); return result.structured ?? result.output; } finally { await run.dispose(); }
  });
  ctx.tools.register(agentTool);
  ctx.tools.register({ ...agentTool, name: 'linktool_agent' });

  async function invokeSkill(name: string, args: string, agent: Agent, signal: AbortSignal): Promise<unknown> {
    const skill = getSkill(name); const state = states.get(agent);
    if (benchmarkPolicy(agent).skills?.includes(skill.name)) throw new Error(`Benchmark ablation: skill ${skill.name} removed`);
    if (!skill.invocation.modelInvocable || !skillAllowed(skill, state?.agent, config)) throw new Error(`Skill ${name} is unavailable to ${identity(agent)}`);
    if (skill.context !== 'fork') {
      if (state) { state.activeSkill = skill; state.skillArgs = args; atomicJson(join(workspace(agent), '.dsh', 'linktool-agents', sessionKey(agent) + '.json'), { agent: state.agent.name, skill: skill.name, skillArgs: args }); refresh(agent); }
      else rootSkills.set(agent, skill);
      return renderSkillContent({ ...definition(skill), content: body(skill).replaceAll('$ARGUMENTS', args) });
    }
    const record = skill.agent ? getAgent(skill.agent) : state?.agent;
    if (!record) throw new Error(`Fork skill ${name} has no agent binding`);
    const providerName = `linktool-skill:${skill.name}`;
    const run = toRun(await ctx.subagents.startActivation({ provider: providerName, label: skill.name, delivery: 'caller', signal, parent: agent, prompt: [{ type: 'text', text: args || `执行技能 ${skill.name}。调用者必须通过 args 显式传入所需输入；没有输入时返回需要补充的信息。` }], request: { parent: agent, prompt: [{ type: 'text', text: args || `执行技能 ${skill.name}。调用者必须通过 args 显式传入所需输入；没有输入时返回需要补充的信息。` }] } } as SubagentActivationSpec));
    try { const result = await run.result; if (result.stopReason !== 'completed') throw new Error(`Fork skill stopped: ${result.stopReason}`); return result.structured ?? result.output; } finally { await run.dispose(); }
  }
  for (const skill of catalog.skills.filter(s => s.context === 'fork')) ctx.subagents.registerProvider({ name: 'linktool-skill:' + skill.name, capabilities: providerCapabilities, inheritsParentContext: false, async start(request) {
    if (benchmarkPolicy(request.parent).skills?.includes(skill.name)) throw new Error('Benchmark ablation: fork skill removed');
    const caller = states.get(request.parent)?.agent;
    if (!skillAllowed(skill, caller, config)) throw new Error('Skill agent binding denied');
    const record = skill.agent ? getAgent(skill.agent) : caller;
    if (!record) throw new Error('Fork skill has no named agent');
    return dispatch(record.name, request, skill);
  } });
  const skillTool = textTool('Skill', 'Load a LinkTool skill. Inline skills use the current conversation; context:fork skills execute with their declared agent in an independent conversation. Pass the task and all required data in args.', { skill: { type: 'string', required: true }, args: { type: 'string' } }, async (args, exec) => { if (!exec.agent) throw new Error('Skill requires an agent'); return invokeSkill(args.skill, args.args ?? '', exec.agent, exec.signal); });
  ctx.tools.register(skillTool);
  ctx.skills.registerProvider(() => skillProvider(undefined, config));

  ctx.on('agent/created', async ({ agent }) => {
    let state = pending.getStore();
    const parent = state?.parent ?? ctx.agents.currentInitiator();
    const policyMap = (globalThis as Record<symbol, unknown>)[Symbol.for('linktool.benchmark.policies')] as Map<string, unknown> | undefined;
    if (parent && policyMap?.has(sessionKey(parent))) policyMap.set(sessionKey(agent), policyMap.get(sessionKey(parent)));
    const roleMap = ((globalThis as Record<symbol, unknown>)[Symbol.for('linktool.benchmark.roles')] ??= new Map()) as Map<string,string>;
    const removal = benchmarkPolicy(agent);
    agent.ctx.get('tools')!.guard(exec => {
      const target=mcpTarget(exec.name,config);
      if (removal.tools?.includes(exec.name) || removal.tools?.includes(target) || removal.mcp?.some(n => target.startsWith(`mcp__${config.serverAliases[n] ?? n}__`))) return 'Benchmark ablation: tool/MCP removed';
      if (removal.workflow && /workflow/i.test(exec.name)) return 'Benchmark ablation: Workflow removed';
      return undefined;
    });
    const rolePath = join(workspace(agent), '.dsh', 'linktool-agents', sessionKey(agent) + '.json');
    if (!state && existsSync(rolePath)) {
      const saved = readJson<{ agent: string; skill?: string; skillArgs?: string }>(rolePath);
      state = { agent: getAgent(saved.agent), activeSkill: saved.skill ? getSkill(saved.skill) : undefined, skillArgs: saved.skillArgs, steps: 0, registrations: new Map() };
    }
    roleMap.set(sessionKey(agent), state?.agent.name ?? 'main');
    const observer=(globalThis as Record<symbol,unknown>)[Symbol.for('linktool.benchmark.observe')] as ((sid:string,type:string,data:unknown)=>void)|undefined;
    observer?.(sessionKey(agent),'agent/role',{session_id:sessionKey(agent),agent_label:state?.agent.name ?? 'main'});
    if (!state) {
      if (initializedRoots.has(agent)) return undefined;
      initializedRoots.add(agent);
      // 0.3.x：ctx.tools.get() 经 root registry 解析，root 未就绪时抛错；本处理器
      // 是异步事件回调，异常会成为 unhandled rejection 并被桌面宿主按致命错误处理。
      try {
        for (const alias of [...Object.keys(builtins), ...refs]) {
          if (['ListMcpResourcesTool', 'ReadMcpResourceTool'].includes(alias)) continue;
          if (alias.startsWith('mcp__plugin_linktool-plugin_')) continue;
          let target = mcpTarget(alias, config);
          if (target === 'bash' && !ctx.tools.get('bash')) target = 'pwsh';
          const tool = ctx.tools.get(target);
          if (tool && alias !== target) agent.ctx.get('tools')!.register(aliasDefinition(alias, target, tool, () => rootSkills.get(agent)));
        }
      } catch (error) {
        ctx.logger?.warn?.(`[linktool] root alias registration failed: ${error instanceof Error ? error.message : error}`);
      }
      agent.ctx.get('tools')!.register(skillTool);
      agent.ctx.get('tools')!.register(textTool('skill', 'LinkTool-aware skill loader: preserves context:fork execution and inline skill loading.', { name: { type: 'string', required: true }, args: { type: 'string' } }, async (args, exec) => {
        if (!exec.agent) throw new Error('Missing agent');
        if (catalog.skills.some(s => s.name === args.name)) return invokeSkill(args.name, args.args ?? '', exec.agent, exec.signal);
        const other = await exec.agent.ctx.get('skills')!.get(args.name, { cwd: workspace(exec.agent), scope: exec.agent, signal: exec.signal });
        if (!other || !other.invocation.modelInvocable) throw new Error('Skill unavailable');
        return renderSkillContent(other);
      }));
      return undefined;
    }
    if (states.has(agent)) return undefined;
    states.set(agent, state); live.add(agent);
    const current = state;
    atomicJson(rolePath, { agent: current.agent.name, ...(current.activeSkill ? { skill: current.activeSkill.name, skillArgs: current.skillArgs ?? '' } : {}) });
    const scoped = agent.ctx;
    // Shadow deployment persona; keep all original whitespace and literal {{...}} intact.
    scoped.get('systemPrompt')!.section({ name: 'deployment:persona-prefix', order: 0, text: body(state.agent), interpolate: false });
    for (const skillName of state.agent.skills.filter(n => !removal.skills?.includes(n))) { const skill = getSkill(skillName); scoped.get('systemPrompt')!.section({ name: 'linktool:preload:' + skill.name, order: 50, text: body(skill), interpolate: false }); }
    if (state.activeSkill) {
      const input = pending.getStore()?.activeSkill;
      scoped.get('systemPrompt')!.section({ name: 'linktool:active-skill', order: 51, text: body(input ?? current.activeSkill!).replaceAll('$ARGUMENTS', current.skillArgs ?? ''), interpolate: false });
    }
    scoped.get('systemPrompt')!.section({ name: 'linktool:runtime', order: 60, interpolate: false, text: `迁移运行时信息（原始角色与技能正文未修改）：\nAgent 标识：linktool-plugin:${state.agent.name}\n工作目录：${workspace(agent)}\n插件资源根目录：${resourceRoot}\n原始 plugin/ 路径由工具适配层解析至插件资源；Skill 内 ./scripts/ 相对于技能目录解析。\n显式调用独立上下文 Skill 时，args 必须传入完整任务和输入；不要认为独立上下文会复制当前聊天历史。\nAgent 的 skills 列表已按原配置预加载完整正文；其他技能按需加载。\n仅使用当前工具清单；没有暴露的工具不得通过其他途径绕过。${state.agent.metadata.model ? `\n原模型别名：${state.agent.metadata.model}；当前路由：${JSON.stringify(config.modelAliases[String(state.agent.metadata.model)] ?? { mode: 'inherit' })}。` : ''}` });
    scoped.get('skills')!.registerProvider(() => skillProvider(state.agent, config));
    scoped.get('systemPrompt')!.section({ name: 'linktool:skill-catalog', order: 61, interpolate: false, text: catalog.skills.filter(s => !removal.skills?.includes(s.name) && skillAllowed(s, state.agent, config) && s.invocation.modelInvocable).map(s => `Skill ${s.name} (context=${s.context}, agent=${s.agent ?? 'current'}): ${String(s.metadata.description ?? '')}`).join('\n') });
    scoped.get('systemPrompt')!.section({ name: 'linktool:mcp-names', order: 62, interpolate: false, text: `原正文的 MCP 名称作为语义标识保留。执行时必须使用实际 Harness 短工具名（DeepSeek 函数名称最多 64 字符），仅调用当前工具清单存在的项目：\n${[...refs].filter(n => allowed(n, current)).map(n => `${n} → ${mcpTarget(n, config)}`).join('\n')}` });
    if (state.agent.tools.includes('Skill')) {
      scoped.get('tools')!.register(skillTool);
      scoped.get('tools')!.register(textTool('skill', 'LinkTool scoped skill loader; context and agent binding are enforced.', { name: { type: 'string', required: true }, args: { type: 'string' } }, async (args, exec) => { if (!exec.agent) throw new Error('Missing agent'); return invokeSkill(args.name, args.args ?? '', exec.agent, exec.signal); }));
    }
    if (state.agent.tools.includes('ToolSearch')) scoped.get('tools')!.register(textTool('ToolSearch', 'Inspect actual registered tool schemas; unavailable servers are not presented as working tools.', { query: { type: 'string', required: true }, max_results: { type: 'integer' } }, async (args, exec) => listTools(ctx.tools as ToolServiceLike, exec.agent, ctx.logger?.warn?.bind(ctx.logger)).filter(t => t.name.includes(args.query) || t.description?.includes(args.query)).slice(0, args.max_results ?? 10)));
    if (state.agent.metadata.memory === 'project') {
      const path = join(workspace(agent), '.dsh', 'agent-memory', state.agent.name, 'MEMORY.md');
      scoped.get('systemPrompt')!.section({ name: 'linktool:project-memory', order: 55, interpolate: false, text: () => existsSync(path) ? readFileSync(path, 'utf8') : '' });
      scoped.get('tools')!.register(textTool('linktool_memory', 'Read or replace this agent project memory. Shared by this agent in the current project only.', { content: { type: 'string' } }, async args => { if (args.content !== undefined) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, args.content); } return existsSync(path) ? readFileSync(path, 'utf8') : ''; }));
    }
    scoped.get('tools')!.guard(exec => {
      if (!allowed(exec.name, current)) return `Tool ${exec.name} denied by LinkTool agent ${current.agent.name}`;
      const args = mapArguments(mcpTarget(exec.name, config), exec.arguments, exec.agent, current.activeSkill);
      if (current.agent.metadata.permissionMode === 'plan' && !current.approved) {
        if (exec.name.endsWith('__execute_gis_tool')) return 'Agent is in planning mode';
        if (['Write', 'write', 'Edit', 'edit', 'Update'].includes(exec.name) && typeof args.file_path === 'string' && !/[/\\]02_WorkSpace[/\\](task_plan\.md|workflow_script\.js)$/.test(args.file_path)) return 'Planning mode only permits task_plan.md and workflow_script.js';
      }
      for (const field of ['file_path', 'path']) if (typeof args[field] === 'string' && ['Write', 'write', 'Edit', 'edit', 'Update'].includes(exec.name) && inside(args[field] as string, resourceRoot)) return 'Packaged plugin resources are read-only';
      return undefined;
    });
    scoped.on('agent/pre-step', async ({ step }, next) => {
      const decision = await next();
      if (decision.kind !== 'enter') return decision;
      if (typeof current.agent.metadata.maxTurns === 'number' && ++current.steps > current.agent.metadata.maxTurns) return { kind: 'reject' };
      return decision;
    });
    refresh(agent);
    return undefined;
  });
  ctx.on('agent/disposed', ({ agent }) => { live.delete(agent); });
  let refreshing = false;
  ctx.on('tools/change', () => { if (refreshing) return; refreshing = true; try { for (const agent of live) refresh(agent); } finally { refreshing = false; } });
  hooks.install();
  // GIS 引擎管理：镜像五引擎开关到 .runtime/engine-switches.json（MCP 每次工具调用读取）；
  // 设置页刷新按钮递增 engineDetectRequest → volatile 提交 → 此处触发探测 → 结果回写
  // engineStatus 字段 → 客户端徽标经 settings/document-updated 自动刷新。
  const engineOverrides = overrides as Record<string, unknown>;
  writeEngineSwitches(engineOverrides);
  const engines = createEngineManager(ctx, engineOverrides);
  ctx.effect(() => () => engines.dispose(), 'linktool:engines');
  ctx.on('loader/volatile-update', (paths: readonly (readonly string[])[]) => {
    let switchesChanged = false;
    let detectRequested = false;
    for (const path of paths ?? []) {
      const field = path?.[0];
      if ((ENGINE_FIELDS as readonly string[]).includes(field) || field === guardFields.pathRestrict) switchesChanged = true;
      if (field === 'engineDetectRequest') detectRequested = true;
    }
    if (switchesChanged) writeEngineSwitches(engineOverrides);
    if (detectRequested) engines.requestDetection();
  });
  // 首次安装（尚无探测结果）：探测一次并按可用性自动关闭不可用引擎。
  if (!engineStatus(engineOverrides)) engines.requestDetection();
  // A user slash invocation must honor the same independent-context contract.
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const forkMessages = messages.filter(m => { if (m.source.kind !== 'skill-invocation') return false; const invokedName = m.source.name; return catalog.skills.some(s => s.name === invokedName && s.context === 'fork'); });
    if (!forkMessages.length) return next();
    const outputs = [];
    for (const message of forkMessages) {
      if (message.source.kind !== 'skill-invocation') continue;
      const args = messages.filter(m => m.source.kind !== 'skill-invocation').flatMap(m => m.content).filter(b => b.type === 'text').map(b => b.type === 'text' ? b.text : '').join('\n');
      outputs.push(hooks.message(JSON.stringify(await invokeSkill(message.source.name, args, agent, signal))));
    }
    const downstream = await next();
    if (downstream.kind !== 'enter') return downstream;
    return { ...downstream, messages: [...downstream.messages.filter(m => !forkMessages.some(f => f.id === m.id)), ...outputs] };
  });

  ctx.systemPrompt.section({ name: 'linktool:entry', order: 100, interpolate: false, text: () => {
    const arcgisOff = !engineArcgisLive();
    return `LinkTool GIS 专用插件已加载。凡涉及 GIS/地理数据/地图/空间分析的任务（即使未点名 LinkTool 或任何角色），按以下规则处理：
主会话默认配备 arcgis-mcp-server 全部工具（工具清单中 mcp__arcgis-mcp-server__* 全套，含 execute_gis_tool 多引擎统一入口）。
轻量操作由主会话直接执行、无需委派：数据查看与单点查询（list_gdb_contents / query_feature_attributes / get_data_properties / get_field_unique_values）、引擎状态（get_engine_status / list_available_tools）、单步轻量分析（execute_gis_tool 单次调用或 ≤2 步的简单链条，输入输出路径已明确）。
超出轻量范围（多步流程/复杂制图/空间建模/需交付报告）才走委派：先用 Agent 工具委派 linktool-plugin:question-classify 快速分流，主会话不要自行做多步探索或长时间停留。分流规则：
- 制图/出图/专题图/地图美化 → question-classify 直达 linktool-plugin:gis-data-visualisation（不摸底）
- 单步空间分析（缓冲/裁剪/相交等）与明确单点查询 → question-classify 直达 linktool-plugin:gis-tool 或主会话直接输出
- 复杂流程（选址/适宜性评价/耕地质量等级评价/多因子叠加/需报告）→ question-classify 经 linktool-plugin:data-retrieval 快速摸底后交 linktool-plugin:task-plan，由其生成单一完整 Workflow 委派其它智能体
- 简单任务全程最多 3 个智能体实例；禁止过度探索与多级停留
用户明确指定角色时可直接委派该角色。角色列表：
${catalog.agents.map(a => `- linktool-plugin:${a.name}: ${String(a.metadata.description ?? '')}`).join('\n')}
完整复杂任务由 task-plan 通过迁移后的 Workflow 工具执行。提示词中原始工具名仍可由相应 Agent 使用。${arcgisOff ? `\n【引擎限制·必须遵守】ArcGIS Pro（arcpy）引擎已在设置中关闭（engineArcgis=false）：禁止调用、建议或引导任何智能体调用 arcpy_*/ArcGIS Pro 工具；execute_gis_tool 仅允许使用 qgis_*（QGIS）、wbt_*（WhiteboxTools）、gdal_*（GDAL）与内置引擎工具。分析/制图/报告中的引擎选型一律指向 QGIS、WhiteboxTools、GDAL 或内置引擎。` : ''}`;
  } });
  // 动态枚举主会话当前真实可用的 arcgis 工具：MCP 晚连时 refs 文档名不全，
  // 以全局注册表为准逐轮刷新，模型所见与实际一致（无工具时该段为空）。
  ctx.systemPrompt.section({ name: 'linktool:arcgis-tools', order: 102, interpolate: false, text: () => {
    const names = listTools(ctx.tools as ToolServiceLike, undefined, ctx.logger?.warn?.bind(ctx.logger)).map(t => t.name).filter(n => n.startsWith('mcp__arcgis-mcp-server__'));
    return names.length ? `主会话当前可用的 arcgis-mcp-server 工具（轻量操作直接调用，无需委派）：\n${names.join('\n')}` : '';
  } });
  ctx.systemPrompt.section({ name: 'linktool:mcp-names', order: 101, interpolate: false, text: `实际 MCP 调用使用 Harness 短工具名；原提示词名称映射如下，仅调用当前已注册的工具：\n${[...refs].map(n => `${n} → ${mcpTarget(n, config)}`).join('\n')}` });
  if (config.mcpEnabled) {
    const servers = resolvedServers();
    // 宿主经 schemastery 解析后 Config 的 default([]) 会物化：profile patch 只写
    // 引擎字段时（桌面端即如此），enabledServers 变成空数组并覆盖 runtime.json 的
    // 出厂清单 → 零个 MCP server 挂载，模型所见 mcp__ 工具全缺。设置页从未暴露
    // enabledServers，空列表只可能是"未配置"而非用户清空，回退出厂清单；其中
    // 配置不可用的 server（如未设 LINKTOOL_MEMORY_URL 的 memory-server，URL 展开为
    // 空）跳过——挂载只会产生永久连接失败与看门狗重挂载噪音。
    const enabled = config.enabledServers?.length ? config.enabledServers : (runtime.enabledServers ?? []).filter(name => {
      const url = (servers[name] as { url?: string } | undefined)?.url;
      return url === undefined || /^https?:\/\//.test(url);
    });
    const mounted = new Map<string, { config: McpClient.Config; fiber: Fiber }>();
    for (const [server, resolved] of Object.entries(servers)) {
      if (enabled.includes(server)) {
        mounted.set(server, { config: resolved as unknown as McpClient.Config, fiber: ctx.plugin(McpClient, resolved as unknown as McpClient.Config) });
      }
    }
    // MCP 连接看门狗：stdio server 启动失败（首装 uv 依赖下载、陈旧 venv 重建、
    // 重连预算耗尽）后 dsh-mcp-client 不会无限重试，mcp__ 工具零注册且表现为
    // "MCP 未连接"。宿主没有 mcpManager 服务（读取不存在的属性会抛
    // "cannot get property ... without inject"，async 回调里变成 unhandled
    // rejection 并被桌面宿主按致命错误处理），因此用 dispose+重挂载 McpClient
    // 实现重建：dsh-mcp-client 自身的恢复指引即 "reload the plugin"。
    const zeroToolStreak = new Map<string, number>();
    const remountCount = new Map<string, number>();
    const serverHasTools = (server: string): boolean => listTools(ctx.tools as ToolServiceLike, undefined, ctx.logger?.warn?.bind(ctx.logger)).some(t => t.name.startsWith(`mcp__${server}__`) || t.name.startsWith(`mcp__plugin_linktool-plugin_${server}__`));
    let watchdogBusy = false;
    const watchdog = async (): Promise<void> => {
      if (watchdogBusy) return;
      watchdogBusy = true;
      // 看门狗自身的任何异常都不允许逸出：定时器回调里的 rejection 会被宿主
      // 当作致命错误（见 0.2.2 mcpManager 崩溃事故）。
      try {
        for (const [server, entry] of mounted) {
          if (serverHasTools(server)) { zeroToolStreak.delete(server); remountCount.delete(server); continue; }
          const streak = (zeroToolStreak.get(server) ?? 0) + 1;
          zeroToolStreak.set(server, streak);
          // 指数退避：连续 3/6/12/20 轮（每轮 60s）零工具才重挂载，避免打断
          // 缓慢启动（首装依赖下载）的健康 server，也限制故障 server 的重建频率。
          const required = Math.min(3 * 2 ** Math.min(remountCount.get(server) ?? 0, 3), 20);
          if (streak < required) continue;
          zeroToolStreak.set(server, 0);
          remountCount.set(server, (remountCount.get(server) ?? 0) + 1);
          try { await entry.fiber.dispose(); }
          catch (error) { ctx.logger?.warn?.(`[linktool] MCP watchdog: dispose failed for ${server}: ${error instanceof Error ? error.message : error}`); }
          entry.fiber = ctx.plugin(McpClient, entry.config);
          ctx.logger?.warn?.(`[linktool] MCP watchdog: server ${server} had no registered tools, remounted mcp-client for a fresh reconnect budget`);
        }
      } catch (error) {
        ctx.logger?.warn?.(`[linktool] MCP watchdog: unexpected error: ${error instanceof Error ? error.message : error}`);
      } finally { watchdogBusy = false; }
    };
    const watchdogTimer = setInterval(() => void watchdog(), 60_000);
    watchdogTimer.unref?.();
    ctx.effect(() => () => clearInterval(watchdogTimer), 'linktool:mcp-watchdog');
  }
}
