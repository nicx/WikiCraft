import { Extension } from '@tiptap/core'
import type { Node as PmNode } from '@tiptap/pm/model'
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap'
import { createAbsolutePositionFromRelativePosition, createRelativePositionFromJSON, relativePositionToJSON, type AbstractType, type Doc, type RelativePosition } from 'yjs'
import type { Comment, InlineComment } from '../api'

/** Characters of text kept before and after a quote to tell repeated phrases apart. */
const CONTEXT = 32

/** The page's text with the document position of every character (blocks are separated by a
 *  space, as in the quote shown in the thread). */
interface FlatText {
  text: string
  pos: number[]
}

function flatten(doc: PmNode): FlatText {
  let text = ''
  const pos: number[] = []
  doc.descendants((node, at) => {
    if (node.isText) {
      text += node.text
      for (let i = 0; i < node.text!.length; i++) pos.push(at + i)
    } else if (node.isTextblock && text && !text.endsWith(' ')) {
      text += ' '
      pos.push(at)
    }
  })
  return { text, pos }
}

/** Index of the first character at or after a document position. */
function charIndex(flat: FlatText, position: number) {
  let lo = 0
  let hi = flat.pos.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (flat.pos[mid] < position) lo = mid + 1
    else hi = mid
  }
  return lo
}

export function anchorSelection(state: EditorState): InlineComment | null {
  const sync = ySyncPluginKey.getState(state)
  const { from, to } = state.selection
  const text = state.doc.textBetween(from, to, ' ').trim()
  if (!sync || !text) return null
  const relative = (pos: number) => relativePositionToJSON(absolutePositionToRelativePosition(pos, sync.type, sync.binding.mapping))
  // the quoted text with some context: finds the passage again when the relative positions
  // no longer resolve (the server rewrites the whole document on REST edits, version restores
  // and task ticks from outside the editor; copies and restored backups get a new document)
  const flat = flatten(state.doc)
  let start = charIndex(flat, from)
  let end = charIndex(flat, to)
  while (start < end && /\s/.test(flat.text[start])) start++
  while (end > start && /\s/.test(flat.text[end - 1])) end--
  return {
    text,
    anchor: {
      from: relative(from),
      to: relative(to),
      exact: flat.text.slice(start, end),
      prefix: flat.text.slice(Math.max(0, start - CONTEXT), start),
      suffix: flat.text.slice(end, end + CONTEXT),
    },
  }
}

/** Whether a relative position still points into the live document: after a rewrite the
 *  content it referred to is deleted (and would resolve to a meaningless place). */
function live(doc: Doc, position: RelativePosition) {
  const absolute = createAbsolutePositionFromRelativePosition(position, doc)
  if (!absolute) return false
  for (let type: AbstractType<unknown> = absolute.type; type._item; type = type._item.parent as AbstractType<unknown>) {
    if (type._item.deleted) return false
  }
  return true
}

function sharedLength(a: string, b: string, fromEnd: boolean) {
  let n = 0
  while (n < a.length && n < b.length && (fromEnd ? a[a.length - 1 - n] === b[b.length - 1 - n] : a[n] === b[n])) n++
  return n
}

/** Where the quoted text is now: the occurrence whose surroundings match best. */
function findQuote(flat: FlatText, quote: { exact: string; prefix?: string; suffix?: string }): [number, number] | null {
  const { exact, prefix = '', suffix = '' } = quote
  let best = -1
  let bestScore = -1
  for (let i = flat.text.indexOf(exact), n = 0; i !== -1 && n < 1000; i = flat.text.indexOf(exact, i + 1), n++) {
    const score = sharedLength(flat.text.slice(Math.max(0, i - prefix.length), i), prefix, true) + sharedLength(flat.text.slice(i + exact.length, i + exact.length + suffix.length), suffix, false)
    if (score > bestScore) {
      best = i
      bestScore = score
    }
  }
  return best < 0 ? null : [flat.pos[best], flat.pos[best + exact.length - 1] + 1]
}

function decorations(state: EditorState, comments: Comment[]) {
  const sync = ySyncPluginKey.getState(state)
  const anchored: Decoration[] = []
  const legacy = new Map<string, Comment>()
  let flat: FlatText | undefined
  const highlight = (from: number, to: number, comment: Comment) => {
    anchored.push(Decoration.inline(from, to, {
      class: comment.resolvedAt ? 'inline-comment resolved' : 'inline-comment',
      'data-inline-comment': comment.id,
    }))
  }
  for (const comment of comments) {
    if (comment.parentId || !comment.inline) continue
    const { anchor } = comment.inline
    if (!anchor) {
      legacy.set(comment.id, comment)
      continue
    }
    let range: [number, number] | null = null
    if (sync) {
      try {
        const from = createRelativePositionFromJSON(anchor.from)
        const to = createRelativePositionFromJSON(anchor.to)
        if (live(sync.doc, from) && live(sync.doc, to)) {
          const absolute = (position: RelativePosition) => relativePositionToAbsolutePosition(sync.doc, sync.type, position, sync.binding.mapping)
          const start = absolute(from)
          const end = absolute(to)
          if (start !== null && end !== null && start < end && end <= state.doc.content.size) range = [start, end]
        }
      } catch {
        // an invalid anchor: try the quote
      }
    }
    if (!range && anchor.exact) range = findQuote((flat ??= flatten(state.doc)), { exact: anchor.exact, prefix: anchor.prefix, suffix: anchor.suffix })
    // without either, the thread still shows the quoted text
    if (range) highlight(range[0], range[1], comment)
  }
  if (legacy.size) state.doc.descendants((node, pos) => {
    if (!node.isInline) return
    for (const mark of node.marks) {
      const comment = mark.type.name === 'comment' && legacy.get(mark.attrs.commentId)
      if (comment) highlight(pos, pos + node.nodeSize, comment)
    }
  })
  return DecorationSet.create(state.doc, anchored)
}

interface InlineCommentState {
  comments: Comment[]
  decorations: DecorationSet
}

export const inlineCommentsKey = new PluginKey<InlineCommentState>('inlineComments')

export const InlineComments = Extension.create({
  name: 'inlineComments',
  addProseMirrorPlugins() {
    return [new Plugin<InlineCommentState>({
      key: inlineCommentsKey,
      state: {
        init: () => ({ comments: [], decorations: DecorationSet.empty }),
        apply(tr, previous, _old, state) {
          const updated = tr.getMeta(inlineCommentsKey) as Comment[] | undefined
          const comments = updated ?? previous.comments
          if (updated || (tr.docChanged && tr.getMeta(ySyncPluginKey))) {
            return { comments, decorations: decorations(state, comments) }
          }
          // Local transactions reach the Yjs binding after the plugin state is applied.
          return tr.docChanged ? { comments, decorations: previous.decorations.map(tr.mapping, state.doc) } : previous
        },
      },
      props: {
        decorations: (state) => inlineCommentsKey.getState(state)?.decorations,
      },
    })]
  },
})
