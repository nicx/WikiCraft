// Lists in several table cells at once. With cells selected (a CellSelection), the list buttons
// and shortcuts turn the content of every selected cell into its own list, or back into
// paragraphs when every selected cell already is that list. The lists' own commands work on one
// range of text, so on a cell selection they only reached one of the cells.

import { Extension } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { TextSelection } from '@tiptap/pm/state'
import { CellSelection } from '@tiptap/pm/tables'

export type ListType = 'bulletList' | 'orderedList' | 'taskList'

const ITEM: Record<ListType, string> = { bulletList: 'listItem', orderedList: 'listItem', taskList: 'taskItem' }

declare module '@tiptap/core' {
  interface Commands<ReturnType> {
    cellLists: {
      /** Toggles the list in every selected cell; false when no cells are selected. */
      toggleCellLists: (type: ListType) => ReturnType
    }
  }
}

/** The cell holds nothing but lists of this type. */
function isList(cell: PMNode, type: ListType) {
  let all = cell.childCount > 0
  cell.forEach((child) => {
    if (child.type.name !== type) all = false
  })
  return all
}

export const CellLists = Extension.create({
  name: 'cellLists',
  // before the lists' own shortcuts
  priority: 110,

  addCommands() {
    return {
      toggleCellLists:
        (type: ListType) =>
        ({ tr, dispatch, chain }) => {
          const sel = tr.selection
          if (!(sel instanceof CellSelection)) return false
          if (!dispatch) return true
          const cells: { pos: number; node: PMNode }[] = []
          sel.forEachCell((node, pos) => cells.push({ pos, node }))
          const off = cells.every((c) => isList(c.node, type))
          const anchor = sel.$anchorCell.pos
          const head = sel.$headCell.pos
          // the last cell first: a change inside a cell doesn't move the cells before it
          cells.sort((a, b) => b.pos - a.pos)
          for (const { pos, node } of cells) {
            if (!off && isList(node, type)) continue
            // a chain: each of its commands sees the selection set before it
            chain()
              .command(() => {
                tr.setSelection(TextSelection.between(tr.doc.resolve(pos + 1), tr.doc.resolve(pos + node.nodeSize - 1)))
                return true
              })
              .toggleList(type, ITEM[type])
              .run()
          }
          tr.setSelection(CellSelection.create(tr.doc, tr.mapping.map(anchor), tr.mapping.map(head)))
          return true
        },
    }
  },

  addKeyboardShortcuts() {
    return {
      'Mod-Shift-8': () => this.editor.commands.toggleCellLists('bulletList'),
      'Mod-Shift-7': () => this.editor.commands.toggleCellLists('orderedList'),
      'Mod-Shift-9': () => this.editor.commands.toggleCellLists('taskList'),
    }
  },
})
