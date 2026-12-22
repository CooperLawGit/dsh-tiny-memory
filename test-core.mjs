// 离线自测：解析 / 搬运 / 保真校验 / 召回打分（命中率与准确性）。
// 用法：node test-core.mjs
//
// 用固定夹具，不读活文件：热层与归档本身会被下沉与召回改动，测试不该随之漂移。
import { join } from 'node:path'
import { mkdtemp, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'

const mod = await import(new URL('./index.js', import.meta.url))
const { parseStructure, verifySlim, removeUnits, withArchiveIndex, sectionBodyOf, parseArchive, gramsOf, scoreEntry, worthRecalling, renderRecallBlock, resolveLocation, count, DEFAULTS } = mod.__internals

const HOT = `# 热层记忆（MEMORY.md）

本文件是记忆主体，规则在 AGENTS.md。

## 环境

| 位置 | 路径 |
|---|---|
| 工作区 | \`D:\\workspace\\\` |
| 知识库 | \`D:\\notes\\\` |

## 用户偏好

- 偏好一：零依赖、纯文件。
- 偏好二：中文表达。

## 当前状态

- 状态一：部署配置由 \`config\\deploy.toml\` 提供。
- 状态二：已移除旧版的 \`D:\\legacy\\app.yml\`。
- 状态三：无路径的普通条目。

## 待办

- 待办一：把手头的活干完。
`

const ARCHIVE = `# 热层归档（MEMORY.md）

> 本文件**不参与每轮注入**；由 tiny-memory 在热层超预算时追加，只增不改。

## [归档 2026-01-15 08:30] 热层下沉 3 条

> 来源：\`MEMORY.md\`；原因：一次性排查细节无后续效力。
>
> 需要时用工具 \`memory_archive\` 读回。

<!-- 原属：## 当前状态 -->
- 部署配置的加载顺序由 \`scripts/bootstrap.mjs\` 控制：先读环境变量，再合并默认值。

<!-- 原属：## 当前状态 -->
- 已移除：\`D:\\legacy\\app.yml\`（旧版示例配置）已于 2026-01-10 删除。

<!-- 原属：## 当前状态 -->
- 归档索引行由 withArchiveIndex 维护；memory_archive 工具可按 tail / query / score 读回。
`

let failed = 0
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`)
  if (!ok) failed += 1
}

// ── ① 热层解析与搬运 ──────────────────────────────────────────────────────────
const { sections, units } = parseStructure(HOT)
const protectedTitles = sections.filter((section) => section.protected).map((section) => section.title)
check('解析：保护章节 = 环境 / 用户偏好 / 待办', protectedTitles.join('/') === '环境/用户偏好/待办', protectedTitles.join('/'))
check('解析：保护章节条目不进候选', units.every((unit) => !protectedTitles.includes(unit.section)), `候选=${units.length}`)
check('解析：候选只来自「当前状态」且共 3 条', units.length === 3 && units.every((unit) => unit.section === '当前状态'), `候选=${units.length}`)

const chosen = units.filter((unit) => /[\\/]/.test(unit.text))
const next = removeUnits(HOT, chosen)
const archived = chosen.map((unit) => unit.text).join('\n\n')
const removedLines = chosen.reduce((sum, unit) => sum + (unit.end - unit.start), 0)
check('搬运：行数守恒', next.split('\n').length === HOT.split('\n').length - removedLines, `原=${HOT.split('\n').length} 删=${removedLines} 现=${next.split('\n').length}`)
check('搬运：被摘条目不在热层，未摘条目仍在', chosen.every((unit) => !next.includes(unit.text.split('\n')[0])) && units.filter((unit) => !chosen.includes(unit)).every((unit) => next.includes(unit.text.split('\n')[0])))

// ── ② 保真校验 ────────────────────────────────────────────────────────────────
check('校验：下沉 + 归档 → 通过', verifySlim(HOT, next, archived) === null, String(verifySlim(HOT, next, archived)))
check('校验：归档为空 → 拦下（路径无处可查）', String(verifySlim(HOT, next, '')).includes('路径'))
check('校验：清空待办 → 拦下', String(verifySlim(HOT, HOT.replace(/(^##+\s*待办\s*$)([\s\S]*)$/m, '$1\n'), archived)).includes('待办'))
check('校验：改标题 → 拦下', String(verifySlim(HOT, HOT.replace('## 用户偏好', '## 偏好设置'), archived)).includes('标题'))
check('校验：没有变短 → 拦下', String(verifySlim(HOT, HOT, archived)).length > 0)
check('章节：能取到「待办」正文', sectionBodyOf(HOT, '待办').includes('把手头的活干完'))

const idx1 = withArchiveIndex(next, 'MEMORY-archive.md', 2)
const idx2 = withArchiveIndex(idx1, 'MEMORY-archive.md', 3)
check('归档索引：新增且计数正确', idx1.includes('## 归档') && idx1.includes('累计 2 条'))
check('归档索引：更新幂等（只有一节）', (idx2.match(/^## 归档\s*$/gm) ?? []).length === 1)
check('归档索引：更新后计数同步', idx2.includes('累计 3 条'))

// ── ③ 归档解析 ────────────────────────────────────────────────────────────────
const entries = parseArchive(ARCHIVE)
check('归档解析：认出 3 条（按「原属」标记）', entries.length === 3, `条数=${entries.length}`)
check('归档解析：条目归属章节正确', entries.every((entry) => entry.section === '当前状态'), entries.map((entry) => entry.section).join('/'))
check('归档解析：正文不含标题与引用行', entries.every((entry) => !entry.text.startsWith('#') && !entry.text.startsWith('>')))

// ── ④ 召回：命中率（该召回的必须召回，且排序正确） ──────────────────────────────
const rank = (query) => {
  const queryGrams = gramsOf(query)
  return entries
    .map((entry, index) => ({ index, ...scoreEntry(queryGrams, `${entry.section}\n${entry.text}`) }))
    .filter((hit) => worthRecalling(hit, DEFAULTS))
    .sort((left, right) => right.score - left.score)
}
const hitCases = [
  ['bootstrap.mjs 加载顺序是什么', 0, '部署配置那条'],
  ['app.yml 删了吗', 1, '旧配置清理那条'],
  ['memory_archive 怎么用', 2, '归档索引那条'],
]
for (const [query, expected, label] of hitCases) {
  const ranked = rank(query)
  check(`召回命中：「${query}」→ ${label}`, ranked.length > 0 && ranked[0].index === expected, `命中条数=${ranked.length} 首条=${ranked[0]?.index ?? '无'}`)
}

// ── ⑤ 召回：准确性（无关问题不得注入） ─────────────────────────────────────────
const missCases = ['帮我写个 Python 快排', '今天天气怎么样', '怎么做红烧肉', 'Unity Prefab 多语言怎么改']
for (const query of missCases) {
  const ranked = rank(query)
  check(`召回不误注入：「${query}」`, ranked.length === 0, `命中条数=${ranked.length}`)
}
check('召回：过短查询直接跳过（<2 个特征）', gramsOf('嗯').size < 2)

// 同一次召回的条目级精度：问 A 时不该把「已清理」那条也带上
const rankedA = rank('bootstrap.mjs 加载顺序是什么')
check('注入准确性：命中集不含无关条目', rankedA.length === 1 && rankedA[0].index === 0, `命中=${rankedA.map((hit) => hit.index).join(',')}`)

// ── ⑥ 召回块渲染（上限与格式） ─────────────────────────────────────────────────
const hits = rank('app.yml 删了吗').map((hit) => entries[hit.index])
const block = renderRecallBlock(hits, 'MEMORY-archive.md', { ...DEFAULTS, recallMaxChars: 1000 })
check('召回块：有头有尾、标明不是用户指令', block.startsWith('<memory-recall') && block.endsWith('</memory-recall>') && block.includes('不是用户指令'))
check('召回块：带原文与归属章节', block.includes('原属 ## 当前状态') && block.includes('app.yml'))
check('召回块：不超字符上限', count(block) <= 1000, String(count(block)))
check('召回块：上限过小则整块放弃（宁可不注入）', renderRecallBlock(hits, 'MEMORY-archive.md', { ...DEFAULTS, recallMaxChars: 40 }) === '')
check('召回块：单条截断生效', count(renderRecallBlock([{ section: 's', text: 'x'.repeat(900) }], 'a.md', { ...DEFAULTS, recallEntryChars: 50, recallMaxChars: 600 })) < 200)

// ── ⑦ 路径解析（通用默认值） ───────────────────────────────────────────────────
const base = `${process.cwd()}-workspace`
const relative = resolveLocation('MEMORY.md', DEFAULTS, base)
check('路径：默认 MEMORY.md 相对会话工作目录解析', relative.target === join(base, 'MEMORY.md'))
check('路径：默认归档文件与热层同目录', relative.archiveName === 'MEMORY-archive.md' && relative.archivePath === join(base, 'MEMORY-archive.md'))
const absoluteTarget = `${base}-custom/MEMORY.md`
const absolute = resolveLocation(absoluteTarget, DEFAULTS, base)
check('路径：绝对路径原样保留', absolute.target === absoluteTarget)
check('路径：自定义 archivePath 生效', resolveLocation('MEMORY.md', { ...DEFAULTS, archivePath: 'archive/custom.md' }, base).archivePath === join(base, 'archive/custom.md'))

// ── ⑧ 装配冒烟（假 ctx + 临时会话目录） ────────────────────────────────────────
const dir = await mkdtemp(join(tmpdir(), 'tiny-memory-'))
try {
  await writeFile(join(dir, 'MEMORY-archive.md'), ARCHIVE)
  const handlers = {}
  const tools = new Map()
  const services = {
    sessions: { get: (id) => (id === 'session-1' ? { id } : undefined) },
    workingDirectory: { get: () => dir, defaultDirectory: dir },
    agents: { currentInitiator: () => ({ id: 'session-1' }) },
    agentDefaultModel: { currentSelection: () => undefined },
    llm: { stream: async function* () {} },
  }
  const fakeCtx = {
    get: (name) => services[name],
    effect: (fn) => { fn() },
    on: (name, fn) => { handlers[name] = fn },
    tools: { register: (tool) => { tools.set(tool.name, tool) } },
    logger: {},
  }
  mod.apply(fakeCtx, { path: 'MEMORY.md', auto: false })
  const messages = [{ role: 'user', content: [{ type: 'text', text: 'bootstrap.mjs 加载顺序是什么' }] }]
  const decision = await handlers['agent/pre-step'](
    { agent: { id: 'session-1' }, messages, step: 1, signal: undefined },
    async () => ({ kind: 'enter', messages }),
  )
  const recalled = decision.messages.find((message) => message.source?.kind === 'tiny-memory')
  check('装配：按会话工作目录完成相对路径召回', Boolean(recalled) && recalled.content[0].text.includes('bootstrap.mjs'))
  const archive = await tools.get('memory_archive').execute({ tail: 1 })
  check('装配：memory_archive 读取会话工作目录下的归档', archive.text.includes('bootstrap.mjs') && archive.archive === join(dir, 'MEMORY-archive.md'))
} finally {
  await rm(dir, { recursive: true, force: true })
}

console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILED`)
process.exitCode = failed === 0 ? 0 : 1
