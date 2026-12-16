// smtp.go 实现基于隐式 TLS（TLS 1.2+）的 SMTP 邮件发送能力，服务于 OTP 验证码与异地/异常登录告警通知。
// 内置 LOGIN 认证器与防 CRLF 头注入校验，所有敏感凭据结构体均实现脱敏格式化输出。
package server

import (
	"bytes"
	"context"
	"crypto/tls"
	"crypto/x509"
	"errors"
	"fmt"
	"html"
	"mime"
	"mime/multipart"
	"net"
	"net/mail"
	"net/smtp"
	"net/textproto"
	"strconv"
	"strings"
	"time"
)

// errMailDelivery 统一收敛底层网络、TLS 与 SMTP 协议错误，避免向上层泄漏邮件服务器凭据或拓扑。
var errMailDelivery = errors.New("mail delivery failed")

// smtpLoginAuth 实现标准库缺失的 SMTP AUTH LOGIN 交互状态机（依次发送用户名与密码）。
type smtpLoginAuth struct {
	user, password, host string
	step                 int
}

func (smtpLoginAuth) String() string   { return "SMTPLoginAuth [redacted]" }
func (smtpLoginAuth) GoString() string { return "SMTPLoginAuth [redacted]" }

// Start 启动 LOGIN 认证前强制要求连接已处于 TLS 加密且服务端主机名匹配，防止明文泄漏密码。
func (a *smtpLoginAuth) Start(server *smtp.ServerInfo) (string, []byte, error) {
	if !server.TLS || server.Name != a.host {
		return "", nil, errMailDelivery
	}
	return "LOGIN", nil, nil
}

// Next 按步骤响应服务端的用户名/密码质询，超过两步则中止认证防止协议异常循环。
func (a *smtpLoginAuth) Next(_ []byte, more bool) ([]byte, error) {
	if !more {
		return nil, nil
	}
	a.step++
	switch a.step {
	case 1:
		return []byte(a.user), nil
	case 2:
		return []byte(a.password), nil
	default:
		return nil, errMailDelivery
	}
}

// smtpConfig 保存 SMTP 服务器连接配置与可选自定义根证书池（供测试/私签环境使用）。
type smtpConfig struct {
	host, port, user, password string
	roots                      *x509.CertPool
}

func (smtpConfig) String() string   { return "SMTPConfig [redacted]" }
func (smtpConfig) GoString() string { return "SMTPConfig [redacted]" }

// smtpFromLookup 从环境变量读取 SMTP 配置，优先兼容 NUXT_SMTP_* 前缀再回退通用 SMTP_* 变量。
func smtpFromLookup(lookup func(string) (string, bool)) smtpConfig {
	get := func(key string) string {
		if v, ok := lookup("NUXT_" + key); ok {
			return v
		}
		v, _ := lookup(key)
		return v
	}
	return smtpConfig{host: get("SMTP_HOST"), port: get("SMTP_PORT"), user: get("SMTP_USER"), password: get("SMTP_PASS")}
}

// SendOTP 向目标邮箱投递包含纯文本与 HTML 双版本的验证码邮件。
func (s smtpConfig) SendOTP(ctx context.Context, to, code string) error {
	return s.sendMail(ctx, to, "Your verification code", "Your verification code is "+code,
		"<p>Your verification code is <strong>"+code+"</strong></p>")
}

// SendLoginAlert 发送账号登录安全提醒邮件，对消息、IP 与 User-Agent 执行 HTML 转义防止内容注入。
func (s smtpConfig) SendLoginAlert(ctx context.Context, to, message, ip, agent string) error {
	const advice = "如果这不是你本人操作，请尽快修改密码并注销其他设备。"
	text := message + "\r\nIP: " + ip + "\r\nUser-Agent: " + agent + "\r\n" + advice
	body := "<p>" + html.EscapeString(message) + "</p><p><strong>IP:</strong> " +
		html.EscapeString(ip) + "</p><p><strong>User-Agent:</strong> " + html.EscapeString(agent) + "</p><p>" + advice + "</p>"
	return s.sendMail(ctx, to, "账号登录安全提醒", text, body)
}

