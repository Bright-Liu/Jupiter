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
 * - 轮询等登记表清空（waitForInFlightDrain，#29 抽出供 main.ts SIGTERM 编排复用）；
 *   超时立即返回 {completed:false, unfinished}。超时缺省不强杀（/v1/drain 冻结契约：
 *   agy-shell 与 agy 子进程保持运行、实例停 draining，清场归调用方）；stopOnTimeout=true
 *   （SIGTERM 编排）超时也并行 stop 全部实例——子进程清理不泄漏，design D4。
 * - 完成路径并行逐实例 stop()（幂等，#29 改并行：各自 SIGTERM→SIGKILL 预算独立计时，
 *   多实例退场不串行叠加）并注销注册表（#26 停止注销：stop 成功即释放名额）。stop()
 *   返回即该实例子进程已退出；state==='stopped' 守卫与 server/reaper 侧一致（桩实例
 *   stop 不改状态，真实 IdentityInstance.stop() 完成后必为 stopped）。
 * - 排空期间新回合由 server.ts 的 pod 级 draining 标记拒绝（503 identity_unavailable_local），
 *   路由面不归本函数管。
 */
import type { InstanceRegistry } from './instance.js';
import type { DrainContext, DrainOptions, DrainResult } from './server.js';

/** 登记表轮询间隔（毫秒）。 */
const POLL_INTERVAL_MS = 25;

/** 并行停全部实例并注销注册表（#26/#29：stop 成功即释放名额）；单实例失败不拖垮其余。 */
async function stopAllAndDeregister(registry: InstanceRegistry): Promise<void> {
  await Promise.allSettled(
    registry.list().map(async (inst) => {
      await inst.stop?.();
      if (inst.state === 'stopped') registry.remove(inst.identityId);
    }),
  );
}

/**
 * 有界等待在途回合清空（#29，harden-agy-runtime 2.7）：25ms 轮询登记表快照，
 * 清空返回 true；超时返回 false（不抛错，超时语义由调用方决定——drain 回未完成
 * 清单，main.ts 记 error 日志并按非零码退出）。
 */
export async function waitForInFlightDrain(ctx: DrainContext, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (ctx.listInFlight().length > 0) {
    if (Date.now() >= deadline) return false;
    await delay(POLL_INTERVAL_MS);
  }
  return true;
}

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

  // 等在途回合清空；超时路径：缺省不触碰任何子进程（/v1/drain 冻结契约——不强杀、
  // 实例停 draining，清场归调用方）；stopOnTimeout=true（#29 SIGTERM 编排，design D4
  // 「无论是否超时都 stop」）仍并行停全部实例，子进程清理不泄漏，但结果保持
  // completed:false（非零退出码语义由调用方决定）。
  const drained = await waitForInFlightDrain(ctx, opts.timeoutMs);
  if (!drained) {
    if (opts.stopOnTimeout === true) await stopAllAndDeregister(registry);
    return { completed: false, unfinished: currentUnfinished(ctx) };
  }

  // 完成：并行逐实例强制停止（幂等）并注销注册表（#26/#29：stop 成功即释放名额，
  // 同 identityId 可重新 start）。
  await stopAllAndDeregister(registry);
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
