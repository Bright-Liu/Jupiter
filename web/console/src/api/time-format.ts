/**
 * 统一本地时区格式化（complete-console-operations task 3.3，spec「时间显示本地化」）。
 *
 * 控制台全部时刻展示经本工具按浏览器本地时区渲染；替换散落的
 * `iso.slice(11, 19)` UTC 切片。原始 ISO 字符串由调用方放进单元格
 * title 供核对，投影层不预先切字符串。
 *
 * 时区参数可注入（单测传固定 timeZone，不依赖运行机器 TZ）；无效日期
 * 回退原字符串，不抛错、不显示 Invalid Date。
 */

/** Intl 选项的公共部分：24 小时制、数字补零由 '2-digit' 承担。 */
const CLOCK_OPTIONS: Intl.DateTimeFormatOptions = {
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
};

const DATETIME_OPTIONS: Intl.DateTimeFormatOptions = {
  year: '2-digit',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hour12: false,
};

/**
 * 格式化为本地时区的日内时钟 HH:mm:ss。无效 ISO 回退原字符串。
 * timeZone 缺省取浏览器本地时区。
 */
export function formatLocalClock(iso: string, timeZone?: string): string {
  return formatWith(iso, CLOCK_OPTIONS, timeZone);
}

/**
 * 格式化为本地时区的日期时间 YY-MM-DD HH:mm。无效 ISO 回退原字符串。
 * timeZone 缺省取浏览器本地时区。年份用两位与原型紧凑列宽一致。
 */
export function formatLocalDateTime(iso: string, timeZone?: string): string {
  return formatWith(iso, DATETIME_OPTIONS, timeZone);
}

/** 按给定选项格式化：解析失败或 Intl 不认的 timeZone 都回退原字符串。 */
function formatWith(iso: string, options: Intl.DateTimeFormatOptions, timeZone?: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  try {
    // en-CA 给 YYYY-MM-DD 日期段；时间段 hour12:false + 2-digit 恒 HH:mm:ss。
    // 用 formatToParts 拼接，避免 zh-CN 里夹的空格/逗号随实现漂移。
    const parts = new Intl.DateTimeFormat('en-CA', { ...options, timeZone }).formatToParts(date);
    const pick = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
    if (options.year !== undefined) {
      return `${pick('year')}-${pick('month')}-${pick('day')} ${pick('hour')}:${pick('minute')}`;
    }
    return `${pick('hour')}:${pick('minute')}:${pick('second')}`;
  } catch {
    // timeZone 非法（RangeError）：按无效输入回退，不让时间列崩页面
    return iso;
  }
}
