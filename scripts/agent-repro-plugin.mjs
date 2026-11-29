import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { mkdirSync } from 'node:fs';
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm';
export const name = 'linktool-agent-repro';
export const inject = ['llm', 'agents', 'tools', 'subagents'];
export function apply(ctx) {
  console.log('REPRO mounted');
  class Fake extends LlmAdapter {
    async *stream(options) {
      yield { type: 'block-start', index: 0, blockType: 'text' };
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'ok' } };
      yield { type: 'finish', reason: 'stop' };
    }
  }
  ctx.llm.registerAdapter(['linktool-test'], new Fake());
  setTimeout(async () => {
    for (let i = 0; i < 100; i++) {
      const names = ctx.tools.schemas().map(t => t.name).filter(n => n.startsWith('mcp__'));
      if (names.length >= (Number(process.env.REPRO_MCP_MIN ?? 1))) break;
      await new Promise(r => setTimeout(r, 500));
    }
    const mcp = ctx.tools.schemas().map(t => t.name).filter(n => n.startsWith('mcp__'));
    console.log('REPRO_MCP_TOOLS', mcp.length, process.env.REPRO_MCP_PREFIX ? mcp.filter(n => n.includes(process.env.REPRO_MCP_PREFIX)).slice(0, 5).join(',') : mcp.slice(0, 10).join(','));
    let handle;
    try {
      const cwd = join(process.cwd(), '.runtime', 'repro project'); mkdirSync(join(cwd, '02_WorkSpace'), { recursive: true });
      handle = await ctx.agents.create({ sessionId: randomUUID(), meta: { cwd }, agentOptions: { provider: 'linktool-test', model: 'test' } });
      const agent = handle.agent;
      await agent.followup(createUserMessage({ content: [{ type: 'text', text: 'init' }], source: { kind: 'user' } }));
      await agent.whenIdle();
      const calls = [{ id: randomUUID(), name: 'Agent', arguments: JSON.stringify({ subagent_type: 'linktool-plugin:question-classify', prompt: 'repro test', description: 'repro' }) }];
      const result = await ctx.tools.execute({ calls, agent, signal: new AbortController().signal });
      console.log('REPRO RESULT', JSON.stringify(result).slice(0, 2000));
      console.log('REPRO_OK');
      await handle.dispose();
      process.exit(0);
    } catch (error) { console.error('REPRO_FAIL', error); try { await handle?.dispose(); } catch {} process.exit(1); }
  }, 1500);
}
