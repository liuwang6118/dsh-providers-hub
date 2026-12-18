/**
 * `applyProviderOrderToLlm` —— 把供应商拖拽序同步到宿主 `ctx.llm` 的适配器注册顺序。
 *
 * 真实缺陷（2026-12-17 用户报障）：在「供应商开关」里拖拽排序后，对话页的
 * 模型选择器分组顺序永远不变。根因是宿主 `buildModelCatalog()` 按
 * `ctx.llm.listProviders()` 的分组顺序渲染，而那是 adapters Map 的插入顺序
 *（= 插件 `apply()` 里 registerAdapter 的声明序）—— 插件从未把 `providerOrder`
 * 同步过去。
 */

import { describe, it, expect } from 'vitest'
import { applyProviderOrderToLlm } from '../../src/provider-order-sync.js'

function fakeLlm(ids: string[]) {
  // 复刻 dsh-llm 的 adapters：Map<id, registration>，listProviders 按插入序返回。
  const adapters = new Map(ids.map((id) => [id, { provider: { id, name: id } }]))
  return {
    adapters,
    listProviders: () => [...adapters.values()].map((r) => ({ ...r.provider })),
  }
}

describe('applyProviderOrderToLlm', () => {
  it('按 order 重排 adapters，listProviders() 随之改变', () => {
    const llm = fakeLlm(['a', 'b', 'c'])
    expect(llm.listProviders().map((p) => p.id)).toEqual(['a', 'b', 'c'])

    const changed = applyProviderOrderToLlm(llm, ['c', 'a', 'b'])

    expect(changed).toBe(true)
    expect(llm.listProviders().map((p) => p.id)).toEqual(['c', 'a', 'b'])
  })

  it('order 只列部分 id：未列出的保持原相对顺序排在其后（稳定）', () => {
    const llm = fakeLlm(['a', 'b', 'c', 'd'])
    applyProviderOrderToLlm(llm, ['c', 'a'])
    expect(llm.listProviders().map((p) => p.id)).toEqual(['c', 'a', 'b', 'd'])
  })

  it('order 里不认识的 id 被忽略（不丢宿主自己的 provider）', () => {
    const llm = fakeLlm(['a', 'b', 'deepseek-account'])
    applyProviderOrderToLlm(llm, ['b', 'not-registered', 'a'])
    expect(llm.listProviders().map((p) => p.id)).toEqual(['b', 'a', 'deepseek-account'])
  })

  it('已经是目标顺序时返回 false（调用方据此决定是否广播）', () => {
    const llm = fakeLlm(['a', 'b', 'c'])
    expect(applyProviderOrderToLlm(llm, ['a', 'b', 'c'])).toBe(false)
  })

  it('order 为空 / null / undefined = 未自定义 ⇒ 不动任何东西', () => {
    const llm = fakeLlm(['a', 'b', 'c'])
    expect(applyProviderOrderToLlm(llm, [])).toBe(false)
    expect(applyProviderOrderToLlm(llm, null)).toBe(false)
    expect(applyProviderOrderToLlm(llm, undefined)).toBe(false)
    expect(llm.listProviders().map((p) => p.id)).toEqual(['a', 'b', 'c'])
  })

  it('order 与当前注册的 id 完全不重叠 ⇒ 返回 false 且不动', () => {
    const llm = fakeLlm(['a', 'b'])
    expect(applyProviderOrderToLlm(llm, ['x', 'y'])).toBe(false)
    expect(llm.listProviders().map((p) => p.id)).toEqual(['a', 'b'])
  })

  it('llm 为 undefined / 非对象 / 没有 adapters Map ⇒ 安全返回 false，不抛错', () => {
    expect(applyProviderOrderToLlm(undefined, ['a'])).toBe(false)
    expect(applyProviderOrderToLlm(null, ['a'])).toBe(false)
    expect(applyProviderOrderToLlm('oops', ['a'])).toBe(false)
    expect(applyProviderOrderToLlm({}, ['a'])).toBe(false)
    expect(applyProviderOrderToLlm({ adapters: [] }, ['a'])).toBe(false)
    expect(applyProviderOrderToLlm({ adapters: new Map() }, ['a'])).toBe(false)
  })

  it('保留每个适配器 registration 的原值（重排不重建对象）', () => {
    const llm = fakeLlm(['a', 'b'])
    const regA = llm.adapters.get('a')
    applyProviderOrderToLlm(llm, ['b', 'a'])
    expect(llm.adapters.get('a')).toBe(regA)
  })
})
