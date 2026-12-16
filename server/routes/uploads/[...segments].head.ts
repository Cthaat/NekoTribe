// 已退役旧路径 /uploads/** 的 HEAD 拦截入口，直接复用同目录 [...segments].get.ts 返回 410 Gone 与 no-store 头。
export { default } from './[...segments].get';
