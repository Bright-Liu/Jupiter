/**
 * @jupiter/contracts 统一出口。
 *
 * 各契约条目随 add-platform-contracts 任务落地；条目清单与来源映射见
 * openspec/changes/add-platform-contracts/design.md 的 D3 表。
 * 破坏性变更走 OpenSpec change 评审，不用 semver 表达（design.md D1）。
 */

/** 包版本，与 package.json 同步维护，仅供消费方诊断输出。 */
export const CONTRACTS_VERSION = '0.1.0';

export * from './error-codes.js';
export * from './error-classes.js';
export * from './correlation.js';
export * from './ledger-event.js';
export * from './credential-lifecycle-event.js';
export * from './identity-state.js';
export * from './session-keys.js';
export * from './metrics.js';
export * from './multimodal-input.js';
