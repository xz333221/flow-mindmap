<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import Icon from './Icon.vue'
// Reuse the add-node icons from the outline panel.  Vite ?url
// gives a stable URL we can pass to <img src=…>; the buttons
// stay styled by .zm-tb-btn.
import addNodeIcon from '../assets/svg/add-node.svg?url'
import addSubNodeIcon from '../assets/svg/add-sub-node.svg?url'
import { layout, type LayoutNode } from '../core/layout'
import { BUILTIN_PALETTES, resolvePalette, type BranchPalette } from '../core/palettes'
import { resolveThemePreset } from '../core/themes'
import {
  addChild,
  addSibling,
  addSiblingBefore,
  removeNode,
  setNodeText,
  moveNode,
  findNode,
  findParent,
  duplicateNode,
  clone,
  cloneSubtree,
  reassignIds,
  countDescendants,
  addRelation,
  removeRelation,
  updateRelation,
  reattachRelation,
  removeRelationsForNode,
  findRelation,
  DEFAULT_NEW_NODE_TEXT,
  markdownToMindMap,
  mindMapToMarkdown,
  subtreeToOutlineText,
} from '../tree'
import type { MindMapNode, MindMapTheme, MindMapExpose, MindMapSettings, NodeStyle, MindMapImage, MindMapRelation, LineOrigin, LineStyle } from '../types'
import { usePanZoom } from '../composables/usePanZoom'
import { useKeyboard } from '../composables/useKeyboard'
import { useHistory } from '../composables/useHistory'
import NodeContextMenu from './NodeContextMenu.vue'
import CanvasContextMenu from './CanvasContextMenu.vue'
// Built-in drawer components — only used when `builtInDrawers` prop is true.
import Drawer from './Drawer.vue'
import Outline from './Outline.vue'
import DataPanel from './DataPanel.vue'
import MarkdownPanel from './MarkdownPanel.vue'
import SettingsPanel from './SettingsPanel.vue'
import NotePanel from './NotePanel.vue'
import {
  codeLang,
  highlightCode,
  stripCodeFence,
  tableRows,
} from '../composables/useRichContent'
import { markerSvg, markerLabel, tagColor, MARKER_LIB } from '../core/markers'

const props = withDefaults(
  defineProps<{
    data: MindMapNode
    theme?: MindMapTheme
    /**
     * When true, hides the MindMap's own toolbar and disables every
     * edit operation (add/remove/edit/drag/paste/rich-edit/note
     * edit/context menu).  Expand/collapse stays available so the
     * user can still navigate a large tree.  The app-level top
     * toolbar / drawers are controlled by the parent (App.vue).
     */
    previewMode?: boolean
    /**
     * Optional raw markdown source.  When set, the component parses
     * it into the data tree and ignores `data` (use one or the
     * other).  Editing nodes on the canvas emits `markdownChange`
     * with the re-serialized form, so the host can keep its
     * markdown source in sync without polling.  Pass an empty
     * string to clear.
     */
    markdown?: string
    /**
     * Optional per-edge color list.  When set, top-level branches
     * draw their edges (and their descendant edges under
     * `rainbowBranch`) using these colors in order, wrapping
     * around.  Overrides the palette picked by `branchPaletteId`
     * / `customPalettes`.  Pass an empty array to fall back to
     * the palette pipeline.
     */
    lineColors?: string[]
    /**
     * When true, hides the built-in canvas action buttons
     * (top-right preview toggle, bottom-toolbar outline trigger).
     * Use this when the consumer already exposes equivalent controls
     * in their surrounding chrome and doesn't want duplicates.  Default
     * false so the npm package ships with a discoverable, ready-to-use
     * UI.
     */
    hideCanvasActions?: boolean
    /**
     * When true (default), MindMap renders its own Drawer + Panel
     * components for settings / data / markdown / note / outline —
     * the same experience as the library's built-in MindMapApp.
     * Consumers who want full control can set this to false and
     * wire up the canvas-settings / canvas-data / canvas-import /
     * canvas-outline / edit-note events themselves.
     */
    builtInDrawers?: boolean
    /**
     * When true (default), selecting a node that has content
     * (note / link / image / rich text / markers / tags) automatically
     * opens the right-side "节点内容" (note) drawer.  Set to false to
     * keep the drawer closed on selection; it still opens when the
     * user explicitly triggers `edit-note` or clicks the node's note
     * button / context-menu "添加笔记".  Only applies when
     * `builtInDrawers` is true.
     */
    autoOpenNote?: boolean
    /**
     * Optional async renderer for mermaid diagrams in node notes.
     * Receives the raw diagram source plus whether the canvas is
     * dark, and returns SVG markup.  Without it, mermaid blocks in
     * the note preview stay as monospaced source text.
     */
    mermaidRender?: (code: string, ctx: { dark: boolean }) => Promise<string>
  }>(),
  { previewMode: false, hideCanvasActions: false, builtInDrawers: true, autoOpenNote: true }
)

const emit = defineEmits<{
  (e: 'change', data: MindMapNode): void
  /** Fires on every selection change. The payload is the full set of
   *  selected data nodes — never empty; null means "nothing selected".
   *  Hosts should treat this as the source of truth for "what's picked
   *  right now"; the [0] entry is the primary selection for one-target
   *  actions (toolbar buttons, drawer, etc). */
  (e: 'select', nodes: MindMapNode[] | null): void
  /** Fired when the user clicks a node's note icon or picks
   *  "添加笔记" / "编辑笔记" from the right-click menu.  The
   *  parent is expected to open the right-side note drawer
   *  scoped to the given node. */
  (e: 'edit-note', nodeId: string): void
  /** Fired when `markdown` is in use and the underlying data
   *  changes (user edit, import, etc).  The string is the
   *  re-serialized markdown representation. */
  (e: 'markdownChange', markdown: string): void
  /** Fired when the user clicks the canvas action buttons
   *  (top-right preview toggle, bottom-toolbar outline trigger) or
   *  corresponding entries on the canvas context menu.  The
   *  parent decides how to render them (drawer / dialog /
   *  separate route) — MindMap only signals intent. */
  (e: 'canvas-toggle-preview'): void
  (e: 'canvas-outline'): void
  (e: 'canvas-settings'): void
  (e: 'canvas-data'): void
  (e: 'canvas-import', mode: 'markdown' | 'json' | 'txt'): void
}>()

const wrapperRef = ref<HTMLElement | null>(null)
// Root element -- the fullscreen target (see toggleFullscreen).
const rootRef = ref<HTMLElement | null>(null)
const editingId = ref<string | null>(null)
const editText = ref('')
// Multi-select model: a Set of node ids.  `selectedId` is a
// computed view of the set's first entry — kept for backward-compat
// reads (template's `selectedId === n.id` checks, single-id toolbar
// gating, image-control v-if).  The first id is the "primary"
// selection — toolbar buttons (add child / sibling) operate on it.
const selectedIds = ref<Set<string>>(new Set())
const selectedId = computed<string | null>(() => {
  const first = selectedIds.value.values().next().value
  return first ?? null
})
const collapsedIds = ref<Set<string>>(new Set())
// True when the cursor is over the canvas.  In preview mode the
// bottom toolbar fades in on hover; in non-preview mode this is
// ignored (the toolbar stays put).
const canvasHovered = ref(false)

// Drag-to-reparent state.  Set on pointerdown over a non-root
// node, cleared on pointerup.  pointerOffset is the cursor's
// position relative to the source node's screen-space centre, so
// the ghost doesn't snap-to-center but tracks the grab point.
// srcText is captured at pickup time so the ghost can render
// without re-running findNode on every pointermove.
//
// `srcIds` is the whole drag set — pressing a node that belongs to
// a multi-selection drags EVERY selected node at once, so the list
// can hold more than one id (see `onNodePointerDown`).  The first
// entry is the anchor: it supplies the ghost label and the grab
// offset; the rest ride along.
//
// dropPosition tells the user's intent as they hover a target:
// 'child'  → insert as last child of the target (green outline)
// 'before' → insert as the target's previous sibling (line above/left)
// 'after'  → insert as the target's next sibling (line below/right)
const dragState = ref<{
  srcIds: string[]
  srcText: string
  pointerOffsetX: number
  pointerOffsetY: number
  currentTargetId: string | null
  dropPosition: 'before' | 'after' | 'child' | null
} | null>(null)
const dragGhostX = ref(0)
const dragGhostY = ref(0)

// Computed geometry for the drop-indicator line shown during a
// before/after hover.  Rendered inside .zm-world so it's already
// in world coordinates — no manual scale/offset math needed.
const dropIndicator = computed<{
  x1: number
  y1: number
  x2: number
  y2: number
  horizontal: boolean
} | null>(() => {
  const s = dragState.value
  if (!s || !s.currentTargetId || !s.dropPosition || s.dropPosition === 'child') return null
  const n = allNodes.value.find((nn) => nn.id === s.currentTargetId)
  if (!n) return null
  const halfW = n.width / 2
  const halfH = n.height / 2
  if (n._dir === 'down') {
    // Org mode — siblings are horizontal.  Indicator is a vertical
    // line on the left (before) or right (after) edge of the node.
    const x = s.dropPosition === 'before' ? n.x - halfW : n.x + halfW
    return { x1: x, y1: n.y - halfH, x2: x, y2: n.y + halfH, horizontal: false }
  }
  // Mindmap / tree — siblings are vertical.  Indicator is a
  // horizontal line on the top (before) or bottom (after) edge.
  const y = s.dropPosition === 'before' ? n.y - halfH : n.y + halfH
  return { x1: n.x - halfW, y1: y, x2: n.x + halfW, y2: y, horizontal: true }
})

// Clipboard buffer.  Holds a list of cloned subtrees (with fresh
// ids) ready to paste, plus the originals' pre-clone ids so the
// cycle guard can detect "target was a descendant of the copied
// subtree".  Per-instance — multi-instance MindMaps in the same
// page each have their own buffer.
interface ClipboardBuffer {
  nodes: MindMapNode[]
  originalIds: Set<string>
}
const clipboard = ref<ClipboardBuffer | null>(null)

// Text-overflow tooltip: shows the full text of a node whose label
// is truncated by `max-width: 200px`.  We use text length as the
// gate (DOM measurement via scrollWidth works but fights Vue's
// patch lifecycle), and read the node's screen rect on demand for
// positioning.  The tooltip is rendered as a fixed-position
// element on the wrapper so it escapes the zoom transform on the
// inner layer.
const tooltip = ref<{ text: string; x: number; y: number; above: boolean } | null>(null)

// In-place rich body edit: which node has its code/table flipped
// into edit mode, and the live draft text.  Only one node can be
// in this state at a time.  Sort state is also per-node so the
// same node keeps its sort across re-renders.  Both are plain
// Maps keyed by node id — they hold no data-tree state.
const richEditingId = ref<string | null>(null)
const richEditDraft = ref('')
const dataRef = ref<MindMapNode>(clone(props.data))
// Post-render measurements of each node's rich body
// (<div class="zm-rich">).  Populated by `measureRichBodies()`
// after every layout-affecting mutation, consumed by `layout()`
// via the `richHeights` / `richWidths` options.  Re-rendering
// after the size changes re-lays out the tree so neighbouring
// nodes don't collide with the new box.
const richHeights = ref<Record<string, number>>({})
const richWidths = ref<Record<string, number>>({})
// `usingMarkdown` is true when the current dataRef was derived from
// the `markdown` prop.  Used by the change-watcher below to decide
// whether to emit `markdownChange` after a user edit.
const usingMarkdown = ref(props.markdown !== undefined)
// Set when the watcher on props.markdown writes into dataRef, so the
// dataRef watcher can ignore that write-back and not emit a
// markdownChange loop.
let suppressMarkdownEmit = false

watch(
  () => props.markdown,
  (md) => {
    if (md === undefined) {
      usingMarkdown.value = false
      return
    }
    usingMarkdown.value = true
    // Parse and replace the data tree, but mark the change as
    // "internal" so the dataRef watcher doesn't echo it back as
    // markdownChange.
    const parsed = markdownToMindMap(md || '')
    suppressMarkdownEmit = true
    dataRef.value = clone(parsed)
    selectedIds.value = new Set()
    collapsedIds.value = new Set()
    triggerRef()
    nextTick(() => {
      suppressMarkdownEmit = false
      resetView()
    })
  },
)

// After any data-mutating path (addChild, removeNode, edit, import,
// paste, …), the `change` emit is fired.  When the user is in
// markdown mode we also fire `markdownChange` with the re-serialized
// form so the host can keep its source in sync.
watch(
  dataRef,
  () => {
    if (usingMarkdown.value && !suppressMarkdownEmit) {
      emit('markdownChange', mindMapToMarkdown(dataRef.value))
    }
  },
  { deep: true },
)
// Debug overlay: sibling-order badge on every node, gated behind
// the showOrderBadge setting (default off — toggled in the
// settings panel).  When on, each rendered node shows a small
// "1./2./3." with its zero-based position in its parent's
// children array, so you can see whether the layout's left/right
// split matches the data-tree order.
const showOrderBadge = computed(() => settings.showOrderBadge === true)
// Per-node style overrides.  Keyed by node id.  Stored in a reactive
// Map (not Vue reactive Map) so .set/.delete work; the template re-
// reads via the ref-of-Map we wrap it in.
const nodeStylesRef = ref<Map<string, NodeStyle>>(new Map())
const nodeStyles = nodeStylesRef.value
function applyNodeStyle(id: string, style: NodeStyle) {
// shallow copy to keep the public surface pure
const cleaned: NodeStyle = {}
if (style.bg) cleaned.bg = style.bg
if (style.textColor) cleaned.textColor = style.textColor
if (style.borderColor) cleaned.borderColor = style.borderColor
if (style.fontWeight) cleaned.fontWeight = style.fontWeight
if (style.fontSize) cleaned.fontSize = style.fontSize
  if (Object.keys(cleaned).length === 0) {
    nodeStyles.delete(id)
  } else {
    nodeStyles.set(id, cleaned)
  }
  // bump ref so reactive consumers re-render
  nodeStylesRef.value = new Map(nodeStyles)
}
function getNodeStyle(id: string): NodeStyle {
  return nodeStyles.get(id) ?? {}
}
function getNodeStyleOr(id: string, fallback: NodeStyle): NodeStyle {
  return nodeStyles.get(id) ?? fallback
}

// ---------------------------------------------------------------------------
// Node image — embedded picture shown above the node text.  The user picks
// a file via the on-canvas button; we read it as a data URL, capture the
// natural dimensions, and stash it on the data tree.  Width/height are
// user-tweakable via a drag handle on the bottom-right corner of the
// node.  The drag handle writes back through `applyNodeImage`.
// ---------------------------------------------------------------------------
const IMG_MIN_W = 24
const IMG_MAX_W = 400
/** Default rendered width for a freshly uploaded image, capped to a
 *  sane size so a 4000×3000 photo doesn't explode the layout. */
const IMG_DEFAULT_W = 160

function applyNodeImage(id: string, image: MindMapImage) {
  const n = findNode(dataRef.value, id)
  if (!n) return
  n.image = {
    src: image.src,
    naturalW: image.naturalW,
    naturalH: image.naturalH,
    width: clamp(image.width, IMG_MIN_W, IMG_MAX_W),
    height: clamp(image.height, IMG_MIN_W, IMG_MAX_W),
  }
  record()
  triggerRef()
  emit('change', dataRef.value)
}

function removeNodeImage(id: string) {
  const n = findNode(dataRef.value, id)
  if (!n || !n.image) return
  delete n.image
  record()
  triggerRef()
  emit('change', dataRef.value)
}

/** Set / replace / clear a node's image from a plain URL or
 *  data: URI.  Used by the right-side panel's image input — the
 *  image picker is still the canvas's file-input flow.  We have
 *  to fetch the asset to read its natural dimensions; on failure
 *  we fall back to IMG_DEFAULT_W squared so the node still has a
 *  visible image shape. */
function applyNodeImageByUrl(id: string, url: string) {
  const trimmed = url.trim()
  const n = findNode(dataRef.value, id)
  if (!n) return
  if (!trimmed) {
    removeNodeImage(id)
    return
  }
  const img = new Image()
  img.onload = () => {
    const n2 = findNode(dataRef.value, id)
    if (!n2) return
    // Lock aspect ratio, clamp width to IMG_MAX_W, fall back
    // to a square when the image is broken.
    const aspect = img.naturalWidth && img.naturalHeight
      ? img.naturalWidth / img.naturalHeight
      : 1
    const w = clamp(
      img.naturalWidth || IMG_DEFAULT_W,
      IMG_MIN_W,
      IMG_MAX_W
    )
    const h = Math.round(w / aspect)
    n2.image = {
      src: trimmed,
      naturalW: img.naturalWidth || w,
      naturalH: img.naturalHeight || h,
      width: w,
      height: h,
    }
    record()
    triggerRef()
    emit('change', dataRef.value)
  }
  img.onerror = () => {
    // Keep what was there before, but the panel hides a broken
    // image via its own @error handler.  We could fall back to
    // a 1×1 placeholder; for now just leave the existing image
    // untouched so the user can correct the URL.
  }
  img.src = trimmed
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}

/** Read a File into a data URL, decode its natural dimensions, and
 *  call onLoaded({ src, naturalW, naturalH }).  No-op on error. */
function readImageFile(file: File, onLoaded: (img: MindMapImage) => void) {
  const reader = new FileReader()
  reader.onload = () => {
    if (typeof reader.result !== 'string') return
    const src = reader.result
    const probe = new window.Image()
    probe.onload = () => {
      const naturalW = probe.naturalWidth || IMG_DEFAULT_W
      const naturalH = probe.naturalHeight || IMG_DEFAULT_W
      // Default rendered width: keep naturalW but cap at IMG_DEFAULT_W.
      const width = clamp(naturalW, IMG_MIN_W, IMG_DEFAULT_W)
      const height = clamp(Math.round((naturalH * width) / naturalW), IMG_MIN_W, IMG_MAX_W)
      onLoaded({ src, naturalW, naturalH, width, height })
    }
    probe.onerror = () => {
      // Some images (SVG, very small) — fall back to a 1:1 box.
      onLoaded({ src, naturalW: IMG_DEFAULT_W, naturalH: IMG_DEFAULT_W, width: IMG_DEFAULT_W, height: IMG_DEFAULT_W })
    }
    probe.src = src
  }
  reader.readAsDataURL(file)
}

/** Click the on-canvas "image" button → open a hidden file picker.
 *  Hidden in the template; we trigger it programmatically. */
function onPickImage(nodeId: string) {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'image/*'
  input.style.display = 'none'
  input.onchange = () => {
    const file = input.files?.[0]
    if (!file) return
    readImageFile(file, (img) => applyNodeImage(nodeId, img))
    document.body.removeChild(input)
  }
  document.body.appendChild(input)
  input.click()
}

// ---------------------------------------------------------------------------
// Per-node link / note — the data model lives on the MindMapNode itself
// (`link?: { url }`, `note?: { text }`).  These helpers mirror the
// applyNodeImage pattern: read the existing node, mutate, snapshot,
// trigger re-layout.
// ---------------------------------------------------------------------------
function applyNodeLink(id: string, url: string) {
  const trimmed = url.trim()
  const n = findNode(dataRef.value, id)
  if (!n) return
  if (!trimmed) {
    delete n.link
  } else {
    n.link = { url: trimmed }
  }
  record()
  triggerRef()
  emit('change', dataRef.value)
}
function removeNodeLink(id: string) {
  applyNodeLink(id, '')
}
function applyNodeNote(id: string, text: string) {
  const n = findNode(dataRef.value, id)
  if (!n) return
  if (!text) {
    delete n.note
  } else {
    n.note = { text }
  }
  record()
  triggerRef()
  emit('change', dataRef.value)
}
function removeNodeNote(id: string) {
  applyNodeNote(id, '')
}
function applyNodeRichContent(id: string, content: { kind: 'code' | 'table'; raw: string; lang?: string } | null) {
  const n = findNode(dataRef.value, id)
  if (!n) return
  if (!content) {
    delete n.richContent
  } else {
    n.richContent = content
  }
  record()
  triggerRef()
  emit('change', dataRef.value)
}

// ---------------------------------------------------------------------------
// Context menu — right-click a node to open a small popover with
// "添加/替换图片", "添加/编辑链接", "添加/编辑笔记" actions.
// Each action either triggers a file picker, a prompt(), or the
// inline note editor.  The menu is unmounted on any of: outside
// click, Esc, scroll, or right-click on another node.
// ---------------------------------------------------------------------------
interface MenuState {
  nodeId: string
  /** ClientX of the right-click. */
  x: number
  /** ClientY of the right-click. */
  y: number
}
const contextMenu = ref<MenuState | null>(null)
// Right-click on empty canvas (not on a node) opens a small popover
// with 查看数据 / 导入 / 设置.  No node context, so the state is just
// the cursor position.  Closed by the menu's own outside-click /
// Esc / scroll listeners.
const canvasMenu = ref<{ x: number; y: number } | null>(null)

// Canvas action button -- the top-right preview toggle.  Always
// visible so the npm package ships with a discoverable, ready-to-use
// UI; the host just listens to the canvas-toggle-preview event and
// handles preview mode itself.  hideCanvasActions lets a consumer opt
// out (e.g. when they already have their own buttons in the
// surrounding chrome); it also hides the toolbar's outline trigger.
// Match the bottom toolbar's visibility: always show in non-preview
// mode (the FAB is a discoverable nav control), but only show in
// preview mode while the cursor is over the canvas (otherwise the
// user is just viewing -- don't clutter the chrome).
const fabPreviewClass = computed(() => {
  const visible = !props.hideCanvasActions && (!props.previewMode || canvasHovered.value)
  return ['zm-canvas-fab', 'zm-canvas-fab-preview', visible ? 'is-visible' : '']
    .filter(Boolean)
    .join(' ')
})

// Fullscreen -- the toolbar's last button toggles fullscreen on the
// component root (so the canvas AND the toolbar stay visible and
// usable while fullscreen).  The browser can also leave fullscreen on
// its own (Esc), so we mirror the real state off `fullscreenchange`
// rather than tracking a boolean we flip ourselves.
const isFullscreen = ref(false)

function onFullscreenChange() {
  isFullscreen.value = document.fullscreenElement === rootRef.value
  // The canvas box changes size in BOTH directions, but the pan offset
  // is a pixel value derived from that box -- the offset we fit for the
  // fullscreen size is meaningless once we're back to the inline box,
  // and the map ends up stranded off-screen (the user has to drag
  // around to find it).  So re-fit on every transition, not just on
  // enter.  Double rAF: `fullscreenchange` can fire before the element
  // has been re-laid-out, and resetView() reads the container's rect.
  requestAnimationFrame(() => requestAnimationFrame(() => resetView()))
}

function toggleFullscreen() {
  if (document.fullscreenElement) {
    void document.exitFullscreen?.().catch(() => {})
    return
  }
  const el = rootRef.value
  if (!el) return
  void el.requestFullscreen?.().catch((err) => {
    console.warn('[flow-mindmap] 进入全屏失败:', err)
  })
}

onMounted(() => document.addEventListener('fullscreenchange', onFullscreenChange))
onBeforeUnmount(() => document.removeEventListener('fullscreenchange', onFullscreenChange))

function onNodeContextMenu(e: MouseEvent, n: LayoutNode) {
  if (props.previewMode) return
  // macOS fires contextmenu (button 0) for Ctrl+click; on the canvas
  // Ctrl+click is the additive multi-select gesture, so swallow the
  // native menu and leave the selection alone.
  if (e.ctrlKey && e.button === 0) {
    e.preventDefault()
    return
  }
  e.preventDefault()
  e.stopPropagation()
  // Mutual exclusion: dismiss any open canvas menu so two menus
  // never stack.  Right-clicking a node replaces the canvas menu.
  canvasMenu.value = null
  // Selecting the node is implicit — right-clicking a different
  // node should move the selection to it so the menu actions
  // operate on the right node.  If it's the same node, no-op.
  selectedIds.value = new Set([n.id])
  emitSelection()
  contextMenu.value = { nodeId: n.id, x: e.clientX, y: e.clientY }
}
function closeContextMenu() {
  contextMenu.value = null
}
function onCanvasContextMenu(e: MouseEvent) {
  // The node context-menu handler stopPropagation()'s, so this only
  // fires for right-clicks on the canvas background -- not on a node.
  // Don't open the canvas menu when the right-click lands on a control
  // (toolbar, fab, note button, etc).
  const target = e.target as HTMLElement | null
  if (target?.closest('.zm-toolbar, button, input, textarea, .zm-canvas-fab-preview')) return
  // If the right button was just used to drag-pan the canvas (moved
  // beyond the threshold), suppress both our menu AND the native
  // browser context menu — the user intended to pan, not to open a
  // menu.  A simple right-click without movement still shows the menu.
  if (lastPanWasRightButton && panZoom.panMoved.value) {
    lastPanWasRightButton = false
    e.preventDefault()
    return
  }
  e.preventDefault()
  // Mutual exclusion: opening the canvas menu dismisses any open
  // node context menu.
  if (contextMenu.value) contextMenu.value = null
  canvasMenu.value = { x: e.clientX, y: e.clientY }
}
function closeCanvasMenu() {
  canvasMenu.value = null
}
function menuOpenSettings() {
  closeCanvasMenu()
  if (props.builtInDrawers) {
    _closeRightDrawers()
    _showSettings.value = true
  }
  emit('canvas-settings')
}
function menuOpenData() {
  closeCanvasMenu()
  if (props.builtInDrawers) {
    _closeRightDrawers()
    _showData.value = true
  }
  emit('canvas-data')
}
function menuOpenImport(mode: 'markdown' | 'json' | 'txt') {
  closeCanvasMenu()
  if (props.builtInDrawers) {
    _closeRightDrawers()
    _pendingImportMode.value = mode
    _showData.value = true
  }
  emit('canvas-import', mode)
}

// ---------------------------------------------------------------------------
// Built-in drawer state — only active when `builtInDrawers` prop is true.
// Mirrors the package's App.vue so the MindMap is fully self-contained.
// ---------------------------------------------------------------------------
const _showOutline = ref(false)
const _showData = ref(false)
const _showMarkdown = ref(false)
const _showNote = ref(false)
const _showSettings = ref(false)
const _noteFocusTick = ref(0)
const _pendingImportMode = ref<'json' | 'markdown' | 'txt' | null>(null)
const _outlineCollapsed = ref(new Set<string>())

function _closeRightDrawers() {
  _showData.value = false
  _showMarkdown.value = false
  _showNote.value = false
  _showSettings.value = false
}

// Computed: the primary selected node for built-in drawers.
const _selectedNode = computed<MindMapNode | null>(() => {
  const id = selectedId.value
  if (!id) return null
  return findNode(dataRef.value, id) ?? null
})

const _currentNodeStyle = computed<NodeStyle>(() => {
  if (!_selectedNode.value) return {}
  return getNodeStyle(_selectedNode.value.id)
})

function _onSettingsChange(s: Partial<MindMapSettings>) {
  if (s.autoBalanceOnChange !== undefined) settings.autoBalanceOnChange = s.autoBalanceOnChange
  if (s.lineWidthStart !== undefined) settings.lineWidthStart = Math.max(0.5, Math.min(20, s.lineWidthStart))
  if (s.lineWidthEnd !== undefined) settings.lineWidthEnd = Math.max(0.1, Math.min(10, s.lineWidthEnd))
  if (s.rainbowBranch !== undefined) settings.rainbowBranch = s.rainbowBranch
  if (s.branchPaletteId !== undefined) settings.branchPaletteId = s.branchPaletteId
  if (s.customPalettes !== undefined) settings.customPalettes = s.customPalettes
  if (s.lineStyle !== undefined) settings.lineStyle = s.lineStyle
  if (s.rootLineStyle !== undefined) settings.rootLineStyle = s.rootLineStyle
  if (s.lineOrigin !== undefined) settings.lineOrigin = s.lineOrigin
  if (s.taperedEdge !== undefined) settings.taperedEdge = s.taperedEdge
  if (s.lineWidthTaper !== undefined) settings.lineWidthTaper = Math.max(0.1, Math.min(1, s.lineWidthTaper))
  if (s.uniformLineWidth !== undefined) settings.uniformLineWidth = s.uniformLineWidth
if (s.elbowRadius !== undefined) settings.elbowRadius = Math.max(2, Math.min(40, s.elbowRadius))
if (s.showOrderBadge !== undefined) settings.showOrderBadge = s.showOrderBadge
if (s.canvasBg !== undefined) settings.canvasBg = s.canvasBg
if (s.themeMode !== undefined) settings.themeMode = s.themeMode
if (s.branchGap !== undefined) settings.branchGap = Math.max(0, Math.min(80, s.branchGap))
}

function _onNodeStyleChange(style: NodeStyle) {
  if (!_selectedNode.value) return
  applyNodeStyle(_selectedNode.value.id, style)
}

function _resetSettings() {
  const defaults: MindMapSettings = {
    autoBalanceOnChange: true,
  lineWidthStart: 10,
  lineWidthEnd: 2,
  rainbowBranch: true,
  branchPaletteId: 'default',
  customPalettes: [],
  lineStyle: 'rounded-elbow',
  rootLineStyle: 'arc',
  lineOrigin: 'xmind',
  layoutMode: 'mindmap',
  taperedEdge: true,
  lineWidthTaper: 0.3,
  uniformLineWidth: true,
  elbowRadius: 20,
    showOrderBadge: false,
    canvasBg: undefined,
    branchGap: 20,
  }
  settings.autoBalanceOnChange = defaults.autoBalanceOnChange
  settings.lineWidthStart = defaults.lineWidthStart
  settings.lineWidthEnd = defaults.lineWidthEnd
  settings.rainbowBranch = defaults.rainbowBranch
  settings.branchPaletteId = defaults.branchPaletteId
  settings.customPalettes = defaults.customPalettes
  settings.lineStyle = defaults.lineStyle
  settings.rootLineStyle = defaults.rootLineStyle
  settings.lineOrigin = defaults.lineOrigin
  settings.layoutMode = defaults.layoutMode
settings.taperedEdge = defaults.taperedEdge
settings.lineWidthTaper = defaults.lineWidthTaper
settings.uniformLineWidth = defaults.uniformLineWidth
settings.elbowRadius = defaults.elbowRadius
  settings.showOrderBadge = defaults.showOrderBadge
  settings.canvasBg = defaults.canvasBg
settings.branchGap = defaults.branchGap
}

function _onDataConsumedMode() {
  _pendingImportMode.value = null
}

function _onNoteApply(text: string) {
  const id = selectedId.value
  if (!id) return
  applyNodeNote(id, text)
}
function _onNoteRemove() {
  const id = selectedId.value
  if (!id) return
  removeNodeNote(id)
}
function _onLinkSet(url: string) {
  const id = selectedId.value
  if (!id) return
  applyNodeLink(id, url)
}
function _onImageSet(src: string) {
  const id = selectedId.value
  if (!id) return
  applyNodeImageByUrl(id, src)
}
function _onRichSet(payload: { kind: 'code' | 'table'; raw: string; lang?: string } | null) {
  const id = selectedId.value
  if (!id) return
  applyNodeRichContent(id, payload)
}

