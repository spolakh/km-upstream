import { useContext, useMemo } from 'react'
import { PropertyDisplayScopeContext } from '@/context/propertyDisplay'
import type { PropertyDisplayScopeLevels } from '@/data/propertyDisplayMode'
import type { MouseEvent, RefObject, TouchEvent } from 'react'
import {
  BLOCK_SHELL_ATTRIBUTE,
  blockContentSurfacePropsFacet,
  blockPointerDepsFrom,
  blockShellDecoratorsFacet,
  elementOf,
  isInteractiveContentEvent,
  isSelectionClick,
  ownsGestureTarget,
  type BlockContentSurfaceContribution,
  type BlockResolveContext,
  type BlockShellDecoratorContribution,
  type BlockShellDecoratorProps,
  type BlockShellState,
  ShortcutActivationContribution,
  shortcutSurfaceActivationsFacet,
} from '@/extensions/blockInteraction.js'
import { editorAutocompleteExtension } from './autocomplete.js'
import { AppExtension } from '@/facets/facet.js'
import { actionsFacet } from '@/extensions/core.js'
import { ActionContextTypes } from '@/shortcuts/types.js'
import { dispatchPointerAction, type PointerGestureEvent } from '@/shortcuts/pointerAction.js'
import {
  extendBlockSelectionAction,
  toggleBlockSelectionAction,
} from '@/extensions/blockSelectionAction.js'
import { blockFocusShellDecorator } from '@/extensions/BlockFocusShellDecorator.js'
import { blockPasteShellDecorator } from './BlockPasteShellDecorator.js'
import { systemToggle } from '@/facets/togglable.js'

export const codeMirrorEditModeActivation: ShortcutActivationContribution = context => {
  if (context.surface !== 'codemirror' || !context.editorView) return null
  const renderScopeId = typeof context.blockContext?.renderScopeId === 'string'
    ? context.blockContext.renderScopeId
    : undefined

  return [{
    context: ActionContextTypes.EDIT_MODE_CM,
    dependencies: {
      block: context.block,
      editorView: context.editorView,
      disableBlockSplit: context.blockContext?.disableBlockSplit,
      ...(renderScopeId ? {renderScopeId} : {}),
    },
  }]
}

const isBlockSelectionGesture = (event: MouseEvent<HTMLElement>): boolean =>
  isSelectionClick(event) && !isInteractiveContentEvent(event)

/** Is the click in the area holding the rows nested in a block, rather than on
 *  the block? That area starts at the first visible nested row. The largest box
 *  around the content with no nested row in it is still the block's, since a
 *  layout may put the rows beside the content (a table row's cells). Rows drawn
 *  inside the content are the content's. */
const isClickAmongNestedRows = (event: MouseEvent<HTMLElement>, content: HTMLElement | null): boolean => {
  const firstRowNestedIn = (element: Element) =>
    Array.from(element.querySelectorAll(`[${BLOCK_SHELL_ATTRIBUTE}]`))
      .find(row => !content?.contains(row) && row.getClientRects().length > 0)
  const firstRow = firstRowNestedIn(event.currentTarget)
  if (!firstRow) return false
  let own: Element | null = content
  while (own?.parentElement && !firstRowNestedIn(own.parentElement)) own = own.parentElement
  if (own?.contains(elementOf(event.target))) return false
  return event.clientY >= firstRow.getBoundingClientRect().top
}

export const createBlockSelectionShellState = (
  resolveContext: BlockResolveContext,
  state: BlockShellState,
  contentRef: RefObject<HTMLElement | null>,
  propertyDisplay?: PropertyDisplayScopeLevels,
): BlockShellState => ({
  shellProps: {
    ...state.shellProps,
    onMouseDownCapture: event => {
      if (isBlockSelectionGesture(event)) {
        // Suppress the browser's native text-selection drag a modifier-click
        // would otherwise start before the click resolves. (click-phase
        // pointer actions are too late for this; it stays a mousedown concern.)
        event.preventDefault()
        return
      }
      state.shellProps.onMouseDownCapture?.(event)
    },
    onClick: event => {
      // A shell encloses its descendants' rows, so a click none of them claimed
      // (the space beside or below them) lands here without being about this
      // block. Stopped, not just ignored: the ancestors' shells enclose it too.
      if (!isInteractiveContentEvent(event) && isClickAmongNestedRows(event, contentRef.current)) {
        event.stopPropagation()
        return
      }
      // Every block pointer gesture resolves through one dispatch: shift-click →
      // extend selection, ctrl/cmd-click → toggle, plain click → edit/focus. The
      // block-pointer context's pointerTargetFilter keeps interactive descendants
      // native (no candidate matches). Fall back to any residual facet click
      // handler only when nothing claims the gesture.
      if (!dispatchPointerAction(event, blockPointerDepsFrom(resolveContext, event.currentTarget, propertyDisplay))) {
        state.shellProps.onClick?.(event)
      }
    },
  },
  shortcutSurfaceOptions: state.shortcutSurfaceOptions,
})

export function BlockSelectionShellDecorator({
  resolveContext,
  contentRef,
  state,
  children,
}: BlockShellDecoratorProps) {
  const propertyDisplay = useContext(PropertyDisplayScopeContext)
  const nextState = useMemo(
    () => createBlockSelectionShellState(resolveContext, state, contentRef, propertyDisplay),
    [resolveContext, state, contentRef, propertyDisplay],
  )

  return children(nextState)
}

export const blockSelectionShellDecorator: BlockShellDecoratorContribution = () =>
  BlockSelectionShellDecorator

type ContentTouchStart = { x: number; y: number; time: number }