// sendMail 执行完整 SMTPS 投递：校验参数与邮件地址 -> 组装 multipart/alternative MIME 报文 ->
// 带 15 秒超时和 ctx 取消联动建立 TLS 1.2+ 连接 -> 优先协商 PLAIN（其次 LOGIN）认证并投递退出。
func (s smtpConfig) sendMail(ctx context.Context, to, subject, text, htmlBody string) error {
	// 严格拒绝非法端口及包含斜杠或换行符的主机/邮箱，杜绝 SMTP 命令与邮件头注入。
	port, err := strconv.Atoi(s.port)
	if err != nil || port < 1 || port > 65535 || s.host == "" || strings.ContainsAny(s.host, "/\r\n") || s.user == "" || s.password == "" || strings.ContainsAny(s.user+to, "\r\n") {
		return errMailDelivery
	}
	from, err := mail.ParseAddress(s.user)
	if err != nil {
		return errMailDelivery
	}
	recipient, err := mail.ParseAddress(to)
	if err != nil {
		return errMailDelivery
	}
	// 构建同时包含纯文本与 HTML 的 multipart/alternative 正文，并用 Q-Encoding 编码 UTF-8 主题。
	var body bytes.Buffer
	writer := multipart.NewWriter(&body)
	for _, part := range []struct{ contentType, text string }{{"text/plain; charset=UTF-8", text}, {"text/html; charset=UTF-8", htmlBody}} {
		h := textproto.MIMEHeader{}
		h.Set("Content-Type", part.contentType)
		h.Set("Content-Transfer-Encoding", "8bit")
		w, e := writer.CreatePart(h)
		if e != nil {
			return errMailDelivery
		}
		if _, e = w.Write([]byte(part.text)); e != nil {
			return errMailDelivery
		}
	}
	if writer.Close() != nil {
		return errMailDelivery
	}
	message := fmt.Sprintf("From: %s\r\nTo: %s\r\nSubject: %s\r\nMIME-Version: 1.0\r\nContent-Type: multipart/alternative; boundary=%q\r\n\r\n", from.String(), recipient.String(), mime.QEncoding.Encode("UTF-8", subject), writer.Boundary()) + body.String()
	dialer := net.Dialer{Timeout: 15 * time.Second}
	conn, err := dialer.DialContext(ctx, "tcp", net.JoinHostPort(s.host, strconv.Itoa(port)))
	if err != nil {
		return errMailDelivery
	}
	defer conn.Close()
	if conn.SetDeadline(time.Now().Add(15*time.Second)) != nil {
		return errMailDelivery
	}
	// net/smtp 读写本身不接收 context，这里监听 ctx.Done() 主动关闭底层 TCP 连接实现可取消投递。
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = conn.Close()
		case <-done:
		}
	}()
	secure := tls.Client(conn, &tls.Config{ServerName: s.host, RootCAs: s.roots, MinVersion: tls.VersionTLS12})
	if secure.HandshakeContext(ctx) != nil {
		return errMailDelivery
	}
	client, err := smtp.NewClient(secure, s.host)
	if err != nil {
		return errMailDelivery
	}
	defer client.Close()
	// 检查服务端 AUTH 扩展能力，优先使用标准 PLAIN，不支持时回退到自定义 LOGIN。
	available, mechanisms := client.Extension("AUTH")
	if !available {
		return errMailDelivery
	}
	var authentication smtp.Auth
	for _, mechanism := range strings.Fields(mechanisms) {
		if strings.EqualFold(mechanism, "PLAIN") {
			authentication = smtp.PlainAuth("", s.user, s.password, s.host)
			break
		}
	}
	if authentication == nil {
		for _, mechanism := range strings.Fields(mechanisms) {
			if strings.EqualFold(mechanism, "LOGIN") {
				authentication = &smtpLoginAuth{user: s.user, password: s.password, host: s.host}
				break
			}
		}
	}
	if authentication == nil || client.Auth(authentication) != nil || client.Mail(from.Address) != nil || client.Rcpt(recipient.Address) != nil {
		return errMailDelivery
	}
	data, err := client.Data()
	if err != nil {
		return errMailDelivery
	}
	if _, err = data.Write([]byte(message)); err != nil {
		_ = data.Close()
		return errMailDelivery
	}
	if data.Close() != nil {
		return errMailDelivery
	}
	if client.Quit() != nil {
		return errMailDelivery
	}
	return nil
}