function _onOutlineSelect(node: MindMapNode, mods?: { shift?: boolean; ctrl?: boolean; meta?: boolean }) {
  // Ctrl / Cmd / Shift-click in the outline toggles membership in the
  // multi-select set, same as on the canvas.
  if (mods && (mods.shift || mods.ctrl || mods.meta)) {
    const next = new Set(selectedIds.value)
    if (next.has(node.id)) next.delete(node.id)
    else next.add(node.id)
    selectedIds.value = next
    selectedRelationId.value = null
    emitSelection()
    return
  }
  const el = document.querySelector(`[data-node-id="${node.id}"]`) as HTMLElement | null
  if (el) el.click()
}
function _onOutlineEdit(payload: { id: string; text: string }) {
  doSetText(payload.id, payload.text)
}
function _onOutlineAddChild(id: string) {
  doAddChild(id)
}
function _onOutlineAddSibling(id: string) {
  doAddSibling(id)
}
function _onOutlineMove(payload: { srcId: string; targetId: string; position: 'before' | 'after' | 'child' }) {
  doMove(payload.srcId, payload.targetId, payload.position)
}
function _toggleCollapse(id: string) {
  const next = new Set(_outlineCollapsed.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  _outlineCollapsed.value = next
}

// The toolbar's outline button also toggles the built-in drawer.
function _onCanvasOutline() {
  if (props.builtInDrawers) {
    _showOutline.value = !_showOutline.value
  }
  emit('canvas-outline')
}

function menuPickImage() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  onPickImage(id)
}
function menuSetLink() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  const existing = findNode(dataRef.value, id)?.link?.url ?? ''
  const url = window.prompt('输入链接 URL（留空取消）', existing)
  if (url === null) return // user pressed cancel
  applyNodeLink(id, url)
}
function menuRemoveLink() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  removeNodeLink(id)
}
function menuEditNote() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  emitEditNote(id)
}
function menuRemoveNote() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  removeNodeNote(id)
}
function menuRemoveImage() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  removeNodeImage(id)
}
function menuAddCode() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  const existing = findNode(dataRef.value, id)?.richContent
  const cur = existing?.kind === 'code' ? stripCodeFence(existing.raw) : ''
  const lang = existing?.kind === 'code' ? existing.lang || '' : ''
  const header = lang ? '```' + lang + '\n' : '```\n'
  const placeholder = '// 你的代码'
  const raw = window.prompt(
    '输入代码块内容（用 ```lang 包裹；留空取消）',
    cur ? header + cur + (cur.endsWith('```') ? '' : '\n```') : header + placeholder + '\n```'
  )
  if (raw === null) return
  const trimmed = raw.trim()
  if (!trimmed) {
    applyNodeRichContent(id, null)
    return
  }
  // Detect an opening fence to extract the language tag.
  const m = /^```([^\s`]*)/.exec(trimmed)
  const lang2 = m ? m[1] : undefined
  applyNodeRichContent(id, { kind: 'code', raw: trimmed, lang: lang2 })
}
function menuRemoveCode() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  applyNodeRichContent(id, null)
}
function menuAddTable() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  const existing = findNode(dataRef.value, id)?.richContent
  const cur = existing?.kind === 'table' ? existing.raw : ''
  const placeholder = '| 列1 | 列2 | 列3 |\n| --- | --- | --- |\n| a | b | c |'
  const raw = window.prompt(
    '输入 markdown 表格（每行以 | 分隔；留空取消）',
    cur || placeholder
  )
  if (raw === null) return
  const trimmed = raw.trim()
  if (!trimmed) {
    applyNodeRichContent(id, null)
    return
  }
  applyNodeRichContent(id, { kind: 'table', raw: trimmed })
}
function menuRemoveTable() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  applyNodeRichContent(id, null)
}
/** 右键菜单「添加联系」— enter relation-creation mode with the
 *  right-clicked node as the first endpoint.  The menu closes
 *  itself via its `close` emit (fired by `run()`). */
function menuAddRelation() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  startRelationMode(id)
}
/** 右键菜单「复制节点及子节点」— put the branch (self + whole
 *  subtree) on the system clipboard as an indented outline that
 *  includes every per-node extra.  Deliberately does NOT touch the
 *  internal paste buffer: this is an "export to another app"
 *  action, not a copy-for-paste-inside-the-canvas. */
function menuCopySubtree() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  const node = findNode(dataRef.value, id)
  if (!node) return
  writeSystemClipboard(subtreeToOutlineText(node))
}

// ---------------------------------------------------------------------------
// Note editing — the actual textarea lives in App.vue's right-side
// "笔记" drawer (NotePanel.vue).  MindMap only knows when the
// user wants to open it, by emitting `edit-note`.  We also keep
// `notePreview` for the icon tooltip.
// ---------------------------------------------------------------------------

/** Ask App.vue to open the note drawer for this node.  The
 *  drawer auto-focuses its textarea on open. */
function emitEditNote(id: string) {
  if (props.previewMode) return
  // Select the node first so the NotePanel shows the correct node.
  selectedIds.value = new Set([id])
  emitSelection()
  if (props.builtInDrawers) {
    _closeRightDrawers()
    _showNote.value = true
    _noteFocusTick.value++
  }
  emit('edit-note', id)
}

/** Truncate the note text to a single-line preview for the icon
 *  tooltip.  Collapses internal whitespace. */
function notePreview(text: string, max = 60): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat.length <= max) return flat || '点击编辑笔记'
  return flat.slice(0, max) + '…'
}

// ---------------------------------------------------------------------------
// Ctrl+V paste — when a node is selected and the clipboard carries
// an image, route it through readImageFile / applyNodeImage.  When
// the clipboard carries plain text (and the internal node clipboard
// is empty), parse the text into one or more child nodes:
//   - single line → one child
//   - multiple lines → one child per non-empty line
//   - lines starting with "- " have the marker stripped
// This lets users paste outlines / bullet lists directly from any
// text source (notepad, chat, browser) into the mindmap.
// ---------------------------------------------------------------------------
function onPaste(e: ClipboardEvent) {
  if (props.previewMode) return
  // Don't hijack paste inside any text-editing surface.
  if (editingId.value) return
  const tgt = e.target as HTMLElement | null
  if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)) {
    return
  }
  const sel = selectedId.value
  if (!sel) return
  const items = e.clipboardData?.items
  if (!items) return

  // 1) Image paste — existing behaviour.
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.kind === 'file' && it.type.startsWith('image/')) {
      const file = it.getAsFile()
      if (!file) continue
      e.preventDefault()
      const n = findNode(dataRef.value, sel)
      if (n?.image) {
        if (!window.confirm('该节点已有图片,要用剪贴板里的图片替换吗?')) return
      }
      readImageFile(file, (img) => applyNodeImage(sel, img))
      return
    }
  }

  // 2) Text paste — only when the internal node clipboard is empty
  //    (so copied nodes still paste as nodes, not as their text
  //    representation).  Split into child nodes.
  if (clipboard.value && clipboard.value.nodes.length > 0) return

  let text: string | null = null
  for (let i = 0; i < items.length; i++) {
    const it = items[i]
    if (it.kind === 'string' && it.type === 'text/plain') {
      text = e.clipboardData?.getData('text/plain') ?? null
      break
    }
  }
  if (!text) return
  // Only treat non-trivial text as child-node paste.  A single
  // space or empty string is a no-op.
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*[-*+]\s+/, '').trim())
    .filter((l) => l.length > 0)
  if (lines.length === 0) return

  e.preventDefault()
  record()
  for (const line of lines) {
    addChild(dataRef.value, sel, line)
  }
  triggerRef()
  emit('change', dataRef.value)
}
onMounted(() => {
  window.addEventListener('paste', onPaste)
  window.addEventListener('keydown', onGlobalKeydown)
  // Initial render doesn't go through any data-mutating path, so
  // triggerRef() never fires on mount — but we still need the
  // post-mount rich-body measurement so the layout picks up real
  // heights for code/table nodes.  Call it once here to start
  // the measure → re-layout cycle for the first paint.
  triggerRef()
})
onBeforeUnmount(() => {
  window.removeEventListener('paste', onPaste)
  window.removeEventListener('keydown', onGlobalKeydown)
})

/** Global keydown for Ctrl+F — opens the outline drawer (which
 *  contains the search input).  Separate from useKeyboard because
 *  search is a view operation available in preview mode too. */
function onGlobalKeydown(e: KeyboardEvent) {
  const mod = e.metaKey || e.ctrlKey
  if (mod && (e.key === 'f' || e.key === 'F')) {
    const tgt = e.target as HTMLElement | null
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)) {
      return
    }
    e.preventDefault()
    emit('canvas-outline')
    return
  }
  // Delete/Backspace with a relationship line selected removes the
  // line.  Handled here (not via useKeyboard) because line
  // selection clears the NODE selection, and useKeyboard's Delete
  // branch requires a selected node id.
  if ((e.key === 'Delete' || e.key === 'Backspace') && selectedRelationId.value) {
    const tgt = e.target as HTMLElement | null
    if (tgt && (tgt.tagName === 'INPUT' || tgt.tagName === 'TEXTAREA' || tgt.isContentEditable)) {
      return
    }
    if (props.previewMode) return
    e.preventDefault()
    doRemoveRelation(selectedRelationId.value)
  }
}

// ---------------------------------------------------------------------------
// Resize handle — tracks the in-flight drag (live width/height before
// commit).  We don't write to dataRef on every mouse move; instead we
// update the rendered <img> style directly via a CSS class.  On
// mouseup we push the final size through applyNodeImage() so the
// history snapshot and layout recompute fire exactly once.
// ---------------------------------------------------------------------------
interface ResizeState {
  nodeId: string
  startX: number
  startY: number
  startW: number
  startH: number
  naturalW: number
  naturalH: number
  ratio: number
  pendingW: number
  pendingH: number
}
const resizeState = ref<ResizeState | null>(null)
const resizingId = computed(() => resizeState.value?.nodeId ?? null)

function onResizeStart(e: MouseEvent, n: LayoutNode) {
  if (!n.image) return
  e.preventDefault()
  e.stopPropagation()
  const naturalW = n.image.naturalW || n.image.width
  const naturalH = n.image.naturalH || n.image.height
  // Guard against 0-division on malformed data.
  const ratio = naturalH > 0 ? naturalH / naturalW : 1
  resizeState.value = {
    nodeId: n.id,
    startX: e.clientX,
    startY: e.clientY,
    startW: n.image.width,
    startH: n.image.height,
    naturalW,
    naturalH,
    ratio,
    pendingW: n.image.width,
    pendingH: n.image.height,
  }
  window.addEventListener('mousemove', onResizeMove)
  window.addEventListener('mouseup', onResizeEnd)
}

function onResizeMove(e: MouseEvent) {
  const s = resizeState.value
  if (!s) return
  // Convert pixel delta through the current scale so the resize
  // tracks the user's perceived speed at any zoom level.
  const scale = panZoom.scale.value || 1
  const dxScreen = e.clientX - s.startX
  const nextW = clamp(s.startW + dxScreen / scale, IMG_MIN_W, IMG_MAX_W)
  const nextH = clamp(nextW * s.ratio, IMG_MIN_W, IMG_MAX_W)
  s.pendingW = nextW
  s.pendingH = nextH
  // Live-update the DOM directly (faster than going through
  // Vue's render).  The data tree isn't touched yet, so the
  // next layout pass will still see the old size — that's fine
  // because the live <img> is the source of truth during the
  // drag and the node box's height/width are also re-pushed
  // (so the resize handle stays anchored to the corner).
  const el = wrapperRef.value?.querySelector<HTMLElement>(
    `[data-node-id="${s.nodeId}"] .zm-node-img`
  )
  if (el) {
    el.style.width = `${nextW}px`
    el.style.height = `${nextH}px`
  }
  // Also grow the node box so the handle stays put.  The text
  // strip is ~30px (NODE_HEIGHTS for tier 1) plus the 8px gap.
  const nodeEl = wrapperRef.value?.querySelector<HTMLElement>(
    `[data-node-id="${s.nodeId}"]`
  )
  if (nodeEl) {
    const textH = 30
    nodeEl.style.minWidth = `${Math.max(80, Math.ceil(nextW + 28))}px`
    nodeEl.style.height = `${Math.ceil(nextH + 8 + textH)}px`
  }
}

function onResizeEnd() {
  const s = resizeState.value
  window.removeEventListener('mousemove', onResizeMove)
  window.removeEventListener('mouseup', onResizeEnd)
  resizeState.value = null
  if (!s) return
  const n = findNode(dataRef.value, s.nodeId)
  if (!n || !n.image) return
  // Commit the new size through the normal mutation path so the
  // history snapshot fires once and the layout recomputes.
  applyNodeImage(s.nodeId, {
    src: n.image.src,
    naturalW: n.image.naturalW,
    naturalH: n.image.naturalH,
    width: s.pendingW,
    height: s.pendingH,
  })
  // The drag's mouseup landed on the canvas, not on the node, so
  // the canvas's click handler will fire next and deselect.  Re-
  // select the node so the resize handle and remove button stay
  // visible after the user lets go of the handle.
  selectedIds.value = new Set([s.nodeId])
  emitSelection()
  // Suppress the very next canvas click — even after re-selecting,
  // the canvas's click handler runs synchronously and would clear
  // the selection we just set.  The flag is checked once and
  // cleared.
  suppressNextCanvasClick = true
}
// Track which node the user is hovering.  The image-upload button
// shows on hover OR when selected, mirroring the collapse-button
// pattern.  We use a ref (not Vue reactive) so the v-for can
// re-render cheaply.
const hoveredId = ref<string | null>(null)
// Set by onResizeEnd: the drag's mouseup lands on the canvas (not
// the node), and the canvas's click handler would otherwise clear
// the selection we just re-set.  Flag is checked once and cleared.
let suppressNextCanvasClick = false
let suppressNextNodeClick = false
function onNodeMouseEnter(id: string) {
  hoveredId.value = id
}
function onNodeMouseLeave(id: string) {
  if (hoveredId.value === id) hoveredId.value = null
  if (tooltip.value) tooltip.value = null
}

/** Show a floating tooltip with the node's full text when the
 *  label is long enough that `max-width: 200px` would clip it.
 *  Threshold (12 visible chars ≈ 96px in the default font) is
 *  a conservative estimate — the wrapping render path uses the
 *  same max-width, so anything past the cap is almost certainly
 *  clipped.  Position is read from the node element on the
 *  next frame so layout has settled. */
function onNodeTextHover(e: MouseEvent, n: LayoutNode) {
  if (!n.text || n.text.length < 14) return
  const el = e.currentTarget as HTMLElement
  const rect = el.getBoundingClientRect()
  const wrapperRect = wrapperRef.value?.getBoundingClientRect()
  if (!wrapperRect) return
  const margin = 10
  const tipWidth = 240
  // Anchor above the node, but flip below if there isn't room.
  const above = rect.top - wrapperRect.top > 60
  // `left` is the tooltip's horizontal CENTER.  CSS handles the
  // -50% offset via `transform: translate(-50%, ...)`, so we just
  // clamp the center to keep the bubble inside the wrapper.
  const centerX = rect.left - wrapperRect.left + rect.width / 2
  const minCenter = margin + tipWidth / 2
  const maxCenter = wrapperRect.width - tipWidth / 2 - margin
  const x = Math.max(minCenter, Math.min(centerX, maxCenter))
  const y = above
    ? rect.top - wrapperRect.top - 8
    : rect.bottom - wrapperRect.top + 8
  tooltip.value = { text: n.text, x, y, above }
}

function isNodeInteractive(id: string): boolean {
  // The image-upload button should appear when the node is hovered
  // OR selected.  Same gate as the collapse button on the canvas.
  return hoveredId.value === id || selectedId.value === id
}
const layoutVersion = ref(0)
// Compact layout is the default. The user clicks "balance" to snap
// everything into the balanced layout and re-center the view — the
// layout reverts on the next data change unless the caller opts in
// via setBalanced(true).
const balanced = ref(false)

/** Undo/redo stack.  Every mutation calls `record()` AFTER applying the
 *  change; undo() / redo() then swap dataRef with a previous snapshot. */
const history = useHistory(100)

/** Snapshot the current tree so the next mutation can be undone.
 *  Selection is recorded too so undo / redo restores both the
 *  data and the highlight ring the user was looking at. */
function record() {
  history.record({
    data: dataRef.value,
    selectedIds: [...selectedIds.value],
  })
}

/** Apply a new tree, push to emit, refresh layout.  Used by mutations
 *  and by undo/redo (where the tree already came from history). */
function applyData(next: MindMapNode, opts: { resetCollapsed?: boolean; resetSelection?: boolean } = {}) {
  dataRef.value = clone(next)
  if (opts.resetCollapsed) collapsedIds.value = new Set()
  if (opts.resetSelection) {
    selectedIds.value = new Set()
    emitSelection()
  }
  triggerRef()
  emit('change', dataRef.value)
}

function triggerRef() {
  collapsedIds.value = new Set(collapsedIds.value)
  layoutVersion.value++
  // Re-measure rich body heights once the DOM has settled, then
  // bump layoutVersion again so a height change forces another
  // re-layout (the loop terminates because the heights are
  // stable on the second pass).
  //
  // Why a *double* nextTick: the first await flushes the layout
  // computed (synchronous) into Vue's render queue, the second
  // await flushes the actual DOM patch — the `.zm-rich` elements
  // we read `offsetHeight` from only exist AFTER both ticks.  A
  // single `nextTick().then(measure)` runs before the DOM is
  // patched, finds zero `.zm-rich` elements, and the layout
  // falls back to its pre-render `richH` estimate forever (the
  // "rich body never resizes to fit content" bug).  Two ticks
  // guarantees the DOM is up-to-date.
  void nextTick()
    .then(() => nextTick())
    .then(() => measureRichBodies())
    .then(() => {
      // The measure above wrote fresh richHeights/richWidths.
      // Bump layoutVersion so allNodes re-derives from the latest
      // layout result.  layoutResult itself is reactive on
      // richHeights, so it has already re-run; this bump is the
      // belt-and-suspenders that makes the change visible even
      // when the measure values are stable.
      layoutVersion.value++
    })
}

// Walk every rendered `.zm-rich` element, read its current
// pixel size, and write it into `richHeights` / `richWidths`
// so the next layout pass reserves the right amount of space.
// Runs in the post-render tick (after Vue has flushed the DOM
// for the latest dataRef change).  The function is idempotent
// — only writes when a value actually changed — so it doesn't
// cause a layout feedback loop.
function measureRichBodies() {
  const els = document.querySelectorAll<HTMLElement>('.zm-rich')
  const nextH: Record<string, number> = {}
  const nextW: Record<string, number> = {}
  let anyChanged = false
  els.forEach((el) => {
    // The node id is stamped on the parent `.zm-node` div as
    // `data-node-id` by the renderer below.  We walk up to
    // find it.
    let cur: HTMLElement | null = el
    let id: string | null = null
    while (cur && !id) {
      id = cur.getAttribute('data-node-id')
      cur = cur.parentElement
    }
    if (!id) return
    // Use `offsetWidth` / `offsetHeight` (the un-transformed
    // box size), not `getBoundingClientRect()` — the canvas's
    // pan/zoom wrapper applies `transform: scale()` so the
    // bounding rect reports the visually-scaled size and would
    // over-reserve when the user is zoomed in.
    const h = el.offsetHeight
    // scrollWidth is needed for width: the `.zm-rich` element
    // itself is capped at `max-width: 260px` (so very wide
    // tables get a horizontal scrollbar in the rich body, and
    // the box stays compact).  We want to size the box to fit
    // the content, so we read the scroll content's width
    // instead of the capped width.
    const w = el.scrollWidth
    // Round to a half-pixel to keep the map stable — sub-pixel
    // jitter from antialiasing would otherwise force a layout
    // recompute on every render.
    const rH = Math.round(h * 2) / 2
    const rW = Math.round(w * 2) / 2
    nextH[id] = rH
    nextW[id] = rW
    if (richHeights.value[id] !== rH) anyChanged = true
    if (richWidths.value[id] !== rW) anyChanged = true
  })
  // Always write the new map back so the first paint — which
  // happens BEFORE any rich body is mounted in the DOM, so
  // `els` is empty and `anyChanged` stays `false` — still
  // replaces the ref.  Without this, the early-return path
  // skips the assignment and the layout keeps seeing the
  // stale `{}` (or the last-paint values) instead of an
  // empty map it can re-derive on the next pass.  A
  // redundant replacement is cheap (Vue's reactivity
  // short-circuits same-content updates) so we just always
  // write.
  richHeights.value = nextH
  richWidths.value = nextW
}

// ---------------------------------------------------------------------------
// User-controllable settings (settings panel / applySettings)
// ---------------------------------------------------------------------------
const settings = reactive<MindMapSettings>({
  autoBalanceOnChange: true,
  lineWidthStart: 10,
  lineWidthEnd: 2,
  rainbowBranch: true,
  branchPaletteId: 'default',
  customPalettes: [],
lineStyle: 'rounded-elbow',
rootLineStyle: 'arc',
lineOrigin: 'xmind',
  layoutMode: 'mindmap',
  taperedEdge: true,
  lineWidthTaper: 0.3,
  uniformLineWidth: true,
  elbowRadius: 20,
  showOrderBadge: false,
  canvasBg: undefined,
  themeMode: 'light',
  branchGap: 20,
})

/** Active built-in skin.  `themeMode` only carries the six base
 *  colours; the host's `theme` prop overrides them one by one below. */
const themePreset = computed(() => resolveThemePreset(settings.themeMode))

const theme = computed<Required<MindMapTheme>>(() => ({
rootBg: props.theme?.rootBg ?? themePreset.value.theme.rootBg,
rootText: props.theme?.rootText ?? themePreset.value.theme.rootText,
branchBg: props.theme?.branchBg ?? themePreset.value.theme.branchBg,
branchText: props.theme?.branchText ?? themePreset.value.theme.branchText,
lineColor: props.theme?.lineColor ?? themePreset.value.theme.lineColor,
bgColor: props.theme?.bgColor ?? themePreset.value.theme.bgColor,
fontSize: props.theme?.fontSize ?? 14,
lineWidthStart: props.theme?.lineWidthStart ?? 2.2,
lineWidthEnd: props.theme?.lineWidthEnd ?? 0.8,
rainbowBranch: props.theme?.rainbowBranch ?? false,
}))

const effectiveBg = computed(() => settings.canvasBg || theme.value.bgColor)

/** True when a CSS colour is dark enough that light text is needed.
 *  Only `#rgb` / `#rrggbb` / `rgb()` / `rgba()` are parsed; anything
 *  else (named colours, gradients, `transparent`) counts as light,
 *  which is the historical behaviour. */
function isDarkColor(value: string): boolean {
  const v = value.trim()
  let r = 0
  let g = 0
  let b = 0
  if (v.startsWith('#')) {
    const h = v.slice(1)
    const full = h.length === 3 ? h.split('').map((c) => c + c).join('') : h
    if (!/^[0-9a-f]{6}$/i.test(full)) return false
    r = parseInt(full.slice(0, 2), 16)
    g = parseInt(full.slice(2, 4), 16)
    b = parseInt(full.slice(4, 6), 16)
  } else {
    const m = v.match(/rgba?\(([^)]+)\)/i)
    if (!m) return false
    const parts = m[1].split(',').map((p) => parseFloat(p))
    r = parts[0] || 0
    g = parts[1] || 0
    b = parts[2] || 0
  }
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 110
}

/**
 * Whether the canvas is on dark paper.  Derived from the *resolved*
 * background rather than from `themeMode`, so a host that passes
 * `:theme="DARK_THEME"` (and never touches themeMode) still gets the
 * dark-mode text direction — branch hues lightened instead of
 * darkened, and the rich-body cards darkened instead of white.
 */
const isDarkMode = computed(() => isDarkColor(effectiveBg.value))

/** Backgrounds that mean "let whatever is behind show through". */
function isTransparentColor(value: string): boolean {
  const v = value.trim().toLowerCase().replace(/\s+/g, '')
  return v === '' || v === 'none' || v === 'transparent' || v === 'rgba(0,0,0,0)'
}

/**
 * The host page's own background colour, used to stand in for a
 * transparent canvas.  Walks body → html so a page that only paints
 * `html` still reports a usable colour.
 */
function readPageBackground(): string {
  if (typeof window === 'undefined') return '#ffffff'
  for (const el of [document.body, document.documentElement]) {
    if (!el) continue
    const bg = getComputedStyle(el).backgroundColor
    if (!isTransparentColor(bg)) return bg
  }
  return '#ffffff'
}

/**
 * Colour actually painted on the canvas.  Usually just `effectiveBg`,
 * but fullscreen puts the map on the UA's black backdrop: a host that
 * asked for `transparent` (to show its own card / gradient through)
 * would get dark labels on black.  Borrow the page colour there.
 */
const displayBg = computed(() =>
  isFullscreen.value && isTransparentColor(effectiveBg.value)
    ? readPageBackground()
    : effectiveBg.value,
)

/** Resolve the effective line style for an edge. Edges originating
 *  from the root use `rootLineStyle` when set, falling back to the
 *  global `lineStyle` for all other edges. */
function edgeLineStyle(fromIsRoot: boolean): LineStyle {
  return fromIsRoot ? settings.rootLineStyle : settings.lineStyle
}

// Two width strategies, selected by `settings.taperedEdge`:
//
// (a) tapered (default, true): each edge tapers INDEPENDENTLY.  Its
//     parent-end width is a per-tier function of the parent's depth
//     (root=start, level-1=0.67×start, level-2=0.42×start, leaf=end),
//     and its child-end width is the global `lineWidthEnd`.  Visually
//     you get discrete ribbons — a level-2 edge can be THICKER at the
//     parent side than a level-1 edge is at the child side.
//
// (b) continuous (false): the whole tree forms a single tapered band
//     from `lineWidthStart` at the root to `lineWidthEnd` at the
//     leaves.  The parent-end of every edge is the same width as the
//     child-end of the edge that landed on that node, so widths
//     interpolate smoothly.
function lineWidthForDepth(depth: number): number {
  return settings.taperedEdge
    ? settings.uniformLineWidth && depth > 0
      ? settings.lineWidthEnd
      : taperedParentWidth(depth)
    : continuousWidth(depth)
}
function endWidthForDepth(depth: number): number {
  return settings.taperedEdge
    ? settings.lineWidthEnd
    : continuousWidth(depth)
}
function taperedParentWidth(depth: number): number {
  // Per-tier parent-side width using exponential decay:
  //   depth 0 = lineWidthStart, depth N = lineWidthStart × taper^N,
  //   clamped to lineWidthEnd so very deep levels don't go below
  //   the leaf width.
  const taper = settings.lineWidthTaper
  const w = settings.lineWidthStart * Math.pow(taper, depth)
  return Math.max(settings.lineWidthEnd, w)
}
function continuousWidth(depth: number): number {
  // depth 0 = root → start; depth >= 3 = leaf → end; in between
  // interpolate.  Mirror the preview math in SettingsPanel.vue.
  if (depth <= 0) return settings.lineWidthStart
  if (depth >= 3) return settings.lineWidthEnd
  const t = depth / 3
  return settings.lineWidthStart + (settings.lineWidthEnd - settings.lineWidthStart) * t
}

/** Cubic Bezier point at parameter t in [0,1].  P0=P(from),
 *  P1=(x1,y1), P2=(x2,y2), P3=P(to). */
function cubicAt(
  t: number,
  from: { x: number; y: number },
  c: { x1: number; y1: number; x2: number; y2: number },
  to: { x: number; y: number }
) {
  const u = 1 - t
  const x = u * u * u * from.x + 3 * u * u * t * c.x1 + 3 * u * t * t * c.x2 + t * t * t * to.x
  const y = u * u * u * from.y + 3 * u * u * t * c.y1 + 3 * u * t * t * c.y2 + t * t * t * to.y
  return { x, y }
}

/** Quadratic Bezier point at parameter t in [0,1].  P0=from,
 *  P1=cp, P2=to.  Used by the 'arc' line style. */
function quadAt(
  t: number,
  p0: { x: number; y: number },
  cp: { x: number; y: number },
  p2: { x: number; y: number }
) {
  const u = 1 - t
  const x = u * u * p0.x + 2 * u * t * cp.x + t * t * p2.x
  const y = u * u * p0.y + 2 * u * t * cp.y + t * t * p2.y
  return { x, y }
}

/** Build a single closed-fill SVG path that visually represents the
 *  connection from `from` to `to` with a stroke width that tapers
 *  linearly from `startW` (parent end, thick) to `endW` (child end,
 *  thin).  32 samples along the curve, offset along the normal, give
 *  a smooth filled ribbon — restores the "粗端(根部) 细端(子端)"
 *  taper that the simple-stroke bezier was missing.
 *
 *  Styles:
 *  - 'curve': S-shaped cubic bezier (fish-gill, XMind default).
 *    For 'down' (org mode) the control points sit on the parent/child
 *    x line, offset on y by 45% of the gap (1.html parity).
 *  - 'arc': smooth quadratic-bezier arc with semicircular end caps.
 *    The curve starts tangent to the parent edge then bows to the
 *    child — no inflection point, giving a "rainbow" / bubble look.
 *  - 'elbow': orthogonal right-angle routing (org-chart style).
 *    Goes along the primary axis, turns 90°, crosses, turns 90°,
 *    arrives at the target.  Miter corners.
 *  - 'straight': direct diagonal line segment. */
