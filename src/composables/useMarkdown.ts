/**
 * Markdown rendering for the node-note preview.  Exports a single
 * pure function `renderMarkdown(src)` that returns sanitized HTML
 * ready for `v-html` in NotePanel.vue.
 *
 * Pipeline:
 *   1. `marked.parse`  — markdown → HTML (gfm, single \n → <br>)
 *   2. custom renderer hooks fenced code blocks into the same
 *      `highlightCode` helper the rest of the app uses, so the
 *      on-canvas code block and the note preview highlight with
 *      the exact same set of registered languages.  ```mermaid
 *      fences (and notes whose whole body is bare mermaid source)
 *      become a placeholder the host can turn into a diagram.
 *   3. `DOMPurify.sanitize` strips anything that didn't come from
 *      the allowed tag / attribute set.  `class` is permitted so
 *      hljs's `hljs` and `hljs-*` classes survive.
 */
import { Marked, Renderer, type Tokens } from 'marked'
import DOMPurify from 'dompurify'
import { highlightCode } from './useRichContent'

/** Escape text so it can sit inside a mermaid placeholder without
 *  being parsed as HTML.  The placeholder's textContent is what the
 *  host's mermaid renderer receives back. */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/**
 * Mermaid diagram block.  The raw source is kept as the element's
 * text; NotePanel picks these up after the v-html render and asks
 * the host-supplied `mermaidRender` to swap in the SVG.  Without a
 * host renderer the block stays readable as monospaced source.
 */
function mermaidBlock(src: string): string {
  return `<div class="zm-mermaid">${escapeHtml(src)}</div>`
}

/** Mermaid diagram types accepted at the very start of a note body.
 *  `flowchart` / `graph` need an explicit direction so a plain prose
 *  note that happens to start with "graph" doesn't get hijacked. */
const MERMAID_HEAD = new RegExp(
  [
    '^(?:flowchart|graph)\\s+(?:TD|TB|BT|RL|LR)\\b',
    '^(?:sequenceDiagram|classDiagram(?:-v2)?|stateDiagram(?:-v2)?|erDiagram|journey|gantt|pie|quadrantChart|requirementDiagram|gitGraph|mindmap|timeline|sankey-beta|xychart-beta|block-beta|packet-beta|kanban|architecture-beta|radar-beta|C4Context|C4Container|C4Component|C4Dynamic|C4Deployment)\\b',
  ].join('|'),
  'i'
)

/**
 * True when the whole text looks like a bare mermaid diagram source
 * (no code fence).  Many notes are just the diagram itself — often
 * pasted straight from an editor — so the preview renders those as
 * a diagram instead of a wall of text.
 */
export function looksLikeMermaid(src: string): boolean {
  const firstLine = src.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  return MERMAID_HEAD.test(firstLine)
}

// Marked instance with project-tuned options.  We use a fresh
// instance instead of `marked.setOptions` so the global state
// can't leak in from elsewhere.
const md = new Marked({
  gfm: true,
  breaks: true,
  pedantic: false,
  renderer: (() => {
    const r = new Renderer()
    // Route fenced code through our existing hljs setup.
    r.code = ({ text, lang }: Tokens.Code): string => {
      const langTag = (lang ?? '').toLowerCase()
      // ```mermaid blocks are handed to the host renderer instead
      // of being syntax-highlighted as plain code.
      if (langTag === 'mermaid' || langTag === 'mmd') return mermaidBlock(text)
      const html = highlightCode(text, langTag)
      const cls = langTag ? ` class="language-${langTag}"` : ''
      return `<pre><code${cls}>${html}</code></pre>`
    }
    return r
  })(),
})

const ALLOWED_TAGS = [
  'p', 'br', 'strong', 'em', 'del', 's', 'u', 'a',
  'ul', 'ol', 'li',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'blockquote', 'code', 'pre', 'hr',
  'table', 'thead', 'tbody', 'tr', 'th', 'td',
  'img', 'span', 'input', 'div',
]

const ALLOWED_ATTR = [
  'href', 'title', 'target', 'rel',
  'src', 'alt',
  'class',
  'checked', 'type', 'disabled',
]

// Standard safe-URI allowlist: http(s), mailto, tel, data (for
// embedded images), plus relative URLs.
const ALLOWED_URI_REGEXP =
  /^(?:(?:https?|mailto|tel|data):|[^a-z]|[a-z+.\-]+(?:[^a-z+.\-:]|$))/i

/**
 * Render a markdown string to sanitized HTML.  Returns `''` for
 * empty input so the caller can use the result in a `v-html` v-if
 * without a separate guard.
 */
export function renderMarkdown(src: string): string {
  if (!src) return ''
  // Whole-note mermaid source without a fence: treat the note as a
  // single diagram block.  Only when there's no fence at all so a
  // mixed note (prose + diagram) still goes through marked.
  const trimmed = src.trim()
  const raw = !trimmed.includes('```') && looksLikeMermaid(trimmed)
    ? mermaidBlock(trimmed)
    : (md.parse(src, { async: false }) as string)
  return DOMPurify.sanitize(raw, {
    ALLOWED_TAGS,
    ALLOWED_ATTR,
    ALLOWED_URI_REGEXP,
  })
}
