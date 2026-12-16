// 前后端共享的聊天页面路由匹配工具：识别带语言前缀（en/zh）的聊天主路径，
// 用于区分全屏聊天文档视图与普通社区页面的布局或渲染策略。

// 判断路径是否为 `/en/chat` 或 `/zh/chat`（不区分大小写，允许可选尾斜杠）。
export const isChatPath = (path: string) => /^\/(?:en|zh)\/chat\/?$/i.test(path);
