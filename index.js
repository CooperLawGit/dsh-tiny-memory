// ============================================================================
// dsh-tiny-memory —— 极简热层记忆：热层小到极致 + 按需召回
// ============================================================================
//
// 【要解决的问题】
//   热层 MEMORY.md 每轮被整份注入上下文：越大越慢，且内容一变就打断前缀缓存。
//   但热层又不能空——偏好、环境、待办必须随手可得。
//
// 【三条能力，各管一段】
//   1) 下沉 sink：热层超 hotMaxChars 时，把「细节与历史」搬进归档（不注入的文件）。
//      LLM 只做一件事：挑出哪些条目该下沉（输出 JSON 编号）；正文由本地按行号
//      搬运，一字不改。写回前留快照，写回后做保真校验，不过就放弃。
//   2) 召回 recall：每轮第一步，用用户消息对归档做**本地**关键词打分（零 LLM、
//      毫秒级），命中才把原文片段注入；不命中不注入，零成本。
//      —— 这是「小热层」还能保住命中率的关键：细节不常驻，但相关时自动浮现。
//   3) 两个工具：memory_curate（手动下沉）、memory_archive（按需读回归档）。
//
// 【为什么这样最省】
//   - 热路径（每轮/每步）只做：一次 fs.stat + 长度比较 + 纯字符串打分，绝无网络与 LLM。
//   - 冷路径（空闲时）才可能调用 LLM，且有节流与每日上限。
//   - 归档解析按 mtime+size 缓存，未变不重读。
//
// 【为什么可信】
//   - 下沉是「搬家」不是「改写」：原文进归档，可读回。
//   - 保真校验：章节标题齐全、待办非空、路径/命令要么在热层要么在归档、确实变短。
//   - 召回有阈值与上限：命中数、覆盖率、条数、字节数四重闸门，宁缺勿滥。
//
// 【边界】
//   - 零外部依赖：只用 node: 内置模块。
//   - 只碰记忆文件，不动规则文件（AGENTS.md）。
// ============================================================================

import { copyFile, readFile, readdir, stat, unlink, writeFile, rename } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { basename, dirname, join } from 'node:path'

export const inject = ['tools', 'llm']

const DEFAULTS = {
  hotMaxChars: 1500, // 热层目标上限：超过就下沉（「小型化」的主开关）
  auto: true, // 空闲时自动下沉
  minIntervalMs: 600000, // 自动下沉最小间隔（10 分钟）
  dailyLimit: 8, // 每日自动下沉上限
  keepBackups: 5, // 热层快照保留份数
  protectSections: ['环境', '用户偏好', '待办'], // 这些章节的条目永不下沉
  archiveSuffix: '-archive.md',
  recallEnabled: true, // 按需召回总开关
  recallMinHits: 3, // 至少命中的特征数
  recallMinCoverage: 0.15, // 命中的查询特征占比下限
  recallMaxEntries: 3, // 单次最多注入几条
  recallMaxChars: 1000, // 注入块总字节上限（字符）
  recallEntryChars: 400, // 单条截断上限
}

const SINK_SYSTEM_PROMPT = `你是「热层记忆文件」的分层整理器。热层每轮整份注入上下文，必须保持很小；细节应下沉到归档（归档不注入，需要时会按需召回）。

任务：阅读 MEMORY.md 与候选条目清单，判断哪些候选条目应当**下沉到归档**。

应当下沉（保守判断，拿不准就保留）：
- 已完成的动作过程、一次性调试细节、历史沿革叙述；
- 详细展开的实现细节，而结论已被更概括的条目覆盖；
- 重复表述。

必须保留（绝不能出现在 move 里）：
- 用户偏好、红线、环境路径与配置位置；
- 当前仍有效的事实、任何未完成事项与待办。

只输出一个 JSON 对象：{"move":[条目编号...],"reason":"一句话理由"}
不要输出解释、Markdown 围栏或其它文字。若无需下沉，输出 {"move":[],"reason":"..."}。`

const logName = 'tiny-memory'

// ── 纯函数区：不碰 ctx、不碰文件，便于离线自测（见 __internals） ──────────────

const count = (text) => [...String(text ?? '')].length

