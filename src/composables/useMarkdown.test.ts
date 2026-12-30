import { describe, expect, it } from 'vitest'
import { looksLikeMermaid, renderMarkdown } from './useMarkdown'

// NOTE: happy-dom (the vitest DOM here) drops block wrappers like
// <div>/<p>/<h1> when DOMPurify round-trips a string, so the
// assertions below look at the text + the markers the app controls
// (hljs classes, language-mermaid, zm-mermaid) rather than at
// wrapper tags.

describe('renderMarkdown', () => {
  it('returns an empty string for empty input', () => {
    expect(renderMarkdown('')).toBe('')
  })

  it('renders bold as <strong>', () => {
    const out = renderMarkdown('**bold**')
    expect(out).toContain('<strong>bold</strong>')
  })

  it('renders headings and lists with gfm', () => {
    const out = renderMarkdown('# Title\n- a\n- b')
    expect(out).toContain('Title')
    expect(out).toContain('<ul>')
    expect(out).toMatch(/<li>a<\/li>/)
    expect(out).toMatch(/<li>b<\/li>/)
  })

  it('strips <script> tags', () => {
    const out = renderMarkdown('<script>alert(1)</script>hello')
    expect(out).not.toContain('<script')
    // The text node "alert(1)" is harmless plain text without its
    // script context; the important guarantee is that the tag is
    // gone and surrounding content survives.
    expect(out).toContain('hello')
  })

  it('strips inline event handlers', () => {
    const out = renderMarkdown('<img src="x" onerror="alert(1)" />')
    expect(out).not.toMatch(/onerror/i)
  })

  it('highlights fenced code with hljs classes', () => {
    const out = renderMarkdown('```ts\nconst x = 1\n```')
    // Note: the surrounding <pre> wrapper can be lost in some test
    // DOM environments (happy-dom); assert on the parts that the
    // app controls — the language class and hljs spans.
    expect(out).toMatch(/class="language-ts"/)
    expect(out).toMatch(/<span class="hljs-/)
  })

  it('routes a ```mermaid fence to a diagram block instead of hljs', () => {
    const out = renderMarkdown('```mermaid\nflowchart LR\n  A --> B\n```')
    expect(out).toContain('flowchart LR')
    // Not syntax-highlighted as generic code, and the source is kept
    // as plain text (escaped) for the renderer to pick up.
    expect(out).not.toMatch(/language-mermaid|hljs/)
  })

  it('keeps a bare mermaid note as diagram source, not prose markup', () => {
    const out = renderMarkdown('flowchart LR\n  A["App"] --> B["Server"]')
    expect(out).toContain('flowchart LR')
    expect(out).toContain('A["App"] --&gt; B["Server"]')
  })

  it('escapes HTML inside mermaid source', () => {
    const out = renderMarkdown('flowchart LR\n  A["<img src=x onerror=alert(1)>"] --> B')
    expect(out).not.toContain('<img')
  })

  it('leaves prose that merely starts with a diagram keyword alone', () => {
    const out = renderMarkdown('graph 是什么？说说看')
    // "graph" without a direction is not a diagram head — the text
    // still goes through marked as a regular paragraph.
    expect(out).not.toMatch(/zm-mermaid|hljs/)
    expect(out).toContain('graph 是什么')
  })
})

describe('looksLikeMermaid', () => {
  it('accepts common diagram heads', () => {
    expect(looksLikeMermaid('flowchart LR\nA-->B')).toBe(true)
    expect(looksLikeMermaid('graph TD; A-->B')).toBe(true)
    expect(looksLikeMermaid('sequenceDiagram\nA->>B: hi')).toBe(true)
    expect(looksLikeMermaid('  pie title X\n  "a": 1')).toBe(true)
  })

  it('rejects prose and fenced text', () => {
    expect(looksLikeMermaid('hello world')).toBe(false)
    expect(looksLikeMermaid('graph theory is fun')).toBe(false)
    expect(looksLikeMermaid('```mermaid\nflowchart LR\nA-->B\n```')).toBe(false)
  })
})