function variableWidthPath(
  from: { x: number; y: number },
  to: { x: number; y: number },
  startW: number,
  endW: number,
  n = 32,
  style: 'curve' | 'straight' | 'arc' | 'elbow' | 'rounded-elbow' = 'curve',
  dir: 'right' | 'left' | 'down' = 'right'
): string {
  if (style === 'curve') {
    let c: { x1: number; y1: number; x2: number; y2: number }
    if (dir === 'right' || dir === 'left') {
      // 1.html: control points sit on the parent/child y line,
      // offset on x by 45% of the gap.  This gives the long
      // horizontal "fish gill" look.
      const dx = Math.abs(to.x - from.x)
      const cpx = dx * 0.45
      const sign = dir === 'right' ? 1 : -1
      c = { x1: from.x + sign * cpx, y1: from.y, x2: to.x - sign * cpx, y2: to.y }
    } else {
      // 'down' — vertical control points (45% of the y gap).
      const dy = Math.abs(to.y - from.y)
      const cpy = dy * 0.45
      c = { x1: from.x, y1: from.y + cpy, x2: to.x, y2: to.y - cpy }
    }
    const deriv = (t: number) => {
      const u = 1 - t
      const dx2 = -3 * u * u * from.x + 3 * (u * u - 2 * u * t) * c.x1 + 3 * (2 * u * t - t * t) * c.x2 + 3 * t * t * to.x
      const dy2 = -3 * u * u * from.y + 3 * (u * u - 2 * u * t) * c.y1 + 3 * (2 * u * t - t * t) * c.y2 + 3 * t * t * to.y
      return { dx: dx2, dy: dy2 }
    }
    const left: { x: number; y: number }[] = []
    const right: { x: number; y: number }[] = []
    for (let i = 0; i <= n; i++) {
      const t = i / n
      const p = i === 0 ? from : i === n ? to : cubicAt(t, from, c, to)
      const d = deriv(t)
      let dlen = Math.hypot(d.dx, d.dy)
      if (dlen < 1e-6) dlen = 1
      const nxn = -d.dy / dlen
      const nyn = d.dx / dlen
      const halfW = (startW + (endW - startW) * t) / 2
      left.push({ x: p.x + nxn * halfW, y: p.y + nyn * halfW })
      right.push({ x: p.x - nxn * halfW, y: p.y - nyn * halfW })
    }
    let d2 = `M ${left[0].x.toFixed(2)} ${left[0].y.toFixed(2)}`
    for (let i = 1; i <= n; i++) d2 += ` L ${left[i].x.toFixed(2)} ${left[i].y.toFixed(2)}`
    for (let i = n; i >= 0; i--) d2 += ` L ${right[i].x.toFixed(2)} ${right[i].y.toFixed(2)}`
    d2 += ' Z'
    return d2
  }

  if (style === 'arc') {
    // Smooth quadratic-bezier arc ("rainbow" shape).  The control
    // point sits at the midpoint of the primary axis, pinned to the
    // CHILD's position on the secondary axis.  This makes the curve
    // arrive at the child edge tangentially (horizontal for L/R,
    // vertical for down) and bow AWAY from the parent — like a
    // rainbow arc rather than an S-curve (no inflection point).
    let cp: { x: number; y: number }
    if (dir === 'right' || dir === 'left') {
      cp = { x: (from.x + to.x) / 2, y: to.y }
    } else {
      cp = { x: to.x, y: (from.y + to.y) / 2 }
    }
    const qderiv = (t: number) => {
      const u = 1 - t
      const dx = 2 * u * (cp.x - from.x) + 2 * t * (to.x - cp.x)
      const dy = 2 * u * (cp.y - from.y) + 2 * t * (to.y - cp.y)
      return { dx, dy }
    }
    const aleft: { x: number; y: number }[] = []
    const aright: { x: number; y: number }[] = []
    for (let i = 0; i <= n; i++) {
      const t = i / n
      const p = i === 0 ? from : i === n ? to : quadAt(t, from, cp, to)
      const d = qderiv(t)
      let dlen = Math.hypot(d.dx, d.dy)
      if (dlen < 1e-6) dlen = 1
      const nxn = -d.dy / dlen
      const nyn = d.dx / dlen
      const halfW = (startW + (endW - startW) * t) / 2
      aleft.push({ x: p.x + nxn * halfW, y: p.y + nyn * halfW })
      aright.push({ x: p.x - nxn * halfW, y: p.y - nyn * halfW })
    }
    // Ribbon with rounded semicircular end caps.  sweep-flag 0
    // (counterclockwise on screen) is always correct because the
    // polygon is traced left→end→right→start, which is always
    // counterclockwise regardless of curve direction.
    const rStart = startW / 2
    const rEnd = endW / 2
    let ad = `M ${aleft[0].x.toFixed(2)} ${aleft[0].y.toFixed(2)}`
    for (let i = 1; i <= n; i++) ad += ` L ${aleft[i].x.toFixed(2)} ${aleft[i].y.toFixed(2)}`
    ad += ` A ${rEnd.toFixed(2)} ${rEnd.toFixed(2)} 0 0 0 ${aright[n].x.toFixed(2)} ${aright[n].y.toFixed(2)}`
    for (let i = n - 1; i >= 0; i--) ad += ` L ${aright[i].x.toFixed(2)} ${aright[i].y.toFixed(2)}`
    ad += ` A ${rStart.toFixed(2)} ${rStart.toFixed(2)} 0 0 0 ${aleft[0].x.toFixed(2)} ${aleft[0].y.toFixed(2)}`
    ad += ' Z'
    return ad
  }

  if (style === 'elbow') {
    // Orthogonal routing: primary-axis → 90° turn → cross →
    // 90° turn → primary-axis.  The turn sits at the midpoint of
    // the secondary axis so the ribbon is symmetric.
    const epts: { x: number; y: number }[] = []
    if (dir === 'down') {
      const midY = (from.y + to.y) / 2
      epts.push(from, { x: from.x, y: midY }, { x: to.x, y: midY }, to)
    } else {
      const midX = (from.x + to.x) / 2
      epts.push(from, { x: midX, y: from.y }, { x: midX, y: to.y }, to)
    }
    // Segment lengths → total length for width interpolation.
    const segLens: number[] = []
    let totalLen = 0
    for (let i = 0; i < epts.length - 1; i++) {
      const l = Math.hypot(epts[i + 1].x - epts[i].x, epts[i + 1].y - epts[i].y)
      segLens.push(l)
      totalLen += l
    }
    // Half-width at each path point (interpolated by arc length).
    const ehw: number[] = [startW / 2]
    let acc = 0
    for (let i = 0; i < segLens.length - 1; i++) {
      acc += segLens[i]
      const t = totalLen > 0 ? acc / totalLen : 0
      ehw.push((startW + (endW - startW) * t) / 2)
    }
    ehw.push(endW / 2)
    // Per-segment normal (unit, left-hand perpendicular).
    const enerm: { x: number; y: number }[] = []
    for (let i = 0; i < epts.length - 1; i++) {
      const dx = epts[i + 1].x - epts[i].x
      const dy = epts[i + 1].y - epts[i].y
      let len = Math.hypot(dx, dy)
      if (len < 1e-6) len = 1
      enerm.push({ x: -dy / len, y: dx / len })
    }
    // Build offset polygons with miter corners.  For orthogonal
    // segments the two normals at a corner are perpendicular and
    // axis-aligned, so the miter vertex is simply the corner point
    // plus the sum of the two normal-offset vectors.
    const eleft: { x: number; y: number }[] = []
    const eright: { x: number; y: number }[] = []
    // Start
    eleft.push({ x: epts[0].x + enerm[0].x * ehw[0], y: epts[0].y + enerm[0].y * ehw[0] })
    eright.push({ x: epts[0].x - enerm[0].x * ehw[0], y: epts[0].y - enerm[0].y * ehw[0] })
    // Corners (miter) — correct formula: (n1+n2) · 2w / |n1+n2|²
    for (let i = 1; i < epts.length - 1; i++) {
      const n1 = enerm[i - 1]
      const n2 = enerm[i]
      const w = ehw[i]
      const sx = n1.x + n2.x
      const sy = n1.y + n2.y
      const sl2 = sx * sx + sy * sy
      if (sl2 < 1e-6) {
        eleft.push({ x: epts[i].x + n1.x * w, y: epts[i].y + n1.y * w })
        eright.push({ x: epts[i].x - n1.x * w, y: epts[i].y - n1.y * w })
      } else {
        const f = (2 * w) / sl2
        eleft.push({ x: epts[i].x + sx * f, y: epts[i].y + sy * f })
        eright.push({ x: epts[i].x - sx * f, y: epts[i].y - sy * f })
      }
    }
    // End
    const lastN = enerm[enerm.length - 1]
    const lastW = ehw[ehw.length - 1]
    eleft.push({ x: epts[epts.length - 1].x + lastN.x * lastW, y: epts[epts.length - 1].y + lastN.y * lastW })
    eright.push({ x: epts[epts.length - 1].x - lastN.x * lastW, y: epts[epts.length - 1].y - lastN.y * lastW })
    // Assemble: left forward → right backward → close.
    let ed = `M ${eleft[0].x.toFixed(2)} ${eleft[0].y.toFixed(2)}`
    for (let i = 1; i < eleft.length; i++) ed += ` L ${eleft[i].x.toFixed(2)} ${eleft[i].y.toFixed(2)}`
    for (let i = eright.length - 1; i >= 0; i--) ed += ` L ${eright[i].x.toFixed(2)} ${eright[i].y.toFixed(2)}`
    ed += ' Z'
    return ed
  }

  if (style === 'rounded-elbow') {
    // Orthogonal routing with quarter-circle rounded corners instead
    // of sharp miters.  Same centerline as 'elbow' (from → mid → mid →
    // to) but each 90° corner is replaced by a fillet arc.
    //
    // Degenerate case: when from and to share the same secondary-axis
    // coordinate (e.g. a horizontal line where from.y ≈ to.y), there
    // is no bend at all — fall through to the straight-line renderer
    // so no phantom fillet arc appears at high zoom.
    const isStraight = dir === 'down'
      ? Math.abs(from.x - to.x) < 0.5
      : Math.abs(from.y - to.y) < 0.5
    if (isStraight) {
      // Fall through to 'straight' below.
    } else {
    const cl: { x: number; y: number }[] = []
    // Corner definitions: position + incoming dir + outgoing dir.
    type Corner = { pos: { x: number; y: number }; d1: { x: number; y: number }; d2: { x: number; y: number } }
    let corners: Corner[]
    if (dir === 'down') {
      const midY = (from.y + to.y) / 2
      const sy1 = Math.sign(midY - from.y) || 1
      const sx = Math.sign(to.x - from.x) || 1
      const sy2 = Math.sign(to.y - midY) || 1
      corners = [
        { pos: { x: from.x, y: midY }, d1: { x: 0, y: sy1 }, d2: { x: sx, y: 0 } },
        { pos: { x: to.x, y: midY }, d1: { x: sx, y: 0 }, d2: { x: 0, y: sy2 } },
      ]
    } else {
      const midX = (from.x + to.x) / 2
      const sx1 = Math.sign(midX - from.x) || 1
      const sy = Math.sign(to.y - from.y) || 1
      const sx2 = Math.sign(to.x - midX) || 1
      corners = [
        { pos: { x: midX, y: from.y }, d1: { x: sx1, y: 0 }, d2: { x: 0, y: sy } },
        { pos: { x: midX, y: to.y }, d1: { x: 0, y: sy }, d2: { x: sx2, y: 0 } },
      ]
    }
    // Clamp the fillet radius to half of the shortest adjacent segment.
    const seg2Len = Math.hypot(corners[1].pos.x - corners[0].pos.x, corners[1].pos.y - corners[0].pos.y)
    const seg3Len = Math.hypot(to.x - corners[1].pos.x, to.y - corners[1].pos.y)
    // Only the child-end corner (corners[1]) gets a fillet.  The
    // parent-end corner stays a sharp miter so the line meets the
    // parent cleanly without visual ambiguity.
    const maxR = Math.min(seg2Len, seg3Len, settings.elbowRadius) * 0.5
    const childRadius = Math.max(2, maxR)

    // Helper: sample a quarter-circle arc at a right-angle corner.
    function arcSamples(c: Corner, r: number, steps: number): { x: number; y: number }[] {
      const S = { x: c.pos.x - r * c.d1.x, y: c.pos.y - r * c.d1.y }
      const E = { x: c.pos.x + r * c.d2.x, y: c.pos.y + r * c.d2.y }
      const O = { x: c.pos.x + r * (c.d2.x - c.d1.x), y: c.pos.y + r * (c.d2.y - c.d1.y) }
      const aS = Math.atan2(S.y - O.y, S.x - O.x)
      const aE = Math.atan2(E.y - O.y, E.x - O.x)
      let delta = aE - aS
      while (delta > Math.PI) delta -= 2 * Math.PI
      while (delta < -Math.PI) delta += 2 * Math.PI
      const out: { x: number; y: number }[] = []
      for (let i = 1; i < steps; i++) {
        const t = i / steps
        const a = aS + delta * t
        out.push({ x: O.x + r * Math.cos(a), y: O.y + r * Math.sin(a) })
      }
      return out
    }

    // Build centerline: start → corner c1 (sharp) → corner c2 (rounded) → end
    cl.push(from)
    // Parent-end corner: sharp (parentRadius = 0), just pass through the corner point
    cl.push(corners[0].pos)
    // Child-end corner: rounded fillet
    cl.push({ x: corners[1].pos.x - childRadius * corners[1].d1.x, y: corners[1].pos.y - childRadius * corners[1].d1.y })
    for (const p of arcSamples(corners[1], childRadius, 12)) cl.push(p)
    cl.push(to)

    // Compute cumulative arc-length for width interpolation.
    const segLens: number[] = []
    let totalLen = 0
    for (let i = 0; i < cl.length - 1; i++) {
      const l = Math.hypot(cl[i + 1].x - cl[i].x, cl[i + 1].y - cl[i].y)
      segLens.push(l)
      totalLen += l
    }

    // Per-segment normals (unit, left-hand perpendicular).
    // Using per-segment normals instead of finite-difference normals
    // avoids the "thinning" artifact at sharp corners where the
    // blended normal would be diagonal and produce a narrower
    // offset than either adjacent segment expects.
    const segNorms: { x: number; y: number }[] = []
    for (let i = 0; i < cl.length - 1; i++) {
      const dx = cl[i + 1].x - cl[i].x
      const dy = cl[i + 1].y - cl[i].y
      let len = Math.hypot(dx, dy)
      if (len < 1e-6) len = 1
      segNorms.push({ x: -dy / len, y: dx / len })
    }

    // Cumulative arc-length → half-width at each point.
    const halfWidths: number[] = []
    let acc = 0
    for (let i = 0; i < cl.length; i++) {
      if (i > 0) acc += segLens[i - 1]
      const t = totalLen > 0 ? acc / totalLen : 0
      halfWidths.push((startW + (endW - startW) * t) / 2)
    }

    // Build offset polygons.  At interior points where two segments
    // meet (sharp corners), use the miter approach: sum the two
    // adjacent segment normals, each scaled by that point's half-width.
    // At endpoints (i=0, i=last), just use the single segment normal.
    const rleft: { x: number; y: number }[] = []
    const rright: { x: number; y: number }[] = []
    for (let i = 0; i < cl.length; i++) {
      const w = halfWidths[i]
      if (i === 0) {
        const n = segNorms[0]
        rleft.push({ x: cl[i].x + n.x * w, y: cl[i].y + n.y * w })
        rright.push({ x: cl[i].x - n.x * w, y: cl[i].y - n.y * w })
      } else if (i === cl.length - 1) {
        const n = segNorms[segNorms.length - 1]
        rleft.push({ x: cl[i].x + n.x * w, y: cl[i].y + n.y * w })
        rright.push({ x: cl[i].x - n.x * w, y: cl[i].y - n.y * w })
      } else {
        // Correct miter join: the offset along the bisector must be
        // w / sin(α/2) where α is the interior angle.  Since
        // |n1+n2| = 2·sin(α/2), this simplifies to
        // (n1+n2) · 2w / |n1+n2|².  The old formula (n1+n2)·w was
        // only correct for 90° corners; on smooth arc samples (small
        // angle changes) it over-offsetted by up to 2×, making
        // rounded corners look much thicker than straight segments.
        const n1 = segNorms[i - 1]
        const n2 = segNorms[i]
        const sx = n1.x + n2.x
        const sy = n1.y + n2.y
        const sl2 = sx * sx + sy * sy
        if (sl2 < 1e-6) {
          // Near-180° turn — degenerate, fall back to n1.
          rleft.push({ x: cl[i].x + n1.x * w, y: cl[i].y + n1.y * w })
          rright.push({ x: cl[i].x - n1.x * w, y: cl[i].y - n1.y * w })
        } else {
          const f = (2 * w) / sl2
          rleft.push({ x: cl[i].x + sx * f, y: cl[i].y + sy * f })
          rright.push({ x: cl[i].x - sx * f, y: cl[i].y - sy * f })
        }
      }
    }
    // Assemble with flat end caps (no semicircular rounding).
    let rd = `M ${rleft[0].x.toFixed(2)} ${rleft[0].y.toFixed(2)}`
    for (let i = 1; i < rleft.length; i++) rd += ` L ${rleft[i].x.toFixed(2)} ${rleft[i].y.toFixed(2)}`
    rd += ` L ${rright[rleft.length - 1].x.toFixed(2)} ${rright[rleft.length - 1].y.toFixed(2)}`
    for (let i = rright.length - 2; i >= 0; i--) rd += ` L ${rright[i].x.toFixed(2)} ${rright[i].y.toFixed(2)}`
    rd += ' Z'
    return rd
    } // end else (non-straight)
  }

  // 'straight' fallback: a simple quad with no curve at all.
  {
  const dx = to.x - from.x
  const dy = to.y - from.y
  let len = Math.hypot(dx, dy)
  if (len < 1e-6) len = 1
  const nx = -dy / len
  const ny = dx / len
  const halfStart = startW / 2
  const halfEnd = endW / 2
  const a = { x: from.x + nx * halfStart, y: from.y + ny * halfStart }
  const b = { x: from.x - nx * halfStart, y: from.y - ny * halfStart }
  const c = { x: to.x - nx * halfEnd, y: to.y - ny * halfEnd }
  const d = { x: to.x + nx * halfEnd, y: to.y + ny * halfEnd }
  return `M ${a.x.toFixed(2)} ${a.y.toFixed(2)} L ${d.x.toFixed(2)} ${d.y.toFixed(2)} L ${c.x.toFixed(2)} ${c.y.toFixed(2)} L ${b.x.toFixed(2)} ${b.y.toFixed(2)} Z`
  }
}

const lrRootChildren = computed<LayoutNode[]>(() => layoutResult.value.root.children)
// (intentionally no rootEdgeAnchor — 1.html uses simple rect-edge
// midpoints.  The fan geometry is in the bezier control points.)

const RAINBOW_FALLBACK = BUILTIN_PALETTES[0].colors

// Active palette resolved from settings.branchPaletteId + settings.customPalettes.
// Falls back to the built-in 'default' palette if the id is unknown
// (e.g. a custom palette was deleted).  Recomputed reactively so a
// settings change in the panel re-themes the canvas immediately.
const activePalette = computed<BranchPalette>(() =>
  resolvePalette(settings.branchPaletteId, settings.customPalettes)
)

const branchColor = computed<Map<string, string>>(() => {
  const m = new Map<string, string>()
  if (!settings.rainbowBranch) return m
  // lineColors prop wins over the palette pipeline: if the host
  // hands us an explicit list, use it verbatim (modulo the
  // wrap-around).  An empty / undefined list falls back to the
  // palette lookup.
  const explicit = props.lineColors
  const colors = (explicit && explicit.length > 0)
    ? explicit
    : activePalette.value.colors.length > 0
      ? activePalette.value.colors
      : RAINBOW_FALLBACK
  for (let i = 0; i < lrRootChildren.value.length; i++) {
    const c = lrRootChildren.value[i]
    m.set(c.id, colors[i % colors.length])
  }
  const walk = (n: LayoutNode, hue: string) => {
    m.set(n.id, hue)
    for (const c of n.children) walk(c, hue)
  }
  for (let i = 0; i < lrRootChildren.value.length; i++) {
    const c = lrRootChildren.value[i]
    walk(c, colors[i % colors.length])
  }
  return m
})

function lineColorFor(_parent: LayoutNode, child: LayoutNode): string {
  if (settings.rainbowBranch) {
    return branchColor.value.get(child.id) ?? theme.value.lineColor
  }
  return theme.value.lineColor
}

function nodeBg(n: LayoutNode): string {
  const s = getNodeStyle(n.id)
  if (s.bg) return s.bg
  if (n.isRoot) return theme.value.rootBg
  // Depth 3+ are transparent so the canvas background shows through.
  if (n.depth >= 3) return 'transparent'
  // Depth 1 gets a medium tint; depth 2 gets a lighter tint.  On the
  // dark skin both alphas step up — the same rgba over a near-black
  // paper reads almost invisible otherwise.
  const alpha = n.depth === 1 ? (isDarkMode.value ? 0.22 : 0.15) : (isDarkMode.value ? 0.12 : 0.08)
  if (settings.rainbowBranch) {
    const hue = branchColor.value.get(n.id)
    if (hue) return hexWithAlpha(hue, alpha)
  }
  return hexWithAlpha(theme.value.rootBg, alpha)
}
function nodeFg(n: LayoutNode): string {
  const s = getNodeStyle(n.id)
  if (s.textColor) return s.textColor
  if (n.isRoot) return theme.value.rootText
  if (settings.rainbowBranch) {
    const hue = branchColor.value.get(n.id)
    // The branch hue has to move AWAY from the paper, so the two
    // skins pull in opposite directions: darken on light paper,
    // lighten on dark paper.  Reusing `darken` in dark mode painted
    // near-black text on a near-black canvas.
    if (hue) return isDarkMode.value ? lighten(hue, 0.45) : darken(hue, 0.55)
  }
  return theme.value.branchText
}
function nodeBorder(n: LayoutNode): string {
  const s = getNodeStyle(n.id)
  if (s.borderColor) return s.borderColor
  // No border by default for ALL nodes (root and non-root alike).
  // rainbowBranch only colours the connecting lines, not node borders.
  return 'transparent'
}
function nodeFontWeight(n: LayoutNode): number {
const s = getNodeStyle(n.id)
// Match layout.ts NODE_FONT_WEIGHTS = [700, 600, 500, 400] by tier.
if (s.fontWeight) return s.fontWeight
if (n.isRoot) return 700
if (n.depth <= 1) return 600
if (n.depth === 2) return 500
return 400
}

function nodeFontSize(n: LayoutNode): number {
const s = getNodeStyle(n.id)
return s.fontSize ?? n.fontSize ?? theme.value.fontSize
}

function hexWithAlpha(hex: string, alpha: number): string {
  const h = hex.replace('#', '')
  const full = h.length === 6 ? h : h.split('').map((c) => c + c).join('')
  const r = parseInt(full.slice(0, 2), 16)
  const g = parseInt(full.slice(2, 4), 16)
  const b = parseInt(full.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function darken(hex: string, amount: number): string {
  const h = hex.replace('#', '')
  const full = h.length === 6 ? h : h.split('').map((c) => c + c).join('')
  const r = Math.round(parseInt(full.slice(0, 2), 16) * (1 - amount))
  const g = Math.round(parseInt(full.slice(2, 4), 16) * (1 - amount))
  const b = Math.round(parseInt(full.slice(4, 6), 16) * (1 - amount))
  return `rgb(${r}, ${g}, ${b})`
}

/** Mix a hex colour toward white.  Used by the dark skin to lift a
 *  branch hue out of the near-black paper while keeping its identity
 *  (a straight `lighten` in HSL would wash saturated hues out). */
function lighten(hex: string, amount: number): string {
  const h = hex.replace('#', '')
  const full = h.length === 6 ? h : h.split('').map((c) => c + c).join('')
  const mix = (channel: number) => Math.round(channel + (255 - channel) * amount)
  const r = mix(parseInt(full.slice(0, 2), 16))
  const g = mix(parseInt(full.slice(2, 4), 16))
  const b = mix(parseInt(full.slice(4, 6), 16))
  return `rgb(${r}, ${g}, ${b})`
}

// pan / zoom
const panZoom = usePanZoom({ getContainer: () => wrapperRef.value })
panZoom.setOnMarqueeEnd(onMarqueeEnd)

// keyboard
useKeyboard({
  isEditing: () => editingId.value !== null,
  isReadonly: () => props.previewMode,
  getSelectedId: () => selectedId.value,
  getSelectedIds: () => [...selectedIds.value],
  // If nothing is selected, default Tab/Enter to the root so the user
  // can build a tree from scratch without first clicking somewhere.
  defaultTargetId: () => dataRef.value.id,
  onAddChild: doAddChild,
  onAddSibling: doAddSibling,
  onAddSiblingBefore: doAddSiblingBefore,
  onRemove: doRemove,
  onStartEdit: startEdit,
  onClearSelection: () => {
    // Escape unwinds in layers: creation mode → selected relation
    // line → node selection.
    if (relationMode.value) {
      relationMode.value = null
      return
    }
    if (selectedRelationId.value) {
      selectedRelationId.value = null
      return
    }
    selectedIds.value = new Set()
    emitSelection()
  },
  onDuplicate: doDuplicate,
  onCopy: doCopy,
  onCut: doCut,
  onPaste: doPaste,
  hasClipboard: () => !!clipboard.value && clipboard.value.nodes.length > 0,
  onUndo: doUndo,
  onRedo: doRedo,
  onNavigate: doNavigate,
  onMoveSibling: doMoveSibling,
  onSelectRoot: () => {
    selectedIds.value = new Set([dataRef.value.id])
    emitSelection()
  },
})

// layout
const layoutResult = computed(() => {
  const data = clone(dataRef.value)
  applyCollapse(data)
  return layout(data, {
    mode: settings.layoutMode,
    baseFontSize: theme.value.fontSize,
    richHeights: richHeights.value,
    richWidths: richWidths.value,
    branchGap: settings.branchGap,
  })
})

// Walk the layout in one pass, building both the flat node list and the lookup map
const allNodesComputed = ref<LayoutNode[]>([])
const allNodes = computed<LayoutNode[]>(() => {
  // touch layoutVersion so updates propagate
  void layoutVersion.value
  return allNodesComputed.value
})
watch(
  layoutResult,
  (r) => {
    const list: LayoutNode[] = []
    const walk = (n: LayoutNode) => {
      list.push(n)
      for (const c of n.children) walk(c)
    }
    walk(r.root)
    allNodesComputed.value = list
  },
  { immediate: true }
)

const edges = computed(() => {
  const out: { from: LayoutNode; to: LayoutNode; key: string }[] = []
  for (const n of allNodes.value) {
    for (const c of n.children) {
      out.push({ from: n, to: c, key: `${n.id}->${c.id}` })
    }
  }
  return out
})

const viewBox = computed(
  () =>
    `${layoutResult.value.vbX} ${layoutResult.value.vbY} ${layoutResult.value.vbW} ${layoutResult.value.vbH}`
)

function applyCollapse(n: MindMapNode) {
  if (collapsedIds.value.has(n.id)) {
    n.children = []
    n.collapsed = true
    return
  }
  n.collapsed = false
  for (const c of n.children) applyCollapse(c)
}

function startEdit(id: string) {
  const n = findNode(dataRef.value, id)
  if (!n) return
  editingId.value = id
  editText.value = n.text
  // Select the node so it gets the visual selection highlight while
  // being edited, and remains selected after the edit is committed.
  // Without this, adding a node via Tab/Enter enters edit mode but
  // the selection stays on the previous node — after committing the
  // edit the new node would appear unselected.
  selectedIds.value = new Set([id])
  emitSelection()
  // The textarea is mounted conditionally; once it appears we have
  // to focus it ourselves.  Use nextTick so the v-else branch has
  // rendered.
  nextTick(() => {
    const el = document.querySelector('.zm-input') as HTMLTextAreaElement | null
    el?.focus()
    el?.select()
    autoresizeEditEl(el)
  })
}

function commitEdit() {
  if (!editingId.value) return
  const n = findNode(dataRef.value, editingId.value)
  if (n && n.text !== (editText.value.trim() || ' ')) {
    n.text = editText.value.trim() || ' '
    record()
    emit('change', dataRef.value)
  }
  editingId.value = null
}

function cancelEdit() {
  editingId.value = null
}

/** Auto-resize the edit textarea to fit its content (no scrollbar
 *  for short text, grows with each Shift+Enter line break). */
function autoresizeEditEl(el: HTMLTextAreaElement | null) {
  if (!el) return
  el.style.height = 'auto'
  el.style.height = el.scrollHeight + 'px'
}
function autoresizeEdit(e: Event) {
  autoresizeEditEl(e.target as HTMLTextAreaElement)
}

// ---------------------------------------------------------------------------
// In-place rich body edit (code block / table).  Dblclick the
// rich body to flip into a textarea; blur or Enter commits,
// Escape cancels.  Writes back through the same
// `applyNodeRichContent` helper the context menu / NotePanel
// use, so undo and the change emit fire once.
// ---------------------------------------------------------------------------
function startRichEdit(id: string) {
  if (props.previewMode) return
  const n = findNode(dataRef.value, id)
  if (!n?.richContent) return
  richEditingId.value = id
  richEditDraft.value = n.richContent.raw
  nextTick(() => {
    const ta = document.querySelector<HTMLTextAreaElement>(
      '.zm-node .zm-rich textarea'
    )
    ta?.focus()
  })
}
function commitRichEdit() {
  if (!richEditingId.value) return
  const id = richEditingId.value
  const n = findNode(dataRef.value, id)
  const next = richEditDraft.value
  if (n && n.richContent && n.richContent.raw !== next) {
    if (n.richContent.kind === 'code') {
      const lang = codeLang(next) || undefined
      applyNodeRichContent(id, { kind: 'code', raw: next, lang })
    } else {
      applyNodeRichContent(id, { kind: 'table', raw: next })
    }
  }
  richEditingId.value = null
}
function cancelRichEdit() {
  richEditingId.value = null
}
function onRichEditKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') {
    e.preventDefault()
    cancelRichEdit()
  } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
    e.preventDefault()
    commitRichEdit()
  }
}

function onEditKeydown(e: KeyboardEvent) {
  const mod = e.metaKey || e.ctrlKey
  if (mod && (e.key === 'z' || e.key === 'Z') && !e.shiftKey) {
    e.preventDefault()
    doUndo()
  } else if (
    (mod && e.shiftKey && (e.key === 'z' || e.key === 'Z')) ||
    (mod && (e.key === 'y' || e.key === 'Y') && !e.shiftKey)
  ) {
    e.preventDefault()
    doRedo()
  }
}

function doAddChild(parentId: string) {
  const n = addChild(dataRef.value, parentId, DEFAULT_NEW_NODE_TEXT)
  if (n) {
    record()
    triggerRef()
    emit('change', dataRef.value)
    nextTick(() => startEdit(n.id))
  }
}

function doAddSibling(nodeId: string) {
  if (nodeId === dataRef.value.id) {
    doAddChild(nodeId)
    return
  }
  const n = addSibling(dataRef.value, nodeId, DEFAULT_NEW_NODE_TEXT)
  if (n) {
    record()
    triggerRef()
    emit('change', dataRef.value)
    nextTick(() => startEdit(n.id))
  }
}

function doAddSiblingBefore(nodeId: string) {
  // root has no siblings to insert before — fall back to addChild
  if (nodeId === dataRef.value.id) {
    doAddChild(nodeId)
    return
  }
  const n = addSiblingBefore(dataRef.value, nodeId, DEFAULT_NEW_NODE_TEXT)
  if (n) {
    record()
    triggerRef()
    emit('change', dataRef.value)
    nextTick(() => startEdit(n.id))
  }
}

function doDuplicate(nodeId: string) {
  if (nodeId === dataRef.value.id) return
  const n = duplicateNode(dataRef.value, nodeId)
  if (n) {
    record()
    selectedIds.value = new Set([n.id])
    emitSelection()
    emit('change', dataRef.value)
    triggerRef()
  }
}

// ── Clipboard (Ctrl+C / Ctrl+X / Ctrl+V) ─────────────────────
//
// Per-instance clipboard — copying in one MindMap doesn't leak
// into another on the same page.  The buffer holds a list of
// cloned subtrees (with fresh ids) plus the originals' pre-clone
// ids so the cycle guard in paste can detect "target is a
// descendant of one of the copied subtrees".

/** Filter a list of ids to those that are valid copy/cut targets
 *  (not the root, still in the tree).  Preserves the input order
 *  so the caller can keep its preorder semantics. */
function clipboardableIds(ids: string[]): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const id of ids) {
    if (id === dataRef.value.id) continue
    if (seen.has(id)) continue
    if (!findNode(dataRef.value, id)) continue
    seen.add(id)
    out.push(id)
  }
  return out
}

/** Reorder ids to preorder (root-first, depth-first) so paste
 *  produces a visually predictable insertion order. */
function preorderIds(ids: string[]): string[] {
  const want = new Set(ids)
  const out: string[] = []
  const walk = (n: MindMapNode) => {
    if (want.has(n.id)) out.push(n.id)
    for (const c of n.children) walk(c)
  }
  walk(dataRef.value)
  return out
}

/** Best-effort write to the system clipboard via the async Clipboard
 *  API.  Silently ignored when the API is unavailable (insecure
 *  context, permissions denied, etc.) — the internal clipboard
 *  buffer still works for in-canvas paste. */
function writeSystemClipboard(text: string) {
  try {
    navigator.clipboard?.writeText(text)
  } catch {
    // no-op
  }
}

/** Match the Outline drawer's "复制大纲" representation: the root
 *  is unbulleted and every descendant is represented by two spaces
 *  per level plus a `- ` marker. */
function outlineClipboardText(root: MindMapNode): string {
  const lines: string[] = []
  const walk = (n: MindMapNode, depth: number) => {
    const indent = '  '.repeat(depth)
    const bullet = depth === 0 ? '' : '- '
    lines.push(indent + bullet + (n.text || ''))
    for (const child of n.children) walk(child, depth + 1)
  }
  walk(root, 0)
  return lines.join('\n')
}

function doCopy(ids: string[]) {
  // Copying the root is intentionally the same operation as the
  // Outline drawer's "复制大纲": put the complete indented outline
  // on the system clipboard.  The root is not a pasteable subtree,
  // so clear any previous internal node clipboard to avoid a stale
  // Ctrl+V unexpectedly pasting older content.
  if (ids.includes(dataRef.value.id)) {
    clipboard.value = null
    writeSystemClipboard(outlineClipboardText(dataRef.value))
    triggerRef()
    return
  }
  const clean = preorderIds(clipboardableIds(ids))
  if (clean.length === 0) return
  const subs: MindMapNode[] = []
  for (const id of clean) {
    const sub = cloneSubtree(dataRef.value, id)
    if (sub) subs.push(sub)
  }
  if (subs.length === 0) return
  clipboard.value = { nodes: subs, originalIds: new Set(clean) }
  // Also write plain text to the system clipboard so the user can
  // paste into external apps (Notepad, chat, etc.). Best-effort —
  // failures (e.g. insecure context) are silently ignored because
  // the internal clipboard still works for in-canvas paste.
  writeSystemClipboard(subs.map((s) => s.text).join('\n'))
  triggerRef()
}

