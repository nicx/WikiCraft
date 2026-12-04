import { Extension } from '@tiptap/core'
import { Plugin, PluginKey, type EditorState } from '@tiptap/pm/state'
import { Decoration, DecorationSet } from '@tiptap/pm/view'
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey } from '@tiptap/y-tiptap'
import { createRelativePositionFromJSON, relativePositionToJSON } from 'yjs'
import type { Comment, InlineComment } from '../api'

export function anchorSelection(state: EditorState): InlineComment | null {
  const sync = ySyncPluginKey.getState(state)
  const { from, to } = state.selection
  const text = state.doc.textBetween(from, to, ' ').trim()
  if (!sync || !text) return null
  const relative = (pos: number) => relativePositionToJSON(absolutePositionToRelativePosition(pos, sync.type, sync.binding.mapping))
  return { text, anchor: { from: relative(from), to: relative(to) } }
}

function decorations(state: EditorState, comments: Comment[]) {
  const sync = ySyncPluginKey.getState(state)
  const anchored: Decoration[] = []
  const legacy = new Map<string, Comment>()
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
    if (!sync) continue
    try {
      const absolute = (position: unknown) => relativePositionToAbsolutePosition(sync.doc, sync.type, createRelativePositionFromJSON(position), sync.binding.mapping)
      const from = absolute(anchor.from)
      const to = absolute(anchor.to)
      if (from !== null && to !== null && from < to && to <= state.doc.content.size) highlight(from, to, comment)
    } catch {
      // An invalid or unavailable anchor leaves a readable quote in the thread.
    }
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
