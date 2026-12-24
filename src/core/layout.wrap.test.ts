import { beforeAll, describe, expect, it, vi } from 'vitest'
import { countWrappedLines, layout, LAYOUT, type LayoutNode } from './layout'
import type { MindMapNode } from '../types'

/** 固定宽度测量：空格 4px，CJK 13px，其余 ASCII 7px。 */
function charW(ch: string): number {
  if (/\s/.test(ch)) return 4
  return ch.codePointAt(0)! > 0x2e7f ? 13 : 7
}

function textW(text: string): number {
  let w = 0
  for (const ch of text) w += charW(ch)
  return w
}

beforeAll(() => {
  const fakeCtx = {
    font: '',
    measureText: (text: string) => ({ width: textW(text) }) as TextMetrics,
  }
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
    fakeCtx as unknown as CanvasRenderingContext2D
  )
  LAYOUT.clearMeasureCache()
})

/** 构造一个 tier 3 的叶子节点（fontSize 12 / weight 400 / padding 10px / border 1px）。 */
function leafAtTier3(text: string): LayoutNode {
  const data: MindMapNode = {
    id: 'r',
    text: 'R',
    children: [
      {
        id: 'a',
        text: 'A',
        children: [
          {
            id: 'b',
            text: 'B',
            children: [{ id: 'leaf', text, children: [] }],
          },
        ],
      },
    ],
  }
  const r = layout(data, { baseFontSize: 14 })
  const a = r.root.children[0]
  const b = a.children[0]
  return b.children[0]
}

describe('layout — wrapped text measurement', () => {
  it('breaks after hyphen and counts both lines (no vertical clipping)', () => {
    const text = 'aams\\deploy\\aams-deployment-template.toml'
    expect(countWrappedLines(text, 12, 400, 200)).toBe(2)
    const leaf = leafAtTier3(text)
    // tier3: height 26 + ceil(12 * 1.2) = 41（两行）
    expect(leaf.height).toBe(41)
    // 最宽行 = "aams\deploy\aams-deployment-" (196px)，+ 2*10 padding + 2 border
    expect(leaf.width).toBe(218)
  })

  it('sizes width to the widest wrapped line instead of the full text (no right blank)', () => {
    const text = '`--maintenance-config /path/to/xxx.toml` 传入'
    expect(countWrappedLines(text, 12, 400, 200)).toBe(2)
    const leaf = leafAtTier3(text)
    // 最宽行 156px + 22
    expect(leaf.width).toBe(178)
    expect(leaf.height).toBe(41)
  })

  it('subtracts the carried token from the previous line when 禁则 pulls the previous token down', () => {
    const text = '字'.repeat(15) + '，'
    // 15 字 = 195px，下一 token '，' 溢出 → 把最后一个字带到下一行
    expect(countWrappedLines(text, 12, 400, 200)).toBe(2)
    const leaf = leafAtTier3(text)
    // 上一行扣掉被带走的 13px：195 - 13 = 182，+ 22
    expect(leaf.width).toBe(204)
    expect(leaf.height).toBe(41)
  })

  it('caps width at wrapW for unbreakable long tokens', () => {
    const text = 'abcdefghijklmnopqrstuvwxyzabcdefghijklmn'
    expect(countWrappedLines(text, 12, 400, 200)).toBe(1)
    const leaf = leafAtTier3(text)
    expect(leaf.width).toBe(222)
    expect(leaf.height).toBe(26)
  })
})