function doCut(ids: string[]) {
  const clean = preorderIds(clipboardableIds(ids))
  if (clean.length === 0) return
  const subs: MindMapNode[] = []
  for (const id of clean) {
    const sub = cloneSubtree(dataRef.value, id)
    if (sub) subs.push(sub)
  }
  if (subs.length === 0) return
  record()
  // Capture subtree ids before removal so relationship lines that
  // reference any removed node (including descendants) are dropped.
  const removedIds: string[] = []
  for (const id of clean) {
    const sub = findNode(dataRef.value, id)
    if (sub) removedIds.push(...subtreeIds(sub))
  }
  // Immediate-delete semantics: remove originals now, drop the
  // selection.  Undo restores both via the history snapshot.
  for (const id of clean) removeNode(dataRef.value, id)
  for (const id of removedIds) removeRelationsForNode(dataRef.value, id)
  selectedIds.value = new Set()
  emitSelection()
  clipboard.value = { nodes: subs, originalIds: new Set(clean) }
  // Same system-clipboard write as doCopy — lets the user paste the
  // text into external apps after a cut.
  writeSystemClipboard(subs.map((s) => s.text).join('\n'))
  triggerRef()
  emit('change', dataRef.value)
}

function doPaste(targetId: string | null) {
  const buf = clipboard.value
  if (!buf || buf.nodes.length === 0) return
  const tid = targetId ?? dataRef.value.id
  const target = findNode(dataRef.value, tid)
  if (!target) return
  // Cycle guard — only meaningful when the original subtrees are
  // still in the tree (copy case).  In the cut case the originals
  // have been removed from `dataRef`, so no node can be a
  // descendant of them and the cycle is impossible.  Walk the
  // live tree from each original id and refuse if `tid` lives
  // underneath it.
  for (const origId of buf.originalIds) {
    const origNode = findNode(dataRef.value, origId)
    if (origNode && findNode(origNode, tid)) return
  }
  record()
  for (const sub of buf.nodes) {
    const fresh = clone(sub)
    reassignIds(fresh)
    target.children.push(fresh)
  }
  // Consume the buffer — paste is a single-shot operation.
  // Subsequent Ctrl+V is a no-op until the user copies / cuts
  // again.
  clipboard.value = null
  triggerRef()
  emit('change', dataRef.value)
}

function doUndo() {
  const restored = history.undo()
  if (restored) {
    dataRef.value = restored.data
    // Restore selection from history when present (older
    // snapshots without it default to empty).
    selectedIds.value = new Set(restored.selectedIds ?? [])
    emitSelection()
    triggerRef()
    emit('change', dataRef.value)
  }
}

function doRedo() {
  const restored = history.redo()
  if (restored) {
    dataRef.value = restored.data
    selectedIds.value = new Set(restored.selectedIds ?? [])
    emitSelection()
    triggerRef()
    emit('change', dataRef.value)
  }
}

/** Resolve the current `selectedIds` Set into a concrete array of
 *  MindMapNode references (filtered to nodes that still exist),
 *  then emit `select`.  Empty selection → null.  Hosts read this
 *  to keep their drawer / outline / status panel in sync. */
function emitSelection() {
  const arr: MindMapNode[] = []
  for (const id of selectedIds.value) {
    const n = findNode(dataRef.value, id)
    if (n) arr.push(n)
  }
  // Built-in drawer auto-open: when a node with content is selected,
  // open the note drawer (mirrors the package's App.vue behavior).
  if (props.builtInDrawers && props.autoOpenNote && !props.previewMode && arr.length > 0) {
    const primary = arr[0]
    if (!_showNote.value && nodeHasContent(primary.id)) {
      _closeRightDrawers()
      _showNote.value = true
    }
  } else if (props.builtInDrawers && arr.length === 0) {
    _showNote.value = false
  }
  emit('select', arr.length > 0 ? arr : null)
}

function doNavigate(dx: number, dy: number) {
  const cur = selectedId.value ?? dataRef.value.id
  const node = findNode(dataRef.value, cur)
  if (!node) return
  let nextId: string | null = null
  if (dy === +1) {
    // next sibling
    const p = findParent(dataRef.value, node.id)
    if (p) {
      const i = p.children.findIndex((c) => c.id === node.id)
      if (i >= 0 && i < p.children.length - 1) nextId = p.children[i + 1].id
    }
  } else if (dy === -1) {
    // previous sibling
    const p = findParent(dataRef.value, node.id)
    if (p) {
      const i = p.children.findIndex((c) => c.id === node.id)
      if (i > 0) nextId = p.children[i - 1].id
    }
  } else if (dx === +1) {
    // parent (up the tree)
    const p = findParent(dataRef.value, node.id)
    if (p) nextId = p.id
  } else if (dx === -1) {
    // first child
    if (node.children.length > 0) nextId = node.children[0].id
  }
  if (nextId) {
    selectedIds.value = new Set([nextId])
    emitSelection()
  }
}

// ── rich body helpers ────────────────────────────────────────
//
// Convert a richContent.raw payload into the fragments the
// template renders.  Kept as plain functions (not computed) so
// the template can call them inline and re-runs are cheap
// (each block is ≤ a few KB of markdown).

/** Strip the bullet/number marker from each list line so the
 *  template can render the items in its own <ul>. */
function listLines(raw: string): string[] {
  return raw
    .split('\n')
    .map(l => l.replace(/^\s*[-*+]\s+/, '').replace(/^\s*\d+\.\s+/, '').trim())
    .filter(l => l.length > 0)
}

/** Collapse a multi-line paragraph into a single line (the
 *  node body shows a short summary; the full text is still
 *  available via richContent.raw for round-tripping). */
function paragraphText(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim()
}

function doRemove(nodeId: string) {
  if (nodeId === dataRef.value.id) return
  // Capture the whole subtree's ids BEFORE removal so we can drop
  // any relationship lines that reference them.
  const subtree = findNode(dataRef.value, nodeId)
  const removedIds = subtree ? subtreeIds(subtree) : [nodeId]
  if (removeNode(dataRef.value, nodeId)) {
    for (const id of removedIds) removeRelationsForNode(dataRef.value, id)
    // A pending relation-creation mode pointing at a removed node
    // can never complete — cancel it.
    if (relationMode.value?.fromId && removedIds.includes(relationMode.value.fromId)) {
      relationMode.value = null
    }
    record()
    // If the removed node was in the selection set, drop it.
    if (selectedIds.value.has(nodeId)) {
      const next = new Set(selectedIds.value)
      next.delete(nodeId)
      selectedIds.value = next
      emitSelection()
    }
    triggerRef()
    emit('change', dataRef.value)
  }
}

/** Find a node in the *laid-out* tree (world coordinates). */
function findLayoutNode(id: string): LayoutNode | null {
  const stack: LayoutNode[] = [layoutResult.value.root]
  while (stack.length) {
    const n = stack.pop()!
    if (n.id === id) return n
    stack.push(...n.children)
  }
  return null
}

function toggleCollapse(id: string) {
  // Collapsing / expanding re-runs the layout, which re-normalises
  // world coordinates (the topmost node is pinned to a fixed y).
  // Every node can therefore move in world space, so keeping the
  // old offsets makes the map — including the node just clicked —
  // jump out from under the cursor.  Pin the clicked node's screen
  // position across the re-layout instead.
  const before = findLayoutNode(id)
  const anchor = before ? panZoom.captureAnchor(before.x, before.y) : null
  if (collapsedIds.value.has(id)) collapsedIds.value.delete(id)
  else collapsedIds.value.add(id)
  triggerRef()
  if (!anchor) return
  nextTick(() => {
    const after = findLayoutNode(id)
    if (after) panZoom.restoreAnchor(after.x, after.y, anchor)
  })
}

/** Walk the data tree, calling `visit(node, depth)` for each node.
 *  Depth of the root is 1.  Used by the bulk expand/collapse
 *  toolbar buttons below. */
function walkTreeDepth(visit: (n: MindMapNode, depth: number) => void) {
  const stack: Array<{ n: MindMapNode; depth: number }> = [{ n: dataRef.value, depth: 1 }]
  while (stack.length) {
    const { n, depth } = stack.pop()!
    visit(n, depth)
    // Push children in reverse so the natural left-to-right order
    // is preserved on a depth-first traversal.
    for (let i = n.children.length - 1; i >= 0; i--) {
      stack.push({ n: n.children[i], depth: depth + 1 })
    }
  }
}

/** Re-run the layout and pull the viewport back onto the map.
 *
 *  The bulk buttons change the tree's footprint wholesale, and the
 *  layout re-normalises world coordinates (the topmost node is
 *  pinned to a fixed y), so every node moves in world space.  With
 *  the old offsets the map can end up entirely outside the canvas —
 *  the user clicks "展开一级" and lands on an empty screen.  Refit
 *  rather than preserve a zoom level that belonged to a map shape
 *  that no longer exists. */
function refitAfterBulkChange() {
  triggerRef()
  nextTick(() => resetView())
}

/** Collapse every node that has children, leaving only the root
 *  expanded.  Click again to peek at branches. */
function collapseAll() {
  collapsedIds.value = new Set()
  walkTreeDepth((n) => {
    if (n.children.length > 0) {
      collapsedIds.value.add(n.id)
    }
  })
  refitAfterBulkChange()
}

/** Expand only the top-level (level-1) branches.  Every node at
 *  depth >= 2 is collapsed.  Useful for the "鸟瞰" view. */
function expandToLevel(maxDepth: number) {
  collapsedIds.value = new Set()
  walkTreeDepth((n, depth) => {
    if (depth > maxDepth && n.children.length > 0) {
      collapsedIds.value.add(n.id)
    }
  })
  refitAfterBulkChange()
}

/** Expand every node in the tree. */
function expandAll() {
  collapsedIds.value = new Set()
  refitAfterBulkChange()
}

/** External edit hook (used by the outline panel's inline edit).
 *  No-op if the text is unchanged or the id doesn't exist. */
function doSetText(id: string, text: string) {
  if (setNodeText(dataRef.value, id, text)) {
    record()
    triggerRef()
    emit('change', dataRef.value)
  }
}

/** External move hook (used by the outline panel's drag-and-drop).
 *  position: 'before' / 'after' / 'child'.  Returns true on success. */
function doMove(srcId: string, targetId: string, position: 'before' | 'after' | 'child'): boolean {
  if (moveNode(dataRef.value, srcId, targetId, position)) {
    record()
    triggerRef()
    emit('change', dataRef.value)
    return true
  }
  return false
}

/** Multi-node variant of `doMove` — the landing half of a drag that
 *  picked up a whole multi-selection.
 *
 *  All-or-nothing: every source is validated against the target
 *  BEFORE anything moves.  A partially applied batch (three nodes
 *  dropped, the fourth refused as a cycle) would leave the tree in
 *  a shape the user never asked for and can't easily undo, so one
 *  illegal source abandons the whole drag.
 *
 *  The batch shares a single history entry and a single `change`
 *  emit — undo brings back the entire move, not one node at a time.
 */
function doMoveMany(
  srcIds: string[],
  targetId: string,
  position: 'before' | 'after' | 'child'
): boolean {
  const srcs = srcIds.filter((id) => id !== targetId)
  if (srcs.length === 0) return false
  for (const id of srcs) {
    // Root never moves (findParent returns null for it).
    if (!findParent(dataRef.value, id)) return false
    // Cycle guard: the target must not live inside this source's
    // subtree.  Checked up front so the batch can be abandoned
    // whole instead of half-applied.
    const node = findNode(dataRef.value, id)
    if (node && findNode(node, targetId)) return false
  }
  if (srcs.length === 1) return doMove(srcs[0], targetId, position)
  // Insertion order decides the final arrangement.  `moveNode`
  // splices each source in at the target's slot: for 'before' /
  // 'child' that means a forward walk keeps the on-canvas order,
  // but 'after' always lands immediately behind the target, so the
  // list has to be walked backwards to come out the same way round.
  const order = position === 'after' ? [...srcs].reverse() : srcs
  let moved = false
  for (const id of order) {
    if (moveNode(dataRef.value, id, targetId, position)) moved = true
  }
  if (!moved) return false
  record()
  triggerRef()
  emit('change', dataRef.value)
  return true
}

/** Move the selected node one slot up (dy=-1) or down (dy=+1) among
 *  its siblings.  For left-side root children the visual order is
 *  reversed (clockwise sweep), so "up" maps to the next data sibling
 *  and "down" maps to the previous one — we detect this via the
 *  LayoutNode tree and flip the direction accordingly. */
function doMoveSibling(dy: number) {
  const cur = selectedId.value
  if (!cur) return
  const root = dataRef.value
  // Root can't move among siblings.
  if (cur === root.id) return
  const parent = findParent(root, cur)
  if (!parent) return
  const idx = parent.children.findIndex((c) => c.id === cur)
  if (idx < 0) return

  // Check if this node is a left-side root child whose visual
  // order is reversed.  We look it up in the LayoutNode tree.
  let effectiveDy = dy
  const layoutNode = allNodes.value.find((n) => n.id === cur)
  if (layoutNode && isLeftSideRootChild(layoutNode)) {
    effectiveDy = -dy
  }

  if (effectiveDy < 0) {
    // Move up visually = swap with previous data sibling.
    if (idx === 0) return
    const prevId = parent.children[idx - 1].id
    moveNode(root, cur, prevId, 'before')
  } else {
    // Move down visually = swap with next data sibling.
    if (idx >= parent.children.length - 1) return
    const nextId = parent.children[idx + 1].id
    moveNode(root, cur, nextId, 'after')
  }
  record()
  triggerRef()
  emit('change', root)
}

function onNodeClick(e: MouseEvent, n: LayoutNode) {
  // A pointerdown near a selected relation endpoint can be delivered
  // by the node DOM box (it sits above SVG). That gesture belongs to
  // the relation handle, not the node; consume its trailing click so
  // the relation stays selected after a drag or a simple re-grab.
  if (suppressNextNodeClick) {
    suppressNextNodeClick = false
    return
  }
  e.stopPropagation()
  // Relation-creation mode: clicks pick endpoints instead of
  // changing the selection.  First click fills `fromId` (when the
  // mode was entered without a pre-filled node), the second click
  // on a DIFFERENT node completes the line.  Clicking the source
  // again is a no-op — Esc / canvas click cancels the mode.
  if (relationMode.value) {
    const mode = relationMode.value
    if (!mode.fromId) {
      mode.fromId = n.id
      selectedIds.value = new Set([n.id])
      emitSelection()
    } else if (mode.fromId !== n.id) {
      doAddRelation(mode.fromId, n.id)
      relationMode.value = null
    }
    return
  }
  // A plain node click drops any selected relation line (node
  // selection and line selection are mutually exclusive).
  selectedRelationId.value = null
  // Shift+click toggles membership in the multi-select set; plain
  // click replaces the set with just this node.  Note: the
  // pointerdown handler does NOT touch selection anymore (see
  // `onNodePointerDown` comment), so a plain click-without-drag
  // path is `pointerdown (no-op) → click (this handler)`.
  if (e.shiftKey || e.ctrlKey || e.metaKey) {
    const next = new Set(selectedIds.value)
    if (next.has(n.id)) next.delete(n.id)
    else next.add(n.id)
    selectedIds.value = next
  } else {
    selectedIds.value = new Set([n.id])
  }
  emitSelection()
}

// --------------------------------------------------------------------
// Drag-to-reparent (edit mode only).  pointerdown on a non-root
// node starts a drag; the source node is auto-selected, and a
// small ghost chip follows the pointer.  Releasing over another
// node reparents the source under that target via doMove (which
// already handles undo + change event).  Releasing over empty
// canvas or the source itself is a no-op.  Preview mode disables
// the gesture entirely; root is never draggable.
// --------------------------------------------------------------------

/** Find the topmost node under a world-space pointer position.
 *  Iterates in render order (root-first) and returns the LAST
 *  hit so overlapping nodes resolve to the visually-topmost
 *  sibling.  Skips every id in `excludeIds` (the whole drag
 *  set — dropping a node onto itself or onto a drag-mate is not
 *  a destination). */
function getNodeAtPointer(wx: number, wy: number, excludeIds: Set<string>): LayoutNode | null {
  let hit: LayoutNode | null = null
  for (const n of allNodes.value) {
    if (excludeIds.has(n.id)) continue
    const halfW = n.width / 2
    const halfH = n.height / 2
    if (
      wx >= n.x - halfW && wx <= n.x + halfW &&
      wy >= n.y - halfH && wy <= n.y + halfH
    ) {
      hit = n
    }
  }
  return hit
}

/** Pre-order index of every node id — the order the user reads the
 *  map in.  Used to sort a drag set so a multi-node drop inserts
 *  the nodes in the sequence they appear on screen, regardless of
 *  the order the user happened to shift-click them in. */
function treeOrderIndex(): Map<string, number> {
  const order = new Map<string, number>()
  let i = 0
  const walk = (n: MindMapNode) => {
    order.set(n.id, i++)
    for (const c of n.children) walk(c)
  }
  walk(dataRef.value)
  return order
}

function orderedDragSources(ids: string[]): string[] {
  const idx = treeOrderIndex()
  return [...ids].sort((a, b) => (idx.get(a) ?? 0) - (idx.get(b) ?? 0))
}

/** Reduce a drag set to its topmost members: a node with an
 *  ancestor also in the set is dropped, because moving that
 *  ancestor carries it along.  Without this, dragging
 *  "副业 + 核心" would move 核心 with its parent AND again on its
 *  own, scrambling the tree. */
function topmostSources(ids: string[]): string[] {
  const set = new Set(ids)
  return ids.filter((id) => {
    let p = findParent(dataRef.value, id)
    while (p) {
      if (set.has(p.id)) return false
      p = findParent(dataRef.value, p.id)
    }
    return true
  })
}

// Pending drag state — set on pointerdown, promoted to the reactive
// `dragState` only after the pointer moves beyond DRAG_THRESHOLD.
// This prevents the ghost chip and source-dimming from flashing on a
// simple click/press.  A plain object (not reactive) since it's only
// read by the three drag handlers below.
interface PendingDrag {
  srcIds: string[]
  srcText: string
  pointerOffsetX: number
  pointerOffsetY: number
  startX: number
  startY: number
  // Set when the press landed on the node's label text.  While the
  // pointer stays inside this box the gesture paints a text selection
  // instead of moving the node; leaving the box hands the gesture back
  // to the drag.  `labelCaret` is the caret captured at press time and
  // anchors the selection.
  labelBox: { left: number; top: number; right: number; bottom: number } | null
  labelCaret: Range | null
}
let pendingDrag: PendingDrag | null = null
const DRAG_THRESHOLD = 4 // px of movement before a drag becomes "active"

/** Caret range at a screen point.  `caretRangeFromPoint` is the
 *  Chromium / Safari spelling; Firefox only ships the newer
 *  `caretPositionFromPoint`. */
function caretRangeAt(x: number, y: number): Range | null {
  const doc = document as Document & {
    caretRangeFromPoint?: (x: number, y: number) => Range | null
    caretPositionFromPoint?: (x: number, y: number) => { offsetNode: Node; offset: number } | null
  }
  if (typeof doc.caretRangeFromPoint === 'function') return doc.caretRangeFromPoint(x, y)
  const pos = doc.caretPositionFromPoint?.(x, y)
  if (!pos) return null
  const range = document.createRange()
  range.setStart(pos.offsetNode, pos.offset)
  range.collapse(true)
  return range
}

/** Paint the label selection from the press-time caret to wherever the
 *  pointer is now.  Direction-agnostic — the user may drag backwards
 *  past the starting character. */
function paintLabelSelection(anchor: Range, x: number, y: number) {
  const head = caretRangeAt(x, y)
  const sel = window.getSelection()
  if (!head || !sel) return
  const range = document.createRange()
  if (anchor.compareBoundaryPoints(Range.START_TO_START, head) <= 0) {
    range.setStart(anchor.startContainer, anchor.startOffset)
    range.setEnd(head.startContainer, head.startOffset)
  } else {
    range.setStart(head.startContainer, head.startOffset)
    range.setEnd(anchor.startContainer, anchor.startOffset)
  }
  sel.removeAllRanges()
  sel.addRange(range)
}

function onNodePointerDown(e: PointerEvent, n: LayoutNode) {
  if (props.previewMode) return
  if (e.button !== 0) return
  // A new node gesture supersedes any pending relation-click guard.
  suppressNextNodeClick = false
  // The resize handle is a child of .zm-node; bail so the user
  // can drag the corner handle without reparenting.
  const target = e.target as HTMLElement | null
  if (target?.closest('.zm-img-resize-handle')) return

  // Node DOM boxes are painted above the SVG relation layer, so a
  // relation endpoint that sits on a node edge would otherwise be
  // claimed by the node. Give the selected relation's endpoint a
  // priority hit zone (screen-space, independent of zoom) and route
  // the gesture directly to the relation drag handler.
  if (selectedRelationId.value) {
    const geom = relationGeoms.value.find((g) => g.rel.id === selectedRelationId.value)
    if (geom) {
      const wrapperRect = wrapperRef.value!.getBoundingClientRect()
      const scale = panZoom.scale.value
      const sx = (p: { x: number; y: number }) =>
        wrapperRect.left + p.x * scale + panZoom.offsetX.value
      const sy = (p: { x: number; y: number }) =>
        wrapperRect.top + p.y * scale + panZoom.offsetY.value
      const hitRadius = 20
      const fromDist = Math.hypot(e.clientX - sx(geom.from), e.clientY - sy(geom.from))
      const toDist = Math.hypot(e.clientX - sx(geom.to), e.clientY - sy(geom.to))
      if (Math.min(fromDist, toDist) <= hitRadius) {
        e.stopPropagation()
        e.preventDefault()
        suppressNextNodeClick = true
        onRelationHandlePointerDown(e, geom.rel.id, fromDist <= toDist ? 'from' : 'to')
        return
      }
    }
  }

  if (n.isRoot) return
  e.stopPropagation()

  // DO NOT touch the selection set here.  Drag-pickup is an
  // internal gesture — selection only lands on the user's explicit
  // intent (clean click → `onNodeClick`, successful drop →
  // `onDragPointerUp`).  Auto-selecting on mousedown made the
  // blue ring flash before any drag actually started, which felt
  // jittery.

  // Resolve pointer offset inside the source box (in wrapper
  // screen coords) so the ghost tracks the grab point, not the
  // node centre.
  const wrapperRect = wrapperRef.value!.getBoundingClientRect()
  const sourceScreenX = n.x * panZoom.scale.value + panZoom.offsetX.value
  const sourceScreenY = n.y * panZoom.scale.value + panZoom.offsetY.value
  const pointerOffsetX = e.clientX - wrapperRect.left - sourceScreenX
  const pointerOffsetY = e.clientY - wrapperRect.top - sourceScreenY

  // Record a pending drag — DON'T set dragState yet.  The ghost
  // and source-dimming only appear once the pointer moves past
  // DRAG_THRESHOLD, so a plain press/click doesn't flash the
  // drag UI.
  //
  // Which nodes come along: pressing a node that is already part
  // of a multi-selection picks up the WHOLE selection (the
  // Explorer / Figma convention — a multi-selection is a unit).
  // Pressing anything else drags just that node and, on drop,
  // replaces the selection with it.  The set is pruned down to its
  // topmost members and sorted into reading order so the drop
  // lands them predictably.
  const sel = selectedIds.value
  const srcIds =
    sel.size > 1 && sel.has(n.id)
      ? topmostSources(orderedDragSources([...sel]))
      : [n.id]
  // The pressed node labels the ghost when it survived the prune;
  // otherwise the first surviving source stands in for it.
  const anchorId = srcIds.includes(n.id) ? n.id : srcIds[0]
  const anchorText =
    anchorId === n.id
      ? n.text
      : allNodes.value.find((x) => x.id === anchorId)?.text ?? n.text

  // Pressing on the label text starts a text-selection gesture: while
  // the pointer stays inside the label we paint the selection by hand
  // (a native selection would cancel the pointer stream and the node
  // drag could never take over), and only leave the label →
  // promote-to-drag handover is handled in `onDragPointerMove`.
  //
  // Two cases keep the old press behaviour: touch (no hover/I-beam on
  // a finger, so the label press must move the node) and an open
  // inline editor (the press has to reach the browser so the editor
  // blurs and commits — see the `preventDefault` below).
  const labelEl =
    e.pointerType === 'touch' || editingId.value !== null || richEditingId.value !== null
      ? null
      : (target?.closest('.zm-text-label') as HTMLElement | null)
  const labelRect = labelEl?.getBoundingClientRect()
  const labelBox = labelRect
    ? {
        left: labelRect.left - 8,
        top: labelRect.top - 8,
        right: labelRect.right + 8,
        bottom: labelRect.bottom + 8,
      }
    : null

  pendingDrag = {
    srcIds,
    srcText: anchorText,
    pointerOffsetX,
    pointerOffsetY,
    startX: e.clientX,
    startY: e.clientY,
    labelBox,
    labelCaret: labelBox ? caretRangeAt(e.clientX, e.clientY) : null,
  }

  // Suppress the browser's own selection gesture on the label — it
  // would cancel the pointer on the first move (pointercancel) and the
  // node-drag takeover would never happen.  `paintLabelSelection`
  // draws the selection instead, using the same carets.
  if (labelBox) e.preventDefault()

  // Listen on window so we catch move/up regardless of which DOM
  // element the pointer is over (incl. the empty canvas).  Using
  // setPointerCapture would be nicer but it's flaky on touch.
  window.addEventListener('pointermove', onDragPointerMove)
  window.addEventListener('pointerup', onDragPointerUp)
  window.addEventListener('pointercancel', onDragPointerUp)
}

function onDragPointerMove(e: PointerEvent) {
  // If we have a pending drag, check whether it should be promoted
  // to an active drag (pointer moved past the threshold).
  if (pendingDrag) {
    // Started on the label: keep painting the text selection as long
    // as the pointer stays inside the text box.  No ghost, no dimming —
    // the user is highlighting the title, not moving the node.
    const box = pendingDrag.labelBox
    if (box) {
      const inside =
        e.clientX >= box.left &&
        e.clientX <= box.right &&
        e.clientY >= box.top &&
        e.clientY <= box.bottom
      if (inside) {
        if (pendingDrag.labelCaret) {
          paintLabelSelection(pendingDrag.labelCaret, e.clientX, e.clientY)
        }
        return
      }
      // Leaving the label promotes the gesture back to a node drag;
      // drop the half-built selection so the ghost isn't dragging a
      // blue-highlighted label around.
      window.getSelection()?.removeAllRanges()
      pendingDrag.labelBox = null
      pendingDrag.labelCaret = null
    }
    const dx = e.clientX - pendingDrag.startX
    const dy = e.clientY - pendingDrag.startY
    if (Math.abs(dx) <= DRAG_THRESHOLD && Math.abs(dy) <= DRAG_THRESHOLD) {
      return // still within the dead-zone — not a drag yet
    }
    // Promote: show the ghost, dim the source, add the grabbing cursor.
    dragState.value = {
      srcIds: pendingDrag.srcIds,
      srcText: pendingDrag.srcText,
      pointerOffsetX: pendingDrag.pointerOffsetX,
      pointerOffsetY: pendingDrag.pointerOffsetY,
      currentTargetId: null,
      dropPosition: null,
    }
    document.body.classList.add('is-dragging')
    pendingDrag = null
  }

  const state = dragState.value
  if (!state) return
  const wrapperRect = wrapperRef.value!.getBoundingClientRect()
  dragGhostX.value = e.clientX - wrapperRect.left - state.pointerOffsetX
  dragGhostY.value = e.clientY - wrapperRect.top - state.pointerOffsetY

  // Screen → world for hit-testing against the layout.
  const wx = (e.clientX - wrapperRect.left - panZoom.offsetX.value) / panZoom.scale.value
  const wy = (e.clientY - wrapperRect.top - panZoom.offsetY.value) / panZoom.scale.value
  const hit = getNodeAtPointer(wx, wy, new Set(state.srcIds))
  state.currentTargetId = hit?.id ?? null

  // Compute the drop position (before / after / child) based on
  // the cursor's location within the hit node.  This lets the user
  // reorder siblings (above/below for vertical layouts, left/right
  // for org mode) instead of only reparenting.
  if (hit) {
    state.dropPosition = computeDropPosition(wx, wy, hit)
  } else {
    state.dropPosition = null
  }
}

/** Determine whether a drop at the given world-space point should be
 *  'before', 'after', or 'child' relative to the hit node.
 *
 *  The hit zone depends on the layout direction of the hit node:
 *  - 'down' (org mode): siblings are arranged horizontally, so the
 *    left ~30% → before, right ~30% → after, middle ~40% → child.
 *  - 'left' / 'right' (mindmap / tree): siblings are stacked
 *    vertically, so the top ~30% → before, bottom ~30% → after,
 *    middle ~40% → child.
 *
 *  The root node always returns 'child' (it can't have siblings).
 */
function computeDropPosition(
  wx: number,
  wy: number,
  hit: LayoutNode
): 'before' | 'after' | 'child' {
  if (hit.isRoot) return 'child'
  const halfW = hit.width / 2
  const halfH = hit.height / 2
  if (hit._dir === 'down') {
    // Horizontal sibling arrangement (org mode).
    const dx = wx - hit.x // -halfW … +halfW
    if (dx < -halfW * 0.3) return 'before'
    if (dx > halfW * 0.3) return 'after'
    return 'child'
  }
  // Vertical sibling arrangement (mindmap / tree).
  const dy = wy - hit.y // -halfH … +halfH
  if (dy < -halfH * 0.3) return 'before'
  if (dy > halfH * 0.3) return 'after'
  return 'child'
}

/** True when the hit node is a direct child of the root on the LEFT
 *  side of a mindmap layout.  In that case the root's clockwise sweep
 *  (layoutHorizontal with applyClockwise=true, step=-1) reverses the
 *  visual order: the first data child appears at the BOTTOM and the
 *  last at the TOP.  So “before in data” lands BELOW the target and
 *  “after in data” lands ABOVE — the opposite of what the user sees.
 *  Callers must swap before↔after for such nodes so the VISUAL intent
 *  (drop above / below) maps to the correct DATA operation. */
function isLeftSideRootChild(n: LayoutNode): boolean {
  return !!n.parent?.isRoot && n._dir === 'left'
}

function onDragPointerUp(_e: PointerEvent) {
  window.removeEventListener('pointermove', onDragPointerMove)
  window.removeEventListener('pointerup', onDragPointerUp)
  window.removeEventListener('pointercancel', onDragPointerUp)

  // If there's still a pending drag, the user never moved past the
  // threshold — this was a click, not a drag.  Just clean up.
  if (pendingDrag) {
    pendingDrag = null
    return
  }

  const state = dragState.value
  if (!state) return

  if (state.currentTargetId && state.dropPosition) {
    // The root's clockwise sweep reverses the visual top-to-bottom
    // order for left-side children (layoutHorizontal step=-1).  Swap
    // before↔after so “drop above” still inserts the node above the
    // target visually, matching the indicator the user saw.
    let dataPos = state.dropPosition
    if (dataPos !== 'child') {
      const target = allNodes.value.find((n) => n.id === state.currentTargetId)
      if (target && isLeftSideRootChild(target)) {
        dataPos = dataPos === 'before' ? 'after' : 'before'
      }
    }
    doMoveMany(state.srcIds, state.currentTargetId, dataPos)
    // The drag's pointerdown didn't emit 'select' (see
    // onNodePointerDown).  Now that the drop succeeded, broadcast
    // the new selection so the host's right-side drawer /
    // outline / status bar reflect the hop.  A multi-node drag
    // keeps its whole set selected — every moved node wears the
    // ring, so the user can immediately drag the same group again.
    selectedIds.value = new Set(state.srcIds)
    emitSelection()
    // A click event follows the pointerup whenever down and up
    // landed on different elements, and its target resolves to the
    // shared ancestor (.zm-world) — which would reach
    // `onCanvasClick` and wipe the selection we just set.  Swallow
    // that one click.
    suppressNextCanvasClick = true
  }

  dragState.value = null
  dragGhostX.value = 0
  dragGhostY.value = 0
  document.body.classList.remove('is-dragging')
}

