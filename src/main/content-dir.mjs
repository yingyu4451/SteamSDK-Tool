/**
 * 内容目录的「先清空、再放新内容」。
 *
 * 导入时不能只靠 cpSync 覆盖：目标目录里上一次构建留下、新包里没有的文件
 * 会原样留着，下次上传就一起进 Depot（旧插件、旧 QA 工具都这么混进去的）。
 * 这里统一成「清空内容目录 → 复制新内容」。
 */

import fs from 'node:fs'
import path from 'node:path'

/** 比较路径用：去掉末尾分隔符并统一大小写（Windows 不区分大小写） */
export function normalizePath(p) {
  return path.resolve(String(p || '')).replace(/[\\/]+$/, '').toLowerCase()
}

export function samePath(a, b) {
  return normalizePath(a) === normalizePath(b)
}

/** child 是否就是 parent，或位于 parent 里面 */
export function isInside(child, parent) {
  const c = normalizePath(child)
  const p = normalizePath(parent)
  return c === p || c.startsWith(p + path.sep)
}

/**
 * 删掉目录里的所有东西，目录本身保留（保留 ACL、目录属性，也避免删掉正在被
 * 当成工作目录的文件夹）。只读文件用 rmSync 的 force 处理。
 */
export function emptyDir(dir) {
  const abs = path.resolve(String(dir))
  if (abs === path.parse(abs).root) {
    const err = new Error('refusing to empty a drive root')
    err.code = 'root'
    throw err
  }

  let entries
  try {
    entries = fs.readdirSync(abs, { withFileTypes: true })
  } catch (e) {
    if (e.code === 'ENOENT') return
    throw e
  }

  for (const entry of entries) {
    fs.rmSync(path.join(abs, entry.name), {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 120
    })
  }
}

/**
 * 清空 dest 的内容，再把 src 的内容复制进去。
 *
 * - src 和 dest 是同一个目录：跳过（绝不能清空源目录）
 * - dest 在 src 里面：拒绝（清空后再复制 src 会把 dest 自己套进去）
 * - src 在 dest 里面：先把 src 暂存到 stageRoot，再清空 dest、从暂存复制
 *
 * 失败时抛带 phase / code 的 Error，调用方据此给出具体提示。
 */
export function replaceDirContents(src, dest, opts = {}) {
  const srcAbs = path.resolve(String(src))
  const destAbs = path.resolve(String(dest))

  if (samePath(srcAbs, destAbs)) return { skipped: true, staged: false }

  const fail = (code, phase, message) => {
    const err = new Error(message)
    err.code = code
    err.phase = phase
    return err
  }

  // 先确认源目录真的在、真的是目录 —— 源有问题时一个字节都不能删
  let srcStat
  try {
    srcStat = fs.statSync(srcAbs)
  } catch {
    throw fail('missing-source', 'layout', 'source does not exist')
  }
  if (!srcStat.isDirectory()) {
    throw fail('missing-source', 'layout', 'source is not a directory')
  }

  let srcEntries
  try {
    srcEntries = fs.readdirSync(srcAbs)
  } catch (e) {
    throw fail('unreadable-source', 'layout', e.message)
  }
  if (!srcEntries.length) {
    throw fail('empty-source', 'layout', 'source is empty')
  }

  if (isInside(destAbs, srcAbs)) {
    throw fail('dest-in-source', 'layout', 'destination is inside source')
  }

  let stage = ''
  try {
    let copyFrom = srcAbs

    // 源在目标里面时，清空目标会连源一起删掉：先复制到暂存区保住它。
    if (isInside(srcAbs, destAbs)) {
      let stageRoot = path.resolve(String(opts.stageRoot || path.dirname(destAbs)))
      // 暂存区不能放在目标（马上要清空）或源（复制时踩到自己）里面
      if (isInside(stageRoot, destAbs) || isInside(stageRoot, srcAbs)) {
        stageRoot = path.dirname(destAbs)
      }
      try {
        fs.mkdirSync(stageRoot, { recursive: true })
      } catch (e) {
        throw fail('stage-failed', 'stage', e.message)
      }
      stage = path.join(stageRoot, `.import-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`)
      try {
        fs.cpSync(srcAbs, stage, { recursive: true, force: true })
      } catch (e) {
        throw fail('stage-failed', 'stage', e.message)
      }
      copyFrom = stage
    }

    try {
      fs.mkdirSync(destAbs, { recursive: true })
    } catch (e) {
      throw fail('dest-unavailable', 'layout', e.message)
    }
    try {
      emptyDir(destAbs)
    } catch (e) {
      if (e.code === 'root') throw e
      throw fail('clear-failed', 'clear', e.message)
    }

    try {
      fs.cpSync(copyFrom, destAbs, { recursive: true, force: true })
    } catch (e) {
      throw fail('copy-failed', 'copy', e.message)
    }

    return { skipped: false, staged: !!stage }
  } finally {
    if (stage) {
      try {
        fs.rmSync(stage, { recursive: true, force: true })
      } catch {
        /* 暂存区清不掉不该盖住真正的导入结果 */
      }
    }
  }
}