// Per-block touch origin, kept between touchstart and touchend so a tap can be
// told apart from a drag/scroll. Module-level because the surface contribution
// is re-derived per render; keyed by block id, cleared on every touchend.
const contentTouchStarts = new Map<string, ContentTouchStart>()

const TAP_MOVE_PX = 10
const TAP_MAX_MS = 300

const isTap = (start: ContentTouchStart, end: ContentTouchStart): boolean =>
  Math.abs(end.x - start.x) <= TAP_MOVE_PX &&
  Math.abs(end.y - start.y) <= TAP_MOVE_PX &&
  (end.time - start.time) <= TAP_MAX_MS

/**
 * Core pointer-gesture recognition on a block's CONTENT surface: routes a
 * pointerdown-phase mouse gesture and a touch tap through the same pointer
 * dispatch the shell uses for clicks, with the block's deps supplied. The
 * surface only RECOGNISES and routes; what a gesture DOES is a bound
 * `block-pointer` action (e.g. vim's double-click/tap-to-edit), so an unbound
 * gesture is a no-op.
 *
 * Lives on the content surface, not the shell, so it never fires for the
 * bullet, controls, or properties chrome — only the block's own content — and
 * the context's `pointerTargetFilter` keeps it off interactive descendants and
 * the CodeMirror editor while editing (where a double-click should select a
 * word natively).
 *
 * Each branch recognises a discrete gesture, then routes it. A multi-click
 * (`detail >= 2`) is the mouse gesture worth routing at the pointerdown phase —
 * the action's binding picks the exact count (`detail: 2` for double-click),
 * and binding at pointerdown (not `click`) lets the dispatch's preventDefault
 * beat native word-selection. A single press isn't a gesture, so it's left for
 * the shell's click. Touch has no single "tap" event, so the tap is recognised
 * here (movement/duration thresholds) before routing.
 */
export const blockContentPointerGestures: BlockContentSurfaceContribution = context => {
  const dispatchGesture = (event: PointerGestureEvent): void => {
    dispatchPointerAction(event, blockPointerDepsFrom(context, event.currentTarget))
  }

  /** Events on a nested block's surface belong to that block, not to us (see
   *  `ownsGestureTarget`). Load-bearing for the CAPTURE handler in particular:
   *  capture runs outer → inner, so a container would claim a nested block's
   *  double-click before that block ever saw it.
   *
   *  For touch it is asked ONCE, at `touchstart`. Every event of a touch
   *  sequence is dispatched to the element the touch STARTED on, so a second
   *  check at `touchend` would re-read the same target — a foreign sequence is
   *  already dropped by never recording its start. */
  const isOurs = (event: {currentTarget: HTMLElement; target: EventTarget | null}): boolean =>
    ownsGestureTarget(event.currentTarget, event.target)

  return {
    onMouseDownCapture: (event: MouseEvent<HTMLDivElement>) => {
      if (!isOurs(event)) return
      // A shell-level selection gesture already preventDefaulted (capture runs
      // shell → content), so skip it here rather than double-routing.
      if (event.defaultPrevented) return
      // Only multi-clicks are pointerdown gestures; a single press is the
      // shell's click to resolve, not a gesture to route.
      if (event.detail < 2) return
      dispatchGesture(event)
    },
    onTouchStart: (event: TouchEvent<HTMLDivElement>) => {
      if (!isOurs(event)) return
      // A second finger makes the whole touch something other than a tap.
      if (event.touches.length > 1) {
        contentTouchStarts.delete(context.block.id)
        return
      }
      const touch = event.touches[0]
      if (!touch) return
      contentTouchStarts.set(context.block.id, {
        x: touch.clientX,
        y: touch.clientY,
        time: Date.now(),
      })
    },
    onTouchEnd: (event: TouchEvent<HTMLDivElement>) => {
      const start = contentTouchStarts.get(context.block.id)
      contentTouchStarts.delete(context.block.id)
      const touch = event.changedTouches[0]
      if (!start || !touch) return
      if (!isTap(start, {x: touch.clientX, y: touch.clientY, time: Date.now()})) return
      dispatchGesture(event)
    },
  }
}

export const defaultEditorInteractionExtension: AppExtension = systemToggle({
  id: 'system:default-editor-interactions',
  name: 'Default editor interactions',
  description: 'Baseline block-interaction handlers (click-to-edit, selection, focus transitions).',
  essential: true,
}).of([
  blockShellDecoratorsFacet.of(blockSelectionShellDecorator, {source: 'default-block-selection'}),
  blockShellDecoratorsFacet.of(blockPasteShellDecorator, {source: 'default-block-paste'}),
  blockShellDecoratorsFacet.of(blockFocusShellDecorator, {
    precedence: 1000,
    source: 'default-block-focus',
  }),
  // Content-surface pointer gestures the shell click can't see — pointerdown
  // (double-click) and touch tap — dispatched through the same pointer path.
  blockContentSurfacePropsFacet.of(blockContentPointerGestures, {
    source: 'default-content-gestures',
  }),
  shortcutSurfaceActivationsFacet.of(codeMirrorEditModeActivation, {
    source: 'codemirror-edit-mode',
  }),
  // Block selection as pointer-bound actions — shift-click extends (spatial
  // navigation decorates it via ActionTransform for visible-DOM-order ranges),
  // ctrl/cmd-click toggles. Both replace the structural handleBlockSelectionClick.
  actionsFacet.of(extendBlockSelectionAction, {source: 'default-block-selection'}),
  actionsFacet.of(toggleBlockSelectionAction, {source: 'default-block-selection'}),
  editorAutocompleteExtension,
])