// ---------------------------------------------------------------------------
// Relationship lines ("联系") — XMind-style dashed connections between
// any two nodes.  Data lives on the root as `root.relations` (CRUD in
// tree.ts); undo/redo and JSON export/import pick it up for free.
// ---------------------------------------------------------------------------

/** Currently selected relation — its four handles (2 endpoints +
 *  2 bezier control points) render while this is set.  Mutually
 *  exclusive with node selection: picking a line clears the node
 *  selection and vice versa. */
const selectedRelationId = ref<string | null>(null)

/** Creation mode, entered via the toolbar 联系 button or the node
 *  context menu.  `fromId` is null until the user clicks the first
 *  node; the next node click completes the line.  Esc or a canvas
 *  click cancels. */
const relationMode = ref<{ fromId: string | null } | null>(null)

/** In-flight handle drag.  `end` picks which of the 4 handles is
 *  moving; wx/wy is the live pointer position in WORLD coords.  The
 *  geometry computed reads these so the line tracks the pointer
 *  without touching dataRef — the final position is committed once
 *  on pointerup, firing a single history record (same pattern as
 *  the image-resize drag). */
const relationDrag = ref<{
  id: string
  end: 'from' | 'to' | 'c1' | 'c2'
  wx: number
  wy: number
  /** Node under the pointer during an endpoint drag — re-attach
   *  target on drop. */
  hoverNodeId: string | null
} | null>(null)

// Label editing — which relation's label is being edited inline,
// plus the live draft text.
const relationEditingId = ref<string | null>(null)
const relationEditText = ref('')

/** Convert a perimeter parameter s ∈ [0,4) to a point on the node
 *  rect.  0→1 walks the top edge L→R, 1→2 the right edge T→B,
 *  2→3 the bottom edge R→L, 3→4 the left edge B→T.  Perimeter
 *  params survive layout changes because they only depend on the
 *  node's own width/height. */
function perimeterPoint(n: LayoutNode, s: number): { x: number; y: number } {
  const w = n.width / 2
  const h = n.height / 2
  const t = ((s % 4) + 4) % 4
  if (t < 1) return { x: n.x - w + 2 * w * t, y: n.y - h }
  if (t < 2) return { x: n.x + w, y: n.y - h + 2 * h * (t - 1) }
  if (t < 3) return { x: n.x + w - 2 * w * (t - 2), y: n.y + h }
  return { x: n.x - w, y: n.y + h - 2 * h * (t - 3) }
}

/** Ray-cast from the node center toward `target`; return the point
 *  where the ray exits the node rect. */
function rectRayPoint(n: LayoutNode, target: { x: number; y: number }): { x: number; y: number } {
  const dx = target.x - n.x
  const dy = target.y - n.y
  const w = n.width / 2
  const h = n.height / 2
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return { x: n.x + w, y: n.y }
  const tx = Math.abs(dx) > 1e-6 ? w / Math.abs(dx) : Infinity
  const ty = Math.abs(dy) > 1e-6 ? h / Math.abs(dy) : Infinity
  const t = Math.min(tx, ty)
  return { x: n.x + dx * t, y: n.y + dy * t }
}

/** Inverse of perimeterPoint: given a point on the rect border,
 *  return its perimeter parameter. */
function perimeterParam(n: LayoutNode, p: { x: number; y: number }): number {
  const w = n.width / 2 || 1
  const h = n.height / 2 || 1
  const rx = p.x - n.x
  const ry = p.y - n.y
  const onVertical = Math.abs(rx) / w > Math.abs(ry) / h
  if (onVertical) {
    if (rx > 0) return 1 + clamp((ry + h) / (2 * h), 0, 1) // right edge
    return 3 + clamp((h - ry) / (2 * h), 0, 1) // left edge
  }
  if (ry < 0) return clamp((rx + w) / (2 * w), 0, 1) // top edge
  return 2 + clamp((w - rx) / (2 * w), 0, 1) // bottom edge
}

/** Resolve one endpoint of a relation to world coordinates.
 *  Priority: live drag position → stored perimeter offset →
 *  auto ray-cast toward the other node's center. */
function relationEndpoint(
  rel: MindMapRelation,
  end: 'from' | 'to',
  fromNode: LayoutNode,
  toNode: LayoutNode
): { x: number; y: number } {
  const node = end === 'from' ? fromNode : toNode
  const other = end === 'from' ? toNode : fromNode
  const drag = relationDrag.value
  if (drag && drag.id === rel.id && drag.end === end) {
    return rectRayPoint(node, { x: drag.wx, y: drag.wy })
  }
  const t = end === 'from' ? rel.fromT : rel.toT
  if (t !== undefined) return perimeterPoint(node, t)
  return rectRayPoint(node, { x: other.x, y: other.y })
}

interface RelationGeom {
  rel: MindMapRelation
  from: { x: number; y: number }
  to: { x: number; y: number }
  c1: { x: number; y: number }
  c2: { x: number; y: number }
  /** SVG path data for the cubic bezier. */
  d: string
  /** Curve midpoint — where the label sits. */
  labelPos: { x: number; y: number }
  /** Arrowhead triangle paths (null = that end has no arrow). */
  arrowEnd: string | null
  arrowStart: string | null
}

/** Triangle path for an arrowhead whose TIP sits at `p`, pointing
 *  along tangent `t` (not necessarily normalized).  Returns null
 *  for a degenerate tangent (zero-length control offset) — the
 *  line just ends bare in that case. */
function arrowHeadPath(p: { x: number; y: number }, t: { x: number; y: number }): string | null {
  const len = Math.hypot(t.x, t.y)
  if (len < 1e-6) return null
  const dx = t.x / len
  const dy = t.y / len
  const L = 9 // tip-to-base length
  const W = 7 // base width
  const bx = p.x - dx * L
  const by = p.y - dy * L
  const nx = -dy * (W / 2)
  const ny = dx * (W / 2)
  return (
    `M ${p.x.toFixed(2)} ${p.y.toFixed(2)}` +
    ` L ${(bx + nx).toFixed(2)} ${(by + ny).toFixed(2)}` +
    ` L ${(bx - nx).toFixed(2)} ${(by - ny).toFixed(2)} Z`
  )
}

const relationGeoms = computed<RelationGeom[]>(() => {
  const list = dataRef.value.relations
  if (!list || list.length === 0) return []
  const out: RelationGeom[] = []
  for (const rel of list) {
    const fromNode = allNodes.value.find((n) => n.id === rel.fromId)
    const toNode = allNodes.value.find((n) => n.id === rel.toId)
    // An endpoint is hidden (collapsed ancestor) or was just
    // deleted — skip rendering rather than drawing a broken line.
    if (!fromNode || !toNode) continue
    const from = relationEndpoint(rel, 'from', fromNode, toNode)
    const to = relationEndpoint(rel, 'to', fromNode, toNode)
    const drag = relationDrag.value
    let c1 = rel.c1
    let c2 = rel.c2
    if (drag && drag.id === rel.id && drag.end === 'c1') c1 = { x: drag.wx, y: drag.wy }
    if (drag && drag.id === rel.id && drag.end === 'c2') c2 = { x: drag.wx, y: drag.wy }
    if (!c1 || !c2) {
      // Auto bow: a single control point on the perpendicular
      // through the midpoint, biased upward, sized by the endpoint
      // gap — gives fresh relations the gentle XMind-style arc.
      const dx = to.x - from.x
      const dy = to.y - from.y
      const dist = Math.hypot(dx, dy) || 1
      let nx = -dy / dist
      let ny = dx / dist
      if (ny > 0) {
        nx = -nx
        ny = -ny
      }
      const bow = clamp(dist * 0.18, 24, 160)
      const mid = { x: (from.x + to.x) / 2 + nx * bow, y: (from.y + to.y) / 2 + ny * bow }
      if (!c1) c1 = mid
      if (!c2) c2 = mid
    }
    const d =
      `M ${from.x.toFixed(2)} ${from.y.toFixed(2)} ` +
      `C ${c1.x.toFixed(2)} ${c1.y.toFixed(2)} ${c2.x.toFixed(2)} ${c2.y.toFixed(2)} ${to.x.toFixed(2)} ${to.y.toFixed(2)}`
    const labelPos = cubicAt(0.5, from, { x1: c1.x, y1: c1.y, x2: c2.x, y2: c2.y }, to)
    // Arrowheads: default 'end' (XMind 联系 style — the arrow points
    // at the second-picked node).  The end tangent is `to - c2`; the
    // start arrow points outward, i.e. along `from - c1`.
    const arrowDir = rel.arrow ?? 'end'
    const arrowEnd =
      arrowDir === 'none' ? null : arrowHeadPath(to, { x: to.x - c2.x, y: to.y - c2.y })
    const arrowStart =
      arrowDir === 'both' ? arrowHeadPath(from, { x: from.x - c1.x, y: from.y - c1.y }) : null
    out.push({ rel, from, to, c1, c2, d, labelPos, arrowEnd, arrowStart })
  }
  return out
})

/** Geometry of the relation currently being label-edited (drives
 *  the floating input's position). */
const editingRelationGeom = computed<RelationGeom | null>(
  () => relationGeoms.value.find((g) => g.rel.id === relationEditingId.value) ?? null
)

function doAddRelation(fromId: string, toId: string): string | null {
  const rel = addRelation(dataRef.value, fromId, toId)
  if (!rel) return null
  record()
  triggerRef()
  emit('change', dataRef.value)
  // Select the fresh line so its handles show immediately.  Line
  // selection replaces node selection (they're mutually exclusive).
  selectedRelationId.value = rel.id
  selectedIds.value = new Set()
  emitSelection()
  return rel.id
}

function doRemoveRelation(id: string) {
  if (removeRelation(dataRef.value, id)) {
    record()
    if (selectedRelationId.value === id) selectedRelationId.value = null
    if (relationEditingId.value === id) relationEditingId.value = null
    triggerRef()
    emit('change', dataRef.value)
  }
}

function doUpdateRelation(
  id: string,
  patch: Partial<Omit<MindMapRelation, 'id' | 'fromId' | 'toId'>>
) {
  if (updateRelation(dataRef.value, id, patch)) {
    record()
    triggerRef()
    emit('change', dataRef.value)
  }
}

/** Enter relation-creation mode.  `fromId` pre-fills the first
 *  endpoint (toolbar button uses the current selection; the node
 *  context menu uses the right-clicked node). */
function startRelationMode(fromId: string | null) {
  if (props.previewMode) return
  relationMode.value = { fromId }
  if (fromId) {
    selectedIds.value = new Set([fromId])
    emitSelection()
  }
}

/** Toolbar 联系 button — toggles creation mode. */
function onRelationToolbarClick() {
  if (relationMode.value) {
    relationMode.value = null
    return
  }
  startRelationMode(selectedId.value)
}

function onRelationClick(e: MouseEvent, id: string) {
  e.stopPropagation()
  selectedRelationId.value = id
  selectedIds.value = new Set()
  emitSelection()
}

// --- handle dragging -------------------------------------------------------

function onRelationHandlePointerDown(
  e: PointerEvent,
  id: string,
  end: 'from' | 'to' | 'c1' | 'c2'
) {
  if (props.previewMode) return
  e.stopPropagation()
  e.preventDefault()
  const wrapperRect = wrapperRef.value!.getBoundingClientRect()
  relationDrag.value = {
    id,
    end,
    wx: (e.clientX - wrapperRect.left - panZoom.offsetX.value) / panZoom.scale.value,
    wy: (e.clientY - wrapperRect.top - panZoom.offsetY.value) / panZoom.scale.value,
    hoverNodeId: null,
  }
  window.addEventListener('pointermove', onRelationHandleMove)
  window.addEventListener('pointerup', onRelationHandleUp)
  window.addEventListener('pointercancel', onRelationHandleUp)
}

function onRelationHandleMove(e: PointerEvent) {
  const s = relationDrag.value
  if (!s) return
  const wrapperRect = wrapperRef.value!.getBoundingClientRect()
  s.wx = (e.clientX - wrapperRect.left - panZoom.offsetX.value) / panZoom.scale.value
  s.wy = (e.clientY - wrapperRect.top - panZoom.offsetY.value) / panZoom.scale.value
  if (s.end === 'from' || s.end === 'to') {
    // Endpoint drag: track the node under the pointer as a possible
    // re-attach target (excluding the end's own current node, which
    // means "slide along my edge" instead).
    const rel = findRelation(dataRef.value, s.id)
    const selfId = rel ? (s.end === 'from' ? rel.fromId : rel.toId) : null
    const hit = getNodeAtPointer(s.wx, s.wy, new Set(selfId ? [selfId] : []))
    s.hoverNodeId = hit?.id ?? null
  }
}

function onRelationHandleUp() {
  window.removeEventListener('pointermove', onRelationHandleMove)
  window.removeEventListener('pointerup', onRelationHandleUp)
  window.removeEventListener('pointercancel', onRelationHandleUp)
  const s = relationDrag.value
  relationDrag.value = null
  if (!s) return
  const rel = findRelation(dataRef.value, s.id)
  if (!rel) return
  if (s.end === 'c1' || s.end === 'c2') {
    rel[s.end] = { x: Math.round(s.wx * 2) / 2, y: Math.round(s.wy * 2) / 2 }
  } else {
    const selfId = s.end === 'from' ? rel.fromId : rel.toId
    const reattached =
      s.hoverNodeId && s.hoverNodeId !== selfId
        ? reattachRelation(dataRef.value, s.id, s.end, s.hoverNodeId)
        : false
    if (!reattached) {
      // Slide along the current node's perimeter: convert the
      // pointer ray to a perimeter parameter.
      const node = allNodes.value.find((n) => n.id === selfId)
      if (node) {
        const p = rectRayPoint(node, { x: s.wx, y: s.wy })
        const t = perimeterParam(node, p)
        if (s.end === 'from') rel.fromT = t
        else rel.toT = t
      }
    }
  }
  record()
  triggerRef()
  emit('change', dataRef.value)
  // Releasing a relation handle on empty canvas produces a trailing
  // canvas click. Keep the relation selected through that synthetic
  // click; a later, intentional click on empty canvas will clear it.
  suppressNextCanvasClick = true
}

// --- label editing ---------------------------------------------------------

function startRelationLabelEdit(id: string) {
  if (props.previewMode) return
  const rel = findRelation(dataRef.value, id)
  if (!rel) return
  relationEditingId.value = id
  relationEditText.value = rel.label ?? ''
  selectedRelationId.value = id
  nextTick(() => {
    const el = document.querySelector('.zm-relation-label-input') as HTMLInputElement | null
    el?.focus()
    el?.select()
  })
}

function commitRelationLabel() {
  const id = relationEditingId.value
  if (!id) return
  relationEditingId.value = null
  const rel = findRelation(dataRef.value, id)
  if (!rel) return
  const text = relationEditText.value.trim()
  if ((rel.label ?? '') !== text) {
    doUpdateRelation(id, { label: text || undefined })
  }
}

/** Collect the ids of a node and its whole subtree — used to drop
 *  relationship lines when any of those nodes disappears. */
function subtreeIds(root: MindMapNode): string[] {
  const out: string[] = []
  const walk = (n: MindMapNode) => {
    out.push(n.id)
    for (const c of n.children) walk(c)
  }
  walk(root)
  return out
}

/** Click on the canvas background (not on a node) — clear the
 *  current selection and tell the parent. */
// Tracks whether the most recent canvas pan was started with the
// right mouse button.  Set in onCanvasMouseDown (button 2 → startPan),
// consumed by onCanvasContextMenu to decide whether to suppress the
// menu after a drag-pan.  Reset to false on any non-right-button press.
let lastPanWasRightButton = false

/** Touch / pen press on the canvas background → pan the view.
 *
 *  Mouse is deliberately excluded: on desktop the left button still
 *  starts a marquee and the right button pans, and both paths are
 *  driven by mouse events.  A finger has neither, so it gets its own
 *  pointer-event pan (see `usePanZoom.startTouchPan`). */
function onCanvasPointerDown(e: PointerEvent) {
  if (e.pointerType === 'mouse') return
  const target = e.target as HTMLElement | null
  if (!target) return
  // Nodes (incl. the root, whose own pointerdown doesn't stop
  // propagation), the toolbar, controls and relationship lines own
  // their gestures — only truly empty canvas pans.
  if (target.closest('.zm-node, .zm-toolbar, button, input, textarea, .zm-relations')) return
  panZoom.startTouchPan(e)
}

function onCanvasMouseDown(e: MouseEvent) {
  const target = e.target as HTMLElement | null
  if (!target) return
  // Don't start a canvas-level gesture when the press lands on a
  // node, the toolbar, any control button, or a relationship line
  // — those have their own handlers (drag-node, button click,
  // relation select / handle drag, etc).
  if (target.closest('.zm-node, .zm-toolbar, button, input, textarea, .zm-relations')) return
  if (e.button === 2) {
    // Right button: pan the canvas.
    lastPanWasRightButton = true
    panZoom.startPan(e)
    return
  }
  lastPanWasRightButton = false
  if (e.button !== 0) return
  // Left button: start a marquee (rectangle selection) anchored
  // at the press point. Convert screen → world coords through the
  // current scale / offset.  Pass shiftKey so the end handler can
  // decide between "extend" and "replace".
  const rect = wrapperRef.value!.getBoundingClientRect()
  const wx = (e.clientX - rect.left - panZoom.offsetX.value) / panZoom.scale.value
  const wy = (e.clientY - rect.top - panZoom.offsetY.value) / panZoom.scale.value
  panZoom.startMarquee(wx, wy, { shift: e.shiftKey || e.ctrlKey || e.metaKey })
}

function onCanvasClick(e: MouseEvent) {
  // A resize drag just finished: skip this click so the user's
  // re-select (in onResizeEnd) sticks.  We always return early
  // because the click target here is the empty canvas (the drag
  // ended outside the node), so there's nothing useful to do.
  if (suppressNextCanvasClick) {
    suppressNextCanvasClick = false
    return
  }
  const target = e.target as HTMLElement | null
  if (!target) return
  // Ignore clicks that land on a node or its control buttons.
  if (target.closest('.zm-node')) return
  // Relation paths and handles own their pointer/click interactions.
  // In particular, a handle drag emits a trailing click on pointerup;
  // let that interaction finish without clearing the selected line.
  // A subsequent click on genuinely empty canvas still reaches the
  // deselection logic below.
  if (target.closest('.zm-relations')) return
  // Ignore clicks that originate from the floating toolbar — it
  // sits inside .zm-canvas, so button clicks bubble here.  For
  // immediate-action buttons (zoom, add node…) the trailing
  // deselect is harmless, but toggle buttons like 联系 would have
  // the mode they just switched ON immediately cancelled below.
  if (target.closest('.zm-toolbar')) return
  // If a marquee just finished (drag was wide enough to count as
  // a real selection gesture), keep whatever the marquee picked.
  // Only treat a *tiny* marquee — i.e. a click with no real drag —
  // as a deselect.
  const m = panZoom.marquee
  if (m.width >= 4 || m.height >= 4) return
  // A canvas click cancels relation-creation mode first — the user
  // changed their mind about picking a second endpoint.
  if (relationMode.value) {
    relationMode.value = null
    return
  }
  if (selectedRelationId.value) {
    selectedRelationId.value = null
    return
  }
  if (selectedIds.value.size > 0) {
    selectedIds.value = new Set()
    emitSelection()
  }
}

// When a marquee ends, intersect the marquee rectangle with
// every node's world-space bbox and select all that overlap.
// Shift held at pickup (m.shiftKey) extends the existing set;
// otherwise the new hit list REPLACES the prior selection.
function onMarqueeEnd() {
  const m = panZoom.marquee
  if (m.width < 4 && m.height < 4) {
    // Treat tiny drags as a click — fall through to onCanvasClick.
    return
  }
  // Compute marquee corners.
  const x1 = m.x
  const y1 = m.y
  const x2 = m.x + m.width
  const y2 = m.y + m.height
  const hit: string[] = []
  for (const n of allNodes.value) {
    const halfW = n.width / 2
    const halfH = n.height / 2
    // AABB intersect: a node is hit if its bbox overlaps the
    // marquee in BOTH axes.  Standard AABB intersection check, so
    // partially-encroached nodes (the common case) are also
    // selected.
    const nLeft = n.x - halfW
    const nRight = n.x + halfW
    const nTop = n.y - halfH
    const nBottom = n.y + halfH
    const overlaps =
      nLeft <= x2 && nRight >= x1 && nTop <= y2 && nBottom >= y1
    if (overlaps) hit.push(n.id)
  }
  // Replace or extend the selection set per shift state captured
  // at pickup time.  `m.shiftKey` is on the marquee object itself
  // (usePanZoom stashes it on startMarquee).
  selectedIds.value = m.shiftKey
    ? new Set([...selectedIds.value, ...hit])
    : new Set(hit)
  emitSelection()
}

function isCollapsed(id: string) {
  return collapsedIds.value.has(id)
}

function nodeHasChildren(n: LayoutNode) {
  const data = findNode(dataRef.value, n.id)
  return !!data && data.children.length > 0
}

/** How many descendants a collapsed node is hiding (recursive —
 *  counts ALL descendants, not just direct children).  Reads from
 *  the original data tree.  Returns 0 if the node doesn't exist
 *  or has no children. */
function collapsedChildCount(id: string): number {
  const data = findNode(dataRef.value, id)
  if (!data) return 0
  return countDescendants(data)
}

/** Zero-based index of the node in its parent's children array.
 *  Returns 0 for the root (no parent).  Used by the order badge
 *  to label each rendered node with its data-tree position. */
function siblingIndexOf(id: string): number {
  const data = findNode(dataRef.value, id)
  if (!data) return 0
  // findNode doesn't return the parent; walk again to find it.
  const root = dataRef.value
  const stack: MindMapNode[] = [root]
  while (stack.length) {
    const n = stack.pop()!
    const idx = n.children.findIndex((c) => c.id === id)
    if (idx >= 0) return idx
    for (const c of n.children) stack.push(c)
  }
  return 0
}

// =====================================================================
// Edge anchor — 1.html JS L608-626.  For horizontal children (right or
// left), the line lands on the side mid-edge of the parent and child.
// For 'down' (org mode), it lands on the top/bottom mid-edge.  No fan
// geometry on the root — the previous `rootEdgeAnchor` ray-cast is
// gone; 1.html just uses the rect-edge midpoint and lets the bezier
// control points do the smoothing.
//
// When `settings.lineOrigin === 'center'`, root-originated edges
// start from the root node's geometric center instead of the
// left/right mid-edge.  The line is drawn from the center but the
// root box is rendered on top (DOM order: edges SVG → nodes), so the
// portion inside the root is visually covered — the line appears to
// emerge from underneath the root box.
//
// When `settings.lineOrigin === 'proportional'`, the exit point on
// the root edge is projected from the child's position — think of
// it as a ray from the root center toward the child, intersected
// with the root's border.  Children above the center exit from the
// upper part of the edge; children below exit from the lower part,
// creating a natural fan/radiation effect.
//
// When `settings.lineOrigin === 'xmind'`, root edges start from
// distributed slots on the root's horizontal centre line (hidden
// under the root box).  Slots are assigned from the branch order on
// each side; the curve then determines where it visibly leaves the
// root border.  This is why XMind does not make every branch appear
// to originate at the exact centre, nor does it use a y-distance
// ratio.
// =====================================================================
function lineAnchor(
  n: LayoutNode,
  side: 'in' | 'out',
  dir?: 1 | -1,
  child?: LayoutNode
): { x: number; y: number } {
  const childDir = child?._dir ?? n._dir
  // Root-originated edges from the center point — the line is
  // drawn from (n.x, n.y) and the root box covers it.
  if (side === 'out' && n.isRoot && settings.lineOrigin === 'center') {
    return { x: n.x, y: n.y }
  }
  // XMind's root fan distributes its hidden start points along the
  // horizontal centre line.  The outer (top/bottom) branches on a
  // busy side stay close to the centre, while inner side branches
  // are pulled farther toward that side.  With only two branches
  // (the common right-side case) both occupy the wider slot.  This
  // ordinal rule is intentionally independent of the children's
  // pixel y-distance, so dragging or resizing a branch does not
  // make the root anchors jump around.
  if (side === 'out' && n.isRoot && settings.lineOrigin === 'xmind' && child) {
    if (childDir === 'down') {
      // In org mode the fan is vertical; keep the root source on
      // its centre line so the normal vertical curve handles the
      // visible bottom-edge exit.
      return { x: n.x, y: n.y }
    }
    const d = dir !== undefined ? dir : n.side
    const siblings = n.children
      .filter((c) => c.side === d)
      .sort((a, b) => a.y - b.y)
    const count = siblings.length
    const rank = Math.max(0, siblings.findIndex((c) => c.id === child.id))
    let fraction = 0
    if (count === 2) {
      // Two branches form the top/bottom pair and sit toward the
      // outside of the root, as in XMind's right-side fan.
      fraction = 0.70
    } else if (count >= 3) {
      const outer = rank === 0 || rank === count - 1
      fraction = outer ? 0.17 : 0.45
    }
    return { x: n.x + d * (n.width / 2) * fraction, y: n.y }
  }
  // Root-originated edges with ray-cast start points ('proportional'
  // — shoot a ray from the root's center toward the child
  // and return its intersection with the root's border.  Children
  // above the center exit through the TOP edge, children to the
  // side through the LEFT/RIGHT edge, children below through the
  // BOTTOM edge — the XMind fan.  This adapts to the root box's
  // aspect ratio for free: wide roots mostly exit sideways, tall
  // roots mostly exit through top/bottom.  Works for every layout
  // direction (left/right/down) without special-casing.
  if (
    side === 'out' &&
    n.isRoot &&
    settings.lineOrigin === 'proportional' &&
    child
  ) {
    const dx = child.x - n.x
    const dy = child.y - n.y
    const hw = n.width / 2
    const hh = n.height / 2
    // Parametric t where the ray crosses the rect border: the
    // smaller of the x-axis and y-axis crossing distances.
    const tx = dx !== 0 ? hw / Math.abs(dx) : Infinity
    const ty = dy !== 0 ? hh / Math.abs(dy) : Infinity
    const t = Math.min(tx, ty)
    if (!Number.isFinite(t)) return { x: n.x, y: n.y }
    return { x: n.x + dx * t, y: n.y + dy * t }
  }
  if (childDir === 'down') {
    // Vertical layout (org mode): line lands on top/bottom mid-edge
    if (side === 'out') return { x: n.x, y: n.y + n.height / 2 }
    return { x: n.x, y: n.y - n.height / 2 }
  }
  // Horizontal (mindmap / tree): line lands on left/right mid-edge
  let d: 1 | -1
  if (side === 'in') d = (-n.side) as 1 | -1
  else if (dir !== undefined) d = dir
  else d = n.side
  // Inset the 'in' anchor a few pixels inside the box so a
  // thick ribbon (especially at high zoom) can't visually
  // pierce the child rectangle — the ribbon's normal-width
  // lands cleanly inside the visible border.
  //
  // For code/table nodes the box's *visible* content (the
  // `.zm-rich` framed body) sits well inside the geometric
  // box edge.  Layout stamps `_richInsetX` with the gap from
  // the box edge to the rich body edge (see layout.ts
  // `buildLayout`); the line tip lands ON the rich body
  // outer left edge, which is what we want — the ribbon
  // visually "touches" the framed body without piercing it.
  // For plain nodes (no rich body) the geometric box edge IS
  // the visible frame, so the default is 0 (line tip on the
  // box edge) — symmetric with the rich-body case so all
  // node types line up at the same horizontal position.
  const inset = side === 'in' ? (n._richInsetX ?? 0) : 0
  return { x: n.x + d * (n.width / 2 - inset), y: n.y }
}

function resetView() {
  const r = layoutResult.value
  panZoom.resetView(r.vbX, r.vbY, r.vbW, r.vbH)
}

function runBalance() {
  // 1. apply balanced layout (re-runs the layout computed with
  //    { balanced: true })
  balanced.value = true
  // 2. record this so Ctrl+Z can restore the pre-balance state
  record()
  // 3. force a layoutVersion bump so the computed re-runs immediately
  triggerRef()
  // 4. re-center the view so the user sees the result
  nextTick(() => resetView())
}

// 1.html-style layout mode switcher.  Changes settings.layoutMode
// and re-runs the layout.  Triggering nextTick+resetView is the
// same dance runBalance() does.
function setLayoutMode(mode: 'mindmap' | 'tree' | 'org') {
  if (settings.layoutMode === mode) return
  settings.layoutMode = mode
  triggerRef()
  nextTick(() => resetView())
}

function exportData(): string {
  return JSON.stringify(dataRef.value, null, 2)
}

/** True when the node carries any of the "extra" content fields
 *  the right-side drawer edits — note, link, image, or rich body
 *  (code / table / list / paragraph).  Plain nodes (just text +
 *  children) return false, so a host can use this to gate the
 *  drawer / inspector on "the user picked a node with something
 *  to edit" rather than "the user picked any node at all". */
function nodeHasContent(id: string): boolean {
  const n = findNode(dataRef.value, id)
  if (!n) return false
  if (n.note && n.note.text) return true
  if (n.link && n.link.url) return true
  if (n.image && n.image.src) return true
  if (n.richContent && n.richContent.raw) return true
  if (n.markers && n.markers.length > 0) return true
  if (n.tags && n.tags.length > 0) return true
  return false
}

function importData(json: string): boolean {
  try {
    const parsed = JSON.parse(json) as MindMapNode
    if (!parsed.id || !Array.isArray(parsed.children)) return false
    history.reset()
    dataRef.value = clone(parsed)
    selectedIds.value = new Set()
    collapsedIds.value = new Set()
    triggerRef()
    nextTick(() => resetView())
    emit('change', dataRef.value)
    return true
  } catch {
    return false
  }
}

function importFromFile() {
  const input = document.createElement('input')
  input.type = 'file'
  input.accept = 'application/json'
  input.onchange = () => {
    const f = input.files?.[0]
    if (!f) return
    const reader = new FileReader()
    reader.onload = () => {
      if (typeof reader.result === 'string') {
        if (!importData(reader.result)) alert('导入失败:JSON 格式无效')
      }
    }
    reader.readAsText(f)
  }
  input.click()
}

