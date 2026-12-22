import fs from 'node:fs'

const sleeper = new Int32Array(new SharedArrayBuffer(4))

/** Windows 上杀软/索引器短暂占用文件时 rename 会报 EACCES/EBUSY/EPERM，重试而不是直接失败。 */
export function renameSyncWithRetry(from, to) {
  for (let attempt = 1; ; attempt++) {
    try { fs.renameSync(from, to); return }
    catch (error) {
      if (!['EACCES', 'EBUSY', 'EPERM'].includes(error?.code) || attempt >= 6) throw error
      Atomics.wait(sleeper, 0, 0, 40 * attempt)
    }
  }
}
