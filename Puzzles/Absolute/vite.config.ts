import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

const TYPES: Record<string, string> = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.html': 'text/html',
  '.json': 'application/json',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.webmanifest': 'application/manifest+json',
};

// This project has no @types/node (the scripts cast `process` the same way), so the two
// Node modules the dev server needs are loaded untyped and described here.
interface NodeFs {
  statSync(p: string): { isFile(): boolean };
  createReadStream(p: string): { pipe(dest: unknown): void };
}
interface NodePath {
  resolve(...parts: string[]): string;
  extname(p: string): string;
  sep: string;
}

/**
 * Dev server only: the page loads the site-wide scripts (/shared/auth.js, awards.js, ...)
 * from the website root, which is outside this project. This serves any such path from the
 * repo root, so `npm run dev` has sign-in, awards and comments working. Files in this
 * project and Vite's own paths win. `vite build` never runs this.
 */
function siteRoot(): Plugin {
  return {
    name: 'site-root',
    apply: 'serve',
    async configureServer(server) {
      const { statSync, createReadStream } = (await import('node:fs' as string)) as NodeFs;
      const { resolve, extname, sep } = (await import('node:path' as string)) as NodePath;
      const isFile = (p: string) => {
        try {
          return statSync(p).isFile();
        } catch {
          return false;
        }
      };
      const PROJECT = resolve(server.config.root);
      const SITE = resolve(PROJECT, '../..'); // the website's repo root
      server.middlewares.use((req, res, next) => {
        // No @types/node here, so the request's url isn't typed.
        const url = (req as { url?: string }).url ?? '/';
        const path = decodeURIComponent(url.split('?')[0]);
        // The project has no index page; the bare address opens the game.
        if (path === '/') {
          res.statusCode = 302;
          res.setHeader('Location', '/absolute.html');
          res.end();
          return;
        }
        if (path.startsWith('/@') || path.startsWith('/node_modules/')) return next();
        const file = resolve(SITE, '.' + path);
        if (!file.startsWith(SITE + sep) || file.startsWith(PROJECT + sep)) return next();
        if (isFile(resolve(PROJECT, '.' + path)) || !isFile(file)) return next();
        res.setHeader('Content-Type', TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream');
        res.setHeader('Cache-Control', 'no-store');
        createReadStream(file).pipe(res);
      });
    },
  };
}

// The website serves the build from Puzzles/Absolute/play/, so asset paths are relative.
// absolute.html is the public Daily / Free Play page; lab.html is the designer's lab.
export default defineConfig({
  base: './',
  plugins: [siteRoot()],
  worker: { format: 'es' },
  build: {
    rollupOptions: {
      input: {
        absolute: 'absolute.html',
        lab: 'lab.html',
      },
    },
  },
  test: { include: ['tests/**/*.test.ts'], testTimeout: 60000 },
});