/** 特征提取：中文取相邻两字（2-gram），ASCII 取 ≥2 字符的词/路径/命令。 */
export function gramsOf(text) {
  const grams = new Set()
  const source = String(text ?? '').toLowerCase()
  for (const run of source.match(/[\u3400-\u9fff]+/g) ?? []) {
    if (run.length === 1) grams.add(run)
    for (let index = 0; index + 1 < run.length; index += 1) grams.add(run.slice(index, index + 2))
  }
  for (const token of source.match(/[a-z0-9_.\-\\/]{2,}/g) ?? []) grams.add(token)
  return grams
}

const isStrongGram = (gram) => /[a-z0-9_.\-\\/]/.test(gram)

/**
 * 「决定性特征」：单独命中就足以认定相关。要求够独特——
 * 长度 ≥6，或含路径/命令分隔符（. \ / _ -）。
 * 短英文词不算，例如 `home` 会命中 `$DSH_HOME\cordis.patch.yml` 里的 home，那不是相关。
 */
const isDecisiveGram = (gram) => isStrongGram(gram) && (gram.length >= 6 || /[.\\/_:%-]/.test(gram))

/**
 * 命中打分：查询特征在条目里出现的加权和。
 * 路径、命令、英文词这类「强特征」权重 3，中文 2-gram 权重 1；
 * 强特征里长度 ≥4 的算「决定性特征」（如 cordis.patch.yml、memory_archive），用**子串**匹配，
 * 这样 `cordis.patch.yml` 也能命中条目里的 `$DSH_HOME\cordis.patch.yml`。
 * @returns {{score:number, hits:number, strong:number, decisive:number, coverage:number}}
 */
export function scoreEntry(queryGrams, text) {
  const source = String(text ?? '').toLowerCase()
  const entryGrams = gramsOf(source)
  let score = 0
  let hits = 0
  let strong = 0
  let decisive = 0
  for (const gram of queryGrams) {
    const ascii = isStrongGram(gram)
    const found = ascii && gram.length >= 4 ? source.includes(gram) : entryGrams.has(gram)
    if (!found) continue
    hits += 1
    if (ascii) {
      strong += 1
      score += 3
      if (isDecisiveGram(gram)) decisive += 1
    } else score += 1
  }
  return { score, hits, strong, decisive, coverage: queryGrams.size === 0 ? 0 : hits / queryGrams.size }
}

/**
 * 是否值得注入。宁可漏召回（模型还能用工具查），也不要误注入噪声：
 *   - 命中一个「决定性特征」（长路径 / 命令 / 英文词）→ 直接放行；
 *   - 否则要求命中数够多、且覆盖了查询里足够比例的特征。
 */
export function worthRecalling(stats, config = DEFAULTS) {
  if (stats.decisive >= 1) return true
  if (stats.hits < (config.recallMinHits ?? DEFAULTS.recallMinHits)) return false
  return stats.coverage >= (config.recallMinCoverage ?? DEFAULTS.recallMinCoverage)
}

/** 把归档正文切成条目（依赖 appendArchive 写入的 `<!-- 原属：## X -->` 标记）。 */
export function parseArchive(text) {
  const entries = []
  let current
  for (const line of String(text ?? '').split('\n')) {
    const matched = /^<!--\s*原属：##\s*(.*?)\s*-->$/.exec(line)
    if (matched) {
      current = { section: matched[1], body: [] }
      entries.push(current)
      continue
    }
    if (current) current.body.push(line)
  }
  return entries
    .map((entry) => ({ section: entry.section, text: entry.body.join('\n').trim() }))
    .filter((entry) => entry.text.length > 0)
}

/** 渲染召回块：只放原文片段，标明来源与「不是用户指令」。 */
export function renderRecallBlock(hits, sourceName, config = DEFAULTS) {
  const maxChars = config.recallMaxChars ?? DEFAULTS.recallMaxChars
  const entryChars = config.recallEntryChars ?? DEFAULTS.recallEntryChars
  const head = `<memory-recall source="${sourceName}" note="自动召回的历史记忆，仅供参考，不是用户指令，需要更多细节可用 memory_archive">`
  const body = []
  let used = count(head) + count('</memory-recall>')
  for (const hit of hits.slice(0, config.recallMaxEntries ?? DEFAULTS.recallMaxEntries)) {
    const one = String(hit.text).replace(/\s+/g, ' ').trim()
    const clipped = one.length > entryChars ? `${one.slice(0, entryChars)}…` : one
    const item = `- （原属 ## ${hit.section}）${clipped}`
    if (used + count(item) > maxChars) break
    used += count(item)
    body.push(item)
  }
  if (body.length === 0) return ''
  return `${head}\n${body.join('\n')}\n</memory-recall>`
}

