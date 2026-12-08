import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);
const root = fileURLToPath(new URL('../public/', import.meta.url));
const port = Number(process.env.COSMOS_PREVIEW_PORT || 5184);
const cache = new Map();
let activeSearches = 0;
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
    return json(response, 403, { error: 'Open the preview to search.' });
  }
  const url = new URL(request.url, `http://localhost:${port}`);
  if (url.pathname === '/api/preview/youtube-search') {
    const query = (url.searchParams.get('q') || '').trim();
    if (request.method === 'HEAD') return json(response, 405, { error: 'Use GET.' });
    if (query.length < 2 || query.length > 120 || /[\x00-\x1f]/.test(query)) {
      return json(response, 400, { error: 'Enter a search between 2 and 120 characters.' });
    }
    const existing = cache.get(query.toLowerCase());
    if (existing && Date.now() - existing.at < 300_000) return json(response, 200, existing.data);
    if (activeSearches >= 2) return json(response, 429, { error: 'Another search is finishing. Please try again in a moment.' });
    activeSearches++;
    try {
      // Fixed executable and argument array. No shell, downloads, cookies, or user config.
      const { stdout } = await run('yt-dlp', [
        '--ignore-config', '--flat-playlist', '--dump-single-json', '--no-warnings',
        '--skip-download', '--socket-timeout', '12', '--retries', '1',
        '--playlist-end', '12', `ytsearch12:${query}`,
      ], { timeout: 35_000, maxBuffer: 4 * 1024 * 1024 });
      const playlist = JSON.parse(stdout);
      const videos = (playlist.entries || []).filter(item => /^[a-zA-Z0-9_-]{11}$/.test(item.id)).slice(0, 12).map(item => ({
        id: item.id,
        title: String(item.title || 'YouTube video').slice(0, 300),
        channel: String(item.channel || item.uploader || 'YouTube').slice(0, 150),
        duration: Number.isFinite(item.duration) ? item.duration : null,
        views: Number.isFinite(item.view_count) ? item.view_count : null,
        thumbnail: `https://i.ytimg.com/vi/${item.id}/hqdefault.jpg`,
        url: `https://www.youtube.com/watch?v=${item.id}`,
      }));
      const data = { query, videos };
      if (cache.size >= 30) cache.delete(cache.keys().next().value);
      cache.set(query.toLowerCase(), { at: Date.now(), data });
      json(response, 200, data);
    } catch {
      json(response, 502, { error: 'YouTube is taking a little longer. Try again, or use a different search.' });
    } finally { activeSearches--; }
    return;
  }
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
