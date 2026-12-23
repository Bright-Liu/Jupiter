/// <reference types="vite/client" />

/** 控制台用到的构建期环境变量。VITE_ 前缀的变量会被打进前端产物，不能放密钥。 */
interface ImportMetaEnv {
  /** 数据源：mock 或 live，缺省 mock。 */
  readonly VITE_API_MODE?: string;
  /** 管理 API 的路径前缀；未配置时按同源相对路径请求。 */
  readonly VITE_ADMIN_API_BASE?: string;
  /** 台账 API（seat-ledger）的路径前缀；未配置时按同源相对路径请求。 */
  readonly VITE_LEDGER_API_BASE?: string;
}
