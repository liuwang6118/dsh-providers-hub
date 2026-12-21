/**
 * `provider.setOrder` RPC 接线：写入顺序后必须同步到宿主 `ctx.llm` 的适配器顺序。
 *
 * 真实缺陷（2026-12-17 用户报障）：在「供应商开关」里拖拽排序后，对话页的
 * 模型选择器分组顺序永远不变。根因是宿主 `buildModelCatalog()` 按
 * `ctx.llm.listProviders()` 的分组顺序渲染（adapters Map 的插入序），
 * 而 `provider.setOrder` 此前只 `pool.setProviderOrder()` 落盘、从未同步给 `ctx.llm`。
 *
 * ⚠️ 与 `provider-order-sync.spec.ts` 的分工：那个文件测**纯逻辑**（含异常安全），
 *    本文件测**接线**（RPC 端点真的调了它、且顺序真的变、并广播）。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { JET_HUB_API_PATH, registerJetHubRpc } from '../../src/jet-hub-rpc.js'

/** 全部 auth 实例的空白替身：本组用例只驱动不读 auth 的 `provider.setOrder` 端点。 */
function authsStub(): never {
  const blank = () => ({} as never)
  return {
    codearts: blank(), buddy: blank(), workbuddy: blank(), lobsterai: blank(),
    qoder: blank(), qodercn: blank(), trae: blank(), cline: blank(),
    loomy: blank(), raccoon: blank(), minimax: blank(), zcode: blank(),
    gemini: blank(),
    officeace: {} as never,
  } as never
}

type Handler = (request: Request) => Promise<Response>

function fakeLlm(ids: string[]) {
  const adapters = new Map(ids.map((id) => [id, { provider: { id, name: id } }]))
  return {
    adapters,
    listProviders: () => [...adapters.values()].map((r) => ({ ...r.provider })),
    listModels: async () => [],
  }
}

function registerWithLlm(ids: string[]) {
  let handler: Handler | undefined
  const emitted: string[] = []
  const llm = fakeLlm(ids)
  const order: string[] = []
  const pool = {
    providerOrder: () => [...order],
    setProviderOrder: async (next: string[]) => { order.splice(0, order.length, ...next) },
    listAccounts: async () => [],
  }
  const ctx: Record<string, unknown> = {
    get: (key: string) => key === 'connection'
      ? { fetch: { register: (config: { path: string; fetch: Handler }) => { if (config.path === JET_HUB_API_PATH) handler = config.fetch } } }
      : undefined,
    inject: (_deps: string[], callback: (ctx: unknown) => void) => { callback(ctx) },
    logger: { warn: () => {}, info: () => {}, error: () => {} },
    credentials: { resolve: async () => undefined },
    llm,
    emit: (event: string) => { emitted.push(event) },
  }
  registerJetHubRpc(ctx as never, pool as never, authsStub())
  if (handler === undefined) throw new Error('endpoint handler was not registered')
  const call = async (method: string, payload: unknown) => {
    const response = await handler!(new Request('http://localhost/api/jet-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'rpc-1', method: 'jet-hub',
        payload: { method, payload },
      }),
    }))
    const body = await response.json() as { result: { ok: boolean; value?: unknown; error?: { message: string } } }
    return body.result
  }
  return { call, llm, pool, order, emitted }
}

