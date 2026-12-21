import { describe, expect, it } from 'vitest'
import { applyProviderOrderToLlm } from '../../src/provider-order-sync.js'

/**
 * `applyProviderOrderToLlm` —— 把供应商拖拽序同步到宿主 `ctx.llm` 的适配器顺序。
 *
 * ## 本文件为什么把「异常安全」当第一等公民
 *
 * 这个功能的初版用 `adapters.clear()` + 重建，用户 2026-12-18 要求回退，理由正是
 * 爆炸半径：`clear()` 成功而 `set()` 中途抛错 ⇒ **Map 已空** ⇒ 模型选择器彻底
 * 不可用。现版本改成「不用 clear 的重排 + 原生 Map 判据 + 失败回滚」，
 * 本文件用**逐条断言内容不变**的方式把这条性质钉死：
 *
 * > 无论输入多荒谬、宿主实现怎么变，函数返回 `false` 时 **Map 必须一字不改**。
 */

/** 造一份宿主形态的 adapters Map。 */
function makeAdapters(ids: string[]): Map<string, { provider: { id: string, name: string } }> {
  return new Map(ids.map((id) => [id, { provider: { id, name: id } }]))
}

/** 宿主 `listProviders()` 的等价实现（顺序 = Map 插入序）。 */
function listIds(adapters: Map<string, unknown>): string[] {
  return [...adapters.keys()]
}

describe('applyProviderOrderToLlm：基本重排', () => {
  it('按 order 重排 adapters，listProviders() 随之改变', () => {
    const adapters = makeAdapters(['a', 'b', 'c'])
    const llm = { adapters }
    expect(listIds(adapters)).toEqual(['a', 'b', 'c'])

    const changed = applyProviderOrderToLlm(llm, ['c', 'a', 'b'])
    expect(changed).toBe(true)
    expect(listIds(adapters)).toEqual(['c', 'a', 'b'])
  })

  it('order 只列部分 id：未列出的保持原相对顺序排在其后（稳定）', () => {
    const adapters = makeAdapters(['a', 'b', 'c', 'd'])
    applyProviderOrderToLlm({ adapters }, ['c', 'a'])
    expect(listIds(adapters)).toEqual(['c', 'a', 'b', 'd'])
  })

  it('order 里不认识的 id 被忽略（不丢宿主自己的 provider）', () => {
    const adapters = makeAdapters(['a', 'b', 'deepseek-account'])
    applyProviderOrderToLlm({ adapters }, ['b', 'not-registered', 'a'])
    expect(listIds(adapters)).toEqual(['b', 'a', 'deepseek-account'])
  })

  it('已经是目标顺序时返回 false，且不动 Map（调用方据此跳过广播）', () => {
    const adapters = makeAdapters(['a', 'b', 'c'])
    expect(applyProviderOrderToLlm({ adapters }, ['a', 'b', 'c'])).toBe(false)
    expect(listIds(adapters)).toEqual(['a', 'b', 'c'])
  })

  it('保留每个 adapter registration 的原值（重排不重建对象）', () => {
    const adapters = makeAdapters(['a', 'b'])
    const regA = adapters.get('a')
    applyProviderOrderToLlm({ adapters }, ['b', 'a'])
    expect(adapters.get('a')).toBe(regA)
    expect(adapters.size).toBe(2)
  })
})

describe('applyProviderOrderToLlm：无操作输入', () => {
  it('order 为空 / null / undefined = 未自定义 ⇒ 不动任何东西', () => {
    const adapters = makeAdapters(['a', 'b', 'c'])
    const llm = { adapters }
    expect(applyProviderOrderToLlm(llm, [])).toBe(false)
    expect(applyProviderOrderToLlm(llm, null)).toBe(false)
    expect(applyProviderOrderToLlm(llm, undefined)).toBe(false)
    expect(listIds(adapters)).toEqual(['a', 'b', 'c'])
  })

  it('order 与当前注册的 id 完全不重叠 ⇒ 返回 false 且不动', () => {
    const adapters = makeAdapters(['a', 'b'])
    expect(applyProviderOrderToLlm({ adapters }, ['x', 'y'])).toBe(false)
    expect(listIds(adapters)).toEqual(['a', 'b'])
  })

  it('llm 为 undefined / 非对象 / 没有 adapters Map ⇒ 安全返回 false，不抛错', () => {
    expect(applyProviderOrderToLlm(undefined, ['a'])).toBe(false)
    expect(applyProviderOrderToLlm(null, ['a'])).toBe(false)
    expect(applyProviderOrderToLlm('oops', ['a'])).toBe(false)
    expect(applyProviderOrderToLlm({}, ['a'])).toBe(false)
    expect(applyProviderOrderToLlm({ adapters: [] }, ['a'])).toBe(false)
    expect(applyProviderOrderToLlm({ adapters: new Map() }, ['a'])).toBe(false)
    expect(applyProviderOrderToLlm({ adapters: new Set(['a']) }, ['a'])).toBe(false)
  })
})

