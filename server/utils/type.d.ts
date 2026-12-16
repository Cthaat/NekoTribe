// 服务端邮件工具类型声明文件：
// 基于 nodemailer 定义 `EmailOptions` 发信入参契约及静态工具类 `Mailer` 的接口签名，供服务端发送验证码与通知邮件时复用。
// ========================= mailer ===========================
import type {
  Transporter,
  SentMessageInfo
} from 'nodemailer';

// 导出 EmailOptions 接口
/** 邮件发送参数：至少提供 `text` 纯文本或 `html` 富文本正文之一。 */
export interface EmailOptions {
  to: string;
  subject: string;
  text?: string;
  html?: string;
}

/** 服务端静态邮件发送器声明，内部复用单例 `nodemailer.Transporter`。 */
export declare class Mailer {
  // nodemailer 的 Transporter 实例
  protected static transporter: Transporter;

  // 获取或创建 Transporter 实例
  protected static getTransporter(): Transporter;

  // 发送邮件
  static sendMail(
    options: EmailOptions
  ): Promise<SentMessageInfo>;
}
