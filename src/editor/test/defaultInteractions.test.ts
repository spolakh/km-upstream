// @vitest-environment happy-dom
import type { MouseEvent, RefObject, TouchEvent } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Block } from '@/data/block'
import type { Repo } from '@/data/repo'
import type {
  BlockContentSurfaceProps,
  BlockInteractionContext,
  BlockResolveContext,
  BlockShellState,
} from '@/extensions/blockInteraction'
import {
  blockContentPointerGestures,
  createBlockSelectionShellState,
} from '../defaultInteractions'
import { dispatchPointerAction } from '@/shortcuts/pointerAction'

// All block clicks route through the unified pointer dispatcher; mock it so
// these unit tests don't need a mounted coordinator. Returning true = "a
// pointer-bound action handled it"; false exercises the facet fallback branch.
// (Interactive-target exclusion now lives on the block-pointer context's
// pointerTargetFilter — exercised in HotkeyReconciler's dispatch tests, not at
// the shell, which dispatches uniformly.)
vi.mock('@/shortcuts/pointerAction', () => ({
  dispatchPointerAction: vi.fn(() => true),
}))

const mockDispatchPointerAction = vi.mocked(dispatchPointerAction)

const context = {
  block: {id: 'block-1'} as Block,
  repo: {} as Repo,
  uiStateBlock: {} as Block,
  types: [],
  topLevelBlockId: 'root',
  inFocus: true,
  inEditMode: false,
  isSelected: false,
  isTopLevel: false,
  contentRenderers: [],
} satisfies BlockInteractionContext

const selectionMouseEvent = (
  target: EventTarget,
  modifiers: Pick<MouseEvent, 'ctrlKey' | 'metaKey' | 'shiftKey'>,
) => ({
  target,
  currentTarget: document.createElement('div'),
  preventDefault: vi.fn(),
  stopPropagation: vi.fn(),
  ...modifiers,
}) as unknown as MouseEvent<HTMLDivElement>

const shellState = (
  overrides: Partial<BlockShellState['shellProps']> = {},
): BlockShellState => ({
  shellProps: {
    'data-block-shell': 'true',
    'data-block-id': context.block.id,
    'data-editing': 'false',
    tabIndex: 0,
    ref: {current: null} as RefObject<HTMLDivElement | null>,
    ...overrides,
  },
  shortcutSurfaceOptions: {},
})

