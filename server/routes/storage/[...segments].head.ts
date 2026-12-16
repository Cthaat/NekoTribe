// 托管公开存储对象的 HEAD 探测端点（HEAD /storage/**）。
// 直接复用同目录 [...segments].get.ts 处理器，内部根据 event.method === 'HEAD' 仅返回元信息响应头。
export { default } from './[...segments].get';
