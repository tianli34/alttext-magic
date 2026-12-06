/**
 * 静态服务器（仅本机预览用）
 * ------------------------------------------------------------
 * 出片流程走 file:// 协议，不需要它；这个脚本只是为了让浏览器
 * 能通过 http:// 打开 render/index.html，从而启用预览控件。
 *
 * 用法（PowerShell）：
 *   node scripts/screencast/serve-preview.mjs
 *   node scripts/screencast/serve-preview.mjs --port 4180
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

const argv = process.argv.slice(2);
const pi = argv.indexOf('--port');
const PORT = Number(pi === -1 ? (process.env.PORT || 4180) : argv[pi + 1]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.mp4': 'video/mp4',
  '.srt': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

http
  .createServer((req, res) => {
    let rel = decodeURIComponent((req.url || '/').split('?')[0]);
    if (rel === '/') rel = '/docs/screencast/render/index.html';

    const file = path.join(root, rel);
    if (!file.startsWith(root)) {
      res.writeHead(403).end('forbidden');
      return;
    }

    fs.stat(file, (err, st) => {
      if (err) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 ' + rel);
        return;
      }
      const target = st.isDirectory() ? path.join(file, 'index.html') : file;
      fs.readFile(target, (err2, buf) => {
        if (err2) {
          res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 ' + rel);
          return;
        }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(target).toLowerCase()] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        res.end(buf);
      });
    });
  })
  .listen(PORT, '127.0.0.1', () => {
    console.log(`预览地址 http://127.0.0.1:${PORT}/docs/screencast/render/index.html?preview=1`);
    console.log('按 Ctrl+C 停止');
  });