describe('default editor interactions', () => {
  beforeEach(() => {
    mockDispatchPointerAction.mockClear()
    mockDispatchPointerAction.mockReturnValue(true)
  })

  it('prevents native text selection when a block selection gesture starts on the shell', () => {
    const target = document.createElement('span')
    const event = selectionMouseEvent(target, {
      ctrlKey: false,
      metaKey: false,
      shiftKey: true,
    })
    const nextState = createBlockSelectionShellState(context, shellState(), {current: null})

    nextState.shellProps.onMouseDownCapture?.(event)

    expect(event.preventDefault).toHaveBeenCalledTimes(1)
    expect(event.stopPropagation).not.toHaveBeenCalled()
  })

  it('leaves interactive descendants to their native mouse handling on mousedown', () => {
    const button = document.createElement('button')
    const target = document.createElement('span')
    button.appendChild(target)
    const event = selectionMouseEvent(target, {
      ctrlKey: false,
      metaKey: false,
      shiftKey: true,
    })
    const nextState = createBlockSelectionShellState(context, shellState(), {current: null})

    nextState.shellProps.onMouseDownCapture?.(event)

    expect(event.preventDefault).not.toHaveBeenCalled()
  })

  it('routes a click through the pointer dispatcher with the clicked block supplied', () => {
    const pluginClick = vi.fn()
    const target = document.createElement('span')
    const event = selectionMouseEvent(target, {
      ctrlKey: false,
      metaKey: false,
      shiftKey: true,
    })
    const nextState = createBlockSelectionShellState(context, shellState({onClick: pluginClick}), {current: null})

    nextState.shellProps.onClick?.(event)

    expect(mockDispatchPointerAction).toHaveBeenCalledTimes(1)
    const [dispatchedEvent, supplied] = mockDispatchPointerAction.mock.calls[0]!
    expect(dispatchedEvent).toBe(event)
    expect(supplied).toMatchObject({
      block: context.block,
      uiStateBlock: context.uiStateBlock,
      targetElement: event.currentTarget,
    })
    // A handled gesture never reaches the residual plugin click handler.
    expect(pluginClick).not.toHaveBeenCalled()
  })

  it('dispatches plain and modifier clicks uniformly (no shell-level branching)', () => {
    // shift (extend), ctrl/cmd (toggle), and plain (edit/focus) all resolve
    // through the same dispatch — the shell no longer special-cases by modifier.
    const nextState = createBlockSelectionShellState(context, shellState(), {current: null})
    for (const modifiers of [
      {ctrlKey: false, metaKey: false, shiftKey: true},
      {ctrlKey: true, metaKey: false, shiftKey: false},
      {ctrlKey: false, metaKey: false, shiftKey: false},
    ]) {
      mockDispatchPointerAction.mockClear()
      nextState.shellProps.onClick?.(selectionMouseEvent(document.createElement('span'), modifiers))
      expect(mockDispatchPointerAction).toHaveBeenCalledTimes(1)
    }
  })

  it('supplies scope + render-scope deps derived from a nested surface context', () => {
    // The deps the pointer actions consume — scopeRootId, scopeRootForcesOpen
    // (= !isNestedSurface), renderScopeId — must be forwarded faithfully, not
    // just block/uiStateBlock/targetElement.
    const nestedContext = {
      ...context,
      scopeRootId: 'scope-root',
      blockContext: {isNestedSurface: true, renderScopeId: 'scope-z'},
    } as unknown as BlockInteractionContext
    const target = document.createElement('span')
    const event = selectionMouseEvent(target, {
      ctrlKey: false,
      metaKey: false,
      shiftKey: true,
    })
    const nextState = createBlockSelectionShellState(nestedContext, shellState(), {current: null})

    nextState.shellProps.onClick?.(event)

    const [, supplied] = mockDispatchPointerAction.mock.calls[0]!
    expect(supplied).toMatchObject({
      scopeRootId: 'scope-root',
      scopeRootForcesOpen: false,
      renderScopeId: 'scope-z',
    })
  })

  it('falls back to the plugin click handler when no pointer action claims the click', () => {
    mockDispatchPointerAction.mockReturnValue(false)
    const pluginClick = vi.fn()
    const target = document.createElement('span')
    const event = selectionMouseEvent(target, {
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
    })
    const nextState = createBlockSelectionShellState(context, shellState({onClick: pluginClick}), {current: null})

    nextState.shellProps.onClick?.(event)

    expect(mockDispatchPointerAction).toHaveBeenCalledTimes(1)
    expect(pluginClick).toHaveBeenCalledWith(event)
  })
})

