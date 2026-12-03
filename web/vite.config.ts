// The iPad build: the whole app in one web page (see web/main.ts).
import { resolve } from 'node:path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const r = (p: string): string => resolve(__dirname, p)

/** A service worker that keeps every built file, so the app opens offline. */
function serviceWorker(): Plugin {
  return {
    name: 'ck-sw',
    apply: 'build',
    generateBundle(_o, bundle) {
      const files = ['./', ...Object.keys(bundle).map((f) => `./${f}`), './manifest.webmanifest', './icon-180.png', './icon-192.png', './icon-512.png']
      const version = Date.now().toString(36)
      this.emitFile({
        type: 'asset',
        fileName: 'sw.js',
        source: `const V='ck-${version}';const FILES=${JSON.stringify(files)};
self.addEventListener('install',e=>{e.waitUntil(caches.open(V).then(c=>c.addAll(FILES)).then(()=>self.skipWaiting()))});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==V).map(k=>caches.delete(k)))).then(()=>self.clients.claim()))});
self.addEventListener('fetch',e=>{const u=new URL(e.request.url);if(e.request.method!=='GET'||u.origin!==location.origin)return;
if(e.request.mode==='navigate'){e.respondWith(fetch(e.request).then(res=>{const c=res.clone();caches.open(V).then(x=>x.put('./',c));return res}).catch(()=>caches.match('./')));return}
e.respondWith(caches.match(e.request).then(m=>m||fetch(e.request)))});`
      })
    }
  }
}

export default defineConfig({
  root: r('.'),
  base: './',
  publicDir: r('public'),
  plugins: [react(), serviceWorker()],
  resolve: {
    alias: [
      { find: '@shared', replacement: r('../src/shared') },
      { find: /^electron$/, replacement: r('shim/electron.ts') },
      { find: /^chokidar$/, replacement: r('shim/chokidar.ts') },
      { find: /^(node:)?fs$/, replacement: r('shim/fs.ts') },
      { find: /^(node:)?path$/, replacement: 'path-browserify' },
      { find: /^(node:)?crypto$/, replacement: r('shim/crypto.ts') },
      { find: /^(node:)?url$/, replacement: r('shim/url.ts') }
    ]
  },
  define: { 'process.env.NODE_ENV': JSON.stringify('production') },
  build: { outDir: r('../dist-web'), emptyOutDir: true, target: 'safari16', chunkSizeWarningLimit: 4000 }
})