describe('provider.setOrder → 同步宿主模型选择器顺序', () => {
  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => { vi.useRealTimers() })

  it('★★ 保存顺序后 ctx.llm.listProviders() 按新顺序返回（宿主选择器据此分组）', async () => {
    const { call, llm } = registerWithLlm(['codearts', 'buddy', 'workbuddy', 'trae'])
    expect(llm.listProviders().map((p) => p.id)).toEqual(['codearts', 'buddy', 'workbuddy', 'trae'])

    const result = await call('provider.setOrder', { order: ['trae', 'workbuddy', 'codearts', 'buddy'] })
    expect(result.ok).toBe(true)
    expect(llm.listProviders().map((p) => p.id)).toEqual(['trae', 'workbuddy', 'codearts', 'buddy'])
  })

  it('★★ 顺序真的变化时广播 llm/adapters-updated（让已打开的选择器重读）', async () => {
    const { call, emitted } = registerWithLlm(['a', 'b', 'c'])
    const result = await call('provider.setOrder', { order: ['c', 'a', 'b'] })
    expect(result.ok).toBe(true)
    // broadcastCatalogChanged 走合并窗口，推进定时器后应发出事件
    vi.advanceTimersByTime(1000)
    expect(emitted).toContain('llm/adapters-updated')
  })

  it('顺序未变（幂等）时不广播', async () => {
    const { call, emitted } = registerWithLlm(['a', 'b'])
    const result = await call('provider.setOrder', { order: ['a', 'b'] })
    expect(result.ok).toBe(true)
    vi.advanceTimersByTime(1000)
    expect(emitted).not.toContain('llm/adapters-updated')
  })

  it('★★ 顺序仍然落盘（即使宿主侧同步失败，拖拽本身不能丢）', async () => {
    const { call, order } = registerWithLlm(['a', 'b'])
    const result = await call('provider.setOrder', { order: ['b', 'a'] })
    expect(result.ok).toBe(true)
    expect(order, 'pool.setProviderOrder 必须被调用').toEqual(['b', 'a'])
  })

  it('宿主 llm 没有 adapters（替身/旧版本）时仍成功，不抛错', async () => {
    let handler: Handler | undefined
    const ctx: Record<string, unknown> = {
      get: (key: string) => key === 'connection'
        ? { fetch: { register: (config: { path: string; fetch: Handler }) => { if (config.path === JET_HUB_API_PATH) handler = config.fetch } } }
        : undefined,
      inject: (_deps: string[], callback: (ctx: unknown) => void) => { callback(ctx) },
      logger: { warn: () => {}, info: () => {}, error: () => {} },
      credentials: { resolve: async () => undefined },
      llm: { listProviders: () => [], listModels: async () => [] },
    }
    const pool = { providerOrder: () => [], setProviderOrder: async () => {}, listAccounts: async () => [] }
    registerJetHubRpc(ctx as never, pool as never, authsStub())
    const response = await handler!(new Request('http://localhost/api/jet-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'rpc-1', method: 'jet-hub',
        payload: { method: 'provider.setOrder', payload: { order: ['a'] } },
      }),
    }))
    const body = await response.json() as { result: { ok: boolean } }
    expect(body.result.ok).toBe(true)
  })

  it('★★★ 宿主 adapters 是异常子类时 → 端点仍成功，且绝不清空选择器', async () => {
    // 用户 2026-12-18 要求回退初版的理由：`clear()` 后 `set` 抛错会让 Map 变空。
    // 现版本用「只认原生 Map」把它整个排除 ⇒ 端点不该因此报错、Map 也不该被碰。
    let handler: Handler | undefined
    class Guarded extends Map<string, unknown> {
      constructor(entries: Array<[string, unknown]>) {
        super()
        for (const [k, v] of entries) super.set(k, v)
      }

      override set(): this { throw new Error('host validation failed') }
    }
    const guarded = new Guarded([['a', { provider: { id: 'a' } }], ['b', { provider: { id: 'b' } }]])
    const ctx: Record<string, unknown> = {
      get: (key: string) => key === 'connection'
        ? { fetch: { register: (config: { path: string; fetch: Handler }) => { if (config.path === JET_HUB_API_PATH) handler = config.fetch } } }
        : undefined,
      inject: (_deps: string[], callback: (ctx: unknown) => void) => { callback(ctx) },
      logger: { warn: () => {}, info: () => {}, error: () => {} },
      credentials: { resolve: async () => undefined },
      llm: { adapters: guarded, listProviders: () => [], listModels: async () => [] },
    }
    const pool = { providerOrder: () => [], setProviderOrder: async () => {}, listAccounts: async () => [] }
    registerJetHubRpc(ctx as never, pool as never, authsStub())
    const response = await handler!(new Request('http://localhost/api/jet-hub', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request', rpcId: 'rpc-1', method: 'jet-hub',
        payload: { method: 'provider.setOrder', payload: { order: ['b', 'a'] } },
      }),
    }))
    const body = await response.json() as { result: { ok: boolean } }
    expect(body.result.ok, '同步失败不得让 RPC 报错（顺序只是展示偏好）').toBe(true)
    expect(guarded.size, '★★★ 绝不能被清空').toBe(2)
  })
})
