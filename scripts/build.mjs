import { build } from 'esbuild';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { join, resolve, dirname, isAbsolute } from 'node:path';

// 本机安全策略禁止进程读取工作区外目录（如 C:\Users），而 esbuild 内置解析对每个
// 路径向上枚举祖先目录直至盘根，构建必然中断。此插件把解析完全限制在本地：入口与
// 相对导入直接映射为绝对文件路径（含 .js→.ts 与 index 解析），其余一律 external，
// 与默认外部列表语义一致，esbuild 不再执行祖先目录扫描。
const isFile = p => statSync(p, { throwIfNoEntry: false })?.isFile() ?? false;
const localFile = p => {
  if (isFile(p)) return p;
  // NodeNext 风格的 ./x.js 导入映射到同名的 .ts/.tsx 源文件（esbuild 默认行为）。
  if (p.endsWith('.js') || p.endsWith('.mjs')) {
    const stripped = p.replace(/\.(js|mjs)$/, '');
    for (const ext of ['.ts', '.tsx']) if (isFile(stripped + ext)) return stripped + ext;
  }
  for (const ext of ['.ts', '.tsx', '.js', '.mjs']) if (isFile(p + ext)) return p + ext;
  for (const ext of ['.ts', '.tsx']) { const idx = join(p, 'index' + ext); if (isFile(idx)) return idx; }
  return undefined;
};
const resolveLocal = {
  name: 'resolve-local',
  setup(build) {
    build.onResolve({ filter: /.*/ }, args => {
      if (args.kind === 'entry-point') {
        const found = localFile(resolve(args.path));
        if (found) return { path: found, namespace: 'file' };
        throw new Error(`entry not found: ${args.path}`);
      }
      if (args.path.startsWith('.') || isAbsolute(args.path)) {
        const base = args.importer ? dirname(args.importer) : process.cwd();
        const found = localFile(resolve(base, args.path));
        if (found) return { path: found, namespace: 'file' };
        throw new Error(`could not resolve ${args.path} from ${args.importer}`);
      }
      return { external: true };
    });
  },
};

await build({ entryPoints: ['src/index.ts', 'src/catalog.ts', 'src/tools.ts', 'src/hooks.ts', 'src/workflow.ts', 'src/paths.ts', 'src/mcp.ts', 'src/guard.ts'], outdir: 'lib', bundle: true, format: 'esm', platform: 'node', target: 'node22', sourcemap: true, external: ['@deepseek-ai/*', 'typescript'], plugins: [resolveLocal], banner: { js: "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);" } });
// Browser bundle: classic-script CJS factory under window.__ModuleLoader__, with
// every platform seed word kept external (react, cordis, slots, primitives, store).
await build({ entryPoints: ['client/settings-page.tsx'], outfile: 'lib/client.js', bundle: true, format: 'cjs', platform: 'browser', target: 'es2022', jsx: 'automatic', sourcemap: true, external: ['react', 'react/jsx-runtime', 'react-dom', '@deepseek-ai/*'], plugins: [resolveLocal], logLevel: 'silent' });
const body = readFileSync('lib/client.js', 'utf8');
// esbuild emits ESM-style imports when external; convert to the module-table require shape.
const lines = body.split('\n');
const imports = lines.filter(l => /^import\s/.test(l));
const rest = lines.filter(l => !/^import\s/.test(l)).join('\n');
const requireLines = imports.map(line => {
  const match = /import\s+(?:(\w+)\s*,\s*)?(?:(\{[^}]*\})|\*\s+as\s+(\w+)|(\w+))?\s*from\s*['"]([^'"]+)['"];?/.exec(line);
  if (!match) throw new Error('client bundle: unsupported import line: ' + line);
  const [, defaultName, named, star, bare, source] = match;
  const specs = [`let __client_import = require(${JSON.stringify(source)});`];
  if (defaultName || star) specs.push(`let ${defaultName ?? star} = __client_import;`);
  if (named) specs.push(`let ${named} = __client_import;`);
  if (bare) specs.push(`let ${bare} = __client_import;`);
  return specs.join('\n');
});
const banner = `window.__ModuleLoader__.load({\n\tid: "@linktool/dsh-plugin",\n\tfactory: (require) => {\n\t\tvar module = { exports: {} };\n\t\tvar exports = module.exports;\n\t\tObject.defineProperty(exports, Symbol.toStringTag, { value: "Module" });\n`;
const footer = `\n\t\treturn { apply: module.exports.apply, inject: module.exports.inject };\n\t}\n});\n//# sourceMappingURL=client.js.map`;
writeFileSync('lib/client.js', banner + (requireLines.length ? requireLines.join('\n') + '\n' : '') + rest + footer);
console.log('Built lib/index.js and lib/client.js for dsh 0.2.1-rc.5');
