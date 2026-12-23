import type { ChannelsData } from '../../api/index.js';
import { registerMock } from '../../api/index.js';

/** 通道与模型页 fixtures：两条通道卡、模型清单（New API 渠道视图）、PAYG 状态。 */
export const CHANNELS: ChannelsData = {
  channels: [
    {
      key: 'c1',
      tag: '通道一 · Assistant 查询池',
      prefix: 'ge-assistant-*',
      upstream: 'Discovery Engine streamAssist（官方接口）',
      impl: 'assistant-adapter 独立重写（逆向实现参考 POC 01，不带 WorkBuddy 形态）',
      identity: '持证用户身份池，凭据按用户身份保管',
      metering: '按次；上游无 token 用量，New API 按次或本地估算，估算值不作结算口径',
      capacity: '200 次/席/日，按项目/区域/edition 池化',
    },
    {
      key: 'c2',
      tag: '通道二 · AI Developer tools 周池',
      prefix: 'agy-gemini-*',
      upstream: '官方 agy acp（出网 100% 官方二进制）',
      impl: 'seat-router → seat-agent → agy-shell（代码基础 POC 03，独立成服务）',
      identity: '按额度轮换，Pod 与槽位常驻，用完即换',
      metering: 'session/prompt 响应 usage 为回合账面；usage_update 只作上下文水位不入账',
      capacity: '$15/席/月（Plus），7 天重置不滚存；仅 Gemini 系消耗',
    },
  ],
  modelCatalog: [
    { name: 'ge-assistant-carbon', channel: '通道一', upstreamModel: 'streamAssist 模型别名', billing: '按次', note: '问答 / 检索类任务' },
    { name: 'ge-assistant-hydrogen', channel: '通道一', upstreamModel: 'streamAssist 模型别名', billing: '按次', note: '轻量问答' },
    { name: 'agy-gemini-4-carbon', channel: '通道二', upstreamModel: 'gemini-4-carbon-*', billing: 'token 折美元', note: '编码主力，默认 high 档' },
    { name: 'agy-gemini-4-hydrogen', channel: '通道二', upstreamModel: 'gemini-4-hydrogen-*', billing: 'token 折美元', note: '快速迭代档' },
    { name: 'agy-gemini-4-neon', channel: '通道二', upstreamModel: 'gemini-4-neon-*', billing: 'token 折美元', note: '长上下文档' },
  ],
  paygEnabled: false,
};

registerMock('channels', async () => CHANNELS);
