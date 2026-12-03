// chokidar, in a browser: the in-memory file system reports every change itself.
import { onFsEvent, type FsEvent } from './fs'

type Opts = { ignored?: (p: string) => boolean }
export type FSWatcher = { on(ev: FsEvent['kind'], cb: (p: string) => void): FSWatcher; close(): Promise<void> }

export function watch(root: string, opts: Opts = {}): FSWatcher {
  const cbs = new Map<string, ((p: string) => void)[]>()
  const pre = root.endsWith('/') ? root : root + '/'
  const off = onFsEvent((e) => {
    if (!e.path.startsWith(pre) || opts.ignored?.(e.path)) return
    // Events arrive after the write, like a watcher's would.
    setTimeout(() => cbs.get(e.kind)?.forEach((cb) => cb(e.path)), 20)
  })
  const w: FSWatcher = {
    on(ev, cb) {
      if (!cbs.has(ev)) cbs.set(ev, [])
      cbs.get(ev)!.push(cb)
      return w
    },
    async close() {
      off()
    }
  }
  return w
}
export default { watch }
