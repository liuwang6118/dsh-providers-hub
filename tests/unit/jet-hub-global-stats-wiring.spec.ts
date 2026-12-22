import { describe, expect, it, vi } from 'vitest'

/**
 * 全局统计带的**接线层行为级**守卫（2026-11-13 对抗审计 P2）。
 *
 * ## 为什么必须再写一个文件（`jet-hub-global-stats.spec.ts` 不够）
 *
 * 那个文件的 10 条 `it` **全是源码文本断言**（`source.slice` + 正则 / `toContain`）。
 * 对抗审计实测：在 `for (const list of balances)` 之前加一句 `if (false) {`，
 * 整段聚合变成**死代码**，而 **10 条用例全部仍然全绿** —— 字面量还在，行为已经没了。
 * 这与本仓库登记过的两次事故同型（`notice-shape` 的 41 条假绿、`model-center-panel`
 * 的循环指认）。
 *
 * ## 判据打在哪
 *
 * 真渲染 `JetHubPage({ rpcCall })`（`react` 用替身），拿渲染期登记下来的
 * `useCallback` 回调**真的调用** `loadGlobalStats`，喂一份受控的上游数据，
 * 然后断言**它写进 state 的那个对象**的三个字段。
 *
 * 于是「聚合整段被 `if (false)` 包住」「`totalCredits +=` 挪到别的分支」
 * 「`partial` 忘了置位」这类改动**无处可逃** —— 只要最终算出的数字变了，这里就红。
 *
 * ## 数据设计（故意让每个判据都能单独打红）
 *
 * | 账号 | `balance.total` | 包 | 期望 |
 * |---|---|---|---|
 * | A | 100 | `{total: 500, active: true}` | 总 +500 / 剩余 +100 |
 * | B | 200 | `{total: 900, active: false}` | 总 **+0**（失效包不算）/ 剩余 +200 |
 * | C | 300 | `{total: 400, totalKnown: false}` | 总 **+0**（假分母不算）/ 剩余 +300 |
 * | D | `null`（读失败） | — | `creditsPartial = true` |
 *
 * ⚠️ 三个包的总 `total` 分别是 500 / 900 / 400，**两两不同且都不等于 0**
 * —— 任何「取错字段」「漏判一个条件」都会让断言里的数字变，不会恰好撞上。
 */

/** hook 槽位：每次「渲染」重置，模拟一次组件挂载。 */
let hooks: unknown[] = []
let cursor = 0
/** 本次渲染期间被 `useState` setter 写过的值（按写入顺序）。 */
let writes: Array<{ index: number; value: unknown }> = []
/** 本次渲染期间传进 `useCallback` 的回调（用于真实调用、观察写入形态）。 */
let callbacks: unknown[] = []

function slot<T>(initial: T | (() => T)): { v: T } {
  const key = cursor++
  if (!(key in hooks)) {
    hooks[key] = { v: typeof initial === 'function' ? (initial as () => T)() : initial }
  }
  return hooks[key] as { v: T }
}

const reactStub = {
  useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
    const s = slot(initial)
    const index = cursor - 1
    return [
      s.v,
      (next) => {
        s.v = typeof next === 'function' ? (next as (prev: T) => T)(s.v) : next
        writes.push({ index, value: s.v })
      },
    ]
  },
  useRef<T>(initial: T) {
    // ⚠️ 组件里读的是 `ref.current`（不是 `.v`）—— 少这一个字段会让「按序号丢弃
    //    过期响应」的闸门恒真（2026-11-09 实测过的替身缺陷）。
    const s = slot(initial) as { v: T; current?: T }
    if (!('current' in s)) s.current = s.v
    return s as unknown as { current: T }
  },
  useEffect() {},
  useLayoutEffect() {},
  useCallback<T>(fn: T): T {
    // ⚠️ 真实 React 在调用本函数**之前**就求值了 deps（这正是 TDZ 会炸的原因），
    //    故这里不读 deps 参数 —— 与 `jet-hub-tdz.spec.ts` 同款。
    callbacks.push(fn)
    return fn
  },
  useMemo<T>(fn: () => T): T {
    return fn()
  },
  createElement(type: unknown, props: unknown, ...children: unknown[]) {
    void type
    void props
    void children
    return null
  },
  Fragment: 'Fragment',
  StrictMode: 'StrictMode',
  Component: class {},
}

