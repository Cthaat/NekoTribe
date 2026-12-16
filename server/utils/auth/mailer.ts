/**
 * 服务端 SMTP 邮件发送器封装。
 * 基于 `nodemailer` 维护进程级单例 TLS Transporter，按环境变量优先于 Nuxt runtimeConfig 的顺序读取 SMTP 凭据，
 * 供注册验证码、找回密码及安全提醒等认证模块调用。
 */
import nodemailer from 'nodemailer';
import type { SentMessageInfo, Transporter } from 'nodemailer';
import type { EmailOptions } from '../type';

import { useRuntimeConfig } from '#imports';

/**
 * 解析当前生效的 SMTP 连接配置。
 * 优先级：`NUXT_SMTP_*` 环境变量 > 通用 `SMTP_*` 环境变量 > Nuxt `useRuntimeConfig()` 静态配置。
 */
function smtpConfig() {
  const runtime = useRuntimeConfig();
  return {
    host: process.env.NUXT_SMTP_HOST ?? process.env.SMTP_HOST ?? runtime.smtpHost,
    port: Number(process.env.NUXT_SMTP_PORT ?? process.env.SMTP_PORT ?? runtime.smtpPort),
    user: process.env.NUXT_SMTP_USER ?? process.env.SMTP_USER ?? runtime.smtpUser,
    pass: process.env.NUXT_SMTP_PASS ?? process.env.SMTP_PASS ?? runtime.smtpPass
  };
}

// 定义一个用于发送邮件的类
class Mailer {
  // 私有静态属性，用于存储 nodemailer 的 Transporter 实例
  private static transporter: Transporter;

  // 私有静态方法，用于获取或创建 nodemailer 的 Transporter 实例
  private static getTransporter(): Transporter {
    // 惰性初始化单例 Transporter，强制启用 SMTPS（secure: true）并配置 15 秒连接/握手/读写超时
    if (!Mailer.transporter) {
      const config = smtpConfig();
      Mailer.transporter = nodemailer.createTransport({
        host: config.host,
        port: config.port,
        secure: true,
        connectionTimeout: 15000,
        greetingTimeout: 15000,
        socketTimeout: 15000,
        auth: {
          user: config.user,
          pass: config.pass
        }
      });
    }
    return Mailer.transporter;
  }

  // 静态异步方法，用于发送邮件
  static async sendMail(
    options: EmailOptions
  ): Promise<SentMessageInfo> {
    const transporter = this.getTransporter();
    // 每次发信时动态读取当前配置中的 SMTP 账号作为发件人地址
    return transporter.sendMail({
      from: smtpConfig().user,
      to: options.to,
      subject: options.subject,
      text: options.text,
      html: options.html
    });
  }
}
export default Mailer;
