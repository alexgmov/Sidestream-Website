import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../public/', import.meta.url));
const port = Number(process.env.COSMOS_PREVIEW_PORT || 5184);
const mime = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.mp4': 'video/mp4', '.json': 'application/json' };

function json(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

const server = http.createServer(async (request, response) => {
  // This helper is deliberately loopback-only and never a production API.
  if (!['localhost', '127.0.0.1'].some(host => request.headers.host === `${host}:${port}`)) {
    return json(response, 403, { error: 'Local preview only.' });
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    return json(response, 405, { error: 'Method not allowed.' });
  }
  if (request.headers['sec-fetch-site'] === 'cross-site') {
    return json(response, 403, { error: 'Open the local preview directly.' });
  }
  const url = new URL(request.url, `http://localhost:${port}`);

  try {
    const pathname = decodeURIComponent(url.pathname === '/' ? '/cosmos.html' : url.pathname);
    const filename = path.resolve(root, `.${pathname}`);
    if (!filename.startsWith(root) || pathname.split('/').some(part => part.startsWith('.'))) {
      return json(response, 404, { error: 'Not found.' });
    }
    const info = await stat(filename);
    if (!info.isFile()) return json(response, 404, { error: 'Not found.' });
    const bytes = await readFile(filename);
    const headers = { 'Content-Type': mime[path.extname(filename)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Robots-Tag': 'noindex, nofollow', 'X-Content-Type-Options': 'nosniff' };
    const range = request.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    if (range) {
      const start = Number(range[1]);
      const end = Math.min(Number(range[2] || bytes.length - 1), bytes.length - 1);
      if (start > end || start >= bytes.length) { response.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }); response.end(); return; }
      response.writeHead(206, { ...headers, 'Accept-Ranges': 'bytes', 'Content-Range': `bytes ${start}-${end}/${bytes.length}`, 'Content-Length': end - start + 1 });
      response.end(request.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
    } else {
      response.writeHead(200, { ...headers, 'Content-Length': bytes.length, 'Accept-Ranges': 'bytes' });
      response.end(request.method === 'HEAD' ? undefined : bytes);
    }
  } catch { json(response, 404, { error: 'Not found.' }); }
});

server.listen(port, '127.0.0.1', () => console.log(`Sidestream preview: http://localhost:${port}/cosmos.html`));
