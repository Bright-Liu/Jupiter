/**
 * 工具模拟协议语法常量（add-adapter-tool-simulation design D1/D3/D7）。
 *
 * 唯一调用语法（版本标记 JUPITER_TOOL_SIM_V1 写进协议指令段，便于将来不兼容演进）：
 *
 *   ```jupiter-tool-call
 *   {"calls":[{"name":"read_file","arguments":{"path":"a.txt"}}]}
 *   ```
 *
 * - 块内是单个 JSON 对象，calls 为非空数组；每项 name 必须命中本轮请求声明的
 *   工具名，arguments 必须是 JSON 对象；
 * - adapter 生成调用 ID：call_jup_<12 位小写 hex>（randomBytes(6)），不信任模型
 *   输出的 id 字段，模型 JSON 里即使给 id 也忽略；
 * - 本模块只放常量与正则，不含任何业务校验逻辑。
 */

/** 协议版本标记：写进协议指令段与探针报告，语法不兼容演进时递增。 */
export const TOOL_SIM_VERSION = 'JUPITER_TOOL_SIM_V1';

/** 围栏 info string：检测器的唯一严格标记。 */
export const FENCE_INFO_STRING = 'jupiter-tool-call';

/** 工具名字符集：OpenAI function name 口径（1–64 位字母数字下划线连字符）。 */
export const TOOL_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** 工具回环 tool_call_id 字符集：与工具名同口径（design D5）。 */
export const TOOL_CALL_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** adapter 生成（并只认可）的调用 ID 形态：call_jup_ 前缀 + 12 位小写 hex。 */
export const ADAPTER_CALL_ID_PATTERN = /^call_jup_[0-9a-f]{12}$/;

/**
 * 围栏起始行正则（全文解析用）：行首至多 3 空格 + 三反引号 + info string +
 * 可选空白 + 行尾（\n 或 \r\n）。info string 后跟其他字符（如 ```tsx）不算。
 */
export const OPENING_FENCE_PATTERN =
  new RegExp(`^ {0,3}\`\`\`${FENCE_INFO_STRING}[ \\t]*(?:\\r?\\n|$)`, 'm');

/**
 * 围栏闭合行正则：独占一行，至少三个反引号加可选首尾空白（design D3）。
 * 多于三个反引号的行同样视为闭合（与 CommonMark 一致）。
 */
export const CLOSING_FENCE_PATTERN = /^ {0,3}`{3,}[ \t]*$/;

/**
 * 流式状态机 normal 态的保留缓冲上限（字符数）：
 * 3 空格缩进 + 3 反引号 + info string（17）+ 闭合判定前的空白余量 16。
 * 超过即放弃判定按普通文本放出——只影响超长行尾空白的怪异输入，安全侧失败
 * （标记不会被半截放出，块只是不被识别）。
 */
export const STREAM_HOLD_LIMIT = 3 + 3 + FENCE_INFO_STRING.length + 16;

/** 响应侧校验上限（design D2）：单调用 arguments 序列化字节上限。 */
export const MAX_CALL_ARGUMENTS_BYTES = 8192;

/** 响应侧校验上限（design D2）：单个块内 calls 数组长度上限。 */
export const MAX_CALLS_PER_BLOCK = 16;
