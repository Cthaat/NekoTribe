// GET /api/health 服务存活探针接口（Liveness Probe）：
// 无需鉴权且不探测外部依赖（数据库/缓存），仅返回固定服务标识与当前 UTC 时间戳，
// 供容器编排与负载均衡快速判断 Nitro 进程是否存活。

/** 健康检查响应载荷。 */
interface HealthCheckResponse {
  status: 'ok';
  service: 'nekotribe';
  timestamp: string;
}

/** 处理存活探针请求，返回固定状态与当前 ISO-8601 时间戳。 */
export default defineEventHandler(
  (): HealthCheckResponse => {
    return {
      status: 'ok',
      service: 'nekotribe',
      timestamp: new Date().toISOString()
    };
  }
);