function exportToFile() {
  const blob = new Blob([exportData()], { type: 'application/json' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${dataRef.value.text || 'mindmap'}.json`
  a.click()
  URL.revokeObjectURL(url)
}

// ---------------------------------------------------------------------------
// Search — walk the data tree for nodes whose text or note contains
// the query (case-insensitive).  Matching node ids are stored in
// `searchResults`; `searchIndex` tracks the currently-focused match.
// Collapsed ancestors of matches are auto-expanded so every hit is
// visible.  The view recenters on the current match.
// ---------------------------------------------------------------------------
const searchQuery = ref('')
const searchResults = ref<string[]>([])
const searchIndex = ref(-1)

function performSearch(query: string) {
  searchQuery.value = query
  const trimmed = query.trim()
  if (!trimmed) {
    searchResults.value = []
    searchIndex.value = -1
    return
  }
  const lower = trimmed.toLowerCase()
  const results: string[] = []
  const walk = (n: MindMapNode) => {
    if (
      n.text.toLowerCase().includes(lower) ||
      (n.note?.text && n.note.text.toLowerCase().includes(lower))
    ) {
      results.push(n.id)
    }
    for (const c of n.children) walk(c)
  }
  walk(dataRef.value)
  searchResults.value = results
  searchIndex.value = results.length > 0 ? 0 : -1
  if (results.length > 0) {
    expandAncestorsOfMatches(results)
    nextTick(() => centerOnMatch(0))
  }
}

function searchNext() {
  if (searchResults.value.length === 0) return
  searchIndex.value = (searchIndex.value + 1) % searchResults.value.length
  centerOnMatch(searchIndex.value)
}

function searchPrev() {
  if (searchResults.value.length === 0) return
  searchIndex.value =
    (searchIndex.value - 1 + searchResults.value.length) % searchResults.value.length
  centerOnMatch(searchIndex.value)
}

function clearSearch() {
  searchQuery.value = ''
  searchResults.value = []
  searchIndex.value = -1
}

function isSearchHit(id: string): boolean {
  return searchResults.value.includes(id)
}

function isCurrentSearchHit(id: string): boolean {
  return searchIndex.value >= 0 && searchResults.value[searchIndex.value] === id
}

function isSearchDimmed(id: string): boolean {
  return (
    searchQuery.value.trim().length > 0 &&
    searchResults.value.length > 0 &&
    !searchResults.value.includes(id)
  )
}

function expandAncestorsOfMatches(matchIds: string[]) {
  if (matchIds.length === 0) return
  const matchSet = new Set(matchIds)
  const toExpand = new Set<string>()
  const walk = (n: MindMapNode): boolean => {
    let hasMatch = matchSet.has(n.id)
    for (const c of n.children) {
      if (walk(c)) hasMatch = true
    }
    if (hasMatch && n.children.length > 0 && collapsedIds.value.has(n.id)) {
      toExpand.add(n.id)
    }
    return hasMatch
  }
  walk(dataRef.value)
  if (toExpand.size > 0) {
    for (const id of toExpand) collapsedIds.value.delete(id)
    triggerRef()
  }
}

function centerOnMatch(idx: number) {
  const id = searchResults.value[idx]
  if (!id) return
  const node = allNodes.value.find((n) => n.id === id)
  if (!node) return
  selectedIds.value = new Set([id])
  emitSelection()
  panZoom.centerOn(node.x, node.y, node.width, node.height)
}

// ---------------------------------------------------------------------------
// Markers — add / remove / toggle marker icons on a node.  Markers
// are stored as `node.markers?: string[]` on the data tree.  Each
// mutation goes through the standard record → triggerRef → emit
// pipeline so undo and markdown sync work.
// ---------------------------------------------------------------------------
function applyNodeMarker(id: string, marker: string) {
  const n = findNode(dataRef.value, id)
  if (!n) return
  if (!n.markers) n.markers = []
  if (n.markers.includes(marker)) return
  n.markers.push(marker)
  record()
  triggerRef()
  emit('change', dataRef.value)
}

function removeNodeMarkerData(id: string, marker: string) {
  const n = findNode(dataRef.value, id)
  if (!n || !n.markers) return
  const idx = n.markers.indexOf(marker)
  if (idx < 0) return
  n.markers.splice(idx, 1)
  if (n.markers.length === 0) delete n.markers
  record()
  triggerRef()
  emit('change', dataRef.value)
}

function toggleNodeMarkerData(id: string, marker: string): boolean {
  const n = findNode(dataRef.value, id)
  if (!n) return false
  if (!n.markers) n.markers = []
  const idx = n.markers.indexOf(marker)
  if (idx >= 0) {
    n.markers.splice(idx, 1)
    if (n.markers.length === 0) delete n.markers
    record()
    triggerRef()
    emit('change', dataRef.value)
    return false
  }
  n.markers.push(marker)
  record()
  triggerRef()
  emit('change', dataRef.value)
  return true
}

function getNodeMarkersData(id: string): string[] {
  const n = findNode(dataRef.value, id)
  return n?.markers ? [...n.markers] : []
}

function hasNodeMarker(id: string, marker: string): boolean {
  const n = findNode(dataRef.value, id)
  return !!n?.markers?.includes(marker)
}

// Context-menu bridge: the menu emits marker toggle events; we
// apply them to the node that was right-clicked.
function menuToggleMarker(marker: string) {
  const id = contextMenu.value?.nodeId
  if (!id) return
  toggleNodeMarkerData(id, marker)
  // Don't close the menu — let the user toggle multiple markers.
}

function menuClearMarkers() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  const n = findNode(dataRef.value, id)
  if (!n || !n.markers) return
  delete n.markers
  record()
  triggerRef()
  emit('change', dataRef.value)
  closeContextMenu()
}

// ---------------------------------------------------------------------------
// Tags — set / clear text tags on a node.  Tags are stored as
// `node.tags?: string[]`.
// ---------------------------------------------------------------------------
function setNodeTagsData(id: string, tags: string[]) {
  const n = findNode(dataRef.value, id)
  if (!n) return
  if (tags.length === 0) {
    if (n.tags) delete n.tags
  } else {
    n.tags = [...tags]
  }
  record()
  triggerRef()
  emit('change', dataRef.value)
}

function getNodeTagsData(id: string): string[] {
  const n = findNode(dataRef.value, id)
  return n?.tags ? [...n.tags] : []
}

function menuAddTag() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  const n = findNode(dataRef.value, id)
  const existing = n?.tags?.join(', ') ?? ''
  const raw = window.prompt('输入标签（多个用逗号分隔）', existing)
  if (raw === null) return
  const tags = raw
    .split(/[,，]/)
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
  setNodeTagsData(id, tags)
  closeContextMenu()
}

function menuRemoveTags() {
  const id = contextMenu.value?.nodeId
  if (!id) return
  setNodeTagsData(id, [])
  closeContextMenu()
}

// ---------------------------------------------------------------------------
// Export PNG / SVG — serialize the canvas into a standalone image.
//
// SVG export builds a new <svg> element from the existing edge
// paths + each node rendered as native SVG elements (<rect>,
// <text>, nested <svg> for markers).  PNG export draws the SVG
// onto a <canvas> at the requested pixel density and triggers a
// download.  We use native SVG elements instead of foreignObject
// because foreignObject taints the canvas, causing SecurityError
// on canvas.toBlob().
// ---------------------------------------------------------------------------
function buildExportSVG(): SVGSVGElement {
  const r = layoutResult.value
  const svgNS = 'http://www.w3.org/2000/svg'
  const svgEl = document.createElementNS(svgNS, 'svg')
  svgEl.setAttribute('xmlns', svgNS)
  svgEl.setAttribute('viewBox', `${r.vbX} ${r.vbY} ${r.vbW} ${r.vbH}`)
  svgEl.setAttribute('width', String(r.vbW))
  svgEl.setAttribute('height', String(r.vbH))

  // Background rect
  const bg = document.createElementNS(svgNS, 'rect')
  bg.setAttribute('x', String(r.vbX))
  bg.setAttribute('y', String(r.vbY))
  bg.setAttribute('width', String(r.vbW))
  bg.setAttribute('height', String(r.vbH))
  bg.setAttribute('fill', effectiveBg.value)
  svgEl.appendChild(bg)

  // Edges
  for (const e of edges.value) {
    const path = document.createElementNS(svgNS, 'path')
    path.setAttribute(
      'd',
      variableWidthPath(
        lineAnchor(e.from, 'out', e.to.side, e.to),
        lineAnchor(e.to, 'in'),
        lineWidthForDepth(e.from.depth),
        endWidthForDepth(e.to.depth),
        32,
        edgeLineStyle(e.from.isRoot),
        e.to._dir
      )
    )
    path.setAttribute('fill', lineColorFor(e.from, e.to))
    path.setAttribute('stroke', 'none')
    svgEl.appendChild(path)
  }

  // Nodes as native SVG elements.  We deliberately avoid
  // <foreignObject> here because drawing an SVG that contains
  // foreignObject onto a <canvas> taints the canvas (the HTML
  // content inside foreignObject is treated as cross-origin),
  // which makes canvas.toBlob() throw a SecurityError — breaking
  // PNG export entirely.  Native SVG elements (<rect>, <text>,
  // nested <svg>) do not have this restriction.
  const FONT_FAMILY = "-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif"

  // Helper: estimate text width for positioning markers and tags.
  // CJK characters are roughly full-width (≈ fontSize); Latin
  // characters are about 0.55 × fontSize.  This is only an
  // approximation — the layout engine already sized the node to
  // fit, so exact measurement isn't critical for export.
  function estTextWidth(text: string, fontSize: number): number {
    let w = 0
    for (const ch of text) {
      if (/[\u4e00-\u9fff\u3000-\u30ff\uff00-\uffef]/.test(ch)) {
        w += fontSize
      } else {
        w += fontSize * 0.55
      }
    }
    return w
  }

  // Relationship lines ("联系"): dashed curves + labels, drawn
  // above the tree edges but UNDER the node rects (DOM order:
  // edges, then relations, then nodes), mirroring the on-canvas
  // layering.
  for (const g of relationGeoms.value) {
    const path = document.createElementNS(svgNS, 'path')
    path.setAttribute('d', g.d)
    path.setAttribute('fill', 'none')
    path.setAttribute('stroke', g.rel.color ?? '#94a3b8')
    path.setAttribute('stroke-width', '1.5')
    path.setAttribute('stroke-dasharray', '6 4')
    path.setAttribute('stroke-linecap', 'round')
    svgEl.appendChild(path)
    // Arrowheads — same geometry as the on-canvas renderer.
    const arrowFill = g.rel.color ?? '#94a3b8'
    for (const ad of [g.arrowEnd, g.arrowStart]) {
      if (!ad) continue
      const ap = document.createElementNS(svgNS, 'path')
      ap.setAttribute('d', ad)
      ap.setAttribute('fill', arrowFill)
      ap.setAttribute('stroke', 'none')
      svgEl.appendChild(ap)
    }
    if (g.rel.label) {
      const t = document.createElementNS(svgNS, 'text')
      t.setAttribute('x', String(g.labelPos.x))
      t.setAttribute('y', String(g.labelPos.y - 6))
      t.setAttribute('text-anchor', 'middle')
      t.setAttribute('font-size', '12')
      t.setAttribute('font-family', FONT_FAMILY)
      t.setAttribute('fill', '#64748b')
      // White halo so the label stays readable over edges.
      t.setAttribute('stroke', effectiveBg.value)
      t.setAttribute('stroke-width', '3')
      t.setAttribute('paint-order', 'stroke')
      t.textContent = g.rel.label
      svgEl.appendChild(t)
    }
  }

  for (const n of allNodes.value) {
    const nx = n.x - n.width / 2
    const ny = n.y - n.height / 2

    // Node background rect with rounded corners + border
    const rect = document.createElementNS(svgNS, 'rect')
    rect.setAttribute('x', String(nx))
    rect.setAttribute('y', String(ny))
    rect.setAttribute('width', String(n.width))
    rect.setAttribute('height', String(n.height))
    rect.setAttribute('rx', '8')
    rect.setAttribute('fill', nodeBg(n))
    const _border = nodeBorder(n)
    if (_border !== 'transparent') {
      rect.setAttribute('stroke', _border)
      rect.setAttribute('stroke-width', '1')
    }
    svgEl.appendChild(rect)

    const hasTags = !!(n.tags && n.tags.length > 0)
    const hasMarkers = !!(n.markers && n.markers.length > 0)
    const hasImage = !!n.image
    const hasRich = !!(n.richContent && (n.richContent.kind === 'code' || n.richContent.kind === 'table'))

    // -- Rich body (code / table) rendered ABOVE the title --
    // Matches the on-canvas layout where .zm-rich-above sits
    // between the image and the text label.
    let richH = 0
    let richW = 0
    if (hasRich) {
      const rc = n.richContent!
      const richFontSize = n.fontSize * 0.78 * 0.92  // .zm-rich 0.78em * .zm-rich-code/table 0.92em
      const richPadX = 6   // .zm-rich padding 4px 6px + .zm-rich-code padding 6px 8px → ~6-8px
      const richPadY = 4
      const richMarginBottom = 2  // .zm-rich-above margin-bottom
      const richGap = 6  // .zm-rich margin-top (not used for above, but gap from image)

      if (rc.kind === 'code') {
        const codeStr = stripCodeFence(rc.raw)
        const lang = codeLang(rc.raw)
        const codeLines = codeStr.split('\n')
        const lineHeight = richFontSize * 1.35
        // Estimate max line width for the code block
        let maxLineW = 0
        for (const line of codeLines) {
          maxLineW = Math.max(maxLineW, estTextWidth(line, richFontSize))
        }
        richW = Math.min(maxLineW + richPadX * 2 + 4, n.width - 4)
        richH = codeLines.length * lineHeight + richPadY * 2 + richMarginBottom

        const richX = n.x - richW / 2
        let richY = ny + 4  // small top padding
        // If there is an image, render rich body below it
        if (hasImage) {
          richY = ny + n.image!.height + richGap
        }

        // Code block background
        const codeBg = document.createElementNS(svgNS, 'rect')
        codeBg.setAttribute('x', String(richX))
        codeBg.setAttribute('y', String(richY))
        codeBg.setAttribute('width', String(richW))
        codeBg.setAttribute('height', String(richH - richMarginBottom))
        codeBg.setAttribute('rx', '6')
        codeBg.setAttribute('fill', 'rgba(255,255,255,0.55)')
        codeBg.setAttribute('stroke', nodeBorder(n))
        codeBg.setAttribute('stroke-width', '1')
        svgEl.appendChild(codeBg)

        // Language tag (top-right corner)
        if (lang) {
          const langText = document.createElementNS(svgNS, 'text')
          langText.setAttribute('x', String(richX + richW - richPadX))
          langText.setAttribute('y', String(richY + richPadY + 4))
          langText.setAttribute('text-anchor', 'end')
          langText.setAttribute('fill', nodeFg(n))
          langText.setAttribute('font-size', String(richFontSize * 0.8))
          langText.setAttribute('font-family', FONT_FAMILY)
          langText.setAttribute('opacity', '0.5')
          langText.textContent = lang
          svgEl.appendChild(langText)
        }

        // Code lines
        const monoFont = "'JetBrains Mono','Fira Code',Consolas,monospace"
        for (let li = 0; li < codeLines.length; li++) {
          const codeText = document.createElementNS(svgNS, 'text')
          codeText.setAttribute('x', String(richX + richPadX))
          codeText.setAttribute('y', String(richY + richPadY + (li + 0.5) * lineHeight + 2))
          codeText.setAttribute('dominant-baseline', 'central')
          codeText.setAttribute('fill', nodeFg(n))
          codeText.setAttribute('font-size', String(richFontSize))
          codeText.setAttribute('font-family', monoFont)
          // Truncate long lines to fit the code block width
          let displayLine = codeLines[li]
          const maxChars = Math.floor((richW - richPadX * 2) / (richFontSize * 0.6))
          if (displayLine.length > maxChars) {
            displayLine = displayLine.substring(0, maxChars - 1) + '…'
          }
          codeText.textContent = displayLine
          svgEl.appendChild(codeText)
        }
      } else if (rc.kind === 'table') {
        const rows = tableRows(rc.raw)
        if (rows.length > 0) {
          const lineHeight = richFontSize * 1.35
          const cellPadX = 6
          const cellPadY = 3
          const colCount = rows[0].length
          // Calculate column widths based on content
          const colWidths = []
          for (let ci = 0; ci < colCount; ci++) {
            let maxW = 0
            for (const row of rows) {
              if (ci < row.length) {
                maxW = Math.max(maxW, estTextWidth(row[ci], richFontSize))
              }
            }
            colWidths.push(maxW + cellPadX * 2)
          }
          richW = Math.min(colWidths.reduce((a, b) => a + b, 0), n.width - 4)
          // Scale columns proportionally if they exceed node width
          const scale = richW / colWidths.reduce((a, b) => a + b, 0)
          for (let ci = 0; ci < colCount; ci++) {
            colWidths[ci] *= scale
          }
          richH = rows.length * (lineHeight + cellPadY * 2) + richMarginBottom

          const richX = n.x - richW / 2
          let richY = ny + 4
          if (hasImage) {
            richY = ny + n.image!.height + richGap
          }

          // Table background
          const tblBg = document.createElementNS(svgNS, 'rect')
          tblBg.setAttribute('x', String(richX))
          tblBg.setAttribute('y', String(richY))
          tblBg.setAttribute('width', String(richW))
          tblBg.setAttribute('height', String(richH - richMarginBottom))
          tblBg.setAttribute('rx', '6')
          tblBg.setAttribute('fill', 'rgba(255,255,255,0.55)')
          tblBg.setAttribute('stroke', nodeBorder(n))
          tblBg.setAttribute('stroke-width', '1')
          svgEl.appendChild(tblBg)

          // Render cells
          let cellX = richX
          let cellY = richY
          for (let ri = 0; ri < rows.length; ri++) {
            const row = rows[ri]
            const rowH = lineHeight + cellPadY * 2
            cellX = richX
            for (let ci = 0; ci < colCount; ci++) {
              const cellW = colWidths[ci]
              const cellText = row[ci] || ''

              // Cell border (right + bottom)
              if (ci < colCount - 1) {
                const vLine = document.createElementNS(svgNS, 'line')
                vLine.setAttribute('x1', String(cellX + cellW))
                vLine.setAttribute('y1', String(cellY))
                vLine.setAttribute('x2', String(cellX + cellW))
                vLine.setAttribute('y2', String(cellY + rowH))
                vLine.setAttribute('stroke', nodeBorder(n))
                vLine.setAttribute('stroke-width', '1')
                svgEl.appendChild(vLine)
              }
              if (ri < rows.length - 1) {
                const hLine = document.createElementNS(svgNS, 'line')
                hLine.setAttribute('x1', String(cellX))
                hLine.setAttribute('y1', String(cellY + rowH))
                hLine.setAttribute('x2', String(cellX + cellW))
                hLine.setAttribute('y2', String(cellY + rowH))
                hLine.setAttribute('stroke', nodeBorder(n))
                hLine.setAttribute('stroke-width', '1')
                svgEl.appendChild(hLine)
              }

              // Header row gets bolder background + text
              if (ri === 0) {
                const hdrBg = document.createElementNS(svgNS, 'rect')
                hdrBg.setAttribute('x', String(cellX))
                hdrBg.setAttribute('y', String(cellY))
                hdrBg.setAttribute('width', String(cellW))
                hdrBg.setAttribute('height', String(rowH))
                hdrBg.setAttribute('fill', 'rgba(255,255,255,0.4)')
                svgEl.appendChild(hdrBg)
              }

              // Cell text
              const tEl = document.createElementNS(svgNS, 'text')
              tEl.setAttribute('x', String(cellX + cellPadX))
              tEl.setAttribute('y', String(cellY + cellPadY + lineHeight / 2 + 2))
              tEl.setAttribute('dominant-baseline', 'central')
              tEl.setAttribute('fill', nodeFg(n))
              tEl.setAttribute('font-size', String(richFontSize))
              tEl.setAttribute('font-family', FONT_FAMILY)
              if (ri === 0) {
                tEl.setAttribute('font-weight', '600')
              }
              // Truncate if too long
              let displayText = cellText
              const maxChars = Math.floor((cellW - cellPadX * 2) / (richFontSize * 0.55))
              if (displayText.length > maxChars && maxChars > 2) {
                displayText = displayText.substring(0, maxChars - 1) + '…'
              }
              tEl.textContent = displayText
              svgEl.appendChild(tEl)

              cellX += cellW
            }
            cellY += rowH
          }
        }
      }
    }

    // -- Node image rendered ABOVE rich body and title --
    let imageH = 0
    if (hasImage) {
      const img = n.image!
      const imgY = ny + 4
      const imgX = n.x - img.width / 2
      // Use <image> element — native SVG, no tainting when
      // the src is a data: URL.  Remote URLs may taint the
      // canvas but most node images are data: URLs.
      const imgEl = document.createElementNS(svgNS, 'image')
      imgEl.setAttribute('x', String(imgX))
      imgEl.setAttribute('y', String(imgY))
      imgEl.setAttribute('width', String(img.width))
      imgEl.setAttribute('height', String(img.height))
      // Use href (SVG2) and xlink:href (SVG1.1 fallback)
      imgEl.setAttribute('href', img.src)
      imgEl.setAttributeNS('http://www.w3.org/1999/xlink', 'xlink:href', img.src)
      imgEl.setAttribute('preserveAspectRatio', 'xMidYMid meet')
      svgEl.appendChild(imgEl)
      imageH = img.height + 6  // image height + gap
    }

    // -- Text label and markers --
    // Vertical center: when image/rich content exists, the text
    // sits in the lower portion of the node box.  When tags are
    // also present, shift up slightly.
    let textRowY = n.y
    const contentAbove = imageH + richH
    if (contentAbove > 0) {
      // Text sits below the image + rich body
      textRowY = ny + contentAbove + (n.height - contentAbove) / 2
    } else if (hasTags) {
      textRowY = n.y - 8
    }

    // Horizontal layout: markers sit to the LEFT of the text
    // label, matching the on-canvas flexbox layout.
    const markerSize = 14
    const markerGap = 2
    const markerMarginRight = 4
    const markerCount = hasMarkers ? n.markers!.length : 0
    const markerRowW = markerCount > 0
      ? markerCount * markerSize + (markerCount - 1) * markerGap + markerMarginRight
      : 0
    const textW = estTextWidth(n.text, n.fontSize)
    const contentW = markerRowW + textW
    const contentStartX = n.x - contentW / 2

    // Markers (if any) — rendered as nested <svg> elements
    if (hasMarkers) {
      let mx = contentStartX
      for (const mid of n.markers!) {
        const inner = markerSvg(mid)
        if (inner) {
          const mSvg = document.createElementNS(svgNS, 'svg')
          mSvg.setAttribute('x', String(mx))
          mSvg.setAttribute('y', String(textRowY - markerSize / 2))
          mSvg.setAttribute('width', String(markerSize))
          mSvg.setAttribute('height', String(markerSize))
          mSvg.setAttribute('viewBox', '0 0 24 24')
          mSvg.setAttribute('color', nodeFg(n))
          const parser = new DOMParser()
          const doc = parser.parseFromString(
            `<svg xmlns="${svgNS}">${inner}</svg>`,
            'image/svg+xml'
          )
          if (!doc.querySelector('parsererror')) {
            while (doc.documentElement.firstChild) {
              mSvg.appendChild(doc.documentElement.firstChild)
            }
          }
          svgEl.appendChild(mSvg)
        }
        mx += markerSize + markerGap
      }
    }

    // Text label
    const textX = hasMarkers ? contentStartX + markerRowW + textW / 2 : n.x
    const text = document.createElementNS(svgNS, 'text')
    text.setAttribute('x', String(textX))
    text.setAttribute('y', String(textRowY))
    text.setAttribute('text-anchor', 'middle')
    text.setAttribute('dominant-baseline', 'central')
    text.setAttribute('fill', nodeFg(n))
    text.setAttribute('font-size', String(nodeFontSize(n)))
    text.setAttribute('font-weight', String(nodeFontWeight(n)))
    text.setAttribute('font-family', FONT_FAMILY)
    text.textContent = n.text
    svgEl.appendChild(text)

    // Tags (if any) — rendered as pill rects + text below the label
    if (hasTags) {
      const tagFontSize = 10
      const tagH = 16
      const tagGap = 3
      const tagsY = n.y + 10
      const tagWidths = n.tags!.map((t) => estTextWidth(t, tagFontSize) + 12)
      const totalTagsW = tagWidths.reduce((a, b) => a + b + tagGap, -tagGap)
      let tagX = n.x - totalTagsW / 2

      for (let i = 0; i < n.tags!.length; i++) {
        const t = n.tags![i]
        const c = tagColor(t)
        const w = tagWidths[i]

        // Pill background
        const pill = document.createElementNS(svgNS, 'rect')
        pill.setAttribute('x', String(tagX))
        pill.setAttribute('y', String(tagsY - tagH / 2))
        pill.setAttribute('width', String(w))
        pill.setAttribute('height', String(tagH))
        pill.setAttribute('rx', String(tagH / 2))
        pill.setAttribute('fill', c.background)
        pill.setAttribute('stroke', c.borderColor)
        pill.setAttribute('stroke-width', '1')
        svgEl.appendChild(pill)

        // Pill text
        const tagText = document.createElementNS(svgNS, 'text')
        tagText.setAttribute('x', String(tagX + w / 2))
        tagText.setAttribute('y', String(tagsY))
        tagText.setAttribute('text-anchor', 'middle')
        tagText.setAttribute('dominant-baseline', 'central')
        tagText.setAttribute('fill', c.color)
        tagText.setAttribute('font-size', String(tagFontSize))
        tagText.setAttribute('font-family', FONT_FAMILY)
        tagText.textContent = t
        svgEl.appendChild(tagText)

        tagX += w + tagGap
      }
    }
  }

  return svgEl
}

function exportSVGFile() {
  const svgEl = buildExportSVG()
  const serializer = new XMLSerializer()
  let svgStr = serializer.serializeToString(svgEl)
  if (!svgStr.startsWith('<?xml')) {
    svgStr = '<?xml version="1.0" encoding="UTF-8"?>\n' + svgStr
  }
  const blob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${dataRef.value.text || 'mindmap'}.svg`
  a.click()
  URL.revokeObjectURL(url)
}

function exportPNGFile(pngScale = 2) {
  const svgEl = buildExportSVG()
  const r = layoutResult.value
  const serializer = new XMLSerializer()
  let svgStr = serializer.serializeToString(svgEl)
  if (!svgStr.startsWith('<?xml')) {
    svgStr = '<?xml version="1.0" encoding="UTF-8"?>\n' + svgStr
  }
  const svgBlob = new Blob([svgStr], { type: 'image/svg+xml;charset=utf-8' })
  const svgUrl = URL.createObjectURL(svgBlob)
  const img = new window.Image()
  img.onload = () => {
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(r.vbW * pngScale)
    canvas.height = Math.ceil(r.vbH * pngScale)
    const ctx = canvas.getContext('2d')
    if (!ctx) {
      URL.revokeObjectURL(svgUrl)
      return
    }
    ctx.fillStyle = effectiveBg.value
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
    URL.revokeObjectURL(svgUrl)
    try {
      canvas.toBlob((blob) => {
        if (!blob) {
          // toBlob returned null — fall back to SVG
          exportSVGFile()
          return
        }
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = `${dataRef.value.text || 'mindmap'}.png`
        a.click()
        URL.revokeObjectURL(url)
      }, 'image/png')
    } catch (err) {
      // SecurityError: tainted canvas.  This should no longer
      // happen since we switched from foreignObject to native SVG
      // elements, but keep the fallback as a safety net.
      console.warn('PNG export failed, falling back to SVG:', err)
      exportSVGFile()
    }
  }
  img.onerror = () => {
    URL.revokeObjectURL(svgUrl)
    // Fallback: try SVG export instead
    exportSVGFile()
  }
  img.src = svgUrl
}

defineExpose<MindMapExpose>({
  addChild: (parentId: string) => doAddChild(parentId),
  addSibling: (nodeId: string) => doAddSibling(nodeId),
  removeNode: (nodeId: string) => doRemove(nodeId),
  duplicateNode: (nodeId: string) => doDuplicate(nodeId),
  setNodeText: (nodeId: string, text: string) => doSetText(nodeId, text),
  moveNode: (srcId: string, targetId: string, position: 'before' | 'after' | 'child') =>
    doMove(srcId, targetId, position),
  lineWidthForDepth,
  endWidthForDepth,
  getData: () => dataRef.value,
  /** Does this node carry any of the drawer-editable extras
   *  (note / link / image / rich body)?  Plain text nodes return
   *  false.  Lets hosts gate the right-side inspector on
   *  "selected node has something to edit" instead of opening it
   *  on every selection. */
  nodeHasContent: (id: string): boolean => nodeHasContent(id),
  /** Currently selected node ids (empty when nothing is picked).
   *  The first id is the primary selection — toolbar buttons
   *  (add child / sibling, image controls) act on it.  Hosts
   *  can also read this to drive a multi-select status panel. */
  getSelectedIds: (): string[] => [...selectedIds.value],
  /** Copy the given subtrees into the canvas's clipboard buffer.
   *  No-op if any id is the root or no longer in the tree. */
  copyNodes: (ids: string[]): void => doCopy(ids),
  /** Cut the given subtrees (copy + remove from tree, immediately).
   *  No-op if any id is the root or no longer in the tree.  Undo
   *  restores the originals. */
  cutNodes: (ids: string[]): void => doCut(ids),
  /** Paste the clipboard buffer under `targetId` (or root when
   *  null).  Single-shot: the buffer is consumed, subsequent
   *  calls are no-ops until copy / cut again. */
  pasteNodes: (targetId: string | null): void => doPaste(targetId),
  setData: (d) => {
    history.reset()
    dataRef.value = clone(d)
    selectedIds.value = new Set()
    collapsedIds.value = new Set()
    triggerRef()
    // Record the new data as the undoable baseline so the first edit
    // after a setData can still be undone.
    record()
    nextTick(() => resetView())
  },
  resetView: () => resetView(),
  exportData,
  importData,
  /** Serialize the current data tree as markdown.  Always available
   *  — the same serializer is used to emit `markdownChange`. */
  getMarkdown: () => mindMapToMarkdown(dataRef.value),
  /** Replace the data tree with the result of parsing `md`.  The
   *  flag `emitMarkdownChange` (default true) controls whether the
   *  change is also echoed via `markdownChange` (use false when
   *  the host just set the same value back from the prop). */
  setMarkdown: (md: string, emitMarkdownChange: boolean = true) => {
    const parsed = markdownToMindMap(md || '')
    if (emitMarkdownChange) usingMarkdown.value = true
    suppressMarkdownEmit = !emitMarkdownChange
    history.reset()
    dataRef.value = clone(parsed)
    selectedIds.value = new Set()
    collapsedIds.value = new Set()
    triggerRef()
    record()
    nextTick(() => {
      suppressMarkdownEmit = false
      resetView()
    })
    emit('change', dataRef.value)
  },
  // Make balanced the active layout (sticky).  Subsequent data changes
  // and additions stay in balanced mode.  Pass `false` to revert to the
  // default compact layout.
  setBalanced: (v: boolean) => {
    balanced.value = v
  },
  isBalanced: () => balanced.value,
  // Re-balance now: clear all manual drag offsets, re-run the balanced
  // layout, and re-center the view.  This is the action tied to the
  // "balance" toolbar button.
  balance: () => runBalance(),
  applyNodeStyle: (id: string, style: NodeStyle) => applyNodeStyle(id, style),
  getNodeStyle: (id: string): NodeStyle => getNodeStyle(id),
  applyNodeImage: (id: string, image: MindMapImage) => applyNodeImage(id, image),
  applyNodeImageByUrl: (id: string, url: string) => applyNodeImageByUrl(id, url),
  removeNodeImage: (id: string) => removeNodeImage(id),
  applyNodeLink: (id: string, url: string) => applyNodeLink(id, url),
  removeNodeLink: (id: string) => removeNodeLink(id),
  applyNodeNote: (id: string, text: string) => applyNodeNote(id, text),
  removeNodeNote: (id: string) => removeNodeNote(id),
  applyNodeRichContent: (
    id: string,
    content: { kind: 'code' | 'table'; raw: string; lang?: string } | null
  ) => applyNodeRichContent(id, content),
  addNodeMarker: (nodeId: string, marker: string) => applyNodeMarker(nodeId, marker),
  removeNodeMarker: (nodeId: string, marker: string) => removeNodeMarkerData(nodeId, marker),
  toggleNodeMarker: (nodeId: string, marker: string) => toggleNodeMarkerData(nodeId, marker),
  getNodeMarkers: (nodeId: string) => getNodeMarkersData(nodeId),
  setNodeTags: (nodeId: string, tags: string[]) => setNodeTagsData(nodeId, tags),
  getNodeTags: (nodeId: string) => getNodeTagsData(nodeId),
  exportPNG: (scale?: number) => exportPNGFile(scale),
  exportSVG: () => exportSVGFile(),
  searchNodes: (query: string) => {
    performSearch(query)
    return [...searchResults.value]
  },
  undo: () => doUndo(),
  redo: () => doRedo(),
  canUndo: () => history.canUndo(),
  canRedo: () => history.canRedo(),
  // Settings panel / external mutation hooks
  applySettings: (s: Partial<MindMapSettings>) => {
    if (s.autoBalanceOnChange !== undefined) settings.autoBalanceOnChange = s.autoBalanceOnChange
    if (s.lineWidthStart !== undefined)
      settings.lineWidthStart = Math.max(0.5, Math.min(20, s.lineWidthStart))
    if (s.lineWidthEnd !== undefined)
      settings.lineWidthEnd = Math.max(0.3, Math.min(10, s.lineWidthEnd))
    if (s.rainbowBranch !== undefined) settings.rainbowBranch = s.rainbowBranch
    if (s.branchPaletteId !== undefined) settings.branchPaletteId = s.branchPaletteId
    if (s.customPalettes !== undefined) settings.customPalettes = s.customPalettes
    if (s.lineStyle !== undefined) settings.lineStyle = s.lineStyle
    if (s.rootLineStyle !== undefined) settings.rootLineStyle = s.rootLineStyle
    if (s.lineOrigin !== undefined) settings.lineOrigin = s.lineOrigin
    if (s.taperedEdge !== undefined) settings.taperedEdge = s.taperedEdge
    if (s.lineWidthTaper !== undefined) settings.lineWidthTaper = Math.max(0.1, Math.min(1, s.lineWidthTaper))
    if (s.uniformLineWidth !== undefined) settings.uniformLineWidth = s.uniformLineWidth
if (s.elbowRadius !== undefined) settings.elbowRadius = Math.max(2, Math.min(40, s.elbowRadius))
if (s.showOrderBadge !== undefined) settings.showOrderBadge = s.showOrderBadge
if (s.canvasBg !== undefined) settings.canvasBg = s.canvasBg
if (s.themeMode !== undefined) settings.themeMode = s.themeMode
if (s.branchGap !== undefined) settings.branchGap = Math.max(0, Math.min(80, s.branchGap))
    if (s.layoutMode !== undefined && settings.layoutMode !== s.layoutMode) {
      settings.layoutMode = s.layoutMode
      triggerRef()
      nextTick(() => resetView())
    }
  },
  getSettings: (): MindMapSettings => ({
    autoBalanceOnChange: settings.autoBalanceOnChange,
    lineWidthStart: settings.lineWidthStart,
    lineWidthEnd: settings.lineWidthEnd,
    rainbowBranch: settings.rainbowBranch,
    branchPaletteId: settings.branchPaletteId,
    customPalettes: settings.customPalettes,
    lineStyle: settings.lineStyle,
    rootLineStyle: settings.rootLineStyle,
    lineOrigin: settings.lineOrigin,
    layoutMode: settings.layoutMode,
    taperedEdge: settings.taperedEdge,
    lineWidthTaper: settings.lineWidthTaper,
    uniformLineWidth: settings.uniformLineWidth,
    elbowRadius: settings.elbowRadius,
    showOrderBadge: settings.showOrderBadge,
    canvasBg: settings.canvasBg,
    themeMode: settings.themeMode,
    branchGap: settings.branchGap,
  }),
  setBranchPalette: (id) => {
    if (!id) return
    const known = [...BUILTIN_PALETTES, ...settings.customPalettes].find((p) => p.id === id)
    if (known) settings.branchPaletteId = id
  },
  getBranchPalette: () => settings.branchPaletteId,
  getBranchPalettes: () => [...BUILTIN_PALETTES, ...settings.customPalettes],
  // Expose search state getters for external consumers (e.g. the
  // outline panel highlighting matches).  These are read-only.
  getSearchResults: () => [...searchResults.value],
  getSearchIndex: () => searchIndex.value,
  // Relationship lines ("联系") — free-form dashed connections
  // between any two nodes.
  addRelation: (fromId: string, toId: string) => doAddRelation(fromId, toId),
  removeRelation: (relationId: string) => doRemoveRelation(relationId),
  updateRelation: (relationId: string, patch) => doUpdateRelation(relationId, patch),
  getRelations: () => clone(dataRef.value.relations ?? []),
})

watch(
  () => props.data,
  (v) => {
    dataRef.value = clone(v)
    triggerRef()
  },
  { deep: false }
)

onMounted(() => {
  // Record the initial state so the first user action is undoable.
  // Without this, history starts at cursor=-1 and the user can't
  // undo their very first edit (cursor would jump from -1 → 0, and
  // canUndo() requires cursor > 0).
  record()
  nextTick(() => resetView())
})

// re-center when layout dimensions change
// NB: there used to be a `watch(() => layoutResult.value.width, …)`
// that auto-reset the view whenever the layout's overall width
// changed.  It was meant to keep newly-imported data visible, but
// it also fired on EVERY drag (the dragged subtree changes
// vbW) and on every collapse / expand — which silently undid the
// user's zoom + pan.  Callers that need a fresh view already
// trigger it themselves: setData / importData / runBalance /
// onMounted all call resetView() explicitly.
</script>

<template>
  <div
    ref="rootRef"
    class="zm-mindmap"
    :data-theme="isDarkMode ? 'dark' : 'light'"
    :style="{ background: displayBg, fontSize: theme.fontSize + 'px' }"
  >
    <div
      ref="wrapperRef"
      class="zm-canvas"
      :class="{ 'is-relation-mode': !!relationMode }"
      @mousedown="onCanvasMouseDown"
      @pointerdown="onCanvasPointerDown"
      @contextmenu="onCanvasContextMenu"
      @wheel="panZoom.onWheel"
      @mouseenter="canvasHovered = true"
      @mouseleave="canvasHovered = false"
      @click="onCanvasClick"
    >
      <!-- SVG layer: positioned in world coords (vbX, vbY) scaled by
           panZoom.scale and offset by panZoom.offsetX/Y.  This MUST
           match the .zm-world's translate+scale exactly so that
           SVG edges line up with the DOM node rectangles — without
           this alignment, edges and nodes drift apart at any zoom
           ≠ 1 (the SVG's viewBox-internal (0,0) corresponds to
           (vbX, vbY) in world space, so the SVG element's CSS left
           is vbX*scale + panX, not panX). -->
      <div
        class="zm-svg-layer"
        :style="{
          left: (layoutResult.vbX * panZoom.scale.value + panZoom.offsetX.value) + 'px',
          top: (layoutResult.vbY * panZoom.scale.value + panZoom.offsetY.value) + 'px',
          width: (layoutResult.vbW * panZoom.scale.value) + 'px',
          height: (layoutResult.vbH * panZoom.scale.value) + 'px',
        }"
      >
        <svg
          class="zm-svg"
          :viewBox="viewBox"
          preserveAspectRatio="xMinYMin meet"
          :width="layoutResult.vbW * panZoom.scale.value"
          :height="layoutResult.vbH * panZoom.scale.value"
        >
          <g class="zm-edges">
            <path
              v-for="e in edges"
              :key="e.key"
              :d="variableWidthPath(lineAnchor(e.from, 'out', e.to.side, e.to), lineAnchor(e.to, 'in'), lineWidthForDepth(e.from.depth), endWidthForDepth(e.to.depth), 32, edgeLineStyle(e.from.isRoot), e.to._dir)"
              :fill="lineColorFor(e.from, e.to)"
              stroke="none"
            />
          </g>
          <!-- Relationship lines ("联系") — dashed curves between
               arbitrary node pairs.  Rendered above the tree edges
               but under the DOM nodes (the .zm-world layer comes
               after this SVG).  The .zm-svg-layer is
               pointer-events:none, so interactive children opt back
               in via their own pointer-events CSS. -->
          <g class="zm-relations">
            <template v-for="g in relationGeoms" :key="g.rel.id">
              <!-- Fat invisible hit path so the thin dashed line is
                   easy to click. -->
              <path
                class="zm-relation-hit"
                :d="g.d"
                @click="(e) => onRelationClick(e, g.rel.id)"
                @dblclick="(e) => { e.stopPropagation(); startRelationLabelEdit(g.rel.id) }"
              />
              <path
                class="zm-relation-path"
                :class="{ 'is-selected': selectedRelationId === g.rel.id }"
                :d="g.d"
              />
              <!-- Arrowheads (default: one at the target end). -->
              <path
                v-if="g.arrowEnd"
                class="zm-relation-arrow"
                :class="{ 'is-selected': selectedRelationId === g.rel.id }"
                :d="g.arrowEnd"
              />
              <path
                v-if="g.arrowStart"
                class="zm-relation-arrow"
                :class="{ 'is-selected': selectedRelationId === g.rel.id }"
                :d="g.arrowStart"
              />
              <text
                v-if="g.rel.label && relationEditingId !== g.rel.id"
                class="zm-relation-label"
                :x="g.labelPos.x"
                :y="g.labelPos.y - 6"
                text-anchor="middle"
                @click="(e) => onRelationClick(e, g.rel.id)"
                @dblclick="(e) => { e.stopPropagation(); startRelationLabelEdit(g.rel.id) }"
              >{{ g.rel.label }}</text>
              <!-- Selection handles: 2 endpoint anchors (circles,
                   drag along the node edge or drop onto another
                   node to re-attach) + 2 bezier control points
                   (squares, free drag). -->
              <template v-if="selectedRelationId === g.rel.id && !props.previewMode">
                <line
                  class="zm-relation-guide"
                  :x1="g.from.x" :y1="g.from.y" :x2="g.c1.x" :y2="g.c1.y"
                />
                <line
                  class="zm-relation-guide"
                  :x1="g.to.x" :y1="g.to.y" :x2="g.c2.x" :y2="g.c2.y"
                />
                <circle
                  class="zm-relation-handle-hit"
                  :cx="g.from.x" :cy="g.from.y" :r="14 / panZoom.scale.value"
                  @pointerdown="(e) => onRelationHandlePointerDown(e, g.rel.id, 'from')"
                />
                <circle
                  class="zm-relation-handle-hit"
                  :cx="g.to.x" :cy="g.to.y" :r="14 / panZoom.scale.value"
                  @pointerdown="(e) => onRelationHandlePointerDown(e, g.rel.id, 'to')"
                />
                <rect
                  class="zm-relation-handle-hit"
                  :x="g.c1.x - 12 / panZoom.scale.value" :y="g.c1.y - 12 / panZoom.scale.value"
                  :width="24 / panZoom.scale.value" :height="24 / panZoom.scale.value"
                  @pointerdown="(e) => onRelationHandlePointerDown(e, g.rel.id, 'c1')"
                />
                <rect
                  class="zm-relation-handle-hit"
                  :x="g.c2.x - 12 / panZoom.scale.value" :y="g.c2.y - 12 / panZoom.scale.value"
                  :width="24 / panZoom.scale.value" :height="24 / panZoom.scale.value"
                  @pointerdown="(e) => onRelationHandlePointerDown(e, g.rel.id, 'c2')"
                />
                <circle
                  class="zm-relation-handle zm-relation-handle-endpoint"
                  :cx="g.from.x" :cy="g.from.y" :r="6 / panZoom.scale.value"
                  @pointerdown="(e) => onRelationHandlePointerDown(e, g.rel.id, 'from')"
                />
                <circle
                  class="zm-relation-handle zm-relation-handle-endpoint"
                  :cx="g.to.x" :cy="g.to.y" :r="6 / panZoom.scale.value"
                  @pointerdown="(e) => onRelationHandlePointerDown(e, g.rel.id, 'to')"
                />
                <rect
                  class="zm-relation-handle zm-relation-handle-ctrl"
                  :x="g.c1.x - 5 / panZoom.scale.value" :y="g.c1.y - 5 / panZoom.scale.value"
                  :width="10 / panZoom.scale.value" :height="10 / panZoom.scale.value"
                  @pointerdown="(e) => onRelationHandlePointerDown(e, g.rel.id, 'c1')"
                />
                <rect
                  class="zm-relation-handle zm-relation-handle-ctrl"
                  :x="g.c2.x - 5 / panZoom.scale.value" :y="g.c2.y - 5 / panZoom.scale.value"
                  :width="10 / panZoom.scale.value" :height="10 / panZoom.scale.value"
                  @pointerdown="(e) => onRelationHandlePointerDown(e, g.rel.id, 'c2')"
                />
              </template>
            </template>
          </g>
        </svg>
      </div>

      <!-- Marquee rectangle: shown when the user is dragging on
           the empty canvas. Positioned in screen-space (does NOT
           follow the world transform) so it tracks the pointer
           1:1 regardless of zoom or pan. -->
      <div
        v-if="panZoom.isMarquee.value"
        class="zm-marquee"
        :style="{
          left: (panZoom.marquee.x * panZoom.scale.value + panZoom.offsetX.value) + 'px',
          top: (panZoom.marquee.y * panZoom.scale.value + panZoom.offsetY.value) + 'px',
          width: (panZoom.marquee.width * panZoom.scale.value) + 'px',
          height: (panZoom.marquee.height * panZoom.scale.value) + 'px',
        }"
      />

      <!-- Drag ghost — follows the pointer, scaled to match the
           canvas so it stays visually consistent as the user zooms.
           A multi-node drag adds a "+N" badge naming how many extra
           nodes are riding along. -->
      <div
        v-if="dragState"
        class="zm-drag-ghost"
        :style="{
          left: dragGhostX + 'px',
          top: dragGhostY + 'px',
          transform: `scale(${panZoom.scale.value})`,
          transformOrigin: 'top left',
        }"
      >
        <span class="zm-drag-ghost-text">{{ dragState.srcText }}</span>
        <span v-if="dragState.srcIds.length > 1" class="zm-drag-ghost-count"
          >+{{ dragState.srcIds.length - 1 }}</span
        >
      </div>

      <div
        class="zm-world"
        :style="{
          transform: `translate(${panZoom.offsetX.value}px, ${panZoom.offsetY.value}px) scale(${panZoom.scale.value})`,
        }"
      >
        <!-- Drop indicator: a coloured line shown on the edge of the
             target node when the user is hovering for a before/after
             (sibling) insert.  Rendered in world coordinates so it
             tracks the layout naturally through pan/zoom. -->
        <div
          v-if="dropIndicator"
          class="zm-drop-indicator"
          :style="{
            left: dropIndicator.x1 + 'px',
            top: dropIndicator.y1 + 'px',
            width: dropIndicator.horizontal ? (dropIndicator.x2 - dropIndicator.x1) + 'px' : '3px',
            height: dropIndicator.horizontal ? '3px' : (dropIndicator.y2 - dropIndicator.y1) + 'px',
            transform: dropIndicator.horizontal ? 'translateY(-1.5px)' : 'translateX(-1.5px)',
          }"
        />
        <div
          v-for="n in allNodes"
          :key="n.id"
          class="zm-node"
          :data-node-id="n.id"
          :class="{
            'is-root': n.isRoot,
            'is-selected': selectedIds.has(n.id),
            'is-editing': editingId === n.id,
            'has-image': !!n.image,
            'is-resizing': resizingId === n.id,
            'is-dragging-source': dragState?.srcIds.includes(n.id) ?? false,
            'is-drop-target': dragState?.currentTargetId === n.id && dragState?.dropPosition === 'child',
            'is-drop-target-before': dragState?.currentTargetId === n.id && dragState?.dropPosition === 'before',
            'is-drop-target-after': dragState?.currentTargetId === n.id && dragState?.dropPosition === 'after',
            'is-search-hit': isSearchHit(n.id),
            'is-search-current': isCurrentSearchHit(n.id),
            'is-search-dimmed': isSearchDimmed(n.id),
            'is-relation-source': relationMode?.fromId === n.id,
            'is-relation-target':
              relationDrag !== null &&
              (relationDrag.end === 'from' || relationDrag.end === 'to') &&
              relationDrag.hoverNodeId === n.id,
          }"
          :style="{
            left: n.x + 'px',
            top: n.y + 'px',
            // Pin the box to the layout's reserved width so the
            // SVG edge anchor (which keys off n.width) lands on
            // the visible centre.  Without `width` here the box
            // would grow to fit the rich body's `width: max-content`
            // and the line would pierce the visible frame.
            width: n.width + 'px',
            minWidth: n.width + 'px',
            height: n.height + 'px',
            fontSize: nodeFontSize(n) + 'px',
            background: nodeBg(n),
            color: nodeFg(n),
            borderColor: nodeBorder(n),
            fontWeight: nodeFontWeight(n),
            // Center the box on (x, y) with translate(-50%, -50%)
            transform: `translate(-50%, -50%)`,
          }"
          @click="(e) => onNodeClick(e, n)"
          @pointerdown="(e) => onNodePointerDown(e, n)"
          @dblclick="(e) => { e.stopPropagation(); if (!previewMode) startEdit(n.id) }"
          @contextmenu="(e) => onNodeContextMenu(e, n)"
          @mouseenter="(e) => { onNodeMouseEnter(n.id); onNodeTextHover(e, n) }"
          @mouseleave="onNodeMouseLeave(n.id)"
        >
          <img
            v-if="n.image"
            class="zm-node-img"
            :src="n.image.src"
            :width="n.image.width"
            :height="n.image.height"
            :alt="n.text"
            draggable="false"
          />
          <!--
            Rich body (code / table only): produced by hand-built
            trees (the `#rich` sample in the demo) or by
            `markdownToRichMindMap`.  Rendered as a small framed
            block ABOVE the node title so the title stays
            single-line and the SVG edge anchor (which keys
            off the box centre) doesn't drift.  Only code and
            table kinds render — paragraph / list kinds fall
            through to the plain `text` label so the box
            stays the same size as a regular node.
            Pointer events are disabled on the body so clicks
            fall through to the node (lets the user dblclick
            to edit).
          -->
          <div
            v-if="n.richContent && (n.richContent.kind === 'code' || n.richContent.kind === 'table') && editingId !== n.id"
            class="zm-rich zm-rich-above"
            :class="{ 'zm-rich-no-overflow': n.richContent.kind === 'table' || n.richContent.kind === 'code' }"
            @click.stop
            @dblclick.stop="startRichEdit(n.id)"
            @mousedown.stop
          >
            <!-- Edit mode: textarea overlays the preview, same size. -->
            <textarea
              v-if="richEditingId === n.id"
              v-model="richEditDraft"
              class="zm-rich-edit"
              spellcheck="false"
              @blur="commitRichEdit"
              @keydown="onRichEditKeydown"
            />
            <template v-else>
              <pre
                v-if="n.richContent.kind === 'code'"
                class="zm-rich-code"
              ><code v-html="highlightCode(stripCodeFence(n.richContent.raw), codeLang(n.richContent.raw))"></code></pre>
              <table
                v-else-if="n.richContent.kind === 'table'"
                class="zm-rich-table"
              >
                <tbody>
                  <tr v-for="(row, ri) in tableRows(n.richContent.raw)" :key="ri">
                    <th
                      v-if="ri === 0"
                      v-for="(cell, ci) in row"
                      :key="`h${ci}`"
                    >{{ cell }}</th>
                    <td
                      v-else
                      v-for="(cell, ci) in row"
                      :key="`c${ci}`"
                    >{{ cell }}</td>
                  </tr>
                </tbody>
              </table>
            </template>
          </div>
          <span v-if="editingId !== n.id" class="zm-text">
            <span
              v-if="n.markers && n.markers.length > 0"
              class="zm-node-markers"
            >
              <span
                v-for="mid in n.markers"
                :key="mid"
                class="zm-node-marker"
                :title="markerLabel(mid)"
                v-html="'<svg viewBox=&quot;0 0 24 24&quot; width=&quot;14&quot; height=&quot;14&quot;>' + markerSvg(mid) + '</svg>'"
              />
            </span>
            <span class="zm-text-label">{{ n.text }}</span>
            <a
              v-if="n.link && editingId !== n.id"
              class="zm-node-link"
              :href="n.link.url"
              target="_blank"
              rel="noopener noreferrer"
              :title="`打开链接：${n.link.url}`"
              @click.stop
              @mousedown.stop
            ><Icon name="link" :size="11" :stroke="2" /></a>
            <button
              v-if="n.note && editingId !== n.id"
              class="zm-node-note-btn"
              type="button"
              :title="notePreview(n.note.text)"
              @click.stop="emitEditNote(n.id)"
              @mousedown.stop
            ><Icon name="note" :size="11" :stroke="2" /></button>
          </span>
          <textarea
            v-else
            class="zm-input"
            v-model="editText"
            autofocus
            rows="1"
            @blur="commitEdit()"
            @keydown.enter.exact.prevent="commitEdit()"
            @keydown.tab.prevent="commitEdit()"
            @keydown.esc="cancelEdit"
            @keydown="onEditKeydown"
            @input="autoresizeEdit"
            @mousedown.stop
            @click.stop
          />

          <!-- Tags — small colored pills below the title. -->
          <div
            v-if="n.tags && n.tags.length > 0 && editingId !== n.id"
            class="zm-node-tags"
          >
            <span
              v-for="tag in n.tags"
              :key="tag"
              class="zm-node-tag"
              :style="tagColor(tag)"
            >{{ tag }}</span>
          </div>

          <span
            v-if="showOrderBadge"
            class="zm-order-badge"
            :title="`数据顺序：第 ${siblingIndexOf(n.id) + 1} 个`"
          >{{ siblingIndexOf(n.id) + 1 }}</span>

          <span
            v-if="isCollapsed(n.id) && collapsedChildCount(n.id) > 0"
            class="zm-collapse-badge"
            :class="{ 'is-on-left': n.side === -1 }"
            :style="{ background: branchColor.get(n.id) ?? '#64748b' }"
            :title="`展开 ${collapsedChildCount(n.id)} 个子节点`"
            @mousedown.stop
            @click.stop="toggleCollapse(n.id)"
          >{{ collapsedChildCount(n.id) }}</span>

          <button
            v-if="nodeHasChildren(n) && !isCollapsed(n.id)"
            class="zm-btn zm-collapse"
            :class="{ 'is-on-left': n.side === -1 }"
            :style="{ '--zm-collapse-color': branchColor.get(n.id) ?? '#64748b' }"
            title="折叠"
            @mousedown.stop
            @click.stop="toggleCollapse(n.id)"
          >
            <span class="zm-collapse-bar" />
          </button>

          <!-- Resize handle — bottom-right corner of the node,
               only on selected image-bearing nodes.  Drag to
               scale the image.  Inline handlers update the DOM
               directly for drag-time fluidity; mouseup commits
               the new size to the data tree. -->
          <span
            v-if="n.image && selectedId === n.id && editingId !== n.id"
            class="zm-img-resize-handle"
            title="拖动调整图片大小"
            @mousedown.stop="(e) => onResizeStart(e, n)"
          />

          <!-- "Remove image" button — top-right corner. -->
          <button
            v-if="n.image && selectedId === n.id && editingId !== n.id"
            class="zm-img-remove-btn"
            title="移除图片"
            @mousedown.stop
            @click.stop="removeNodeImage(n.id)"
          >
            <Icon name="x" :size="10" :stroke="2.2" />
          </button>
        </div>

        <!-- Relationship-label inline editor — floats at the
             curve midpoint (world coords, so it rides the pan/zoom
             transform).  Enter / blur commits, Esc cancels. -->
        <input
          v-if="editingRelationGeom"
          v-model="relationEditText"
          class="zm-relation-label-input"
          placeholder="联系"
          :style="{
            left: editingRelationGeom.labelPos.x + 'px',
            top: editingRelationGeom.labelPos.y + 'px',
          }"
          @blur="commitRelationLabel"
          @keydown.enter.prevent="commitRelationLabel"
          @keydown.esc="relationEditingId = null"
          @mousedown.stop
          @click.stop
        />
      </div>

      <!-- Floating tooltip for truncated node labels.  Renders
           above the zoom layer so it isn't affected by the
           canvas's pan/zoom transform.  Position is anchored
           to the node's screen rect at hover time. -->
      <div
        v-if="tooltip"
        class="zm-tooltip"
        :class="{ 'is-below': !tooltip.above }"
        :style="{ left: tooltip.x + 'px', top: tooltip.y + 'px' }"
      >{{ tooltip.text }}</div>

      <!-- Floating context menu — mounted only while the user is
           interacting with it.  Container is the canvas so the
           menu can clamp itself inside the visible area. -->
      <NodeContextMenu
        v-if="contextMenu"
        :x="contextMenu.x"
        :y="contextMenu.y"
        :container="wrapperRef"
        :has-image="!!findNode(dataRef, contextMenu.nodeId)?.image"
        :has-link="!!findNode(dataRef, contextMenu.nodeId)?.link"
        :has-note="!!findNode(dataRef, contextMenu.nodeId)?.note"
        :has-code="findNode(dataRef, contextMenu.nodeId)?.richContent?.kind === 'code'"
        :has-table="findNode(dataRef, contextMenu.nodeId)?.richContent?.kind === 'table'"
        :node-markers="findNode(dataRef, contextMenu.nodeId)?.markers ?? []"
        :node-tags="findNode(dataRef, contextMenu.nodeId)?.tags ?? []"
        @pick-image="menuPickImage"
        @remove-image="menuRemoveImage"
        @set-link="menuSetLink"
        @remove-link="menuRemoveLink"
        @edit-note="menuEditNote"
        @remove-note="menuRemoveNote"
        @add-code="menuAddCode"
        @edit-code="menuAddCode"
        @remove-code="menuRemoveCode"
        @add-table="menuAddTable"
        @edit-table="menuAddTable"
        @remove-table="menuRemoveTable"
        @toggle-marker="menuToggleMarker"
        @clear-markers="menuClearMarkers"
        @add-tag="menuAddTag"
        @remove-tags="menuRemoveTags"
        @add-relation="menuAddRelation"
        @copy-subtree="menuCopySubtree"
        @close="closeContextMenu"
      />

      <!-- Canvas right-click menu -- rendered only while the user is
           interacting with it.  Container is the canvas so the menu can
           clamp itself inside the visible area.  Actions re-emit to the
           parent (App.vue decides which drawer to open). -->
      <CanvasContextMenu
        v-if="canvasMenu"
        :x="canvasMenu.x"
        :y="canvasMenu.y"
        :container="wrapperRef"
        @open-settings="menuOpenSettings"
        @open-data="menuOpenData"
        @open-import="menuOpenImport"
        @export-png="exportPNGFile"
        @export-svg="exportSVGFile"
        @close="closeCanvasMenu"
      />

      <!-- FAB. See fabPreviewClass.  The outline trigger lives in the
           bottom toolbar (leftmost slot) so the canvas chrome keeps a
           single control cluster instead of two corners. -->
      <button
        :class="fabPreviewClass"
        :title="props.previewMode ? '退出预览模式' : '进入预览模式'"
        @click="emit('canvas-toggle-preview')"
      >
        <Icon :name="props.previewMode ? 'eye-off' : 'eye'" :size="16" />
      </button>

    <!-- Bottom toolbar.  Always rendered; the parent's previewMode
         + canvasHovered refs drive visibility:
           - non-preview: toolbar always visible
           - preview:     toolbar fades in on canvas hover, fades
                          out on leave.  Pointer-events follow
                          opacity so the toolbar doesn't catch
                          clicks while invisible.
         Inside, the leftmost "大纲视图" trigger and the "secondary"
         group (add child/sibling, layout mode, import) are
         non-preview-only — drawers are closed in preview mode and
         those edit buttons mutate data, which preview disallows.

         IMPORTANT: this toolbar MUST live inside .zm-canvas (not
         a sibling).  .zm-canvas's @mouseleave fires when the
         cursor moves to a sibling element, which would hide the
         toolbar the moment the user reaches for it.  Sitting
         inside .zm-canvas means the cursor is technically still
         inside the canvas while it's on the toolbar (because
         mouseenter/mouseleave don't fire when moving between
         parent and child). -->
    <div
      class="zm-toolbar"
      :class="{ 'is-preview-only': props.previewMode, 'is-hovered': canvasHovered }"
    >
      <!-- 大纲视图: leftmost slot of the toolbar.  Non-preview only —
           every drawer is force-closed in preview mode, so the button
           would have nothing to toggle there. -->
      <template v-if="!props.previewMode && !props.hideCanvasActions">
        <button class="zm-tb-btn zm-tb-outline" title="显示大纲视图" @click="_onCanvasOutline">
          <Icon name="outline" />
        </button>
        <span class="zm-tb-divider" />
      </template>

      <!-- 缩放比例 + 放大 / 缩小 / 重置视图: always visible, also
           show in preview mode (the canvas still needs to be
           navigable in preview). -->
      <span class="zm-tb-tip zm-tb-zoom" title="点击重置为 100%" @click="panZoom.zoomTo100()">{{ Math.round(panZoom.scale.value * 100) }}%</span>
      <button class="zm-tb-btn" title="放大" @click="panZoom.zoomIn">
        <Icon name="zoom-in" />
      </button>
      <button class="zm-tb-btn" title="缩小" @click="panZoom.zoomOut">
        <Icon name="zoom-out" />
      </button>
      <button class="zm-tb-btn" title="重置视图" @click="resetView">
        <Icon name="reset" />
      </button>
      <span class="zm-tb-divider" />

      <!-- Bulk expand/collapse: safe in preview mode (it's a view
           operation, not an edit).  Each button has its own glyph
           so they're visually distinct, not three identical
           right-chevrons:
             全部收起  → 4 chevrons pointing inward (compress)
             展开一级 → 1 root + 3 children (2-level tree)
             展开二级 → 1 root + 3 children + 6 grandchildren
             全部展开  → 4 chevrons pointing outward (expand) -->
      <button class="zm-tb-btn" title="全部收起" @click="collapseAll">
        <Icon name="collapse-all" />
      </button>
      <button class="zm-tb-btn" title="展开一级" @click="expandToLevel(1)">
        <Icon name="expand-level-1" />
      </button>
      <button class="zm-tb-btn" title="展开二级" @click="expandToLevel(2)">
        <Icon name="expand-level-2" />
      </button>
      <button class="zm-tb-btn" title="全部展开" @click="expandAll">
        <Icon name="expand-all" />
      </button>
      <span class="zm-tb-divider" />
      <!-- Fullscreen: view-only, so it stays available in preview
           mode too (a read-only embed still wants to fill the
           screen).  Lives at the end of the always-visible group so
           it doesn't disturb positional selectors of the earlier
           buttons. -->
      <button
        class="zm-tb-btn"
        :title="isFullscreen ? '退出全屏' : '全屏查看'"
        @click="toggleFullscreen"
      >
        <Icon :name="isFullscreen ? 'fullscreen-exit' : 'fullscreen'" />
      </button>

      <!-- Non-preview-only: edit + layout.  Import/export live in
           the right-click context menu so the toolbar stays clean. -->
      <template v-if="!props.previewMode">
        <span class="zm-tb-divider" />
        <button
          class="zm-tb-btn"
          title="添加子节点 (Tab)"
          @click="selectedId && doAddChild(selectedId)"
        >
          <img :src="addSubNodeIcon" width="14" height="14" alt="添加子节点" draggable="false" />
        </button>
        <button
          class="zm-tb-btn"
          title="添加同级 (Enter)"
          @click="selectedId && doAddSibling(selectedId)"
        >
          <img :src="addNodeIcon" width="14" height="14" alt="添加同级" draggable="false" />
        </button>
        <button
          class="zm-tb-btn"
          :class="{ active: !!relationMode }"
          title="联系（依次点选两个节点，Esc 取消）"
          @click="onRelationToolbarClick"
        >
          <Icon name="relation" />
        </button>
        <span class="zm-tb-divider" />
        <button
          class="zm-tb-btn"
          :class="{ active: settings.layoutMode === 'mindmap' }"
          title="思维导图布局 (中心辐射)"
          @click="setLayoutMode('mindmap')"
        >
          <Icon name="mindmap" />
        </button>
        <button
          class="zm-tb-btn"
          :class="{ active: settings.layoutMode === 'tree' }"
          title="树形布局 (向右展开)"
          @click="setLayoutMode('tree')"
        >
          <Icon name="tree" />
        </button>
        <button
          class="zm-tb-btn"
          :class="{ active: settings.layoutMode === 'org' }"
          title="组织结构布局 (向下展开)"
          @click="setLayoutMode('org')"
        >
          <Icon name="org" />
        </button>
      </template>
    </div>
    </div>

    <!-- Built-in drawers — rendered when `builtInDrawers` prop is true.
         These mirror the package's App.vue, giving consumers a
         zero-config experience: right-click → settings / data / import
         just works without wiring up events. -->
    <template v-if="props.builtInDrawers">
      <!-- Outline (left) -->
      <Drawer
        side="left"
        scope="canvas"
        :width="300"
        :open="_showOutline && !previewMode"
        title="大纲"
        @update:open="(v) => (_showOutline = v)"
      >
        <Outline
          :data="dataRef"
          :selected-id="selectedId"
          :selected-ids="selectedIds"
          :collapsed-ids="_outlineCollapsed"
          :show-index="showOrderBadge"
          @select="_onOutlineSelect"
          @toggle-collapse="_toggleCollapse"
          @edit="_onOutlineEdit"
          @add-child="_onOutlineAddChild"
          @add-sibling="_onOutlineAddSibling"
          @move="_onOutlineMove"
        />
      </Drawer>

      <!-- Data (right) -->
      <Drawer
        side="right"
        scope="canvas"
        :width="360"
        :open="_showData && !previewMode"
        title="数据"
        @update:open="(v) => (_showData = v)"
      >
        <DataPanel
          :data="dataRef"
          :pending-mode="_pendingImportMode"
          @import="(d) => (dataRef = d)"
          @consumed-mode="_onDataConsumedMode"
        />
      </Drawer>

      <!-- Markdown (right) -->
      <Drawer
        side="right"
        scope="canvas"
        :width="420"
        :open="_showMarkdown && !previewMode"
        title="Markdown"
        @update:open="(v) => (_showMarkdown = v)"
      >
        <MarkdownPanel
          :data="dataRef"
          @import="(d) => (dataRef = d)"
        />
      </Drawer>

      <!-- Note (right) -->
      <Drawer
        side="right"
        scope="canvas"
        :width="360"
        :open="_showNote && !previewMode"
        title="节点内容"
        @update:open="(v) => (_showNote = v)"
      >
        <NotePanel
          :selected-node="_selectedNode"
          :focus-tick="_noteFocusTick"
          :mermaid-render="mermaidRender"
          :mermaid-dark="isDarkMode"
          @apply="_onNoteApply"
          @remove="_onNoteRemove"
          @set-link="_onLinkSet"
          @set-image="_onImageSet"
          @set-rich="_onRichSet"
        />
      </Drawer>

      <!-- Settings (right) -->
      <Drawer
        side="right"
        scope="canvas"
        :width="340"
        :open="_showSettings && !previewMode"
        title="设置"
        @update:open="(v) => (_showSettings = v)"
      >
        <SettingsPanel
          :settings="settings"
          :has-selection="selectedId !== null"
          :selected-node-text="_selectedNode?.text"
          :node-style="_currentNodeStyle"
          @update:settings="_onSettingsChange"
          @update:node-style="_onNodeStyleChange"
          @reset="_resetSettings"
        />
      </Drawer>
    </template>
  </div>
