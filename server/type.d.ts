// 服务端全局类型声明（兼容历史 v1 接口）：定义统一成功/错误响应信封、
// JWT 鉴权载荷以及账号合规声明与申诉记录数据结构。

// 历史接口成功响应信封（code 固定为 0）。
interface Response {
  success: true;
  message: string;
  data: {};
  code: 0;
  timestamp: string;
}

// 历史接口失败响应信封（携带非零业务错误码）。
interface ErrorResponse {
  success: false;
  message: string;
  code: number;
  timestamp: string;
}

// 服务端解析后的 JWT 身份载荷。
interface Auth {
  userId: number; // 用户ID
  userName: string; // 用户名
  type: string; // token类型
  iat: number; // 签发时间
  exp: number; // 过期时间
}

// 账号合规声明级别类型（提示、警告、违规记录、停权）。
type StatementType =
  | 'info'
  | 'warning'
  | 'strike'
  | 'suspension';
// 账号声明流转状态。
type StatementStatus =
  | 'unread'
  | 'read'
  | 'resolved'
  | 'dismissed'
  | 'appealed';

// 用户针对单条账号声明提交的申诉记录及审核回复。
interface StatementAppeal {
  id: string;
  message: string;
  createdAt: string;
  status: 'pending' | 'approved' | 'rejected';
  response?: string;
}

// 账号合规声明完整实体，可选关联一条用户申诉记录。
interface AccountStatement {
  id: string;
  userId: number;
  type: StatementType;
  title: string;
  message: string;
  policy?: string;
  createdAt: string;
  status: StatementStatus;
  appeal?: StatementAppeal;
}
