// Node globals the main-process code touches, set before any of it loads.
import { Buffer } from 'buffer'
const g = globalThis as unknown as Record<string, unknown>
g.Buffer ??= Buffer
g.process ??= { env: {}, pid: 1, platform: 'web', resourcesPath: '/app/resources', versions: {}, cwd: () => '/', nextTick: (f: () => void) => queueMicrotask(f) }
g.global ??= globalThis
// Tests run without API calls: ?fake in the address, as CYBERKITTY_FAKE_WRITER does on the desktop.
try {
  if (new URLSearchParams(location.search).has('fake')) (g.process as { env: Record<string, string> }).env.CYBERKITTY_FAKE_WRITER = '1'
} catch {
  // no location
}