describe('applyProviderOrderToLlm：异常安全（本功能曾经的事故形态）', () => {
  /**
   * ★★★ 这条是本文件**最重要**的一条。
   *
   * 初版用 `clear()` + 重建 ⇒ 子类覆写 `set` 抛错时，Map 被清空、**模型选择器
   * 彻底不可用**（实测剩余条目数 = 0，用户据此要求回退整个功能）。
   *
   * 现版本用 `Object.getPrototypeOf(x) === Map.prototype` 把子类**整个排除**在外
   * ⇒ 根本不进入重排逻辑 ⇒ 内容必然一字不改。
   */
  it('★★★ adapters 是覆写了 set 的子类 ⇒ 直接跳过，绝不进入重排（防清空选择器）', () => {
    class Guarded extends Map<string, unknown> {
      constructor(entries: Array<[string, unknown]>) {
        super()
        for (const [k, v] of entries) super.set(k, v)
      }

      override set(key: string, value: unknown): this {
        throw new Error('host validation failed')
      }
    }
    const guarded = new Guarded([['a', {}], ['b', {}], ['c', {}]])
    const before = [...guarded.keys()]

    let threw = false
    let changed = true
    try {
      changed = applyProviderOrderToLlm({ adapters: guarded }, ['c', 'a', 'b'])
    } catch {
      threw = true
    }

    expect(threw, '不得抛错（顺序只是展示偏好，不能拖垮插件）').toBe(false)
    expect(changed, '子类必须被跳过（返回 false）').toBe(false)
    expect([...guarded.keys()], '★★★ 子类 Map 的内容必须一字不改').toEqual(before)
    expect(guarded.size, '★★★ 绝不能被清空').toBe(3)
  })

  it('★★ 普通 Map 子类（未覆写）同样被跳过 —— 只认原生 Map', () => {
    class Sub extends Map<string, unknown> {}
    const sub = new Sub([['a', {}], ['b', {}]])
    const before = [...sub.keys()]
    let changed = true
    let threw = false
    try {
      changed = applyProviderOrderToLlm({ adapters: sub }, ['b', 'a'])
    } catch {
      threw = true
    }
    expect(threw).toBe(false)
    expect(changed, '子类一律跳过（宿主换实现时宁可不动）').toBe(false)
    expect([...sub.keys()]).toEqual(before)
  })

  it('★★ 原生 Map：重排后 size 与键集合必须完全不变（只换顺序，不增删）', () => {
    const adapters = makeAdapters(['a', 'b', 'c', 'd'])
    const beforeKeys = new Set(adapters.keys())
    applyProviderOrderToLlm({ adapters }, ['d', 'c', 'b'])
    expect(adapters.size).toBe(4)
    expect(new Set(adapters.keys())).toEqual(beforeKeys)
    // ⚠️ `order` 只列了 d/c/b，`a` 未列出 ⇒ 按「未列出的保持原相对顺序排在其后」
    //    落到末尾：['d','c','b'] + ['a']。
    expect(listIds(adapters)).toEqual(['d', 'c', 'b', 'a'])
  })

  it('★ 值对象在重排后仍逐个同一引用（不克隆、不丢 registration）', () => {
    const adapters = makeAdapters(['a', 'b', 'c'])
    const before = new Map(adapters)
    applyProviderOrderToLlm({ adapters }, ['c', 'b', 'a'])
    for (const [key, value] of before) {
      expect(adapters.get(key), `${key} 的值引用必须保持不变`).toBe(value)
    }
  })
})
