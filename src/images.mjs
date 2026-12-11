import { closeSync, constants, fstatSync, mkdtempSync, openSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { extname, isAbsolute, join, parse as parsePath, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readAt } from './util.mjs'
export function createImageRenderer({ lark, log, platform, codexHome }) {
  const temporary = realpathSync(tmpdir())
  function isWithin(root, path) {
    const child = relative(root, path)
    return Boolean(child) && !isAbsolute(child) && !child.split(sep).includes('..')
  }

  function imagePath(notice, destination) {
    let file
    if (destination.startsWith('file://')) {
      file = fileURLToPath(destination)
    } else {
      if ((!isAbsolute(destination) && /^[a-z][a-z0-9+.-]*:/i.test(destination)) || /^\/\//.test(destination)) return null
      file = resolve(notice.cwd, decodeURIComponent(destination.replace(/\\([ ()])/g, '$1')))
    }
    const path = realpathSync(file)
    const home = realpathSync(homedir())
    const project = realpathSync(notice.cwd)
    const generated = join(codexHome, 'generated_images', notice.thread_id)
    const visuals = relative(join(codexHome, 'visualizations'), path).split(sep)
    const isGenerated = isWithin(generated, path)
    const isVisualization = /^\d{4}$/.test(visuals[0]) && /^\d{2}$/.test(visuals[1]) &&
      /^\d{2}$/.test(visuals[2]) && visuals[3] === notice.thread_id && visuals.length > 4
    const isProjectImage = project !== parsePath(project).root && project !== home && project !== temporary &&
      !project.startsWith(codexHome + sep) && project !== codexHome && isWithin(project, path) &&
      !relative(project, path).split(sep).some((part) => part.startsWith('.'))
    return isGenerated || isVisualization || isProjectImage ? path : null
  }

  function imageBytes(path) {
    const fd = openSync(path, constants.O_RDONLY | (platform === 'win32' ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK))
    try {
      const stats = fstatSync(fd)
      if (!stats.isFile() || stats.size < 12 || stats.size > 10_000_000) return null
      const bytes = readAt(fd, 0, stats.size)
      const type = extname(path).toLowerCase()
      const png = bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
      const jpg = bytes.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
      const gif = /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6))
      const webp = bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
      return ({ '.png': png, '.jpg': jpg, '.jpeg': jpg, '.gif': gif, '.webp': webp })[type] ? bytes : null
    } finally {
      closeSync(fd)
    }
  }

  async function uploadImage(path) {
    const bytes = imageBytes(path)
    if (!bytes) throw new Error('Unsupported image file')
    const temp = mkdtempSync(join(tmpdir(), 'codex-feishu-image-'))
    const filename = 'image' + extname(path).toLowerCase()
    const staged = join(temp, filename)
    try {
      writeFileSync(staged, bytes, { mode: 0o600 })
      const { stdout } = await lark.run(['im', 'images', 'create', '--as', 'bot', '--data',
        '{"image_type":"message"}', '--file', 'image=./' + filename],
      { cwd: temp, timeout: 30000, maxBuffer: 64 * 1024 })
      const key = JSON.parse(stdout).data?.image_key
      if (!/^img_[a-zA-Z0-9_-]+$/.test(key ?? '')) throw new Error('Missing Feishu image key')
      return key
    } finally {
      try {
        unlinkSync(staged)
      } catch (error) {
        if (error.code !== 'ENOENT') log('could not remove staged image')
      }
      try {
        rmdirSync(temp)
      } catch {
        log('could not remove image staging directory')
      }
    }
  }

  async function prepareImages(notice) {
    if (!notice.result.includes('![')) return notice.result

    const uploads = new Map()
    let fence = null
    const lines = notice.result.split('\n')
    for (const [index, line] of lines.entries()) {
      const opening = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
      if (opening) {
        const marker = opening[1]
        if (!fence) fence = marker
        else if (marker[0] === fence[0] && marker.length >= fence.length && !opening[2].trim()) fence = null
        continue
      }
      if (fence || /^(?: {4}|\t)/.test(line)) continue

      const tokens = line.matchAll(/(`+)[^`].*?\1|(?<!\\)!\[([^\]\n]*)\]\((<[^>\n]+>|(?:\\.|[^()\n])+)\)/g)
      let cursor = 0
      let result = ''
      for (const token of tokens) {
        const [, code, alt, reference] = token
        if (code || !reference) continue
        const destination = reference.trim().replace(/^<(.+)>$/, '$1')
        if (/^img_[\w-]+$|^(?:https?:)?\/\//i.test(destination)) continue

        result += line.slice(cursor, token.index)
        cursor = token.index + token[0].length
        try {
          const path = imagePath(notice, destination)
          if (!path) throw new Error('Image is outside the task directory')
          if (!uploads.has(path)) uploads.set(path, uploadImage(path))
          result += '![' + alt + '](' + await uploads.get(path) + ')'
        } catch (error) {
          log('image not forwarded (' + (error.code ?? error.name) + ')')
          result += (alt || '图片') + '（图片未能转发）'
        }
      }
      if (cursor) lines[index] = result + line.slice(cursor)
    }
    return lines.join('\n')
  }
  return prepareImages
}
