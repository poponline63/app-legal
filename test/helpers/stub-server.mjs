// A local HTTP server that stands in for scholarship sites in the link-check
// tests. It listens on 127.0.0.1 only. Each route is a function (req, res).
// Unknown paths answer 404. Every request is recorded so tests can see what
// the script asked for (method and path).

import { createServer } from 'node:http';

export async function stubServer(routes) {
  const requests = [];
  const hung = new Set();
  const server = createServer((req, res) => {
    const path = req.url.split('?')[0];
    requests.push({ method: req.method, path, headers: req.headers });
    const handler = routes[path];
    if (!handler) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('not found');
      return;
    }
    handler(req, res, { hang: () => hung.add(res) });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  return {
    url: (path) => `http://127.0.0.1:${port}${path}`,
    requests,
    async close() {
      for (const res of hung) res.destroy();
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

/** Common handlers. */
export const reply = {
  status: (code, body = '', headers = {}) => (req, res) => {
    res.writeHead(code, { 'content-type': 'text/html', ...headers });
    res.end(req.method === 'HEAD' ? undefined : body);
  },
  redirect: (code, location) => (req, res) => {
    res.writeHead(code, { location });
    res.end();
  },
  // Accept the connection and never answer, so the client's own timeout fires.
  hang: () => (req, res, ctl) => ctl.hang(),
  // Close the socket without any HTTP response.
  reset: () => (req) => req.socket.destroy(),
  byMethod: (map) => (req, res, ctl) => (map[req.method] || map.default)(req, res, ctl),
};
