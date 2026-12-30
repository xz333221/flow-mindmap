// 从库的组件样式里抽出「控件类」规则，按明暗语义映射成暗色覆盖，生成 src/styles/theme-dark.css。
// 只处理 chrome（工具栏 / 菜单 / 抽屉 / 面板），不碰画布节点与连线 —— 那些由 :theme prop 决定。
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const FILES = [
  'src/components/MindMap.vue',
  'src/components/Drawer.vue',
  'src/components/NodeContextMenu.vue',
  'src/components/CanvasContextMenu.vue',
  'src/components/SettingsPanel.vue',
  'src/components/DataPanel.vue',
  'src/components/MarkdownPanel.vue',
  'src/components/NotePanel.vue',
  'src/components/Outline.vue',
  'src/components/JsonTreeViewer.vue',
]

// 画布渲染相关：节点 / 文字 / 连线 / 富文本 / 拖拽幽灵 / 提示 —— 不覆盖
// 注意 .zm-node-menu 是菜单不是节点，必须放行
const SKIP_SELECTOR = /\.zm-node(?!-menu)|zm-text|zm-rich|zm-svg|zm-world|zm-collapse|zm-relation|zm-marker|zm-tag\b|zm-order-badge|zm-drag-ghost|zm-drop-indicator|zm-marquee|zm-tooltip|\.zm-input\b|\.zm-btn\b|zm-img-|zm-palette-option-swatch|zm-swatch|zm-theme-btn|zm-theme-preview|zm-jtv-(key|string|number|boolean|null|undefined|brace|bracket|colon)|hljs/
const SKIP_ROOT = /^(html|body|:root|\*)/

// 明 → 暗 映射。键是「小写、无空格」的颜色字面量
const MAP = new Map(Object.entries({
  // 表面
  '#fff': 'var(--zm-surface, #11141a)',
  '#ffffff': 'var(--zm-surface, #11141a)',
  '#f8fafc': 'var(--zm-surface-2, #0e1015)',
  '#f9fafb': 'var(--zm-surface-2, #0e1015)',
  '#f1f5f9': 'var(--zm-surface-2, #0e1015)',
  '#f3f4f6': 'var(--zm-surface-2, #0e1015)',
  '#f5f7fa': 'var(--zm-surface-2, #0e1015)',
  '#eef2f7': 'var(--zm-surface-2, #0e1015)',
  '#fafafa': 'var(--zm-surface-2, #0e1015)',
  '#fafbfc': 'var(--zm-surface-2, #0e1015)',
  '#eef0f3': 'var(--zm-surface-2, #0e1015)',
  '#f0f1f3': 'var(--zm-surface-2, #0e1015)',
  '#eef1f5': 'var(--zm-surface-2, #0e1015)',
  '#e4e9f0': 'var(--zm-border, #22262e)',
  // 边框
  '#e2e8f0': 'var(--zm-border, #22262e)',
  '#e8eaed': 'var(--zm-border, #22262e)',
  '#e5e7eb': 'var(--zm-border, #22262e)',
  '#d1d5db': 'var(--zm-border, #22262e)',
  '#cbd5e1': 'var(--zm-border-2, #353b46)',
  '#e4e6eb': 'var(--zm-border, #22262e)',
  '#dcdfe6': 'var(--zm-border, #22262e)',
  // 文字
  '#0f172a': 'var(--zm-text, #f3f5f8)',
  '#1e293b': 'var(--zm-text, #f3f5f8)',
  '#111827': 'var(--zm-text, #f3f5f8)',
  '#1f2937': 'var(--zm-text, #f3f5f8)',
  '#334155': 'var(--zm-text-2, #9aa3b2)',
  '#475569': 'var(--zm-text-2, #9aa3b2)',
  '#374151': 'var(--zm-text-2, #9aa3b2)',
  '#4b5563': 'var(--zm-text-2, #9aa3b2)',
  '#64748b': 'var(--zm-text-2, #9aa3b2)',
  '#6b7280': 'var(--zm-text-2, #9aa3b2)',
  '#94a3b8': 'var(--zm-text-3, #5d6674)',
  '#9ca3af': 'var(--zm-text-3, #5d6674)',
  '#a1a1aa': 'var(--zm-text-3, #5d6674)',
  '#cbd5e1b3': 'var(--zm-border, #22262e)',
  // 强调色：保持库的品牌蓝，但走变量，宿主可覆盖
  '#3b82f6': 'var(--zm-accent, #3b82f6)',
  '#2563eb': 'var(--zm-accent, #3b82f6)',
  '#1d4ed8': 'var(--zm-accent, #3b82f6)',
  '#dbeafe': 'color-mix(in srgb, var(--zm-accent, #3b82f6) 20%, transparent)',
  '#eff6ff': 'color-mix(in srgb, var(--zm-accent, #3b82f6) 12%, transparent)',
  '#bfdbfe': 'color-mix(in srgb, var(--zm-accent, #3b82f6) 32%, transparent)',
  // 危险 / 成功 / 警告：暗色下提亮
  '#dc2626': '#ff6b6b',
  '#b91c1c': '#ff6b6b',
  '#fee2e2': 'rgba(255, 107, 107, 0.14)',
  '#fca5a5': 'rgba(255, 107, 107, 0.4)',
  '#fef2f2': 'rgba(255, 107, 107, 0.12)',
  '#fecaca': 'rgba(255, 107, 107, 0.30)',
  '#16a34a': '#4ade80',
  '#15803d': '#4ade80',
  '#dcfce7': 'rgba(74, 222, 128, 0.14)',
  '#ecfdf5': 'rgba(74, 222, 128, 0.12)',
  '#a7f3d0': 'rgba(74, 222, 128, 0.28)',
  '#047857': '#4ade80',
  '#f97316': '#fb923c',
  '#c2410c': '#fb923c',
  '#fff7ed': 'rgba(251, 146, 60, 0.14)',
  '#fffbeb': 'rgba(245, 185, 66, 0.12)',
  '#fef3c7': 'rgba(245, 185, 66, 0.16)',
  '#fde68a': 'rgba(245, 185, 66, 0.28)',
  '#fcd34d': 'rgba(245, 185, 66, 0.40)',
  '#fef08a': 'rgba(250, 204, 21, 0.30)',
  '#b45309': '#fbbf24',
  '#422006': '#fbbf24',
  '#be185d': '#f472b6',
}))

