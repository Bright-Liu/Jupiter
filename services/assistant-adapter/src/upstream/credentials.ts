/**
 * 上游凭证 provider（assistant-adapter Task 4）。
 *
 * 来源（task-4-brief.md 与裁决）：
 * - 凭证读取抽象成 CredentialProvider 接口，本阶段用静态令牌实现；
 *   后续换 ADC / metadata server 时只替换 provider，不动客户端；
 * - bearerToken 为 null 时快速失败（errorClass=credential_missing），
 *   绝不发无凭证请求（workbuddy V1 缺陷教训：无鉴权头 401）。
 */

import { AdapterError } from '../errors.js';

/** 上游 Bearer 凭证读取接口。 */
export interface CredentialProvider {
  getBearerToken(): Promise<string>;
}

/**
 * 凭证缺失错误。kind=upstream_unavailable（对外 503），但台账 errorClass
 * 细分为 credential_missing，与其它上游不可用区分；重试也不会补出凭证，
 * 因此 retryable 覆盖为 false。
 */
class MissingCredentialError extends AdapterError {
  override readonly errorClass: string = 'credential_missing';

  override readonly retryable: boolean = false;

  constructor() {
    super({ kind: 'upstream_unavailable', detail: 'upstream bearer credential is not configured' });
    this.name = 'MissingCredentialError';
  }
}

/**
 * 静态令牌凭证 provider。token 来自 config.bearerToken，可能为 null
 * （未配置 GE_BEARER_TOKEN）。缺失在取值时而非构造时暴露，
 * 使调用链统一在 buildUpstreamHeaders 处观察到凭证缺失错误。
 */
export class StaticTokenCredentialProvider implements CredentialProvider {
  private readonly token: string | null;

  constructor(token: string | null) {
    this.token = token;
  }

  async getBearerToken(): Promise<string> {
    if (this.token === null || this.token.length === 0) {
      throw new MissingCredentialError();
    }
    return this.token;
  }
}
