import { defineConfig, type Plugin } from 'vite';
import { svelte } from '@sveltejs/vite-plugin-svelte';
import { readFile } from 'node:fs/promises';
// @ts-expect-error: plain .mjs modules shared with the production server
import { createCensus } from './server/census.mjs';
// @ts-expect-error: as above
import { createRelay } from './server/relay.mjs';

// The dev server answers the relay and Census's /_e with the same code as production.
function appRoutes(): Plugin {
  const census = createCensus({ site: 'pitcher' });
  const relay = createRelay();
  const middleware = async (req: any, res: any, next: (error?: unknown) => void) => {
    try {
      if (await census(req, res)) return;
      await relay(req, res, () => next());
    } catch (error) {
      next(error);
    }
  };
  return {
    name: 'pitcher-routes',
    configureServer: (server) => void server.middlewares.use(middleware),
    configurePreviewServer: (server) => void server.middlewares.use(middleware),
  };
}

// public/boot.js runs before the first paint (the theme, the splash). As a file it would put a network round trip in
// front of the first pixel, which an installed app shows as a white screen, so the build writes it into the page
// (Fundus's pattern). The server allows it by its hash (server/server.mjs).
function inlineBoot(): Plugin {
  return {
    name: 'pitcher-inline-boot',
    apply: 'build',
    transformIndexHtml: {
      order: 'post',
      async handler(html) {
        const tag = '<script src="/boot.js"></script>';
        if (!html.includes(tag)) throw new Error('index.html no longer loads /boot.js the same way');
        const code = await readFile('public/boot.js', 'utf8');
        if (/<\/script/i.test(code)) throw new Error('boot.js holds a </script and cannot be inlined');
        return html.replace(tag, () => `<script>\n${code.trimEnd()}\n    </script>`);
      },
    },
  };
}

export default defineConfig({
  plugins: [svelte(), appRoutes(), inlineBoot()],
  // 7200 is the NAS port; locally the app runs beside it.
  server: { port: 7210, strictPort: true },
  preview: { port: 7211, strictPort: true },
  build: {
    target: 'es2022',
    cssTarget: ['chrome123', 'safari17.5', 'firefox120'],
    // The CSP allows fonts from 'self' only, not data: (learnings/toolchain.md).
    assetsInlineLimit: 0,
    // youtubei.js is ~670 kB on its own; it loads only when a link is pasted.
    chunkSizeWarningLimit: 800,
  },
  worker: { format: 'es' },
});