vi.mock('react', () => reactStub)

/** 一次「渲染」：重置槽位与写入记录。 */
function resetRender(): void {
  hooks = []
  cursor = 0
  writes = []
  callbacks = []
}

/**
 * 统计对象形状。
 *
 * ⚠️ 2026-12-21 起积分**按单位分桶**（`totalByUnit` / `remainingByUnit`），
 * 不再是 `totalCredits` / `remainingCredits` 两个标量 —— 跨量纲求和会把
 * DevEco/ZCode 的 token 当积分加进去（用户报障：总积分 100,002,821 里 1 亿是 token）。
 */
type UnitBuckets = { credit: number; token: number }

type Stats = {
  accounts: number
  totalByUnit: UnitBuckets | null
  remainingByUnit: UnitBuckets | null
  creditsLoading: boolean
  creditsPartial: boolean
  /** ⚠️ 2026-12-22：`totalUnknown` 已被 `totalEstimated` 取代（不再整格退化）。 */
  totalEstimated?: boolean
  estimatedProviders?: number
}

/**
 * 真渲染 `JetHubPage`，然后**真的调用** `loadGlobalStats`，返回它最后一次写进
 * state 的统计对象。
 *
 * ⚠️ 为什么用「把每个 `useCallback` 都调一遍」而不是按名字取：
 *    `loadGlobalStats` 是组件内部的 `const`，模块外拿不到。
 *    ⚠️ 被误调的回调最多是不做事或抛错 —— 抛错**不算失败**（那是别的回调），
 *       但**写进 state 的对象**只可能来自 `setGlobalStats`（唯一写 `totalCredits` 的）。
 */
async function runGlobalStats(
  rpcCall: (method: string, payload?: unknown) => Promise<unknown>,
): Promise<Stats[]> {
  resetRender()
  const mod = await import('../../plugin-src/client/jet-hub.js')
  // 模块必须能加载（否则下面全是假绿）。
  expect(typeof mod.JetHubPage).toBe('function')
  mod.JetHubPage({ rpcCall })

  const seen: Stats[] = []
  for (const cb of callbacks) {
    if (typeof cb !== 'function') continue
    let out: unknown
    try {
      out = (cb as () => unknown)()
    } catch {
      continue
    }
    if (out !== null && typeof out === 'object' && typeof (out as Promise<unknown>).then === 'function') {
      try {
        await out
      } catch {
        /* 别的异步回调失败与统计带无关 */
      }
    }
  }
  for (const w of writes) {
    const v = w.value as Record<string, unknown> | null
    if (v !== null && typeof v === 'object' && 'totalByUnit' in v) seen.push(v as Stats)
  }
  return seen
}

/** 受控上游：三个渠道各给一份设计好的数据（见文件头表格）。 */
function makeRpc(overrides: Record<string, unknown> = {}) {
  return async (method: string, payload?: unknown): Promise<unknown> => {
    const provider = (payload as { provider?: string } | undefined)?.provider ?? ''
    if (method === 'account.list') {
      const count = provider === 'codearts' ? 2 : provider === 'buddy' ? 1 : 0
      return { accounts: Array.from({ length: count }, (_, i) => ({ id: `${provider}-${i}` })) }
    }
    if (method === 'credits.balances') {
      if (provider in overrides) {
        const v = overrides[provider]
        if (v instanceof Error) throw v
        return { accounts: v }
      }
      if (provider === 'codearts') {
        return {
          accounts: [
            { id: 'codearts-0', balance: { total: 100, packages: [{ total: 500, active: true, remaining: 100, unit: 'credit' }] } },
            { id: 'codearts-1', balance: { total: 200, packages: [{ total: 900, active: false, remaining: 200, unit: 'credit' }] } },
          ],
        }
      }
      if (provider === 'buddy') {
        return {
          accounts: [
            { id: 'buddy-0', balance: { total: 300, packages: [{ total: 400, totalKnown: false, remaining: 300, unit: 'credit' }] } },
          ],
        }
      }
      return { accounts: [] }
    }
    return {}
  }
}