</template>

<style>
@import 'highlight.js/styles/github.css';
/* 控件层暗色主题：必须排在组件自身样式之后由构建合并，这里用 @import 引入 */
@import '../styles/theme-dark.css';
@import '../styles/theme-accent.css';

.zm-mindmap {
  position: relative;
  width: 100%;
  height: 100%;
  overflow: hidden;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif;
  user-select: none;
}
/* Fullscreen: the root takes over the viewport.  Browsers already
 * size the fullscreen element to the screen, but pinning 100vw/100vh
 * keeps the absolutely-positioned canvas filling the whole screen
 * instead of collapsing to whatever size the host gave the wrapper. */
.zm-mindmap:fullscreen {
  width: 100vw;
  height: 100vh;
}
.zm-canvas {
  position: absolute;
  inset: 0;
  cursor: grab;
  /* Let the canvas own touch gestures: without this the browser
     turns a one-finger drag into a page scroll and fires
     `pointercancel`, so neither canvas panning nor node dragging
     can follow the finger. */
  touch-action: none;
}
.zm-canvas:active {
  cursor: grabbing;
}
.zm-world {
  position: absolute;
  left: 0;
  top: 0;
  transform-origin: 0 0;
}
.zm-svg-layer {
  position: absolute;
  /* Position is set inline via the world→screen mapping
     (vbX*scale + panX, vbY*scale + panY).  No CSS transform here
     so the SVG layer's geometry matches the .zm-world's
     translate+scale exactly. */
  pointer-events: none;
  overflow: visible;
}
.zm-marquee {
  position: absolute;
  border: 1px dashed #3b82f6;
  background: rgba(59, 130, 246, 0.08);
  pointer-events: none;
  z-index: 5;
}
.zm-svg {
  position: absolute;
  left: 0;
  top: 0;
  pointer-events: none;
  overflow: visible;
  shape-rendering: geometricPrecision;
}
.zm-node {
  position: absolute;
  display: flex;
  flex-direction: column;  /* Stack rich body (image / code / table) above title.
                            * When there's no rich body the column only has the
                            * title row, which is centered horizontally and
                            * vertically (justify-content: center on the
                            * cross axis). */
  align-items: center;
  justify-content: center;
  padding: 0.4em 0.4em;
  box-sizing: border-box;
  border-radius: 8px;
  border: 1px solid transparent;
  line-height: 1.2;
  cursor: default;
  transition: box-shadow 0.15s;
  white-space: nowrap;
  z-index: 1;
}
.zm-node:hover {
  box-shadow: 0 4px 12px rgba(0, 0, 0, 0.1);
  z-index: 2;
}

