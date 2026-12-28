// Vendor 配套新模块（harden-agy-runtime #21，非上游 dsh-agy-native 文件）：
// 工具结果回灌 `<tool_result>` 的分隔与转义。
//
// 威胁模型（spec「工具结果回灌分隔与转义」）：工具输出是不可信数据。若按 POC 原样
// 内插进 `<tool_result id="..." status="...">\n${out}\n</tool_result>`，输出正文可以
// 伪造提前闭合的 `</tool_result>`、伪造 harness 指令标签（如 <harness_directive>），
// 或通过 toolCallId 里的引号篡改属性边界。
//
// 落法（design 权衡后的定案）：属性值做 XML 属性转义（& < > " '），正文做 XML 文本
// 转义（& < >）。转义后正文里任何 `<tag>` 序列都退化为字面文本（`&lt;tag&gt;`），
// 不存在可被提前闭合的原始标签——这同时覆盖「伪造闭合」「伪造指令标签」「属性逃逸」
// 三类注入。模型侧读到的是转义后的字面文本，工具输出语义（代码片段里的尖括号等）
// 按字面保留，不影响 ACP prompt 的纯文本消费形态（agy 不对该帧做 XML 解析）。

/** XML 属性转义：& < > " '（属性值内五种字符全部转义，含引号防属性边界逃逸）。 */
export function escapeXmlAttribute(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/** XML 文本转义：& < >（正文内任何标签序列退化为字面文本，无法伪造闭合或指令标签）。 */
export function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/** 工具结果状态属性取值。 */
export type ToolResultStatus = 'ok' | 'error';

/**
 * 把一条工具结果包装为防注入的 `<tool_result>` 文本帧。
 * 属性经 escapeXmlAttribute，正文经 escapeXmlText——正文中出现的 `</tool_result>`
 * 会被转成 `&lt;/tool_result&gt;`，不可能提前闭合外层标签。
 */
export function wrapToolResultText(toolCallId: string, status: ToolResultStatus, body: string): string {
  return `<tool_result id="${escapeXmlAttribute(toolCallId)}" status="${status}">\n${escapeXmlText(body)}\n</tool_result>`;
}