describe('全局统计带（行为级）', () => {
  it('能真实渲染并真的写出统计对象（防止「加载失败」被当成通过）', async () => {
    const stats = await runGlobalStats(makeRpc())
    expect(stats.length, '没有任何 setGlobalStats 写入 ⇒ 探针本身失效').toBeGreaterThan(0)
    // 两段式：第一段分桶为 null（loading），第二段落定。
    expect(stats[0].creditsLoading).toBe(true)
    expect(stats[0].totalByUnit).toBeNull()
    expect(stats[stats.length - 1].creditsLoading).toBe(false)
  })

  it('★★★ 真实聚合：总积分只算「有效」的包（失效包不算；估算口径照算）', async () => {
    const stats = await runGlobalStats(makeRpc())
    const last = stats[stats.length - 1]
    // 500（A 有效且可知）+ 0（B 失效）+ 400（C 有效但 totalKnown:false ⇒ 2026-12-22 起照算）
    // ⚠️ 三包 total 是 500 / 900 / 400，任何「取错字段」「漏判条件」都会变数。
    expect(
      last.totalByUnit.credit,
      '总积分必须是 900 = 500（A 有效且可知）+ 400（C 有效但估算口径）；'
      + '900（B 的 active:false 失效包）不计入',
    ).toBe(900)
  })

  it('★★ 真实聚合：剩余积分 = 各账号 balance.total 之和（读失败的账号不加 0）', async () => {
    const stats = await runGlobalStats(makeRpc())
    const last = stats[stats.length - 1]
    // 100 + 200 + 300（codearts-0 / codearts-1 / buddy-0）
    expect(last.remainingByUnit.credit).toBe(600)
  })

  /**
   * ★★★ **有 `totalKnown:false` 的包时，总量仍要给出数字**（2026-12-22 用户决定）。
   *
   * 旧规则：只要有一个这样的包 ⇒ 置 `totalUnknown` ⇒ 渲染整格退化成 `—`。
   * 报障现场：接入 ModelScope（魔粒 350）后页头「总积分」变成 `—`，剩余积分却正常
   * —— 一个 350 魔粒的账号把 8 个账号的总量全部吃掉了。
   *
   * 新规则：照常计入 + 置 `totalEstimated` + 记下估算渠道数，tooltip 如实说明。
   */
  it('★★★ 有 totalKnown:false 的包 ⇒ 仍给出总量，只标记估算成分（不得再整格变 —）', async () => {
    const stats = await runGlobalStats(makeRpc())
    const last = stats[stats.length - 1]
    // ① 估算标记必须置位（供 tooltip 说明）
    expect(
      last.totalEstimated,
      'buddy-0 的包 totalKnown:false ⇒ 必须置 totalEstimated 让 tooltip 说明估算成分',
    ).toBe(true)
    // ② 去重后的渠道数必须是 1（buddy 一个账号，不是按账号数计）
    expect(
      last.estimatedProviders,
      '估算渠道数必须按 provider 去重（一个账号 1 个渠道，不是 1 个账号）',
    ).toBe(1)
    // ③ **关键**：总量仍有数字，且把估算包算了进去（500 + 400 = 900）
    expect(
      last.totalByUnit.credit,
      '★★★ 估算口径的包必须照常计入 —— 否则又是「总积分变 —」的报障原状',
    ).toBe(900)
    // ④ 反向对照：把那个包改成可知 ⇒ 标记必须消失（否则这个字段就是恒真的死代码）
    const known = await runGlobalStats(makeRpc({
      buddy: [{ id: 'buddy-0', balance: { total: 300, packages: [{ total: 400, active: true }] } }],
    }))
    expect(known[known.length - 1].totalEstimated).toBe(false)
    expect(known[known.length - 1].totalByUnit.credit).toBe(900) // 500 + 400
  })

  /**
   * ★★★ **用户 2026-12-22 报障场景的真实复现**：接入 ModelScope 后总积分变 `—`。
   *
   * 用户截图：总积分 `—`、剩余积分 `5,198.22 积分 · 85.58MToken`、8 个账号。
   * 多出一个「魔粒 350」的 ModelScope 账号（`totalKnown: false`）就让整格归零。
   *
   * ⚠️ 这条用例不可替代：只有真的混入一个 `totalKnown:false` 的包，
   *    「整格退化」与「照常计入」才产生**不同的** `totalByUnit` —— 其余用例两边同值。
   */
  it('★★★ 复现报障：魔粒（totalKnown:false）不得让总积分变成 —', async () => {
    const stats = await runGlobalStats(makeRpc({
      modelscope: [{
        id: 'modelscope-0',
        balance: {
          total: 350,
          packages: [{
            name: '魔粒', total: 350, remaining: 350, used: 0,
            unit: 'credit', active: true, totalKnown: false,
          }],
        },
      }],
      codearts: [
        { id: 'codearts-0', balance: { total: 5198.22, packages: [{ total: 5198.22, remaining: 5198.22, active: true, unit: 'credit' }] } },
      ],
      buddy: [],
    }))
    const last = stats[stats.length - 1]
    // ① 总积分必须把魔粒算进去（5198.22 + 350 = 5548.22），而不是退化成 —
    expect(
      last.totalByUnit.credit,
      '★★★ 魔粒必须计入总积分 —— 变成 — 就是报障原状',
    ).toBeCloseTo(5548.22, 2)
    // ② 但要标记「有估算成分」，并点名 1 个渠道
    expect(last.totalEstimated, '魔粒是估算口径，必须标记').toBe(true)
    expect(last.estimatedProviders, '只有 modelscope 一家是估算口径').toBe(1)
  })

  it('★★ 任一渠道读取失败 ⇒ creditsPartial 置位，但其余渠道照常求和（部分数据比没有有用）', async () => {
    const stats = await runGlobalStats(makeRpc({ codearts: new Error('unsupported provider: boom') }))
    const last = stats[stats.length - 1]
    expect(last.creditsPartial, 'codearts 抛错 ⇒ 必须标记 partial（否则读数静默偏小）').toBe(true)
    // buddy 仍然算进来
    expect(last.remainingByUnit.credit).toBe(300)
    // 反向对照：全部成功 ⇒ 不得置位（恒真就无意义了）
    const clean = await runGlobalStats(makeRpc())
    expect(clean[clean.length - 1].creditsPartial).toBe(false)
  })

  it('★★★ 账号某一条 balance 为 null ⇒ partial 置位且不加 0（读不到 ≠ 一分没有）', async () => {
    const stats = await runGlobalStats(makeRpc({
      codearts: [
        { id: 'codearts-0', balance: null },
        { id: 'codearts-1', balance: { total: 200, packages: [{ total: 900, active: true, remaining: 200, unit: 'credit' }] } },
      ],
    }))
    const last = stats[stats.length - 1]
    expect(last.creditsPartial, 'balance:null 是「读取失败」，必须计入 partial').toBe(true)
    // ⚠️ 500 = codearts-1 的 200 + buddy-0 的 300（`balance:null` 那条**不加 0**，
    //    也不吃掉别的渠道的读数 —— 若把 null 当成 0 之外的任何值，这里都会变）。
    expect(last.remainingByUnit.credit, 'null 账号不得贡献 0 —— 只算真读到的那条').toBe(500)
    // ⚠️ 2026-12-22：buddy 的 totalKnown:false 包**照常计入**（不再整格退化）
    // ⇒ 900（codearts-1）+ 400（buddy 的估算包）= 1300。
    expect(last.totalByUnit.credit).toBe(1300)
  })

  it('★★ 账号数只数 account.list 回来的条目，不数 provider 个数', async () => {
    const stats = await runGlobalStats(makeRpc())
    const last = stats[stats.length - 1]
    // codearts 2 + buddy 1（其余 provider 回 [])
    expect(last.accounts).toBe(3)
  })

  /**
   * ★★★ **用户报障场景的真实复现**（2026-12-21）。
   *
   * ## 现场
   *
   * 页头「总积分」显示 `100,002,821`：4 个账号的真积分合计 2,821，而 DevEco 的
   * **1 亿 token 配额**（账号卡片如实写着 `100.00M Token`）被当成积分加了进去。
   *
   * ## 这条用例为什么不可替代
   *
   * 上面的用例只覆盖「全部是 credit」的路径 —— 在那种数据下，分桶与不分桶算出的
   * 数字**完全相同**，所以它们抓不住本缺陷。只有真的混入 token 包，判据才有分辨力。
   *
   * ⚠️ monkeycode 同时产出 credit 包与 token 包（`buildMonkeycodeBalance`），
   *    这里就用那个真实形态：**同一账号**两种单位并存，验证逐包分桶而非按账号归属。
   */
  it('★★★ 复现报障：token 配额不得混进积分（1 亿 token + 2821 积分）', async () => {
    const stats = await runGlobalStats(makeRpc({
      deveco: [{
        id: 'deveco-0',
        balance: {
          // DevEco 配额回退路径：单个 token 包，总额 1 亿
          total: 100000000,
          packages: [{ total: 100000000, remaining: 100000000, active: true, unit: 'token' }],
        },
      }],
      // monkeycode 的真实形态：同一账号 credit 包 + token 包并存
      monkeycode: [{
        id: 'monkeycode-0',
        balance: {
          total: 12.5,
          packages: [
            { total: 12.5, remaining: 12.5, active: true, unit: 'credit', totalKnown: false },
            { total: 8000000, remaining: 8000000, active: true, unit: 'token' },
          ],
        },
      }],
      codearts: [
        { id: 'codearts-0', balance: { total: 2821, packages: [{ total: 2821, remaining: 2821, active: true, unit: 'credit' }] } },
      ],
      // ⚠️ 必须显式清掉默认 fixture 里的 buddy（它贡献 300 积分），否则期望值会被污染。
      buddy: [],
    }))
    const last = stats[stats.length - 1]
    // ① 积分桶**不得**包含任何 token 数字（这是报障的实质）
    expect(
      last.totalByUnit.credit,
      // ⚠️ 2026-12-22：monkeycode 的 12.5 是 totalKnown:false 的估算包，现照常计入
      // ⇒ 2821（codearts）+ 12.5（monkeycode 积分包，非 token）= 2833.5。
      // **token（800 万）仍不得混入** —— 这才是本条要守的东西。
      '★★★ 积分桶只能有积分（2821 + 12.5 估算包），不得混进 1 亿 token',
    ).toBeCloseTo(2833.5, 2)
    // ② token 桶单独存放，且 = DevEco 1 亿 + monkeycode 800 万
    expect(
      last.totalByUnit.token,
      'token 必须落进独立的桶，不得被丢弃（丢数据与混加同样错）',
    ).toBe(108000000)
    // ③ 剩余积分同理：只有 codearts 的 2821 进 credit 桶
    expect(last.remainingByUnit.credit).toBe(2821)
    // ④ 反向自证：旧口径「一个标量」若复活，会得到含 token 的合计
    expect(
      last.totalByUnit.credit,
      '★ 反向自证：这个数绝不能等于含 token 的合计',
    ).not.toBe(100002821)
  })
})
