/**
 * 把 Jet Hub 的供应商拖拽序（`providerOrder`）同步到宿主 `ctx.llm` 的适配器注册顺序。
 *
 * ## 为什么需要它（真实缺陷，2026-12-17 用户报障）
 *
 * 用户截图里对话页的**模型选择器**（下拉菜单）按供应商分组，顺序是
 * `CodeArts → CodeBuddy → WorkBuddy → TRAE` —— 无论怎么在「供应商开关」里拖拽
 * 都不变。
 *
 * ## 根因：宿主按 `listProviders()` 的顺序分组，而它只读注册顺序
 *
 * 宿主 `dsh-api-settings-controller` 的 `buildModelCatalog()`：
 *
 * ```ts
 * const providers = ctx.llm.listProviders()
 * // …按 providers 数组顺序生成 groups
 * ```
 *
 * 而 `dsh-llm` 的 `listProviders()` 是 `[...this.adapters.values()].map(...)`
 * ⇒ **顺序 = `adapters` Map 的插入顺序**（= 插件 `apply()` 里 `registerAdapter`
 * 的调用顺序，固定声明序）。客户端 `orderModelProviders()` 只把
 * `deepseek-account` / `deepseek-official` 提到最前，其余保持相对顺序。
 *
 * 插件此前只把 `providerOrder` 用于 Jet Hub 自己的 rail / 开关弹窗 / 模型列表屏，
 * **从未同步给 `ctx.llm`**；上游 `provider.setOrder` 也只调 `pool.setProviderOrder`
 * ⇒ 宿主选择器永远停在声明序。这是**漏接**，不是宿主不支持自定义顺序。
 *
 * ## 为什么直接操作 `adapters` Map
 *
 * 宿主 `dsh-llm` 没有公开的「重排 provider」API（`registerAdapter` 的 handle
 * 只能 `.replace()` **自己**拥有的路由，无法交换不同 adapter 的位置；重新
 * `dispose` 再注册又会丢掉本插件注册时套上的记账 / 剔除 / 作用域包装）。
 * `adapters` 在编译产物里是普通实例字段（`private` 只是 TS 编译期修饰），
 * 重排它的插入顺序即可让 `listProviders()` 按新顺序返回。
 *
 * ⚠️ 这是**防御式**操作：`adapters` 不是 Map（宿主改版 / 单测替身）时返回
 * `false` 什么都不做，**绝不抛错** —— 顺序只是展示偏好，不能因为它让插件
 * 启动失败或 RPC 报错。
 *
 * ⚠️ 只移动 `order` 里**存在**的 id：`order` 里不认识的 id 被忽略；宿主自己的
 * provider（如 `deepseek-account`）不在 `order` 里，保持原相对顺序排在其后
 *（客户端 `orderModelProviders()` 仍会把 account / official 提到最前）。
 */

/** 宿主 `ctx.llm` 上本模块实际用到的部分（`adapters` 是私有实现细节，故用 unknown 探测）。 */
export interface ProviderOrderSyncTarget {
  /** 宿主 LlmRuntime 的适配器注册表；非 Map 时本模块安全跳过。 */
  adapters?: unknown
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
  if (!(adapters instanceof Map) || adapters.size === 0) return false

  const rank = new Map<string, number>()
  for (let index = 0; index < seq.length; index++) {
    const id = seq[index]
    if (!rank.has(id)) rank.set(id, index)
  }

  const entries = [...adapters.entries()]
  const ordered: Array<[unknown, unknown]> = []
  const rest: Array<[unknown, unknown]> = []
  for (const entry of entries) {
    const key = entry[0]
    if (typeof key === 'string' && rank.has(key)) ordered.push(entry)
    else rest.push(entry)
  }
  if (ordered.length === 0) return false
  // 稳定排序：order 内按数组序；`rank` 里不可能有重复键（上面已去重）。
  ordered.sort((a, b) => (rank.get(a[0] as string) ?? 0) - (rank.get(b[0] as string) ?? 0))

  const desired = [...ordered, ...rest]
  if (desired.every((entry, index) => entries[index][0] === entry[0])) return false

  // 重建插入顺序：Map 保持插入序，clear 后按新顺序 set 即改变 listProviders()。
  adapters.clear()
  for (const [key, value] of desired) adapters.set(key, value)
  return true
}
