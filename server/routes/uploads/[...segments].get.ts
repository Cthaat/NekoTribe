import { defineEventHandler, getRouterParam, setResponseHeader, setResponseStatus } from 'h3';

export default defineEventHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'no-store');
  setResponseStatus(
    event,
    410,
    'Legacy uploads path removed'
  );
  const rawPath = (event.node.req.originalUrl || event.node.req.url || '').split('?', 1)[0] ?? '';
  const requestedPath = rawPath.startsWith('/uploads/')
    ? rawPath
    : `/uploads/${getRouterParam(event, 'segments') || ''}`;

  return {
    code: 410,
    message:
      'Legacy /uploads path removed. Public files are served from /storage.',
    data: {
      requested_path: requestedPath,
      storage_base: '/storage'
    },
    meta: null
  };
});
