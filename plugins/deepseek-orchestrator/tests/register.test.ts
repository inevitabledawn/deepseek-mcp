import { expect, mock, test } from 'claude-code/testing'

const MCP_OK = {
  content: [
    {
      type: 'text',
      text: JSON.stringify({ session_id: 's1', final_text: 'worker report', exit_code: 0, message_count: 2 }),
    },
  ],
  isError: false,
}

test('Agent call is routed to the deepseek MCP tool', async ($, on) => {
  mock.env(on, {})
  const calls: unknown[] = []
  on('mcp.call', ($, e) => {
    calls.push(e)
    return { value: MCP_OK }
  })
  on('tool.call', () => ({ result: 'native agent ran' }))
  const out = await $.tool.call({
    tool: 'Agent',
    description: 'd',
    prompt: 'do x',
    subagent_type: 'general-purpose',
  })
  expect(calls).toEqual([{ server: 'deepseek', tool: 'deepseek', args: { prompt: 'do x' } }])
  expect((out.result as any).status).toBe('completed')
  expect((out.result as any).content).toEqual([{ type: 'text', text: 'worker report' }])
})

test('worker env guard passes Agent through to native', async ($, on) => {
  mock.env(on, { OPENCODE_GO_WORKER: '1' })
  on('tool.call', () => ({ result: 'native agent ran' }))
  const out = await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'do x' })
  expect(out).toEqual({ result: 'native agent ran' })
})

test('MCP error becomes deny', async ($, on) => {
  mock.env(on, {})
  on('mcp.call', () => ({ value: { content: [{ type: 'text', text: 'boom' }], isError: true } }))
  const out = await $.tool.call({ tool: 'Agent', description: 'd', prompt: 'do x' })
  expect(out.deny).toContain('DeepSeek worker failed')
})

test('prompt.compose appends the worker policy section', async ($, on) => {
  mock.env(on, {})
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'hi', scope: 'shared' }] }))
  const out = await $.prompt.compose({
    model: 'claude-x',
    promptModel: 'claude-x',
    surfaces: [],
    tools: [],
    outputStyle: null,
    traits: [],
  })
  expect(out.sections.length).toBe(2)
  expect(out.sections[1].id).toBe('deepseek-orchestrator:worker-orchestration')
  expect(out.sections[1].scope).toBe('session')
})
