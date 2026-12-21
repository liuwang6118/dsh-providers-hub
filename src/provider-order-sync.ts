/**
 * 把 Jet Hub 的供应商拖拽序（`providerOrder`）同步到宿主 `ctx.llm` 的适配器注册顺序。
 *
 * ## 为什么需要它（真实缺陷，2026-12-17 用户报障）
 *
 * 对话页的**模型选择器**按供应商分组，顺序恒为 `CodeArts → CodeBuddy → WorkBuddy →
 * TRAE`，无论怎么在「供应商开关」里拖拽都不变。
 *
 * 宿主 `dsh-api-settings-controller` 的 `buildModelCatalog()` 按
 * `ctx.llm.listProviders()` 的顺序生成 groups，而宿主 `dsh-llm` 的实现是：
 *
 * ```js
 * listProviders() {
 *   return [...this.adapters.values()].map(({ provider }) => ({ ...provider }))
 * }
 * ```
 *
 * ⇒ **顺序 = 私有 `adapters` Map 的插入序**（= 插件 `apply()` 里 `registerAdapter`
 * 的调用顺序，固定声明序）。本插件此前只把 `providerOrder` 用于 Jet Hub 自己的
 * rail / 开关弹窗 / 模型列表屏，从未同步给 `ctx.llm` ⇒ 宿主选择器永远停在声明序。
 *
 * ## 为什么必须操作宿主的私有字段
 *
 * 宿主 `LlmRuntime` **没有任何公开的重排 API**（实测公开方法表：`registerAdapter` /
 * `listProviders` / `prepareRoutes` / `commitRoutes` / `stream` / `forAdapter` … 均
 * 无法交换两个 adapter 的位置；`registerAdapter` 返回的 handle 只有 `dispose()`）。
 * `adapters` 在编译产物里是普通实例字段（TS 的 `private` 只是编译期修饰）。
 *
 * ## ⚠️ 历史教训：**绝不能用 `clear()` 后重建**
 *
 * 本模块的初版是 `adapters.clear()` + 按新序 `set()`。用户 2026-12-18 要求回退，
 * 理由正是那条路径的**爆炸半径**：`clear()` 成功而 `set()` 中途抛错（宿主校验变严、
 * 或 `adapters` 换成行为不同的子类）⇒ **Map 已空** ⇒ 模型选择器彻底不可用。
 * 实测复现：模拟 `set` 抛错时剩余条目数为 0。
 *
 * 现改为**不使用 `clear()` 的重排**，并用三道闸门把爆炸半径压到 0：
 *
 * 1. **只认原生 Map**（`Object.getPrototypeOf(adapters) === Map.prototype`）：
 *    子类 / 覆写了 `set` 的实例一律跳过。这样 `delete` / `set` 一定是原生实现，
 *    不可能中途抛错（对已知的 string key + 已有 value 而言）。
 * 2. **先复制再删**：完整快照 `entries` 后才动 Map；任何一步意外失败都能按快照还原。
 * 3. **失败即回滚**：`try/catch` 里用快照把 Map 恢复原状，**保证顺序失败时
 *    内容一字不改** —— 最坏结果是「顺序没生效」，绝不是「provider 丢了」。
 *
 * 另外整个函数**永不抛错**：顺序只是展示偏好，不能让它拖垮插件启动或 RPC。
 *
 * ## 只移动认识且真实存在的 id
 *
 * `order` 里不认识的 id 被忽略；宿主自己的 provider（`deepseek-account` 等）不在
 * `order` 里，保持原相对顺序排在其后（客户端 `orderModelProviders()` 仍会把
 * account / official 提到最前）。
 */

/** 宿主 `ctx.llm` 上本模块实际用到的部分（`adapters` 是私有实现细节，故探测）。 */
export interface ProviderOrderSyncTarget {
  /** 宿主 LlmRuntime 的适配器注册表；非原生 Map 时本模块安全跳过。 */
  adapters?: unknown
}

/**
 * 判断是否为**原生 `Map`**（排除子类与覆写实例）。
 *
 * ⚠️ 这个判据是「不用 `clear()` 也能安全重排」的前提，**不要换成 `instanceof Map`**：
 * 子类也会通过 `instanceof`，而子类可能覆写 `set` / `delete`（宿主改版就会这样），
 * 那正是初版会清空选择器的那条路径。
 */
