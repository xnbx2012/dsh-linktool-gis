import { existsSync, rmSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { expandPaths, childEnvironment } from './paths.js';
import { packageRoot, readJson } from './catalog.js';
import { engineSwitchesFile } from './engines.js';

/**
 * 裸命令名 → 候选绝对路径。GUI 宿主（桌面端从资源管理器/快捷方式启动）可能带着
 * 安装 uv/node 之前的陈旧 PATH，MCP server 以裸名 spawn 时 ENOENT，所有 mcp__
 * 工具零注册且不自动重试——表现为"偶尔丢失 MCP 连接"。这里把常见安装位置
 * （uv 官方安装器 ~/.local/bin、cargo、npm 全局目录等）穷举为绝对路径，
 * 找到即用绝对路径启动，找不到再退回裸名交给 PATH。
 */
const commandCandidates = (command: string): string[] => {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
  const win = process.platform === 'win32';
  const npmGlobal = process.env.APPDATA ? join(process.env.APPDATA, 'npm') : '';
  const appDataNpm = (name: string) => (npmGlobal ? [join(npmGlobal, name + (win ? '.cmd' : ''))] : []);
  switch (command) {
    case 'uv':
    case 'uvx':
      return [
        join(home, '.local', 'bin', command + (win ? '.exe' : '')),
        join(home, '.cargo', 'bin', command + (win ? '.exe' : '')),
        ...(win ? [] : ['/usr/local/bin/' + command, '/usr/bin/' + command, '/opt/homebrew/bin/' + command]),
      ];
    case 'npx':
    case 'npm':
      return [...appDataNpm(command), ...(win ? [] : ['/usr/local/bin/' + command, '/usr/bin/' + command, '/opt/homebrew/bin/' + command])];
    case 'node':
      return [...(win && process.env.ProgramFiles ? [join(process.env.ProgramFiles, 'nodejs', 'node.exe')] : []), ...(win ? [] : ['/usr/local/bin/node', '/usr/bin/node'])];
    default:
      return [];
  }
};

/** 把裸命令名解析为绝对路径；已含路径分隔符的命令原样返回。 */
export function resolveCommandPath(command: string): string {
  if (!command || /[/\\]/.test(command)) return command;
  const tried = new Set<string>();
  const dirs = (process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const candidate of commandCandidates(command)) {
    if (existsSync(candidate)) return candidate;
  }
  for (const dir of dirs) {
    for (const ext of exts) {
      const path = join(dir, command + ext);
      if (tried.has(path)) continue;
      tried.add(path);
      if (existsSync(path)) return path;
    }
  }
  return command;
}

export interface McpConfig { type?: string; command?: string; args?: string[]; env?: Record<string, string>; cwd?: string; url?: string; headers?: Record<string, string> }
/**
 * `uv run --with pkg` 静默复用已存在的 UV_PROJECT_ENVIRONMENT venv，不补装
 * --with 覆盖层：陈旧 venv（旧版本插件创建、缺 mcp 模块）会让 MCP server
 * 启动即 ModuleNotFoundError，所有 mcp__ 工具零注册。挂载时探测缓存 venv，
 * 缺少必需模块则删除缓存（纯 .runtime 缓存，uv 下次启动自动重建）。
 */
function repairUvEnv(envPath: string, requiredModules: string[]): void {
  if (!existsSync(envPath) || !requiredModules.length) return;
  const sitePackages = [join(envPath, 'Lib', 'site-packages'), join(envPath, 'lib', 'site-packages')];
  try {
    const libDir = join(envPath, 'lib');
    if (existsSync(libDir)) for (const entry of readdirSync(libDir)) if (/^python\d+\.\d+$/.test(entry)) sitePackages.push(join(libDir, entry, 'site-packages'));
  } catch { /* unreadable cache dir counts as broken */ }
  const has = (mod: string): boolean => sitePackages.some(dir => existsSync(join(dir, mod)));
  if (requiredModules.some(mod => !has(mod))) {
    try { rmSync(envPath, { recursive: true, force: true }); } catch { /* in-use venv: next clean shutdown repairs it */ }
  }
}
/** --with 包名 → 缓存 venv 必需的顶层模块；uv overlay 复用陈旧 venv 的自愈探针。 */
const uvEnvRequiredModules = (args: readonly string[]): string[] => {
  const required: string[] = [];
  for (let i = 0; i < args.length; i++) if (args[i] === '--with') {
    const spec = args[i + 1] ?? '';
    const name = /^[A-Za-z0-9_.-]+/.exec(spec)?.[0] ?? '';
    if (name === 'mcp') required.push('mcp');
    else if (name === 'pymupdf') required.push('fitz');
  }
  return required;
};
/** Return native dsh-mcp-client configuration with every path already resolved. */
export function resolveMcp(server: string, original: McpConfig, projectDir = process.cwd()): Record<string, unknown> {
  const relocate = (value: string) => expandPaths(value, projectDir, true);
  const env = Object.fromEntries(Object.entries(original.env ?? {}).map(([k, v]) => [k, relocate(v)]));
  for (const key of Object.keys(env)) if (process.env[key] !== undefined) env[key] = process.env[key]!;
  const common = { serverName: server, toolCallTimeoutMs: 600000, failOnStartupError: false };
  if (original.type === 'streamable-http') return { ...common, transport: 'streamable-http', url: relocate(process.env.LINKTOOL_MEMORY_URL ?? original.url!), headers: Object.fromEntries(Object.entries(original.headers ?? {}).map(([k, v]) => [k, relocate(k.toLowerCase() === 'authorization' ? process.env.LINKTOOL_MEMORY_AUTHORIZATION ?? v : v)])) };
  let command = relocate(original.command!); let args = (original.args ?? []).map(relocate);
  args = args.map(arg => arg === 'mcp[cli]' ? 'mcp[cli]>=1.26,<2' : arg);
  if (command === 'npx' && args[0] !== '-y' && args[0] !== '--yes') args.unshift('-y');
  let cwd = original.cwd ? relocate(original.cwd) : projectDir;
  // Replace the Windows wrapper with its equivalent uv invocation; avoid cmd quoting and stale venvs.
  if (/[/\\]knowledge-db-mcp[/\\]run\.bat$/i.test(command)) { cwd = dirname(command); command = 'uv'; args = ['run', 'python', join(cwd, 'main.py')]; }
  const script = args.find(a => a.endsWith('.py') && existsSync(a));
  if (script && existsSync(join(dirname(script), 'pyproject.toml')) && command === 'uv' && args[0] === 'run') {
    cwd = dirname(script); args = ['run', '--project', cwd, ...args.slice(1)];
  }
  else if (command === 'uv' && args[0] === 'run') args = ['run', '--no-project', ...args.slice(1)];
  // Bare-name comparisons are complete; only then pin the absolute executable path (GUI host PATH may be stale).
  command = resolveCommandPath(command);
  return {
    ...common,
    transport: 'stdio',
    command, args, cwd,
    env: {
      ...childEnvironment(projectDir),
      ...env,
      UV_PROJECT_ENVIRONMENT: (envPath => { repairUvEnv(envPath, uvEnvRequiredModules(args)); return envPath; })(join(packageRoot, '.runtime', 'mcp', server)),
      // 五引擎开关文件：适配层随设置页 volatile 写入实时落盘，MCP 每次调用读取。
      // color-style 需要同一份开关来选择制图后端（ArcGIS Pro 优先，QGIS 兜底）。
      ...(['arcgis-mcp-server', 'color-style'].includes(server) ? { LINKTOOL_ENGINE_SWITCHES: engineSwitchesFile() } : {}),
    },
  };
}
export function resolvedServers(projectDir = process.cwd()): Record<string, Record<string, unknown>> {
  const original = readJson<Record<string, McpConfig>>(join(packageRoot, 'config/mcp.json'));
  return Object.fromEntries(Object.entries(original).map(([name, config]) => [name, resolveMcp(name, config, projectDir)]));
}