describe('a click among a block\'s nested rows', () => {
  beforeEach(() => {
    mockDispatchPointerAction.mockClear()
    mockDispatchPointerAction.mockReturnValue(true)
  })

  /** A shell whose content sits in a column of its own and draws a row itself,
   *  then a hidden row and (unless `leaf`) a row at y 30 beside that column. */
  const clickAt = (selector: string, clientY: number, {leaf = false, shiftKey = false} = {}) => {
    const shell = document.createElement('div')
    shell.innerHTML = `
      <div class="column"><div class="content"><span></span><div data-block-shell="true" data-top="5"></div></div></div>
      <div class="children"><button></button>
        <div data-block-shell="true"></div>
        ${leaf ? '' : '<div data-block-shell="true" data-top="30"></div>'}
      </div>`
    for (const row of shell.querySelectorAll<HTMLElement>('[data-block-shell]')) {
      const rects = row.dataset.top ? [new DOMRect(0, Number(row.dataset.top), 100, 20)] : []
      row.getClientRects = () => rects as unknown as DOMRectList
      row.getBoundingClientRect = () => rects[0] ?? new DOMRect()
    }
    const pluginClick = vi.fn()
    const event = {
      ...selectionMouseEvent(
        selector === 'shell' ? shell : shell.querySelector(selector)!,
        {ctrlKey: false, metaKey: false, shiftKey},
      ),
      currentTarget: shell,
      clientY,
    }
    const contentRef = {current: shell.querySelector<HTMLElement>('.content')}
    createBlockSelectionShellState(context, shellState({onClick: pluginClick}), contentRef).shellProps.onClick?.(event)
    return {event, pluginClick}
  }

  it.each([{shiftKey: false}, {shiftKey: true}])('reaches neither the block nor an ancestor (%o)', modifiers => {
    const {event, pluginClick} = clickAt('.children', 60, modifiers)
    expect(mockDispatchPointerAction).not.toHaveBeenCalled()
    expect(pluginClick).not.toHaveBeenCalled()
    expect(event.stopPropagation).toHaveBeenCalledTimes(1)
  })

  it.each([
    {where: 'the content, level with the rows', selector: '.content span', y: 60},
    {where: 'the content\'s own column, level with the rows', selector: '.column', y: 60},
    {where: 'the space above the first visible row', selector: 'shell', y: 29},
  ])('does not include $where', ({selector, y}) => {
    clickAt(selector, y)
    expect(mockDispatchPointerAction).toHaveBeenCalledTimes(1)
  })

  it('is not possible in a block with no visible row nested outside its content', () => {
    clickAt('.children', 60, {leaf: true})
    expect(mockDispatchPointerAction).toHaveBeenCalledTimes(1)
  })

  it('still propagates from an interactive descendant', () => {
    const {event} = clickAt('button', 60)
    expect(event.stopPropagation).not.toHaveBeenCalled()
  })
})