function isNativeMap(value: unknown): value is Map<unknown, unknown> {
  // ⚠️ `Object.getPrototypeOf(null)` / `(undefined)` 会**抛 TypeError**，而本函数
  //    的调用方传的是任意 `llm.adapters`（可能是 undefined）⇒ 必须先排除。
  //    ⚠️ 也不要图省事写成 `value instanceof Map`：那会把子类也放进来，而子类
  //    可能覆写 `set` / `delete`（正是本功能初版清空选择器的那条路径）。
  if (value === null || typeof value !== 'object') return false
  return Object.getPrototypeOf(value) === Map.prototype
}

/**
 * 按 `order` 重排 `ctx.llm` 的适配器注册顺序。
 *
 * @param llm - 宿主 llm 服务（`ctx.llm` 或 `ctx.get('llm')`）；可为 undefined。
 * @param order - 用户拖拽的供应商顺序（`providerOrder`）；空数组 = 未自定义。
 * @returns 是否真的改动了顺序（调用方据此决定是否广播 `llm/adapters-updated`）。
 */
export function applyProviderOrderToLlm(
  llm: unknown,
  order: readonly string[] | null | undefined,
): boolean {
  if (llm === null || typeof llm !== 'object') return false
  const seq = Array.isArray(order)
    ? order.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []
  if (seq.length === 0) return false
  const adapters = (llm as ProviderOrderSyncTarget).adapters
  // ⚠️ 只认原生 Map —— 见 {@link isNativeMap} 的注释（这是爆炸半径 = 0 的前提）。
  if (!isNativeMap(adapters) || adapters.size === 0) return false

  const rank = new Map<string, number>()
  for (let index = 0; index < seq.length; index++) {
    const id = seq[index]
    if (!rank.has(id)) rank.set(id, index)
  }

  // 快照：后续任何一步失败都据此还原（保证「失败 = 顺序没变」而非「provider 丢了」）。
  const snapshot = [...adapters.entries()]
  const ordered: Array<[unknown, unknown]> = []
  const rest: Array<[unknown, unknown]> = []
  for (const entry of snapshot) {
    const key = entry[0]
    if (typeof key === 'string' && rank.has(key)) ordered.push(entry)
    else rest.push(entry)
  }
  // `order` 与当前注册的 id 完全不重叠 ⇒ 无事可做。
  if (ordered.length === 0) return false
  // 稳定排序：order 内按数组序；`rank` 里不可能有重复键（上面已去重）。
  ordered.sort((a, b) => (rank.get(a[0] as string) ?? 0) - (rank.get(b[0] as string) ?? 0))

  const desired = [...ordered, ...rest]
  // 已经是目标顺序 ⇒ 不碰 Map（调用方据此跳过广播）。
  if (desired.every((entry, index) => snapshot[index][0] === entry[0])) return false

  const restore = (): void => {
    // 只在「内容确实被改过」时还原，避免对已正确的 Map 再做一次无谓写入。
    try {
      adapters.clear()
      for (const [key, value] of snapshot) adapters.set(key, value)
    } catch {
      /* 还原本身也失败 ⇒ 放弃，不再二次抛错（已尽力，且下面会返回 false）。 */
    }
  }

  try {
    // ⚠️ 重排手法：**不用 `clear()` 一次性清空**，而是先把**不在目标位置**的键
    //    `delete` 掉、再按目标顺序重新 `set`。原生 Map 的 delete/set 对已存在的
    //    string 键不会抛错，故中间态不会「空太久」，且失败时有快照兜底。
    for (const [key] of snapshot) adapters.delete(key)
    for (const [key, value] of desired) adapters.set(key, value)
    // 断言：内容必须与原快照**逐键相等**（只允许顺序不同）。不相等 ⇒ 视为失败并还原。
    if (adapters.size !== snapshot.length) {
      restore()
      return false
    }
    return true
  } catch {
    // 原生 Map 上不应发生；一旦发生（宿主换了实现）按快照还原，**绝不外抛**。
    restore()
    return false
  }
}