/* Drag-to-reparent: editable nodes invite a grab cursor;
   the dragged source dims out; the hovered target picks up
   a green outline.  Root stays at default cursor. */
.zm-node:not(.is-root):not(.is-editing) { cursor: grab; }
.zm-node.is-root { cursor: default; }
.zm-node.is-dragging-source { opacity: 0.4; cursor: grabbing; }
.zm-node.is-drop-target {
  outline: 2px solid #4caf50;
  outline-offset: 2px;
  transition: outline-color 0.1s ease;
}
/* Sibling-insert hover — a subtle blue tint on the top/bottom (or
   left/right in org mode) edge of the target so the user knows the
   node will be inserted as a sibling, not a child. */
.zm-node.is-drop-target-before {
  box-shadow: 0 -3px 0 0 #3b82f6, 0 1px 2px rgba(0, 0, 0, 0.06);
}
.zm-node.is-drop-target-after {
  box-shadow: 0 3px 0 0 #3b82f6, 0 1px 2px rgba(0, 0, 0, 0.06);
}
/* The standalone indicator line rendered in world space.  Bright
   blue, slightly thick so it's visible at any zoom level. */
.zm-drop-indicator {
  position: absolute;
  background: #3b82f6;
  border-radius: 2px;
  pointer-events: none;
  z-index: 9999;
  box-shadow: 0 0 6px rgba(59, 130, 246, 0.5);
}
.zm-drag-ghost {
  position: absolute;
  pointer-events: none;
  z-index: 10000;
  padding: 5px 12px;
  /* Solid accent chip — the ghost reads as "this is what you're
   * carrying", so it's filled rather than outlined (no border, no
   * soft rounded outline box). */
  background: #3b82f6;
  color: #fff;
  border: none;
  border-radius: 2px;
  box-shadow: 0 8px 20px -6px rgba(15, 23, 42, 0.45);
  font-size: 13px;
  font-weight: 500;
  white-space: nowrap;
  max-width: 200px;
  display: flex;
  align-items: center;
  gap: 6px;
  will-change: transform, left, top;
}
.zm-drag-ghost-text {
  /* min-width:0 lets the flex item shrink below its content width
   * so the ellipsis actually engages on a long label. */
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* "+N" badge on a multi-node drag.  flex:none keeps it whole even
 * when the label is being truncated. */
.zm-drag-ghost-count {
  flex: none;
  padding: 1px 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.92);
  color: #1d4ed8;
  font-size: 11px;
  font-weight: 600;
  line-height: 1.5;
}
/* While a node is being carried, nothing on the page is selectable —
 * including the label, which is selectable at rest.  Without the
 * second rule the browser would keep extending the selection the drag
 * started on. */
body.is-dragging { cursor: grabbing !important; user-select: none; }
body.is-dragging .zm-text-label { user-select: none; -webkit-user-select: none; }
.zm-node.is-root {
  font-weight: 600;
}
/* 根节点标题通常最长；max-width:200px 只适合普通分支，根节点按布局宽度完整展示 */
.zm-node.is-root .zm-text {
  max-width: none;
}
/* Every selected node wears the SAME ring — no primary / secondary
 * distinction.  `selectedIds` is the whole truth here; the set's
 * first id (the "primary", still exposed as `selectedId`) only
 * decides which node the toolbar / drawer acts on, not how loud
 * the outline is. */
.zm-node.is-selected {
  outline: 2px solid #3b82f6;
  outline-offset: 2px;
  z-index: 3;
}
.zm-text {
  /* The text span now hosts the text label + inline link/note
   * icons.  `pointer-events: none` is kept on the *label* so a
   * click on text still falls through to the node (lets the
   * user dblclick-to-edit the text).  The icon buttons inside
   * re-enable pointer events explicitly.
   *
   * `display: flex` (not inline-flex): the parent `.zm-node` is
   * `display: flex; flex-direction: column; align-items: center`,
   * and an inline-flex child reports its content size to the
   * parent as ~0 height (the inline formatting context doesn't
   * contribute a line-box here), which collapsed the title to a
   * 0-height strip and clipped the visible text.
   *
   * `min-height: 1em` (belt-and-braces): a flex item's default
   * `min-height: auto` resolves to the content's min-content
   * size, which for an inline-element child can still be 0 if
   * the parent has tight overflow constraints.  Forcing `1em`
   * guarantees the title takes at least one line-box's worth
   * of vertical space so the text is never clipped by the
   * parent box.  The actual `n.height` reservation in
   * `calcNodeSize` accounts for this 1em too. */
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  /* Force the title row to reserve at least one line-box's
   * worth of vertical space.  A flex item's default
   * `min-height: auto` resolves to its content's min-content
   * size, which for an inline-element child of an
   * overflow-constrained flex parent can be 0.  Using
   * `min-height: 1.2em` (matching the parent's line-height)
   * guarantees the title takes the full line-box height so
   * `align-items: center` never clips a taller label.  The
   * layout's `n.height` reservation accounts for this. */
  min-height: 1.2em;
  max-width: 200px;
  overflow: hidden;
}
.zm-text-label {
  /* Hit-testable and selectable so the drag handler can recognise
   * "the press landed on the text" and paint the selection itself.
   * The press is `preventDefault`ed (see `onNodePointerDown`): the
   * browser's own selection gesture would fire `pointercancel` and we
   * would lose the pointer stream needed to resume the node drag when
   * the cursor leaves the label. */
  pointer-events: auto;
  user-select: text;
  -webkit-user-select: text;
  cursor: text;
  overflow: hidden;
  /* `pre-line` preserves \n line breaks (from Shift+Enter in the
   *  edit textarea) while collapsing runs of whitespace, so the
   *  rendered text wraps naturally at the box edge. */
  white-space: pre-line;
  /* Allow flex to shrink the label so a long string doesn't push
   * the rendered width past the layout's reserved width (which
   * would pull the line anchor off the box edge).  `min-width: 0`
   * is the standard flex-shrink escape hatch. */
  min-width: 0;
  flex-shrink: 1;
}
.zm-input {
  border: none;
  outline: none;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: center;
  width: 100%;
  min-width: 40px;
  /* textarea-specific: no resize handle, grow with content via JS. */
  resize: none;
  overflow: hidden;
  padding: 0;
  line-height: 1.2;
}

/* Truncated-label tooltip.  Fixed-positioned on the canvas wrapper
 * (outside the zoom transform).  Dark bubble, white text, with a
 * small arrow pointing at the node when shown above. */
.zm-tooltip {
  position: absolute;
  max-width: 240px;
  padding: 6px 10px;
  background: rgba(15, 23, 42, 0.94);
  color: #f8fafc;
  font-size: 12px;
  line-height: 1.4;
  border-radius: 6px;
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.18);
  pointer-events: none;
  z-index: 1000;
  white-space: normal;
  word-break: break-word;
  transform: translate(-50%, -100%);
  animation: zm-tooltip-in 120ms ease-out;
}
.zm-tooltip.is-below {
  transform: translate(-50%, 0);
}
.zm-tooltip::after {
  content: '';
  position: absolute;
  left: 50%;
  top: 100%;
  transform: translateX(-50%);
  border: 4px solid transparent;
  border-top-color: rgba(15, 23, 42, 0.94);
}
.zm-tooltip.is-below::after {
  top: auto;
  bottom: 100%;
  border-top-color: transparent;
  border-bottom-color: rgba(15, 23, 42, 0.94);
}
@keyframes zm-tooltip-in {
  from { opacity: 0; transform: translate(-50%, calc(-100% + 4px)); }
  to   { opacity: 1; transform: translate(-50%, -100%); }
}
.zm-tooltip.is-below {
  animation-name: zm-tooltip-in-below;
}
@keyframes zm-tooltip-in-below {
  from { opacity: 0; transform: translate(-50%, -4px); }
  to   { opacity: 1; transform: translate(-50%, 0); }
}

/* ── rich body ─────────────────────────────────────
 * Shows the markdown payload produced by
 * `markdownToRichMindMap` (or hand-built data) inside the
 * node box, above the title for code/table kinds so the
 * single-line title stays visually centred and the SVG
 * edge anchor doesn't drift.  Pointer events are
 * explicitly disabled via .zm-rich so the node stays
 * clickable for selection / dblclick-to-edit. */
.zm-rich {
  /* The body is editable in place: dblclick flips to a
   * textarea, clickable sort headers in tables.  We stop click
   * propagation in the template so a click on the body doesn't
   * also re-select the node. */
  margin-top: 6px;
  width: max-content;
  /* No height cap: the body grows to fit its content so very long
   * tables / code stay fully visible.  The box's layout-reserved
   * height comes from the measured `richHeights` map (see
   * core/layout.ts), so neighbours don't collide when a table
   * grows.  If you want a safety bound for pathological pastes,
   * add `max-height` here and switch `overflow` back to `auto`. */
  overflow: visible;
  font-size: 0.78em;
  line-height: 1.35;
  text-align: left;
  border-radius: 4px;
  padding: 0 .8em .2em;
  color: inherit;
}
/* When the rich body sits above the title, drop the top
 * margin (no need to separate from a thing that doesn't
 * exist yet) and add a bottom gap before the title. */
.zm-rich-above {
  margin: 0 0 2px 0;
}
/* Both code and table rich bodies grow with their content and
 * never show a scrollbar — the layout's reserved height cap
 * (`richHeights` cap in core/layout.ts) is the only upper bound.
 * Letting the body take its natural height keeps the rendered
 * box in sync with the layout's reservation. */
.zm-rich-no-overflow {
  max-height: none;
  overflow: visible;
}
.zm-rich-code {
margin: 0;
padding: 6px 14px;
font-family: 'JetBrains Mono', 'Fira Code', Consolas, monospace;
font-size: 0.92em;
white-space: pre-wrap;
word-break: break-word;
/* Near-opaque white so the code body reads clearly on any branch
* palette without the muddy translucency of the old 0.55 alpha. */
background: rgba(255, 255, 255, 0.95);
border: 1px solid currentColor;
border-radius: 6px;
}
.zm-rich-list {
  margin: 0;
  padding-left: 1.2em;
  list-style: disc;
}
.zm-rich-list li {
  margin: 1px 0;
}
/* Tables should grow with their content and never show a
 * scrollbar — the only thing the layout reserved height
 * gave them was a cap to keep the tree readable.  A short
 * 3-4 row table that fits within the reserved space should
 * just be its natural height. */
.zm-rich-table {
width: 100%;
border-collapse: separate;
border-spacing: 0;
font-size: 0.92em;
background: rgba(255, 255, 255, 0.95);
border: 1px solid currentColor;
border-radius: 6px;
overflow: hidden;
}
.zm-rich-table th {
  background: rgba(255, 255, 255, 0.75);
  font-weight: 600;
  text-align: left;
  padding: 3px 10px;
  border-bottom: 1px solid currentColor;
  border-right: 1px solid currentColor;
  opacity: 0.9;
}
.zm-rich-table th:last-child {
  border-right: none;
}
.zm-rich-table td {
  border-top: 1px solid currentColor;
  border-right: 1px solid currentColor;
  padding: 3px 10px;
  /* Higher than the old 0.7 so cell text reads cleanly against
   * the translucent white fill, but still tinted to the branch
   * palette via currentColor. */
  opacity: 0.9;
}
.zm-rich-table tr:last-child td {
  border-bottom: none;
}
.zm-rich-table td:last-child {
  border-right: none;
}
.zm-rich-edit {
  width: 100%;
  min-height: 90px;
  margin: 0;
  padding: 4px 6px;
  font-family: 'JetBrains Mono', 'Fira Code', Consolas, monospace;
  font-size: 0.92em;
  line-height: 1.4;
  color: inherit;
  background: rgba(255, 255, 255, 0.6);
  border: 1px solid currentColor;
  border-radius: 3px;
  outline: none;
  resize: vertical;
  white-space: pre;
  box-sizing: border-box;
}
.zm-rich-edit:focus {
  border-color: #3b82f6;
  box-shadow: 0 0 0 2px rgba(59, 130, 246, 0.15);
}

/* ============================================================
 * Dark skin — only the pieces painted ON the canvas need a nudge.
 * The floating chrome (toolbar, drawers, context menus) is a white
 * card either way, so it is deliberately left alone.
 * ============================================================ */
/* The framed rich bodies are near-opaque white cards and their text
 * is `currentColor` (a *lightened* branch hue in dark mode) — keeping
 * the white fill would make the code/table body invisible. */
.zm-mindmap[data-theme='dark'] .zm-rich-code,
.zm-mindmap[data-theme='dark'] .zm-rich-table {
  background: rgba(15, 23, 42, 0.72);
}
.zm-mindmap[data-theme='dark'] .zm-rich-table th {
  background: rgba(15, 23, 42, 0.5);
}
.zm-mindmap[data-theme='dark'] .zm-rich-edit {
  background: rgba(15, 23, 42, 0.6);
}
/* A 10% black shadow is invisible on near-black paper. */
.zm-mindmap[data-theme='dark'] .zm-node:hover {
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.55);
}
.zm-rich-paragraph {
  white-space: pre-wrap;
  word-break: break-word;
}
.zm-btn {
  position: absolute;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: none;
  background: #3b82f6;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  opacity: 0;
  transition: opacity 0.15s, transform 0.15s;
  z-index: 4;
}
.zm-node:hover .zm-btn,
.zm-node.is-selected .zm-btn {
  opacity: 1;
}
.zm-btn:hover {
  transform: scale(1.15);
}
.zm-collapse {
  /* Position the toggle on the "line-out" side of the node:
   *  - right-side node (n.side === 1) → button on the right edge
   *  - left-side node  (n.side === -1) → button on the left edge.
   * White circle background; the minus bar is a CSS span so there's
   * no double-circle (the old Icon 'minus' had its own <circle>). */
  right: -8px;
  top: 50%;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  border: none;
  transform: translateY(-50%);
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.2);
  display: flex;
  align-items: center;
  justify-content: center;
}
.zm-collapse-bar {
  /* Simple horizontal bar — the only visible "minus" element.
   * The button's white disc is the circle; no inner SVG circle. */
  display: block;
  width: 7px;
  height: 2px;
  border-radius: 1px;
  background: var(--zm-collapse-color, #64748b);
}
.zm-collapse.is-on-left {
  right: auto;
  left: -8px;
}
.zm-collapse:hover {
  transform: translateY(-50%) scale(1.2);
  background: #ffffff;
}
/* xmind-style collapsed child-count badge.  Sits on the line-out
 * side of the node (right edge for right-side nodes, left edge for
 * left-side), vertically centered.  Click to expand.  Background
 * colour is set inline from the node's rainbow branch hue. */
.zm-collapse-badge {
  position: absolute;
  top: 50%;
  transform: translateY(-50%);
  left: calc(100% + 8px);
  min-width: 18px;
  height: 18px;
  padding: 0 5px;
  border-radius: 5px;
  color: #ffffff;
  font-size: 11px;
  font-weight: 600;
  line-height: 18px;
  text-align: center;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.15);
  cursor: pointer;
  user-select: none;
  z-index: 2;
  transition: filter 0.1s;
}
.zm-collapse-badge.is-on-left {
  left: auto;
  right: calc(100% + 8px);
}
.zm-collapse-badge:hover {
  filter: brightness(0.9);
}

/* Has-image layout — switch the node from a row (text-only) to a
 * column (image on top, text below).  Keep both centered so the
 * box still looks like a chip. */
.zm-node.has-image {
  flex-direction: column;
  padding: 8px;
  gap: 6px;
  white-space: normal;
}
.zm-node-img {
  display: block;
  /* Sized by attributes; live-drag override sets style.width /
   * style.height directly.  pointer-events:none so the image
   * never eats a click that should select the node or enter
   * edit mode. */
  pointer-events: none;
  user-select: none;
  -webkit-user-drag: none;
  object-fit: contain;
  border-radius: 4px;
}

/* Inline link / note icons that sit next to the node's text.
 * They inherit the node's text color and sit at 14×14 so they
 * match the text's optical weight.  pointer-events is re-enabled
 * on the icons because the parent .zm-text disables it. */
.zm-node-link,
.zm-node-note-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  background: transparent;
  color: currentColor;
  border-radius: 3px;
  cursor: pointer;
  flex-shrink: 0;
  text-decoration: none;
  opacity: 0.75;
  transition: opacity 0.1s, background 0.1s;
  /* Inherit pointer-events from the node (the parent .zm-text has
   * pointer-events: none; the icons need clicks). */
  pointer-events: auto;
}
.zm-node-link:hover,
.zm-node-note-btn:hover {
  opacity: 1;
  background: rgba(15, 23, 42, 0.08);
}
.zm-node-link svg,
.zm-node-note-btn svg {
  display: block;
}

/* Resize handle — small square in the bottom-right of the
 * selected image node.  Always 10×10 in screen space, regardless
 * of zoom (user expects a 10px grab target).  Cursor changes to
 * nwse-resize to telegraph the drag direction. */
.zm-img-resize-handle {
  position: absolute;
  right: -6px;
  bottom: -6px;
  width: 14px;
  height: 14px;
  background: #3b82f6;
  border: 2px solid #ffffff;
  border-radius: 50%;
  cursor: nwse-resize;
  z-index: 4;
  box-shadow: 0 1px 4px rgba(15, 23, 42, 0.3);
  transition: transform 0.1s;
}
.zm-img-resize-handle:hover {
  transform: scale(1.2);
}
.zm-node.is-resizing {
  cursor: nwse-resize !important;
}

/* "Remove image" button — top-right corner of the image node. */
.zm-img-remove-btn {
  position: absolute;
  right: -6px;
  top: -6px;
  width: 16px;
  height: 16px;
  background: #ffffff;
  border: 1px solid #e2e8f0;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  color: #64748b;
  padding: 0;
  z-index: 4;
  box-shadow: 0 1px 3px rgba(15, 23, 42, 0.15);
  transition: all 0.1s;
}
.zm-img-remove-btn:hover {
  background: #fee2e2;
  color: #b91c1c;
  border-color: #fca5a5;
}

/* ----------------------------------------------------------------
 * Relationship lines ("联系") — dashed curves between arbitrary
 * node pairs.  The .zm-svg-layer above is pointer-events:none, so
 * the interactive pieces (hit path, label, handles) opt back in
 * individually.  Handle radii are divided by the zoom scale in the
 * template so they stay a constant screen size; `vector-effect:
 * non-scaling-stroke` keeps their borders crisp at any zoom.
 * ---------------------------------------------------------------- */
.zm-relation-path {
  fill: none;
  stroke: #94a3b8;
  stroke-width: 1.5;
  stroke-dasharray: 6 4;
  stroke-linecap: round;
  pointer-events: none;
}
.zm-relation-path.is-selected {
  stroke: #3b82f6;
}
/* Filled triangle at the line end(s); colour tracks the line. */
.zm-relation-arrow {
  fill: #94a3b8;
  stroke: none;
  pointer-events: none;
}
.zm-relation-arrow.is-selected {
  fill: #3b82f6;
}
/* Invisible fat stroke that makes the thin line easy to click. */
.zm-relation-hit {
  fill: none;
  stroke: transparent;
  stroke-width: 20;
  pointer-events: stroke;
  cursor: pointer;
}
.zm-relation-label {
  font-size: 12px;
  fill: #64748b;
  /* White halo keeps the label readable over tree edges. */
  paint-order: stroke;
  stroke: #ffffff;
  stroke-width: 3px;
  pointer-events: all;
  cursor: pointer;
  user-select: none;
}
.zm-relation-guide {
  stroke: #3b82f6;
  stroke-width: 1;
  stroke-dasharray: 3 3;
  pointer-events: none;
  vector-effect: non-scaling-stroke;
}
.zm-relation-handle {
  fill: #ffffff;
  stroke: #3b82f6;
  stroke-width: 1.5;
  vector-effect: non-scaling-stroke;
  pointer-events: all;
  cursor: grab;
}
.zm-relation-handle-hit {
  fill: transparent;
  stroke: transparent;
  pointer-events: all;
  cursor: grab;
}
.zm-relation-handle:hover {
  fill: #dbeafe;
}
.zm-relation-handle-ctrl {
  stroke: #f59e0b;
}
.zm-relation-handle-ctrl:hover {
  fill: #fef3c7;
}
/* Relation-creation mode: crosshair cursor + source-node ring. */
.zm-canvas.is-relation-mode {
  cursor: crosshair;
}
.zm-node.is-relation-source {
  box-shadow: 0 0 0 2px #3b82f6, 0 0 0 5px rgba(59, 130, 246, 0.25);
}
/* Drop target highlight while dragging an endpoint handle over
 * another node (re-attach). */
.zm-node.is-relation-target {
  box-shadow: 0 0 0 2px #22c55e, 0 0 0 5px rgba(34, 197, 94, 0.25);
}
/* Floating label editor — world coords inside .zm-world. */
.zm-relation-label-input {
  position: absolute;
  transform: translate(-50%, -110%);
  min-width: 72px;
  padding: 2px 8px;
  font-size: 12px;
  line-height: 1.5;
  border: 1px solid #3b82f6;
  border-radius: 4px;
  outline: none;
  background: #ffffff;
  color: #334155;
  text-align: center;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.12);
  z-index: 5;
}

/* Inline note editor removed in commit 0ec… — the note editor
 * now lives in the right-side drawer (NotePanel.vue).  Keep
 * the section header commented for archaeology. */

/* Debug overlay: draws a small "1./2./3." label on every node
 * showing its position in its parent's children array.  Hidden by
 * default — enable with `?debug=order` in the URL. */
.zm-order-badge {
  display: inline-block;
  margin-left: 6px;
  padding: 0 5px;
  font-size: 10px;
  font-weight: 600;
  line-height: 16px;
  color: #475569;
  background: #e2e8f0;
  border-radius: 3px;
  font-variant-numeric: tabular-nums;
  pointer-events: none;
  user-select: none;
  vertical-align: middle;
}
/* Canvas action FAB -- top-right preview toggle.  Always visible by
 * default so the npm package ships with a discoverable, ready-to-use
 * UI.  Hidden when the consumer passes hideCanvasActions.
 *
 * Styled to match the bottom toolbar (rounded pill, soft shadow,
 * monoline icon).  Position is relative to the .zm-canvas wrapper
 * (which is the offset parent) so the button tracks the canvas
 * regardless of panning / scaling.
 */
.zm-canvas-fab {
  position: absolute;
  width: 34px;
  height: 34px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: #ffffff;
  border: 1px solid #e8eaed;
  border-radius: 999px;
  box-shadow: 0 2px 8px rgba(15, 23, 42, 0.06), 0 1px 2px rgba(15, 23, 42, 0.04);
  color: #475569;
  cursor: pointer;
  z-index: 11;
  opacity: 0;
  pointer-events: none;
  transform: translateY(4px);
  transition: opacity 0.18s ease, transform 0.18s ease, background 0.1s, color 0.1s, box-shadow 0.12s;
}
.zm-canvas-fab.is-visible {
  opacity: 1;
  pointer-events: auto;
  transform: translateY(0);
}
.zm-canvas-fab:hover {
  background: #f8fafc;
  color: #1e293b;
  box-shadow: 0 4px 16px rgba(15, 23, 42, 0.1), 0 1px 4px rgba(15, 23, 42, 0.06);
}
.zm-canvas-fab:active {
  transform: scale(0.94);
}
.zm-canvas-fab-preview {
  top: 16px;
  right: 16px;
}

.zm-toolbar {
  position: absolute;
  bottom: 16px;
  left: 50%;
  transform: translateX(-50%);
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 7px 12px;
  background: rgba(255, 255, 255, 0.92);
  backdrop-filter: blur(12px) saturate(180%);
  -webkit-backdrop-filter: blur(12px) saturate(180%);
  border: 1px solid rgba(226, 232, 240, 0.6);
  border-radius: 999px;
  box-shadow: 0 4px 20px rgba(15, 23, 42, 0.06), 0 1px 3px rgba(15, 23, 42, 0.04);
  z-index: 10;
  transition: opacity 0.18s ease, transform 0.18s ease;
}
/* In preview mode the toolbar is hidden by default and fades in
   on canvas hover.  We also nudge it down a bit so the entrance
   is a small slide, not a hard pop.  Pointer-events follow
   opacity so the invisible toolbar never intercepts clicks. */
.zm-toolbar.is-preview-only {
  opacity: 0;
  pointer-events: none;
  transform: translateX(-50%) translateY(8px);
}
.zm-toolbar.is-preview-only.is-hovered {
  opacity: 1;
  pointer-events: auto;
  transform: translateX(-50%) translateY(0);
}
.zm-tb-btn {
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  border-radius: 8px;
  cursor: pointer;
  color: #475569;
  transition: background 0.12s, color 0.12s;
}
.zm-tb-btn:hover {
  background: #f1f5f9;
  color: #0f172a;
}
.zm-tb-btn img {
  /* The bundled SVGs use a hardcoded mid-grey fill.  Tint
   * them toward the active text color so the icon visibly
   * responds to the parent button's hover state. */
  filter: invert(20%) sepia(15%) saturate(500%) hue-rotate(180deg);
  transition: filter 0.1s;
}
.zm-tb-btn:hover img {
  filter: invert(15%) sepia(30%) saturate(800%) hue-rotate(180deg);
}
.zm-tb-btn.active {
  background: var(--zm-tb-active, #fff7ed);
  color: var(--zm-tb-active-fg, #c2410c);
}
.zm-tb-divider {
  width: 1px;
  height: 18px;
  background: rgba(226, 232, 240, 0.7);
  margin: 0 4px;
}
.zm-tb-tip {
font-size: 12px;
color: #64748b;
min-width: 38px;
text-align: center;
}
.zm-tb-zoom {
cursor: pointer;
user-select: none;
}
.zm-tb-zoom:hover {
color: #3b82f6;
}

/* ── Search highlight / dim ──────────────────────────
 * Matching nodes get an orange outline; the current match
 * gets a thicker, brighter outline.  Non-matching nodes
 * dim to 35% opacity so the eye is drawn to hits. */
.zm-node.is-search-hit {
  outline: 2px solid #f59e0b;
  outline-offset: 2px;
  z-index: 3;
}
.zm-node.is-search-current {
  outline: 3px solid #f97316;
  outline-offset: 3px;
  z-index: 4;
  box-shadow: 0 0 0 4px rgba(249, 115, 22, 0.15);
}
.zm-node.is-search-dimmed {
  opacity: 0.35;
}

/* ── Markers ─────────────────────────────────────────
 * Small 14×14 icons sitting to the LEFT of the text label.
 * The container is a flex row so markers line up horizontally
 * with a 2px gap.  pointer-events: none so clicks fall
 * through to the node. */
.zm-node-markers {
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
  pointer-events: none;
}
.zm-node-marker {
  display: inline-flex;
  width: 14px;
  height: 14px;
  flex-shrink: 0;
}
.zm-node-marker svg {
  display: block;
  width: 14px;
  height: 14px;
}

/* ── Tags ────────────────────────────────────────────
 * A row of small colored pills below the node title.
 * Each pill's bg/border/text color is set inline via
 * tagColor().  The row wraps if it overflows the node
 * width. */
.zm-node-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 3px;
  justify-content: center;
  margin-top: 3px;
  max-width: 100%;
  overflow: hidden;
}
.zm-node-tag {
  display: inline-block;
  padding: 1px 6px;
  border-radius: 999px;
  font-size: 10px;
  line-height: 1.4;
  font-weight: 500;
  white-space: nowrap;
  pointer-events: none;
}
</style>
