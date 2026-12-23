/**
 * New API 接入说明（静态文档，task 2.1）。
 * 错误语义使用 contracts 错误码目录：接入方侧的 401、403、429 码都在目录内。
 * 本子视图不依赖管理 API，live 模式下没有凭证也能查看。
 */
export function OnboardDoc() {
  return (
    <div>
      <h2 style={{ marginTop: 0 }}>
        New API 接入说明 <span className="ref">员工侧配置不变，这里是网关管理员的渠道配置</span>
      </h2>
      <div className="grid g3">
        <div className="card">
          <h3>1 · 登记接入方</h3>
          在「创建与轮换 APIKey」创建 <span className="mono">caller_id</span> 与 APIKey，设置模型授权、RPM、并发和可选 IP 白名单。
        </div>
        <div className="card">
          <h3>2 · 配置两个渠道</h3>
          在 New API 分别添加 <span className="mono">ge-assistant-*</span> 与 <span className="mono">agy-gemini-*</span> 渠道，
          Base URL 指向对应上游，密钥填本项目签发的 APIKey。
        </div>
        <div className="card">
          <h3>3 · 验证与关联</h3>
          用 New API 的测试功能发一次请求。确认本项目请求监控出现同一调用，并检查响应头{' '}
          <span className="mono">X-Oneapi-Request-Id</span> 是否写入 New API 的 <span className="mono">upstream_request_id</span>。
        </div>
      </div>

      <h2>渠道配置</h2>
      <pre>{`# 通道二上游（OpenAI 兼容）
Base URL: https://seat-router.corp.example/v1
模型: agy-gemini-4-carbon, agy-gemini-4-hydrogen, agy-gemini-4-neon
密钥: sk-seat-本项目签发的 APIKey

# 通道一上游（OpenAI 兼容）
Base URL: https://assistant-adapter.corp.example/v1
模型: ge-assistant-carbon, ge-assistant-hydrogen
密钥: sk-seat-同一个或另一个接入方 APIKey`}</pre>

      <h2>上游调用示例</h2>
      <pre>{`curl https://seat-router.corp.example/v1/chat/completions \\
  -H "Authorization: Bearer $SEAT_UPSTREAM_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"model":"agy-gemini-4-carbon","messages":[{"role":"user","content":"hello"}]}'

# $SEAT_UPSTREAM_KEY 是 New API 接入方密钥，不是员工的 New API 令牌。`}</pre>

      <h2>错误与关联约定</h2>
      <div className="card kv">
        <dl>
          <dt>401</dt>
          <dd>
            <span className="mono">caller_api_key_required / caller_api_key_invalid</span>：APIKey 未携带、无效或已吊销。
          </dd>
          <dt>403</dt>
          <dd>
            <span className="mono">caller_disabled</span> 接入方被停用；<span className="mono">model_not_allowed</span>{' '}
            该 caller 未获得这个模型的授权；<span className="mono">source_ip_not_allowed</span> 来源不在白名单网段。
          </dd>
          <dt>429</dt>
          <dd>
            先看 <span className="mono">Retry-After</span>。<span className="mono">caller_rpm_limit_exceeded</span> 与{' '}
            <span className="mono">caller_concurrency_limit_exceeded</span> 是接入方限额，坐席侧限速由请求监控区分。
          </dd>
          <dt>请求关联</dt>
          <dd>
            本项目为逻辑请求生成关联 ID，并通过上游响应头 <span className="mono">X-Oneapi-Request-Id</span> 回传。
            New API 将它存为 <span className="mono">upstream_request_id</span>，可在 New API 日志中反查员工请求。
          </dd>
          <dt>内部尝试</dt>
          <dd>
            一次逻辑请求可能换过多个坐席。每次尝试有独立 <span className="mono">attempt_id</span>，全部挂在同一个关联 ID 下。
          </dd>
          <dt>员工侧能力归属</dt>
          <dd>员工注册、令牌、额度、模型价格、扣费、账单、员工用量与日志都在 New API。本页不提供这些功能。</dd>
        </dl>
      </div>
    </div>
  );
}