describe('blockContentPointerGestures (content-surface pointer gestures)', () => {
  beforeEach(() => {
    mockDispatchPointerAction.mockClear()
    mockDispatchPointerAction.mockReturnValue(true)
  })

  const mouseDown = (overrides: Partial<MouseEvent<HTMLDivElement>> = {}): MouseEvent<HTMLDivElement> => ({
    type: 'mousedown',
    detail: 2,
    defaultPrevented: false,
    currentTarget: document.createElement('div'),
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
    ...overrides,
  }) as unknown as MouseEvent<HTMLDivElement>

  const touchAt = (x: number, y: number): TouchEvent<HTMLDivElement> => ({
    currentTarget: document.createElement('div'),
    touches: [{clientX: x, clientY: y}],
    changedTouches: [{clientX: x, clientY: y}],
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  }) as unknown as TouchEvent<HTMLDivElement>

  const props = () =>
    blockContentPointerGestures(context as BlockResolveContext) as BlockContentSurfaceProps

  it('routes a content mousedown through the pointer dispatcher with the block supplied', () => {
    const event = mouseDown({detail: 2})
    props().onMouseDownCapture?.(event)

    expect(mockDispatchPointerAction).toHaveBeenCalledTimes(1)
    const [dispatchedEvent, supplied] = mockDispatchPointerAction.mock.calls[0]!
    expect(dispatchedEvent).toBe(event)
    expect(supplied).toMatchObject({
      block: context.block,
      uiStateBlock: context.uiStateBlock,
      targetElement: event.currentTarget,
    })
  })

  it('skips a mousedown a shell selection gesture already preventDefaulted', () => {
    props().onMouseDownCapture?.(mouseDown({defaultPrevented: true}))
    expect(mockDispatchPointerAction).not.toHaveBeenCalled()
  })

  it('ignores a single press (only a multi-click is a pointerdown gesture)', () => {
    props().onMouseDownCapture?.(mouseDown({detail: 1}))
    expect(mockDispatchPointerAction).not.toHaveBeenCalled()
  })

  it('routes a tap when touchstart→touchend stays within the tap thresholds', () => {
    const surface = props()
    surface.onTouchStart?.(touchAt(5, 5))
    const end = touchAt(6, 6)
    surface.onTouchEnd?.(end)

    expect(mockDispatchPointerAction).toHaveBeenCalledTimes(1)
    expect(mockDispatchPointerAction.mock.calls[0]![0]).toBe(end)
  })

  it('takes no tap from a touch that had a second finger down', () => {
    // Held finger A, then finger B lands; A lifting soon after is not a tap.
    const surface = props()
    surface.onTouchStart?.(touchAt(5, 5))
    const second = {...touchAt(40, 5), touches: [{clientX: 5, clientY: 5}, {clientX: 40, clientY: 5}]}
    surface.onTouchStart?.(second as unknown as TouchEvent<HTMLDivElement>)
    surface.onTouchEnd?.(touchAt(5, 5))
    expect(mockDispatchPointerAction).not.toHaveBeenCalled()
  })

  it('ignores a touch that moves beyond the tap threshold (a drag, not a tap)', () => {
    const surface = props()
    surface.onTouchStart?.(touchAt(5, 5))
    surface.onTouchEnd?.(touchAt(80, 80))
    expect(mockDispatchPointerAction).not.toHaveBeenCalled()
  })

  // A renderer that fills a block's content slot with real rows (the Readwise
  // review backlog) puts one content surface inside another. Capture runs outer
  // → inner, so without an ownership check the CONTAINER claims a nested
  // block's double-click first and preventDefaults — the nested block never
  // sees it, and the double-click lands on the backlog page.
  describe('a nested block surface', () => {
    const nested = () => {
      const outer = document.createElement('div')
      outer.className = 'block-content'
      const inner = document.createElement('div')
      inner.className = 'block-content'
      const innerText = document.createElement('span')
      inner.appendChild(innerText)
      const ownText = document.createElement('span')
      outer.append(ownText, inner)
      return {outer, innerText, ownText}
    }

    it('leaves a nested surface its own double-click', () => {
      const {outer, innerText} = nested()
      props().onMouseDownCapture?.(mouseDown({currentTarget: outer, target: innerText}))
      expect(mockDispatchPointerAction).not.toHaveBeenCalled()
    })

    it('still claims a double-click on its own content', () => {
      const {outer, ownText} = nested()
      props().onMouseDownCapture?.(mouseDown({currentTarget: outer, target: ownText}))
      expect(mockDispatchPointerAction).toHaveBeenCalledTimes(1)
    })

    // A touch sequence is dispatched to the element it STARTED on, so the
    // ownership question is asked once, at touchstart — which is also the only
    // mixed case that can actually occur.
    const tap = (
      surface: BlockContentSurfaceProps,
      outer: HTMLElement,
      startTarget: EventTarget,
      endTarget: EventTarget,
    ) => {
      const at = (x: number, y: number, target: EventTarget) => ({
        ...touchAt(x, y),
        currentTarget: outer,
        target,
      }) as unknown as TouchEvent<HTMLDivElement>
      surface.onTouchStart?.(at(5, 5, startTarget))
      surface.onTouchEnd?.(at(6, 6, endTarget))
    }

    it('leaves a nested surface its own tap', () => {
      const {outer, innerText} = nested()
      tap(props(), outer, innerText, innerText)
      expect(mockDispatchPointerAction).not.toHaveBeenCalled()
    })

    it('does not take a tap that BEGAN on a nested surface', () => {
      const {outer, innerText, ownText} = nested()
      tap(props(), outer, innerText, ownText)
      expect(mockDispatchPointerAction).not.toHaveBeenCalled()
    })

    it('still takes a tap that stays on its own content', () => {
      const {outer, ownText} = nested()
      tap(props(), outer, ownText, ownText)
      expect(mockDispatchPointerAction).toHaveBeenCalledTimes(1)
    })
  })
})
