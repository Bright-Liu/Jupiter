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
import type { CredentialFiles } from './credential-files.js';
import { OAuthRefreshTokenProvider } from './oauth-token-provider.js';

/** 上游 Bearer 凭证读取接口。 */
export interface CredentialProvider {
  getBearerToken(): Promise<string>;
}

/**
 * 凭证缺失错误。kind=upstream_unavailable（对外 503），但台账 errorClass
 * 细分为 credential_missing，与其它上游不可用区分；重试也不会补出凭证，
 * 因此 retryable 覆盖为 false。
 * detail 可选（add-ge-credential-refresh）：OAuth 刷新运行时的 revoked_local
 * （凭据被吊销清空）与未配置共用本分类，detail 带非密原因供日志区分。
 */
export class MissingCredentialError extends AdapterError {
  override readonly errorClass: string = 'credential_missing';

  override readonly retryable: boolean = false;

  constructor(detail = 'upstream bearer credential is not configured') {
    super({ kind: 'upstream_unavailable', detail });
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

/** 非密状态快照：mode 标明当前生效的 provider 族，state/expiresInSeconds 只出自 OAuth 运行时。 */
export interface CredentialSelectionStatus {
  mode: 'static' | 'oauth';
  state: 'unconfigured' | 'cold' | 'active' | 'refreshing' | 'refresh_failing' | 'invalid_grant' | 'revoked_local';
  expiresInSeconds: number | null;
}

/**
 * 双 provider 选择器（tasks 2.6 / design D6 降级）：凭据目录就位（三键可读）时
 * 委托 OAuth 刷新运行时，否则回落静态 GE_BEARER_TOKEN；目录是可选卷，缺 Secret
 * 的迁移期新镜像行为与现状完全一致（回归门）。
 *
 * 关键语义（tasks 4.2 吊销 fail-closed）：OAuth 一旦激活（读到过三键），文件再消失
 * 必须走 OAuth 的 revoked_local 失效路径，绝不能静默回落静态令牌——否则吊销 runbook
 * 只删 Secret 不重启的兜底会被静态值架空。因此「回落静态」只发生在 OAuth 从未激活时。
 * 文件在激活前出现（Secret 后建）也无需重启：每次取令牌先探一次目录（TTL 缓存内）。
 */
export class StaticFallbackCredentialProvider implements CredentialProvider {
  private readonly filesRead: () => Promise<CredentialFiles | null>;
  private readonly oauth: OAuthRefreshTokenProvider;
  private readonly staticToken: string | null;
  private oauthActive = false;

  constructor(deps: {
    filesRead: () => Promise<CredentialFiles | null>;
    oauth: OAuthRefreshTokenProvider;
    staticToken: string | null;
  }) {
    this.filesRead = deps.filesRead;
    this.oauth = deps.oauth;
    this.staticToken = deps.staticToken;
  }

  async getBearerToken(): Promise<string> {
    const creds = this.oauthActive ? null : await this.filesRead();
    if (creds !== null) {
      this.oauthActive = true;
      return this.oauth.getBearerToken();
    }
    if (this.oauthActive) {
      // OAuth 已激活后文件消失：委托 OAuth 走 revoked_local fail-closed（不可回落静态）。
      return this.oauth.getBearerToken();
    }
    if (this.staticToken === null || this.staticToken.length === 0) {
      throw new MissingCredentialError();
    }
    return this.staticToken;
  }

  /** 非密状态（健康输出）：static 模式 state 恒 unconfigured（OAuth 运行时未参与）。 */
  status(): CredentialSelectionStatus {
    if (!this.oauthActive) {
      return { mode: 'static', state: 'unconfigured', expiresInSeconds: null };
    }
    const snapshot = this.oauth.status();
    return {
      mode: 'oauth',
      state: snapshot.state,
      expiresInSeconds: snapshot.expiresInSeconds,
    };
  }
}