const RGBA_WHITE = /^rgba?\(\s*255\s*,\s*255\s*,\s*255\s*,\s*([\d.]+)\s*\)$/i
const RGBA_SHADOW = /^rgba?\(\s*15\s*,\s*23\s*,\s*42\s*,\s*([\d.]+)\s*\)$/i
const RGBA_LIGHT_BORDER = /^rgba?\(\s*(226|229|231|232|203|209|214)\s*,\s*(232|234|231|237|213|215|219)\s*,\s*(240|235|238|237|225|218|222)\s*,\s*([\d.]+)\s*\)$/i

function mapValue(value) {
  let out = value
  out = out.replace(/#[0-9a-fA-F]{3,8}\b/g, (m) => {
    const key = m.toLowerCase()
    if (MAP.has(key)) return MAP.get(key)
    // 8 位带 alpha 的白（如 #ffffffeb）
    if (/^#ffffff[0-9a-f]{2}$/.test(key)) return 'var(--zm-surface, #11141a)'
    return m
  })
  out = out.replace(/rgba?\([^)]*\)/g, (m) => {
    const w = RGBA_WHITE.exec(m)
    if (w) return 'var(--zm-surface, #11141a)'
    const s = RGBA_SHADOW.exec(m)
    if (s) return `rgba(0, 0, 0, ${Math.min(0.5, Number(s[1]) * 2.2).toFixed(2)})`
    if (RGBA_LIGHT_BORDER.test(m)) return 'var(--zm-border, #22262e)'
    return m
  })
  return out
}

const COLOR_PROP = /^(background|background-color|color|border|border-color|border-top|border-right|border-bottom|border-left|border-top-color|border-bottom-color|box-shadow|outline|outline-color|fill|stroke)$/

function extractStyles(src) {
  const blocks = []
  const re = /<style[^>]*>([\s\S]*?)<\/style>/g
  let m
  while ((m = re.exec(src))) blocks.push(m[1])
  // 注释必须先剥掉，否则会被当成选择器的一部分
  return blocks
    .join('\n')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    // @import / @charset 以 `;` 结尾、没有 `{`，留在文档开头会和紧随其后的
    // 第一条规则拼成一个选择器（如 "@import ...; .zm-note-panel"），
    // 整条规则会被当成 @ 规则跳过 —— 先剥掉它们。
    .replace(/@(import|charset)[^;]*;/g, '')
}

function parseRules(css) {
  const rules = []
  let i = 0
  while (i < css.length) {
    const brace = css.indexOf('{', i)
    if (brace === -1) break
    const head = css.slice(i, brace).trim()
    // 找到配对的 }
    let depth = 1
    let j = brace + 1
    while (j < css.length && depth > 0) {
      if (css[j] === '{') depth++
      else if (css[j] === '}') depth--
      j++
    }
    const body = css.slice(brace + 1, j - 1)
    if (head.startsWith('@media') || head.startsWith('@supports')) {
      rules.push(...parseRules(body).map((r) => ({ ...r, media: head })))
    } else if (!head.startsWith('@')) {
      rules.push({ selector: head, body, media: '' })
    }
    i = j
  }
  return rules
}