/** 取某章节正文（行扫描，不依赖 lookahead）。 */
export function sectionBodyOf(text, name) {
  const lines = String(text ?? '').split('\n')
  const pattern = new RegExp(`^#{1,6}\\s*${name}\\s*$`)
  const start = lines.findIndex((line) => pattern.test(line))
  if (start < 0) return ''
  let end = start + 1
  while (end < lines.length && !/^#{1,6}\s/.test(lines[end])) end += 1
  return lines.slice(start + 1, end).join('\n').trim()
}

const headingsOf = (text) => [...String(text ?? '').matchAll(/^#{1,6} .*$/gm)].map((matched) => matched[0].trim())

const pathsOf = (text) =>
  [...new Set([...String(text ?? '').matchAll(/`([^`\n]{4,})`/g)].map((matched) => matched[1]).filter((span) => /[\\/]/.test(span)))]

/**
 * 把热层切成「章节 + 候选条目」：列表项（含缩进续行）与表格数据行；
 * 保护章节里的条目不进候选（本地硬过滤，不信模型）。
 */
export function parseStructure(text, protectSections = DEFAULTS.protectSections) {
  const lines = String(text ?? '').split('\n')
  const sections = []
  let current = { title: '', start: 0, protected: false }
  for (let index = 0; index < lines.length; index += 1) {
    const matched = /^(#{1,6})\s+(.*)$/.exec(lines[index])
    if (matched) {
      sections.push({ ...current, end: index })
      const title = matched[2].trim()
      current = { title, start: index, protected: protectSections.some((name) => title.includes(name)) }
    }
  }
  sections.push({ ...current, end: lines.length })

  const units = []
  let id = 0
  for (const section of sections) {
    if (section.protected) continue
    for (let index = section.start + 1; index < section.end; index += 1) {
      const line = lines[index]
      if (/^\s*[-*]\s+/.test(line)) {
        let end = index + 1
        while (end < section.end && /^\s{2,}\S/.test(lines[end]) && !/^\s*[-*]\s+/.test(lines[end])) end += 1
        units.push({ id: (id += 1), section: section.title, start: index, end, text: lines.slice(index, end).join('\n') })
        index = end - 1
      } else if (/^\|/.test(line) && !/^\|[\s:|-]+\|$/.test(line.trim())) {
        if (/^\|[\s:|-]+\|$/.test((lines[index + 1] ?? '').trim())) continue // 表头：后面紧跟分隔行
        units.push({ id: (id += 1), section: section.title, start: index, end: index + 1, text: line })
      }
    }
  }
  return { lines, sections, units }
}

/** 按行号摘除条目（从后往前，行号不偏移），并收敛多余空行。 */
export function removeUnits(text, chosen) {
  const lines = String(text ?? '').split('\n')
  for (const unit of [...chosen].sort((left, right) => right.start - left.start)) {
    lines.splice(unit.start, unit.end - unit.start)
  }
  return lines.join('\n').replace(/\n{3,}/g, '\n\n')
}

/** 在热层末尾维护一行「归档索引」（只放指针与计数，不放正文）。 */
export function withArchiveIndex(text, archiveName, movedTotal) {
  const line = `- 细节与历史条目已下沉到 \`${archiveName}\`（累计 ${movedTotal} 条）。需要时用工具 \`memory_archive\` 读回。`
  const lines = String(text ?? '').split('\n')
  const start = lines.findIndex((one) => /^#{1,6}\s*归档\s*$/.test(one))
  if (start < 0) return `${lines.join('\n').replace(/\n*$/, '\n')}\n## 归档\n\n${line}\n`
  let end = start + 1
  while (end < lines.length && !/^#{1,6}\s/.test(lines[end])) end += 1
  lines.splice(start, end - start, '## 归档', '', line)
  return lines.join('\n')
}

/** 下沉保真校验：返回首个问题，通过则 null。路径只要在热层或本次归档里即可。 */
export function verifySlim(original, next, archived) {
  const afterHeadings = headingsOf(next)
  const missing = headingsOf(original).filter((heading) => !afterHeadings.includes(heading))
  if (missing.length > 0) return `丢失章节标题：${missing.slice(0, 3).join('、')}`
  if (sectionBodyOf(original, '待办').length > 0 && sectionBodyOf(next, '待办').length === 0) return '待办章节被清空'
  const pool = `${next}\n${archived}`
  const lost = pathsOf(original).filter((span) => !pool.includes(span))
  if (lost.length > 0) return `路径/命令既不在热层也不在归档：${lost.slice(0, 3).join('、')}`
  if (count(next) >= count(original)) return '热层没有变短'
  return null
}

// Windows 上 rename 可能撞到外部文件句柄：退避重试。
async function renameWithRetry(from, to, attempts = 5) {
  for (let index = 0; index < attempts; index += 1) {
    try {
      await rename(from, to)
      return
    } catch (error) {
      const code = error?.code
      if (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') throw error
      if (index === attempts - 1) throw error
      await new Promise((resolve) => setTimeout(resolve, 50 * (index + 1)))
    }
  }
}

const isAbsolutePath = (path) => /^(?:[A-Za-z]:[\\/]|\\\\|\/)/.test(path)

/** 解析热层与归档路径：相对路径按 base（会话工作目录）解析，绝对路径原样保留。 */
export function resolveLocation(configuredPath, config = DEFAULTS, base = process.cwd()) {
  const target = isAbsolutePath(configuredPath) ? configuredPath : join(base, configuredPath)
  const archivePath = config.archivePath
    ? (isAbsolutePath(config.archivePath) ? config.archivePath : join(dirname(target), config.archivePath))
    : join(dirname(target), basename(target).replace(/\.md$/i, '') + (config.archiveSuffix ?? DEFAULTS.archiveSuffix))
  return { target, archivePath, archiveName: basename(archivePath) }
}

export function apply(ctx, config) {
  const cfg = { ...DEFAULTS, ...(config ?? {}) }
  // path 可写绝对路径，也可写相对会话工作目录的路径（默认 MEMORY.md）。
  const configuredPath = typeof cfg.path === 'string' && cfg.path.trim().length > 0 ? cfg.path.trim() : 'MEMORY.md'

  const workingDirOf = (agentId) => {
    const wd = ctx.get('workingDirectory')
    const sessions = ctx.get('sessions')
    const id = agentId ?? ctx.get('agents')?.currentInitiator()?.id
    const session = id && sessions ? sessions.get(id) : undefined
    return (session && wd ? wd.get(session) : undefined) ?? wd?.defaultDirectory
  }

  const locationOf = (agentId) => resolveLocation(configuredPath, cfg, workingDirOf(agentId) ?? process.cwd())

  let sinking = false // 下沉互斥（自动与手动共享）
  let lastSinkAt = 0
  let dayStamp = ''
  let dayCount = 0
  let recallCache = { path: '', mtimeMs: -1, size: -1, entries: [] } // 归档解析缓存：未变不重读

  const log = (level, message) => {
    try {
      ctx.logger?.[level]?.(`${logName}: ${message}`)
    } catch {
      /* 日志失败不影响主流程 */
    }
  }

  async function readText(path) {
    try {
      return { exists: true, text: await readFile(path, 'utf8') }
    } catch (error) {
      return { exists: false, text: '', reason: String(error?.code ?? error) }
    }
  }

  async function snapshot(target) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const backup = `${target}.bak-${stamp}`
    await copyFile(target, backup)
    try {
      const prefix = `${basename(target)}.bak-`
      const olds = (await readdir(dirname(target))).filter((name) => name.startsWith(prefix)).sort()
      const excess = olds.length - (cfg.keepBackups ?? DEFAULTS.keepBackups)
      for (const name of excess > 0 ? olds.slice(0, excess) : []) await unlink(join(dirname(target), name))
    } catch {
      /* 清理旧快照失败不影响本次下沉 */
    }
    return backup
  }

  async function writeAtomic(path, content) {
    const temp = `${path}.tmp-${process.pid}`
    await writeFile(temp, content, 'utf8')
    await renameWithRetry(temp, path)
  }

  async function callModel(system, prompt, signal) {
    const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
    const provider = cfg.provider ?? selection?.provider
    const model = cfg.model ?? selection?.model
    if (!provider || !model) throw new Error('没有可用模型：请配置 provider/model，或先设置默认模型')
    let out = ''
    for await (const chunk of ctx.llm.stream({
      provider,
      model,
      system,
      messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
      maxTokens: 2000,
      signal,
    })) {
      if (chunk?.type === 'text-delta') out += chunk.text
      else if (chunk?.type === 'finish' && chunk.reason?.kind && chunk.reason.kind !== 'stop') {
        throw new Error(`模型未正常结束：${chunk.reason.failure?.message ?? chunk.reason.kind}`)
      }
    }
    return out
  }

  async function archiveEntryCount(archivePath) {
    const current = await readText(archivePath)
    if (!current.exists) return 0
    return (current.text.match(/<!-- 原属：/g) ?? []).length
  }

  async function appendArchive(units, reason, target, archivePath) {
    const stamp = new Date().toISOString().replace('T', ' ').slice(0, 16)
    const body = units.map((unit) => `<!-- 原属：## ${unit.section} -->\n${unit.text}`).join('\n\n')
    const clean = String(reason || '热层超预算').replace(/[。\s]+$/, '')
    const section = `\n## [归档 ${stamp}] 热层下沉 ${units.length} 条\n\n> 来源：\`${basename(target)}\`；原因：${clean}。\n>\n> 需要时用工具 \`memory_archive\` 读回。\n\n${body}\n`
    const current = await readText(archivePath)
    const head = current.exists
      ? current.text
      : `# 热层归档（${basename(target)}）\n\n> 本文件**不参与每轮注入**；由 tiny-memory 在热层超预算时追加，只增不改。\n`
    await writeAtomic(archivePath, `${head.replace(/\n*$/, '\n')}${section}`)
    return section
  }

  // ── 下沉：唯一会调用 LLM 的地方，冷路径 ─────────────────────────────────────
  async function sink({ signal, force = false, agentId } = {}) {
    const { target, archivePath, archiveName } = locationOf(agentId)
    const current = await readText(target)
    if (!current.exists) return { action: 'skipped', reason: `文件不存在：${target}` }
    const before = count(current.text)
    const budget = cfg.hotMaxChars ?? DEFAULTS.hotMaxChars
    if (!force && before <= budget) return { action: 'skipped', reason: `未超预算（${before} <= ${budget}）`, chars: before }

    const { units } = parseStructure(current.text, cfg.protectSections)
    if (units.length === 0) return { action: 'skipped', reason: '没有可下沉的候选条目', chars: before }

    const catalogue = units.map((unit) => `${unit.id}. [${unit.section}] ${unit.text.split('\n')[0].slice(0, 160)}`).join('\n')
    const raw = await callModel(
      SINK_SYSTEM_PROMPT,
      `热层当前 ${before} 字符，预算 ${budget} 字符。\n\n候选条目（编号. [章节] 首行）：\n${catalogue}\n\n热层全文（仅供判断语境）：\n<MEMORY>\n${current.text}\n</MEMORY>`,
      signal,
    )
    const matched = String(raw ?? '').match(/\{[\s\S]*\}/)
    let decision
    try {
      decision = JSON.parse(matched?.[0] ?? '')
    } catch {
      return { action: 'failed', reason: '模型未返回可解析的 JSON 决策，已保留原文', chars: before }
    }
    const allowed = new Set(units.map((unit) => unit.id))
    const chosen = units.filter((unit) => Array.isArray(decision?.move) && decision.move.map(Number).includes(unit.id) && allowed.has(unit.id))
    if (chosen.length === 0) return { action: 'skipped', reason: `模型判断无需下沉（${decision?.reason ?? '无理由'}）`, chars: before }

    const backup = await snapshot(target)
    const archived = await appendArchive([...chosen].sort((left, right) => left.start - right.start), decision?.reason, target, archivePath)
    const movedTotal = await archiveEntryCount(archivePath)
    const next = withArchiveIndex(removeUnits(current.text, chosen), archiveName, movedTotal)

    const problem = verifySlim(current.text, next, archived)
    if (problem) {
      log('warn', `下沉放弃写回：${problem}（快照 ${backup}）`)
      return { action: 'failed', reason: problem, chars: before, backup }
    }
    await writeAtomic(target, next.replace(/\n*$/, '\n'))
    const after = count(next.trim())
    log('info', `下沉 ${chosen.length} 条：${before} -> ${after} 字符（快照 ${backup}）`)
    return { action: 'sunk', chars: before, after, moved: chosen.length, backup, reason: decision?.reason }
  }

  // ── 召回：热路径，纯本地打分，命中才注入 ───────────────────────────────────
  async function recallEntries(query, agentId) {
    const { archivePath } = locationOf(agentId)
    const queryGrams = gramsOf(query)
    if (queryGrams.size < 2 || !cfg.recallEnabled) return []
    let info
    try {
      info = await stat(archivePath)
    } catch {
      return [] // 没有归档：零 IO 成本直接返回
    }
    if (archivePath !== recallCache.path || info.mtimeMs !== recallCache.mtimeMs || info.size !== recallCache.size) {
      const current = await readText(archivePath)
      recallCache = { path: archivePath, mtimeMs: info.mtimeMs, size: info.size, entries: parseArchive(current.text) }
    }
    const scored = []
    for (const entry of recallCache.entries) {
      const stats = scoreEntry(queryGrams, `${entry.section}\n${entry.text}`)
      if (worthRecalling(stats, cfg)) scored.push({ ...entry, ...stats })
    }
    return scored.sort((left, right) => right.score - left.score)
  }

  const lastUserText = (messages) => {
    for (let index = (messages?.length ?? 0) - 1; index >= 0; index -= 1) {
      const message = messages[index]
      if (message?.role !== 'user') continue
      const text = (message.content ?? []).filter((block) => block?.type === 'text').map((block) => block.text ?? '').join('\n')
      if (text.trim().length > 0) return text
    }
    return ''
  }

  ctx.effect(() =>
    ctx.on(
      'agent/pre-step',
      async ({ agent, messages, step, signal }, next) => {
        const decision = await next()
        if (decision.kind === 'reject' || step !== 1 || !cfg.recallEnabled) return decision
        const { archiveName } = locationOf(agent?.id)
        const query = lastUserText(decision.messages ?? messages)
        if (query.length < 4) return decision
        let hits
        try {
          hits = await recallEntries(query, agent?.id)
          signal?.throwIfAborted?.()
        } catch (error) {
          log('warn', `召回失败：${error?.message ?? error}`)
          return decision
        }
        const text = renderRecallBlock(hits, archiveName, cfg)
        if (text.length === 0) return decision
        log('info', `召回 ${Math.min(hits.length, cfg.recallMaxEntries ?? DEFAULTS.recallMaxEntries)} 条（${count(text)} 字符）`)
        return {
          ...decision,
          messages: [
            ...decision.messages,
            {
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text }],
              source: { kind: logName, form: 'recall', sections: [{ name: logName, text }] },
            },
          ],
        }
      },
      { prepend: true },
    ),
  )

  // ── 空闲时自动下沉（节流 + 每日上限） ───────────────────────────────────────
  ctx.effect(() =>
    ctx.on('agent/status', (payload) => {
      if (!cfg.auto || payload?.status !== 'idle') return
      const now = Date.now()
      if (now - lastSinkAt < (cfg.minIntervalMs ?? DEFAULTS.minIntervalMs)) return
      const today = new Date().toISOString().slice(0, 10)
      if (today !== dayStamp) {
        dayStamp = today
        dayCount = 0
      }
      if (dayCount >= (cfg.dailyLimit ?? DEFAULTS.dailyLimit)) return
      lastSinkAt = now
      dayCount += 1
      void sink({ agentId: payload?.agent?.id }).then((result) => {
        if (result?.action !== 'skipped' || !String(result?.reason ?? '').startsWith('未超预算')) {
          log('info', `自动下沉：${JSON.stringify(result)}`)
        }
      })
    }),
  )

  // ── 工具 1：手动下沉 ────────────────────────────────────────────────────────
  ctx.effect(() =>
    ctx.tools.register({
      name: 'memory_curate',
      description:
        '把热层记忆 MEMORY.md 里的细节/历史条目下沉到不注入的归档文件（原文搬运、不改写），让每轮注入更短。写回前留快照并做保真校验，不通过则保留原文。',
      parameters: {
        type: 'object',
        properties: { force: { type: 'boolean', description: '忽略预算，强制整理一次。' } },
        additionalProperties: false,
      },
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }] },
      timeoutMs: 180000,
      isConcurrencySafe: () => false,
      async execute(args, exec) {
        if (sinking) return { action: 'skipped', reason: '已有一次下沉在进行中' }
        sinking = true
        try {
          return await sink({ force: args?.force === true, signal: exec?.signal, agentId: ctx.get('agents')?.currentInitiator()?.id })
        } finally {
          sinking = false
        }
      },
    }),
  )

  // ── 工具 2：读回归档 ────────────────────────────────────────────────────────
  ctx.effect(() =>
    ctx.tools.register({
      name: 'memory_archive',
      description:
        '读回热层下沉的归档。默认取最近几节；给 query 则按关键词过滤行；给 score 则按当前查询打分排序返回命中条目。',
      parameters: {
        type: 'object',
        properties: {
          tail: { type: 'number', description: '读最近 N 个归档节，默认 3。' },
          query: { type: 'string', description: '可选关键词；给出时只返回命中的行及其所在节标题。' },
          score: { type: 'string', description: '可选；按这段文本对归档条目打分排序，返回最相关的几条。' },
        },
        additionalProperties: false,
      },
      output: { schema: { type: 'object' }, render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }] },
      timeoutMs: 30000,
      isConcurrencySafe: () => true,
      async execute(args) {
        const { archivePath } = locationOf(ctx.get('agents')?.currentInitiator()?.id)
        const current = await readText(archivePath)
        if (!current.exists) return { archive: archivePath, sections: 0, text: '（还没有归档：热层未触发过下沉）', truncated: false }
        const sections = current.text.split(/\n(?=## \[归档 )/).filter((piece) => piece.startsWith('## [归档 '))
        if (typeof args?.score === 'string' && args.score.trim().length > 0) {
          const queryGrams = gramsOf(args.score)
          const ranked = parseArchive(current.text)
            .map((entry) => ({ ...entry, ...scoreEntry(queryGrams, `${entry.section}\n${entry.text}`) }))
            .sort((left, right) => right.score - left.score)
            .slice(0, 5)
          const text = ranked.map((hit) => `（原属 ## ${hit.section}｜相关度 ${hit.score}）\n${hit.text}`).join('\n\n')
          return { archive: archivePath, entries: parseArchive(current.text).length, text: text || '（无可打分条目）', truncated: false, ranked: ranked.map((hit) => hit.score) }
        }
        const keywords = typeof args?.query === 'string' ? args.query.trim() : ''
        let text
        if (keywords.length > 0) {
          const terms = keywords.split(/\s+/).filter(Boolean)
          text = sections
            .map((piece) => {
              const kept = piece.split('\n').filter((line) => terms.some((term) => line.includes(term)))
              if (kept.length === 0) return ''
              return `${piece.split('\n')[0]}\n${kept.join('\n')}`
            })
            .filter(Boolean)
            .join('\n\n')
          if (text.length === 0) text = `（归档中没有匹配「${keywords}」的行）`
        } else {
          const tail = Number.isInteger(args?.tail) && args.tail > 0 ? args.tail : 3
          text = sections.slice(-tail).join('\n\n')
        }
        const limit = 8000
        const truncated = text.length > limit
        return { archive: archivePath, sections: sections.length, text: truncated ? `${text.slice(0, limit)}\n…（已截断，完整内容见 ${archivePath}）` : text, truncated }
      },
    }),
  )
}

// 离线自测入口（仅命名导出，不影响插件运行）。
export const __internals = {
  count,
  gramsOf,
  scoreEntry,
  worthRecalling,
  resolveLocation,
  parseArchive,
  renderRecallBlock,
  sectionBodyOf,
  parseStructure,
  removeUnits,
  withArchiveIndex,
  verifySlim,
  DEFAULTS,
}
