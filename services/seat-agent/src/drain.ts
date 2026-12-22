/**
 * 优雅排空执行器（tasks.md 4.1）：等待在途回合结束，超时输出未完成清单，完成后停实例。
 *
 * 与计划接口的差异（简报允许的落法 ①）：计划为 drain(registry, opts)；实现多一个
 * 只读视图参数 ctx（DrainContext.listInFlight）——roundId 清单的数据源在 server.ts 的
 * 在途回合登记表（Task 10 冻结面，cancel 寻址与未完成清单共用），registry 只持有
 * activeRounds 计数不含 roundId，故经 ctx 只读快照注入，登记表归属不变。
 *
 * 语义钉子：
 * - 进入即把 busy 实例推入 draining（busy→draining 合法边，IdentityInstance.markDraining）；
 *   ready 等无在途回合实例不推态，完成阶段统一 stop()。
 * - 轮询等登记表清空；超时立即返回 {completed:false, unfinished}，不强杀：agy-shell 与
 *   agy 子进程保持运行，实例停在 draining——清场归调用方（再等完成或显式 stop）。
 * - 完成路径逐实例 stop()（幂等）：draining 实例走 draining→stopped，其余按各自合法边
 *   直达 stopped；stop() 返回即 SIGTERM→SIGKILL 流程收尾、子进程退出。
 * - 排空期间新回合由 server.ts 的 pod 级 draining 标记拒绝（503 identity_unavailable_local），
 *   路由面不归本函数管。
 */
import type { InstanceRegistry } from './instance.js';
import type { DrainContext, DrainOptions, DrainResult } from './server.js';

/** 登记表轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 25;

export async function drain(
  registry: InstanceRegistry,
  opts: DrainOptions,
  ctx: DrainContext,
): Promise<DrainResult> {
  // busy 实例推入 draining。状态读取与推态之间无 await（事件循环原子）：登记写入与
  // markBusy 在路由处理器里同段同步执行，结算路径（markIdle）不会插入其间。
  for (const inst of registry.list()) {
    if (inst.state === 'busy') inst.markDraining?.();
  }

  // 等在途回合清空；超时即返回未完成清单，不触碰任何子进程。
  const deadline = Date.now() + Math.max(0, opts.timeoutMs);
  let unfinished = currentUnfinished(ctx);
  while (unfinished.length > 0 && Date.now() < deadline) {
    await delay(POLL_INTERVAL_MS);
    unfinished = currentUnfinished(ctx);
  }
  if (unfinished.length > 0) {
    return { completed: false, unfinished };
  }

  // 完成：逐实例强制停止（幂等）。stop() 返回即该实例子进程已退出。
  for (const inst of registry.list()) {
    await inst.stop?.();
  }
  return { completed: true, unfinished: [] };
}

/** 在途回合按身份分组为未完成清单（roundIds 按登记顺序）。 */
function currentUnfinished(ctx: DrainContext): Array<{ identityId: string; roundIds: string[] }> {
  const byIdentity = new Map<string, string[]>();
  for (const { identityId, roundId } of ctx.listInFlight()) {
    const roundIds = byIdentity.get(identityId);
    if (roundIds === undefined) byIdentity.set(identityId, [roundId]);
    else roundIds.push(roundId);
  }
  return [...byIdentity].map(([identityId, roundIds]) => ({ identityId, roundIds }));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