function convert(selector, body) {
  const decls = body.split(';').map((d) => d.trim()).filter(Boolean)
  const out = []
  for (const d of decls) {
    const idx = d.indexOf(':')
    if (idx === -1) continue
    const prop = d.slice(0, idx).trim()
    const value = d.slice(idx + 1).trim()
    if (!COLOR_PROP.test(prop)) continue
    if (!/#[0-9a-fA-F]{3,8}|rgba?\(|hsla?\(/.test(value)) continue
    const mapped = mapValue(value)
    if (mapped === value) continue
    out.push(`${prop}: ${mapped}`)
  }
  if (!out.length) return null
  const sels = selector.split(',').map((s) => s.trim()).filter(Boolean)
    .filter((s) => !SKIP_ROOT.test(s))
    .filter((s) => !SKIP_SELECTOR.test(s))
    .filter((s) => !s.includes('data-theme'))
    .map((s) => (s.startsWith('.zm-mindmap') ? s.replace('.zm-mindmap', ".zm-mindmap[data-theme='dark']") : `.zm-mindmap[data-theme='dark'] ${s}`))
  if (!sels.length) return null
  return `${sels.join(', ')} { ${out.join('; ')} }`
}

// 强调色：不分主题，把库的品牌蓝换成 var(--zm-accent)，宿主一处变量即可换肤
const ACCENT = /#3b82f6|#2563eb|#1d4ed8|#dbeafe|#eff6ff|#bfdbfe/i
function convertAccent(selector, body) {
  const decls = body.split(';').map((d) => d.trim()).filter(Boolean)
  const out = []
  for (const d of decls) {
    const idx = d.indexOf(':')
    if (idx === -1) continue
    const prop = d.slice(0, idx).trim()
    const value = d.slice(idx + 1).trim()
    if (!COLOR_PROP.test(prop)) continue
    if (!ACCENT.test(value)) continue
    out.push(`${prop}: ${mapValue(value)}`)
  }
  if (!out.length) return null
  const sels = selector.split(',').map((s) => s.trim()).filter(Boolean)
    .filter((s) => !SKIP_ROOT.test(s))
    .filter((s) => !SKIP_SELECTOR.test(s))
    .filter((s) => !s.includes('data-theme'))
    .map((s) => (s.startsWith('.zm-mindmap') ? s : `.zm-mindmap ${s}`))
  if (!sels.length) return null
  return `${sels.join(', ')} { ${out.join('; ')} }`
}

const chunks = []
const accentChunks = []
const stats = []
for (const rel of FILES) {
  const css = extractStyles(fs.readFileSync(path.join(ROOT, rel), 'utf8'))
  const rules = parseRules(css)
  let n = 0
  for (const r of rules) {
    const conv = convert(r.selector, r.body)
    if (conv) {
      chunks.push(r.media ? `${r.media} { ${conv} }` : conv)
      n++
    }
    const acc = convertAccent(r.selector, r.body)
    if (acc) accentChunks.push(acc)
  }
  stats.push([path.basename(rel), rules.length, n])
}

const header = `/* 暗色主题：控件层（工具栏 / 菜单 / 抽屉 / 面板）
 * 由 scripts/gen-theme-dark.mjs 从各组件样式生成，人工审过。
 * 画布节点与连线不走这里 —— 它们由 :theme prop 决定。
 * 宿主可以用 --zm-accent / --zm-surface / --zm-text 等变量改品牌色。 */
`
const manual = `
/* ---- 手工补充：生成器覆盖不到的几处 ---- */

/* 工具栏图标是位图，浅色下靠滤镜压暗；暗色要反过来提亮 */
.zm-mindmap[data-theme='dark'] .zm-tb-btn img { filter: invert(0.86) saturate(0.6); }
.zm-mindmap[data-theme='dark'] .zm-tb-btn:hover img { filter: invert(0.95) saturate(0.4); }

/* 面板里的分隔线与次级文字 */
.zm-mindmap[data-theme='dark'] .zm-settings-divider,
.zm-mindmap[data-theme='dark'] .zm-drawer-header { border-color: var(--zm-border, #22262e); }
/* 渲染完成的 mermaid 图不该再套占位框（暗色占位样式优先级更高，这里补一刀） */
.zm-mindmap[data-theme='dark'] .zm-note-preview-body .zm-mermaid.is-rendered { background: transparent; border-color: transparent; }

`
const out = header + chunks.join('\n') + '\n' + manual
fs.mkdirSync(path.join(ROOT, 'src/styles'), { recursive: true })
fs.writeFileSync(path.join(ROOT, 'src/styles/theme-dark.css'), out)

const accentOut = `/* 品牌强调色：不分主题。宿主在 .zm-mindmap 上设 --zm-accent 即可整体换色。
 * 由 scripts/gen-theme-dark.mjs 生成。 */
${accentChunks.join('\n')}

/* 选中框属于节点渲染，生成器按规则跳过了，这里手工补上 */
.zm-mindmap .zm-node.is-selected { outline-color: var(--zm-accent, #3b82f6); }
`
fs.writeFileSync(path.join(ROOT, 'src/styles/theme-accent.css'), accentOut)

console.table(stats.map(([f, a, b]) => ({ 文件: f, 规则数: a, 暗色覆盖: b })))
console.log('暗色覆盖行数：', out.split('\n').length, ' 强调色规则：', accentChunks.length)
