/**
 * 总览页固定参照内容（complete-console-operations task 2.1.3）。
 *
 * 这些是原型方法论/排期文案，不是服务端数据行：mock 与 live 渲染同一份，
 * 不经取数、不冒充后端响应（与调度策略页参照表同一定位，见 design 第 2 节
 * 「总览 · 准入状态 E1-E7」行：状态=常量）。
 */
import type { BadgeTone } from '../../api/index.js';
import type { RecommendationItem } from '../../api/index.js';
import type { Column } from '../../pagination/index.js';

/** 准入状态一行（实验编号、内容、状态与徽标配色，与原型 tab-overview 一致）。 */
export interface AdmissionRow {
  code: string;
  content: string;
  status: string;
  tone: BadgeTone;
}

/**
 * 准入状态 E1-E7：本 change 的固定排期参照。数值取自 OVERVIEW fixtures 的
 * admission 段（原型评审内容原样保留），两模式共用。
 */
export const ADMISSION_ROWS: readonly AdmissionRow[] = [
  { code: 'E1', content: 'Linux 容器跑 agy：登录 / 隔离 / 代理', status: '无账号部分完成', tone: 'cool' },
  { code: 'E2', content: '通道一身份归因', status: '已完成', tone: 'warm' },
  { code: 'E3', content: '配额口径与 agy -p /usage，调度策略前置', status: '待执行 · 最高优先', tone: 'busy' },
  { code: 'E5', content: 'streamAssist v1 与 v1alpha 对照', status: '已完成', tone: 'warm' },
  { code: 'E4, E6, E7', content: '限速 / New API 渠道接入 / 协议一致性', status: '待执行', tone: 'cold' },
];

export const admissionColumns: readonly Column<AdmissionRow>[] = [
  { key: 'code', header: '实验', cellClass: 'mono' },
  { key: 'content', header: '内容' },
  {
    key: 'status',
    header: '状态',
    render: (r) => <span className={`badge b-${r.tone}`}>{r.status}</span>,
  },
];

/** 建议动作的中文展示名（capacity-routes.ts 的 action 封闭四值）。 */
export const RECOMMENDATION_ACTION_LABELS: Readonly<Record<RecommendationItem['action'], string>> = {
  use_existing_capacity: '沿用现有容量',
  raise_active_target: '上调激活目标',
  request_pod_scale: '申请扩容 Pod',
  hold: '持有不动',
};
