import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { test, type TestContext } from 'node:test'
import { setImmediate } from 'node:timers/promises'

type View = (props: any) => Element
type Element = { type: string | symbol | View; props: Record<string, any>; children: Child[] }
type Child = Element | string | number | boolean | null | undefined | Child[]
type Effect = () => (() => void) | void
type Cleanup = Array<() => void>
type Hooks = { state(initial: unknown): unknown; ref(initial: unknown): unknown; memo(value: unknown, deps: unknown[]): unknown; effect(run: Effect, deps: unknown[]): void }
type RequestBody = { endpoint: string; payload: Record<string, unknown> }

const moduleUrl = (source: string) => 'data:text/javascript,' + encodeURIComponent(source)
const reactUrl = moduleUrl(`
  export const runtime = {}
  export const createElement = (type, props, ...children) => ({ type, props: props ?? {}, children })
  export const cloneElement = (node, props) => ({ ...node, props: { ...node.props, ...props } })
  export const Fragment = Symbol('Fragment')
  export class Component {}
  export const useState = initial => runtime.hooks.state(initial)
  export const useRef = initial => runtime.hooks.ref(initial)
  export const useCallback = (value, deps) => runtime.hooks.memo(value, deps)
  export const useEffect = (run, deps) => runtime.hooks.effect(run, deps)
  export const useLayoutEffect = useEffect
`)
const portalUrl = moduleUrl('export const createPortal = node => node')
const primitivesUrl = moduleUrl('export {}')
const { runtime } = await import(reactUrl) as { runtime: { hooks?: Hooks } }
const entry = new URL('../src/client/index.tsx', import.meta.url)
const helpers = new URL('../src/client/ui.ts', import.meta.url).href
let client: Promise<typeof import('../src/client/index.tsx')> | undefined

function loadClient() {
  if (client) return client
  const resolution = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (context.parentURL === entry.href || context.parentURL === helpers) {
        if (specifier === 'react') return { url: reactUrl, shortCircuit: true }
        if (specifier === 'react-dom') return { url: portalUrl, shortCircuit: true }
        if (specifier === '@deepseek-ai/dsh-client-ui-primitives') return { url: primitivesUrl, shortCircuit: true }
      }
      return nextResolve(specifier, context)
    },
    load(resolved, context, nextLoad) {
      if (resolved === entry.href) return { format: 'module-typescript', source: readFileSync(entry, 'utf8'), shortCircuit: true }
      return nextLoad(resolved, context)
    },
  })
  return client = import(entry.href).finally(() => resolution.deregister())
}

function find(child: Child, match: (node: Element) => boolean): Element | undefined {
  if (Array.isArray(child)) {
    for (const next of child) {
      const node = find(next, match)
      if (node) return node
    }
  } else if (child && typeof child === 'object') {
    if (match(child)) return child
    return find(child.children, match)
  }
}

function requireNode(child: Child, match: (node: Element) => boolean): Element {
  const node = find(child, match)
  assert.ok(node, 'expected the dock control to be rendered')
  return node
}

const withClass = (name: string) => (node: Element) => node.props.className === name
const withId = (id: string) => (node: Element) => node.props.id === id
const button = (label: string) => (node: Element) => node.type === 'button' && node.children.includes(label)

function mount(cleanups: Cleanup, element: Element) {
  const slots: Array<{ value?: any; deps?: unknown[]; cleanup?: () => void }> = []
  let currentProps = element.props
  cleanups.push(() => { for (const slot of slots.reverse()) slot.cleanup?.() })
  return (nextProps?: Record<string, any>) => {
    if (nextProps) currentProps = nextProps
    let index = 0
    const effects: Array<() => void> = []
    const compare = (deps: unknown[]) => {
      const slot = slots[index++] ??= {}
      const changed = !slot.deps || slot.deps.length !== deps.length || deps.some((dep, i) => !Object.is(dep, slot.deps![i]))
      slot.deps = deps
      return { slot, changed }
    }
    runtime.hooks = {
      state(initial) {
        const slot = slots[index++] ??= { value: typeof initial === 'function' ? initial() : initial }
        return [slot.value, (next: any) => { slot.value = typeof next === 'function' ? next(slot.value) : next }]
      },
      ref(initial) {
        const slot = slots[index++] ??= { value: { current: initial } }
        return slot.value
      },
      memo(value, deps) {
        const { slot, changed } = compare(deps)
        if (changed) slot.value = value
        return slot.value
      },
      effect(run, deps) {
        const { slot, changed } = compare(deps)
        if (changed) effects.push(() => {
          slot.cleanup?.()
          slot.cleanup = run() || undefined
        })
      },
    }
    assert.equal(typeof element.type, 'function')
    let tree: Element
    try { tree = (element.type as View)(currentProps) } finally { delete runtime.hooks }
    const anchor = find(tree, withClass('tameru-bar'))
    if (anchor) anchor.props.ref.current = { getBoundingClientRect: () => ({ top: 500, width: 600, right: 800 }) }
    for (const effect of effects) effect()
    return tree
  }
}

function fakeGlobal(cleanups: Cleanup, name: string, value: unknown) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, name)
  Object.defineProperty(globalThis, name, { value, configurable: true })
  cleanups.push(() => {
    if (previous) Object.defineProperty(globalThis, name, previous)
    else Reflect.deleteProperty(globalThis, name)
  })
}

function textOf(child: Child): string {
  if (typeof child === 'string' || typeof child === 'number') return String(child)
  if (Array.isArray(child)) return child.map(textOf).join('')
  if (child && typeof child === 'object') return textOf(child.children)
  return ''
}

async function dock(
  t: TestContext,
  respond: (request: RequestBody) => Response | Promise<Response>,
  stateExtraOrResponse: Record<string, unknown> | Array<Record<string, unknown>> | (() => Response | Promise<Response>) = {},
  initialPins: string[] = ['Keep the build log'],
  effective: Record<string, unknown> = { shorten: true, channel: 'stable', policy: 'every-step', minConfidence: 0.7 },
  interceptPins = true,
) {
  const stateResponse = typeof stateExtraOrResponse === 'function' ? stateExtraOrResponse : undefined
  const stateItems = Array.isArray(stateExtraOrResponse) ? stateExtraOrResponse : undefined
  const stateExtra = typeof stateExtraOrResponse === 'object' && stateExtraOrResponse !== null && !Array.isArray(stateExtraOrResponse) ? stateExtraOrResponse : {}
  const cleanups: Cleanup = []
  t.after(() => { for (const cleanup of cleanups.reverse()) cleanup() })
  const actions: RequestBody[] = []
  const stateLoads: string[] = []
  let pins = [...initialPins]
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] })
  const docTarget = new EventTarget()
  const focused: string[] = []
  const doc = {
    documentElement: { lang: 'en' }, body: {}, activeElement: null as object | null, hidden: false,
    head: { appendChild() {} }, createElement: () => ({ setAttribute() {}, remove() {} }),
    addEventListener: (type: string, listener: EventListener, capture = false) => docTarget.addEventListener(type, listener, { capture }),
    removeEventListener: (type: string, listener: EventListener, capture = false) => docTarget.removeEventListener(type, listener, { capture }),
    getElementById: (id: string) => ({ focus: () => { focused.push(id) } }),
  }
  fakeGlobal(cleanups, 'document', doc)
  fakeGlobal(cleanups, 'window', { innerWidth: 1000, innerHeight: 700, requestAnimationFrame: () => 1, cancelAnimationFrame() {} })
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const request = JSON.parse(String(init.body)) as RequestBody
    if (request.endpoint === 'state') {
      stateLoads.push(String(request.payload.sessionId))
      if (stateResponse) return stateResponse()
      return Response.json({
        ok: true, live: true, python: '/python', engine: { state: 'idle' }, settings: { values: { shorten: true, minConfidence: 0.7 } },
        effective: { ...effective },
        pins, limits: { pins: 5, pinChars: 300 },
        items: (stateItems ?? [{ ref: 7, tool: 'bash', label: 'npm test', state: 'shortened', onSurface: true, originalChars: 2000, shownChars: 200 }]).map(item => ({ ...item })),
        ...stateExtra,
      })
    }
    actions.push(request)
    if (interceptPins && request.endpoint === 'pin') {
      pins = [...pins, String(request.payload.text)]
      return Response.json({ ok: true })
    }
    if (interceptPins && request.endpoint === 'unpin') {
      pins = pins.filter((_, index) => index + 1 !== request.payload.position)
      return Response.json({ ok: true })
    }
    return respond(request)
  })
  const { apply } = await loadClient()
  const components: View[] = []
  apply({
    effect: (setup: () => unknown) => setup(),
    slots: { inject: (_: string, setup: () => unknown) => setup(), register: (_: unknown, view: View) => { components.push(view) } },
  })
  const [component] = components
  assert.ok(component)
  const bar = requireNode(component({ sessionId: 'chat' }).children, node => typeof node.type === 'function')
  const mountView = (element: Element) => mount(cleanups, element)
  const render = mountView(bar)
  render()
  await setImmediate()
  return { actions, stateLoads, render, mountView, doc, docTarget, focused }
}

async function openViewer(t: TestContext, respond: (request: RequestBody) => Response | Promise<Response>) {
  const { actions, render, mountView } = await dock(t, respond)
  requireNode(render(), withId('tameru-launch-results')).props.onClick()
  render()
  const row = requireNode(render(), node => typeof node.type === 'function' && typeof node.props.open === 'function')
  const renderRow = mountView(row)
  requireNode(renderRow(), withClass('tameru-rowmain')).props.onClick()
  const card = requireNode(render(), withId('tameru-card'))
  const viewer = requireNode(card, node => typeof node.props.onBack === 'function')
  const renderViewer = mountView(viewer)
  const aiSees = requireNode(renderViewer(), button('AI sees'))
  t.after(() => { aiSees.props.onClick() })
  return { actions, renderViewer }
}

const page = (text: string, end: number, total = end) => Response.json({ ok: true, text, end, total })
const shownText = (tree: Element) => requireNode(tree, node => node.type === 'pre').children[0]

test('the viewer appends a page at the returned offset, then resets the offset and content when switching to Original', async t => {
  const { actions, renderViewer } = await openViewer(t, request => {
    if (request.payload.which === 'original') return page('full original', 13)
    return request.payload.offset === 0 ? page('first ', 6, 10) : page('page', 10)
  })
  await setImmediate()
  assert.equal(shownText(renderViewer()), 'first ')
  requireNode(renderViewer(), withClass('tameru-more')).props.onClick()
  assert.equal(requireNode(renderViewer(), withClass('tameru-more')).props.disabled, true)
  await setImmediate()
  assert.equal(shownText(renderViewer()), 'first page')
  assert.equal(find(renderViewer(), withClass('tameru-more')), undefined)
  requireNode(renderViewer(), button('Original')).props.onClick()
  renderViewer()
  await setImmediate()
  assert.equal(shownText(renderViewer()), 'full original')
  assert.equal(requireNode(renderViewer(), button('Original')).props['aria-pressed'], true)
  assert.deepEqual(actions, [
    { endpoint: 'view', payload: { sessionId: 'chat', ref: 7, which: 'shown', offset: 0 } },
    { endpoint: 'view', payload: { sessionId: 'chat', ref: 7, which: 'shown', offset: 6 } },
    { endpoint: 'view', payload: { sessionId: 'chat', ref: 7, which: 'original', offset: 0 } },
  ])
})

test('a late AI-sees response cannot overwrite the selected Original view', {}, async t => {
  const shown = Promise.withResolvers<Response>()
  const { actions, renderViewer } = await openViewer(t, request => request.payload.which === 'original' ? page('full original', 13) : shown.promise)
  requireNode(renderViewer(), button('Original')).props.onClick()
  renderViewer()
  await setImmediate()
  assert.equal(shownText(renderViewer()), 'full original')
  assert.deepEqual(actions.map(request => request.payload.which), ['shown', 'original'])
  shown.resolve(page('short extract', 13))
  await setImmediate()
  assert.equal(requireNode(renderViewer(), button('Original')).props['aria-pressed'], true)
  assert.equal(shownText(renderViewer()), 'full original')
})

test('switching sides clears stale pages and Load more immediately and on failure', async t => {
  const original = Promise.withResolvers<Response>()
  let originalCalls = 0
  const { actions, renderViewer } = await openViewer(t, request => {
    if (request.payload.which === 'original') {
      originalCalls++
      return originalCalls === 1 ? original.promise : Promise.reject(new Error('offline'))
    }
    return page('shown-1 ', 8, 20)
  })
  await setImmediate()
  assert.equal(shownText(renderViewer()), 'shown-1 ')
  assert.ok(find(renderViewer(), withClass('tameru-more')))

  // Clicking the already-selected side is a no-op
  requireNode(renderViewer(), button('AI sees')).props.onClick()
  assert.equal(shownText(renderViewer()), 'shown-1 ')
  assert.equal(actions.length, 1)

  // Switch to Original: stale AI-sees text and Load more disappear immediately while loading
  requireNode(renderViewer(), button('Original')).props.onClick()
  const whileLoading = renderViewer()
  assert.equal(shownText(whileLoading), '…')
  assert.equal(find(whileLoading, withClass('tameru-more')), undefined)

  // When Original returns an error response, Load more stays absent so sides cannot be spliced
  original.resolve(Response.json({ ok: false, error: 'Original unavailable' }))
  await setImmediate()
  const afterError = renderViewer()
  assert.ok(requireNode(afterError, withClass('tameru-line problem')).children.includes('Original unavailable'))
  assert.equal(find(afterError, withClass('tameru-more')), undefined)

  // Switching back to AI sees clears the stale error and loads AI sees cleanly
  requireNode(renderViewer(), button('AI sees')).props.onClick()
  const backLoading = renderViewer()
  assert.equal(find(backLoading, withClass('tameru-line problem')), undefined)
  await setImmediate()
  assert.equal(shownText(renderViewer()), 'shown-1 ')

  // A network rejection on side switch also leaves no stale pages or Load more
  requireNode(renderViewer(), button('Original')).props.onClick()
  renderViewer()
  await setImmediate()
  const afterReject = renderViewer()
  assert.ok(find(afterReject, withClass('tameru-line problem')))
  assert.equal(find(afterReject, withClass('tameru-more')), undefined)
})

test('fast AI sees -> Original -> AI sees toggling ignores stale same-side overwrite and append responses', async t => {
  const firstShown = Promise.withResolvers<Response>()
  const firstLoadMore = Promise.withResolvers<Response>()
  const original = Promise.withResolvers<Response>()
  let shownZeroCalls = 0
  const { renderViewer } = await openViewer(t, request => {
    if (request.payload.which === 'original') return original.promise
    if (request.payload.offset === 6) return firstLoadMore.promise
    shownZeroCalls++
    if (shownZeroCalls === 1) return firstShown.promise
    if (shownZeroCalls === 2) return page('fresh ', 6, 12)
    return page('reloaded ', 9, 15)
  })

  // Toggle AI sees -> Original -> AI sees while the first AI-sees request is still in flight
  requireNode(renderViewer(), button('Original')).props.onClick()
  renderViewer()
  requireNode(renderViewer(), button('AI sees')).props.onClick()
  renderViewer()
  await setImmediate()
  assert.equal(shownText(renderViewer()), 'fresh ')

  // Late resolution of the first AI-sees request must not overwrite the newer AI-sees page
  firstShown.resolve(page('stale shown', 11))
  await setImmediate()
  assert.equal(shownText(renderViewer()), 'fresh ')

  // Start Load more on AI sees, then toggle Original -> AI sees before Load more resolves
  requireNode(renderViewer(), withClass('tameru-more')).props.onClick()
  requireNode(renderViewer(), button('Original')).props.onClick()
  renderViewer()
  requireNode(renderViewer(), button('AI sees')).props.onClick()
  renderViewer()
  await setImmediate()
  assert.equal(shownText(renderViewer()), 'reloaded ')

  // Late resolution of the stale Load more must not append onto the reloaded AI-sees page
  firstLoadMore.resolve(page('stale-tail', 10))
  await setImmediate()
  assert.equal(shownText(renderViewer()), 'reloaded ')
  assert.ok(find(renderViewer(), withClass('tameru-more')))
})

test('pin input ignores both IME Enter forms, then submits the finished line and can undo a removal', async t => {
  const { actions, render, mountView } = await dock(t, request => assert.fail(`unexpected ${request.endpoint}`))
  requireNode(render(), withId('tameru-launch-pins')).props.onClick()
  render()
  const pins = requireNode(render(), node => typeof node.props.refresh === 'function')
  const renderPins = mountView(pins)
  requireNode(renderPins(), withId('tameru-pin-input')).props.onChange({ target: { value: '保持日志' } })
  const input = requireNode(renderPins(), withId('tameru-pin-input'))
  let prevented = 0
  const enter = { key: 'Enter', preventDefault: () => { prevented++ } }
  input.props.onKeyDown({ ...enter, nativeEvent: { isComposing: true } })
  input.props.onKeyDown({ ...enter, keyCode: 229 })
  assert.equal(prevented, 0)
  assert.deepEqual(actions, [])
  input.props.onKeyDown(enter)
  await setImmediate()
  assert.equal(prevented, 1)
  assert.equal(requireNode(renderPins(), withId('tameru-pin-input')).props.value, '')
  const remove = requireNode(renderPins(), node => typeof node.type === 'function' && node.props.label?.endsWith(': Keep the build log'))
  remove.props.onClick()
  await setImmediate()
  requireNode(renderPins(), button('Undo')).props.onClick()
  await setImmediate()
  assert.equal(find(renderPins(), button('Undo')), undefined)
  assert.deepEqual(actions, [
    { endpoint: 'pin', payload: { sessionId: 'chat', text: '保持日志' } },
    { endpoint: 'unpin', payload: { sessionId: 'chat', position: 1 } },
    { endpoint: 'restore-pin', payload: { sessionId: 'chat', text: 'Keep the build log', position: 1 } },
  ])
})

async function openSettings(t: TestContext, stateExtra: Record<string, unknown>) {
  const { actions, render, mountView } = await dock(t, request => {
    if (request.endpoint === 'settings') return Response.json({ ok: true })
    assert.fail(`unexpected ${request.endpoint}`)
  }, stateExtra)
  requireNode(render(), withId('tameru-launch-results')).props.onClick()
  render()
  requireNode(render(), withId('tameru-tab-settings')).props.onClick()
  const card = requireNode(render(), withId('tameru-card'))
  const settings = requireNode(card, node => typeof node.type === 'function' && typeof node.props.send === 'function')
  return { actions, renderSettings: mountView(settings) }
}

test('switching channel from beta to stable resets beta-only policy and unset beta gate before Apply', async t => {
  const { actions, renderSettings } = await openSettings(t, {
    settings: { values: { shorten: true, channel: 'beta', policy: 'every-step', minConfidence: 0.7 } },
    effective: { channel: 'beta', policy: 'at-trigger', shorten: true, strength: 'custom', minConfidence: 0, activation: 1 },
  })
  let tree = renderSettings()
  assert.equal(requireNode(tree, button('beta')).props['aria-pressed'], true)
  assert.equal(requireNode(tree, button('at-trigger')).props['aria-pressed'], true)
  assert.equal(requireNode(tree, withClass('tameru-gateinput')).props.value, '0')

  requireNode(tree, button('stable')).props.onClick()
  tree = renderSettings()
  assert.equal(requireNode(tree, button('stable')).props['aria-pressed'], true)
  assert.equal(requireNode(tree, button('every-step')).props['aria-pressed'], true)
  assert.equal(requireNode(tree, button('every-step')).props.disabled, false)
  for (const name of ['at-trigger', 'hybrid', 'plan']) {
    const policyButton = requireNode(tree, button(name))
    assert.equal(policyButton.props.disabled, true, `${name} is disabled on stable`)
    assert.equal(policyButton.props['aria-pressed'], false, `${name} is not left pressed on stable`)
  }
  assert.equal(requireNode(tree, withClass('tameru-gateinput')).props.value, '0.7')

  requireNode(tree, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
  await setImmediate()
  assert.deepEqual(actions, [
    { endpoint: 'settings', payload: { patch: { shorten: true, channel: 'stable', policy: 'every-step', minConfidence: 0.7 } } },
  ])
})

test('switching channel from beta to stable keeps an explicitly stored gate while resetting beta-only policies', async t => {
  for (const policy of ['at-trigger', 'hybrid', 'plan']) {
    await t.test(policy, async sub => {
      const { actions, renderSettings } = await openSettings(sub, {
        settings: { values: { shorten: true, channel: 'beta', policy, minConfidence: 0 } },
        effective: { channel: 'beta', policy, shorten: true, strength: 'custom', minConfidence: 0, activation: 1 },
      })
      let tree = renderSettings()
      requireNode(tree, button('stable')).props.onClick()
      tree = renderSettings()
      assert.equal(requireNode(tree, button('every-step')).props['aria-pressed'], true, policy)
      assert.equal(requireNode(tree, button(policy)).props['aria-pressed'], false, policy)
      assert.equal(requireNode(tree, withClass('tameru-gateinput')).props.value, '0', `${policy}: explicit stored 0 gate is preserved`)

      requireNode(tree, node => node.type === 'form').props.onSubmit({ preventDefault() {} })
      await setImmediate()
      assert.deepEqual(actions, [
        { endpoint: 'settings', payload: { patch: { shorten: true, channel: 'stable', policy: 'every-step', minConfidence: 0 } } },
      ])
    })
  }
})

async function openPins(t: TestContext, pins: string[]) {
  const { actions, render, mountView } = await dock(t, request => assert.fail(`unexpected ${request.endpoint}`), {}, pins)
  requireNode(render(), withId('tameru-launch-pins')).props.onClick()
  render()
  const view = () => requireNode(render(), node => typeof node.props.refresh === 'function')
  const element = view()
  const renderPins = mountView(element)
  const list = () => { Object.assign(element.props, view().props); return renderPins() }
  const trash = (pin: string) => requireNode(list(), node => typeof node.type === 'function' && node.props.label === `Removed: ${pin}`).props
  return { actions, list, trash }
}

test('remove and Undo are locked until the renumbered pin list is shown', async t => {
  const { actions, list, trash } = await openPins(t, ['First', 'Second', 'Third'])
  trash('First').onClick({ detail: 1 })
  trash('First').onClick({ detail: 1 })
  trash('Second').onClick({ detail: 1 })
  await setImmediate()
  assert.deepEqual(actions, [{ endpoint: 'unpin', payload: { sessionId: 'chat', position: 1 } }])
  assert.equal(trash('Second').disabled, false)
  trash('Second').onClick({ detail: 1 })
  assert.equal(trash('Second').disabled, true)
  assert.equal(requireNode(list(), button('Undo')).props.disabled, true)
  await setImmediate()
  assert.equal(requireNode(list(), button('Undo')).props.disabled, false)
  assert.equal(trash('Third').disabled, false)
  assert.equal(actions.length, 2)
})

test('the second click of a double-click does not remove the pin that moved up under the pointer', async t => {
  const { actions, trash } = await openPins(t, ['First', 'Second'])
  trash('First').onClick({ detail: 1 })
  await setImmediate()
  trash('Second').onClick({ detail: 2 })
  await setImmediate()
  assert.deepEqual(actions, [{ endpoint: 'unpin', payload: { sessionId: 'chat', position: 1 } }])
  assert.equal(trash('Second').disabled, false)
})

test('clicking Not connected, Not running or Not running: retrying opens the card with diagnostic guidance even when not live', async t => {
  const cases = [
    {
      label: 'Not connected',
      stateResponse: () => Promise.reject(new Error('ECONNREFUSED')),
      expectedGuidance: 'Cannot reach Tameru. Your chat is unchanged. Retrying every few seconds.',
    },
    {
      label: 'Not running',
      stateResponse: () => Response.json({ ok: true, python: null, engine: { state: 'idle' } }),
      expectedGuidance: "Python 3.10 or newer was not found, so nothing is shortened. Your chat is unchanged. Name an interpreter in Tameru's settings.",
    },
    {
      label: 'Not running: retrying',
      stateResponse: () => Response.json({ ok: true, python: '/python', engine: { state: 'disabled' } }),
      expectedGuidance: 'The engine failed several times, so nothing is shortened. Your chat is unchanged. It retries within 5 minutes.',
    },
  ]

  for (const scenario of cases) {
    await t.test(scenario.label, async sub => {
      const { render } = await dock(sub, request => assert.fail(`unexpected ${request.endpoint}`), scenario.stateResponse)
      const before = render()
      const phrase = requireNode(before, withClass('tameru-phrase'))
      assert.equal(phrase.type, 'button')
      assert.equal(textOf(phrase), scenario.label)
      assert.equal(find(before, withId('tameru-card')), undefined)

      phrase.props.onClick()
      render()
      const card = requireNode(render(), withId('tameru-card'))
      const problem = requireNode(card, withClass('tameru-line problem'))
      assert.match(textOf(problem), new RegExp(scenario.expectedGuidance.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

      requireNode(render(), withClass('tameru-phrase')).props.onClick()
      assert.equal(find(render(), withId('tameru-card')), undefined)
    })
  }
})

test('non-live Idle status does not render a dead phrase button', async t => {
  const { render } = await dock(t, request => assert.fail(`unexpected ${request.endpoint}`), () => Response.json({ ok: true, live: false, version: '0.1.0' }))
  const tree = render()
  const phrase = requireNode(tree, withClass('tameru-phrase'))
  assert.equal(phrase.type, 'span')
  assert.equal(textOf(phrase), 'Idle')
  assert.equal(find(tree, withId('tameru-card')), undefined)
})

async function openResetSettings(
  t: TestContext,
  respond: (request: RequestBody) => Response | Promise<Response>,
  effective?: Record<string, unknown>,
) {
  const { actions, render, mountView } = await dock(t, respond, {}, undefined, effective)
  requireNode(render(), withId('tameru-launch-results')).props.onClick()
  render()
  requireNode(render(), withId('tameru-tab-settings')).props.onClick()
  const settingsNode = () => requireNode(requireNode(render(), withId('tameru-card')), node => typeof node.type === 'function' && typeof node.props.send === 'function')
  const renderSettings = mountView(settingsNode())
  const syncSettings = () => renderSettings(settingsNode().props)
  return { actions, renderSettings: syncSettings }
}

const checkbox = (node: Element) => node.type === 'input' && node.props.type === 'checkbox'
const alertNode = (node: Element) => node.props.role === 'alert'

test('Reset overrides clears dirty and invalid Settings form inputs even when effective values are unchanged', async t => {
  const { actions, renderSettings } = await openResetSettings(t, request => {
    assert.equal(request.endpoint, 'settings')
    return Response.json({ ok: true })
  })

  // Dirty valid edits across all controls
  requireNode(renderSettings(), checkbox).props.onChange({ target: { checked: false } })
  requireNode(renderSettings(), button('beta')).props.onClick()
  requireNode(renderSettings(), button('plan')).props.onClick()
  requireNode(renderSettings(), withClass('tameru-gateinput')).props.onChange({ target: { value: '0.5' } })
  let tree = renderSettings()
  assert.equal(requireNode(tree, button('Apply')).props.disabled, false)

  requireNode(tree, button('Reset overrides')).props.onClick()
  await setImmediate()
  tree = renderSettings()
  assert.equal(requireNode(tree, checkbox).props.checked, true)
  assert.equal(requireNode(tree, button('stable')).props['aria-pressed'], true)
  assert.equal(requireNode(tree, button('every-step')).props['aria-pressed'], true)
  assert.equal(requireNode(tree, withClass('tameru-gateinput')).props.value, '0.7')
  assert.equal(requireNode(tree, button('Apply')).props.disabled, true)
  assert.equal(find(tree, alertNode), undefined)

  // Dirty invalid input showing error alert
  requireNode(tree, withClass('tameru-gateinput')).props.onChange({ target: { value: '2.5' } })
  tree = renderSettings()
  assert.ok(find(tree, alertNode))
  assert.equal(requireNode(tree, button('Apply')).props.disabled, true)

  requireNode(tree, button('Reset overrides')).props.onClick()
  await setImmediate()
  tree = renderSettings()
  assert.equal(requireNode(tree, withClass('tameru-gateinput')).props.value, '0.7')
  assert.equal(find(tree, alertNode), undefined)
  assert.equal(requireNode(tree, button('Apply')).props.disabled, true)

  assert.deepEqual(actions, [
    { endpoint: 'settings', payload: { patch: { shorten: null, channel: null, policy: null, minConfidence: null } } },
    { endpoint: 'settings', payload: { patch: { shorten: null, channel: null, policy: null, minConfidence: null } } },
  ])
})

test('Reset overrides preserves dirty Settings form inputs when the reset request fails', async t => {
  const { renderSettings } = await openResetSettings(t, () => Response.json({ ok: false, error: 'disk unavailable' }))
  requireNode(renderSettings(), withClass('tameru-gateinput')).props.onChange({ target: { value: '2.5' } })
  let tree = renderSettings()
  assert.ok(find(tree, alertNode))

  requireNode(tree, button('Reset overrides')).props.onClick()
  await setImmediate()
  tree = renderSettings()
  assert.equal(requireNode(tree, withClass('tameru-gateinput')).props.value, '2.5')
  assert.ok(find(tree, alertNode))
})

test('Reset overrides syncs Settings form inputs to updated effective values when overrides were cleared', async t => {
  const effective: Record<string, unknown> = { shorten: false, channel: 'beta', policy: 'plan', minConfidence: 0.5 }
  const { renderSettings } = await openResetSettings(t, () => {
    Object.assign(effective, { shorten: true, channel: 'stable', policy: 'every-step', minConfidence: 0.7 })
    return Response.json({ ok: true })
  }, effective)
  requireNode(renderSettings(), withClass('tameru-gateinput')).props.onChange({ target: { value: '2.5' } })
  let tree = renderSettings()
  assert.ok(find(tree, alertNode))

  requireNode(tree, button('Reset overrides')).props.onClick()
  await setImmediate()
  renderSettings()
  tree = renderSettings()
  assert.equal(requireNode(tree, checkbox).props.checked, true)
  assert.equal(requireNode(tree, button('stable')).props['aria-pressed'], true)
  assert.equal(requireNode(tree, button('every-step')).props['aria-pressed'], true)
  assert.equal(requireNode(tree, withClass('tameru-gateinput')).props.value, '0.7')
  assert.equal(find(tree, alertNode), undefined)
  assert.equal(requireNode(tree, button('Apply')).props.disabled, true)
})

test('bar shows Not connected when polling fails after initial load and recovers when the Harness answers again', async t => {
  let online = true
  const okState = () => Response.json({
    ok: true, live: true, python: '/python', engine: { state: 'idle' }, settings: { values: { shorten: true, minConfidence: 0.7 } },
    pins: ['Keep the build log'], limits: { pins: 5, pinChars: 300 },
    items: [{ ref: 7, tool: 'bash', label: 'npm test', state: 'shortened', onSurface: true, originalChars: 2000, shownChars: 200 }],
  })
  const { render } = await dock(t, request => assert.fail(`unexpected ${request.endpoint}`), () => {
    if (!online) return Promise.reject(new TypeError('fetch failed'))
    return okState()
  })

  const beforeDrop = render()
  assert.equal(requireNode(beforeDrop, withClass('tameru-phrase')).props.title, '1 output shortened')
  assert.ok(find(beforeDrop, withClass('tameru-star idle')), 'star is idle while connected')

  online = false
  t.mock.timers.tick(5000)
  await setImmediate()
  const dropped = render()
  assert.equal(requireNode(dropped, withClass('tameru-phrase')).props.title, 'Not connected')
  assert.ok(find(dropped, withClass('tameru-star problem')), 'star turns problem when disconnected')

  // opening the details card while disconnected surfaces the notConnected problem message
  requireNode(dropped, withClass('tameru-phrase')).props.onClick()
  render()
  await setImmediate()
  const openCard = render()
  const problemBanner = requireNode(openCard, withClass('tameru-line problem'))
  assert.ok(find(problemBanner, node => node.type === 'span' && node.children.includes('Cannot reach Tameru. Your chat is unchanged. Retrying every few seconds.')))

  // reconnecting clears Not connected and restores the live phrase and star tone
  online = true
  t.mock.timers.tick(2000)
  await setImmediate()
  const recovered = render()
  assert.equal(requireNode(recovered, withClass('tameru-phrase')).props.title, '1 output shortened')
  assert.ok(find(recovered, withClass('tameru-star idle')), 'star returns to idle after reconnecting')
  assert.equal(find(recovered, withClass('tameru-line problem')), undefined, 'problem banner clears on reconnect')
})

test('a late hold response from a previous chat cannot leak problem, notice, or reload onto the new chat', async t => {
  for (const outcome of [
    { name: 'failure', response: () => Response.json({ ok: false, error: 'chat-a failed' }) },
    { name: 'success', response: () => Response.json({ ok: true }) },
  ]) {
    await t.test(outcome.name, async st => {
      const hold = Promise.withResolvers<Response>()
      const { actions, stateLoads, render, mountView } = await dock(st, request => {
        assert.equal(request.endpoint, 'hold')
        return hold.promise
      })
      requireNode(render(), withId('tameru-launch-results')).props.onClick()
      render()
      const row = requireNode(render(), node => typeof node.type === 'function' && typeof node.props.open === 'function')
      const keep = requireNode(mountView(row)(), node => typeof node.type === 'function' && typeof node.props.act === 'function')
      requireNode(mountView(keep)(), withClass('tameru-keep')).props.onClick()
      assert.deepEqual(actions, [{ endpoint: 'hold', payload: { sessionId: 'chat', op: 'keep', ref: 7 } }])

      render({ sessionId: 'chat-b' })
      await setImmediate()
      requireNode(render(), withId('tameru-launch-results')).props.onClick()
      render()
      await setImmediate()
      const loadsBefore = stateLoads.length

      hold.resolve(outcome.response())
      await setImmediate()

      const tree = render()
      assert.equal(find(tree, withClass('tameru-line problem')), undefined)
      assert.equal(find(tree, node => node.props.role === 'status'), undefined)
      assert.equal(stateLoads.length, loadsBefore)
    })
  }
})

test('a hold response on the active chat shows the notice and reloads state', async t => {
  const { actions, stateLoads, render, mountView } = await dock(t, request => {
    assert.equal(request.endpoint, 'hold')
    return Response.json({ ok: true })
  })
  requireNode(render(), withId('tameru-launch-results')).props.onClick()
  render()
  await setImmediate()
  const loadsBefore = stateLoads.length
  const row = requireNode(render(), node => typeof node.type === 'function' && typeof node.props.open === 'function')
  const keep = requireNode(mountView(row)(), node => typeof node.type === 'function' && typeof node.props.act === 'function')
  requireNode(mountView(keep)(), withClass('tameru-keep')).props.onClick()
  await setImmediate()

  const tree = render()
  assert.deepEqual(actions, [{ endpoint: 'hold', payload: { sessionId: 'chat', op: 'keep', ref: 7 } }])
  assert.ok(find(tree, node => node.props.role === 'status'))
  assert.equal(stateLoads.length, loadsBefore + 1)
  assert.equal(stateLoads.at(-1), 'chat')
})

test('card Escape during IME composition keeps the card open, preserves the pin draft, and does not steal focus', async t => {
  const { render, mountView, doc, docTarget, focused } = await dock(t, request => assert.fail(`unexpected ${request.endpoint}`))
  requireNode(render(), withId('tameru-launch-pins')).props.onClick()
  render()
  const card = requireNode(render(), withId('tameru-card'))
  const inputNode = {}
  card.props.ref.current = { contains: (node: Node) => node === inputNode }
  doc.activeElement = inputNode
  const pins = requireNode(card, node => typeof node.props.refresh === 'function')
  const renderPins = mountView(pins)
  requireNode(renderPins(), withId('tameru-pin-input')).props.onChange({ target: { value: '保持' } })
  focused.length = 0

  const fireEscape = (data: Record<string, unknown>) => {
    const currentCard = requireNode(render(), withId('tameru-card'))
    currentCard.props.onKeyDown({ key: 'Escape', preventDefault() {}, nativeEvent: data, ...data })
    const ev = new Event('keydown', { cancelable: true })
    Object.defineProperty(ev, 'key', { value: 'Escape' })
    for (const [key, value] of Object.entries(data)) Object.defineProperty(ev, key, { value })
    docTarget.dispatchEvent(ev)
    t.mock.timers.tick(0)
  }

  fireEscape({ isComposing: true })
  assert.ok(find(render(), withId('tameru-card')), 'card stays open on Escape with isComposing')
  assert.equal(requireNode(renderPins(), withId('tameru-pin-input')).props.value, '保持')
  assert.deepEqual(focused, [], 'focus stays in pin input on Escape with isComposing')

  fireEscape({ keyCode: 229 })
  assert.ok(find(render(), withId('tameru-card')), 'card stays open on Escape with keyCode 229')
  assert.equal(requireNode(renderPins(), withId('tameru-pin-input')).props.value, '保持')
  assert.deepEqual(focused, [], 'focus stays in pin input on Escape with keyCode 229')

  fireEscape({ isComposing: false, keyCode: 27 })
  assert.equal(find(render(), withId('tameru-card')), undefined, 'card closes on non-composing Escape')
  assert.deepEqual(focused, ['tameru-launch-pins'])
})

test('settings save errors stay visible inside the card and strength popover when Python is missing', async t => {
  const { render, mountView } = await dock(t, request => {
    assert.equal(request.endpoint, 'settings')
    return Response.json({ ok: false, error: 'invalid python path' })
  }, { python: null })
  requireNode(render(), withId('tameru-launch-results')).props.onClick()
  render()
  requireNode(render(), withId('tameru-tab-settings')).props.onClick()
  const settings = requireNode(requireNode(render(), withId('tameru-card')), node => typeof node.props.send === 'function')
  const renderSettings = mountView(settings)
  requireNode(renderSettings(), button('Reset overrides')).props.onClick()
  await setImmediate()
  const card = requireNode(render(), withId('tameru-card'))
  const cardText = textOf(card)
  assert.match(cardText, /That change did not apply\./)
  assert.match(cardText, /Details: invalid python path/)
  assert.match(cardText, /Python 3\.10 or newer was not found/)
  const menu = requireNode(render(), node => typeof node.props.onPick === 'function')
  assert.match(textOf(menu.props.problem), /Details: invalid python path/)
  assert.doesNotMatch(textOf(menu.props.problem), /Python 3\.10 or newer was not found/)
})

test('pin and hold action errors stay visible when the engine is disabled and retrying', async t => {
  const { render, mountView } = await dock(t, request => {
    if (request.endpoint === 'pin') return Response.json({ ok: false, error: 'cannot save pins' })
    if (request.endpoint === 'hold') return Response.json({ ok: false, error: 'reference 7 was summarised away' })
    assert.fail(`unexpected ${request.endpoint}`)
  }, { engine: { state: 'disabled' } }, undefined, undefined, false)
  requireNode(render(), withId('tameru-launch-pins')).props.onClick()
  render()
  const pins = requireNode(render(), node => typeof node.props.refresh === 'function')
  const renderPins = mountView(pins)
  requireNode(renderPins(), withId('tameru-pin-input')).props.onChange({ target: { value: 'Keep tests' } })
  requireNode(renderPins(), withId('tameru-pin-input')).props.onKeyDown({ key: 'Enter', preventDefault() {} })
  await setImmediate()
  const pinsCardText = textOf(requireNode(render(), withId('tameru-card')))
  assert.match(pinsCardText, /Details: cannot save pins/)
  assert.match(pinsCardText, /The engine failed several times/)

  requireNode(render(), withId('tameru-tab-results')).props.onClick()
  const row = requireNode(render(), node => typeof node.type === 'function' && typeof node.props.open === 'function')
  const renderRow = mountView(row)
  const keepButton = requireNode(renderRow(), node => typeof node.type === 'function' && typeof node.props.act === 'function')
  const renderKeep = mountView(keepButton)
  requireNode(renderKeep(), withClass('tameru-keep')).props.onClick()
  await setImmediate()
  const resultsCardText = textOf(requireNode(render(), withId('tameru-card')))
  assert.match(resultsCardText, /Details: reference 7 was summarised away/)
  assert.match(resultsCardText, /The engine failed several times/)
})

function keepButtonIn(container: Element): Element {
  const keepComp = requireNode(container, node => typeof node.type === 'function' && typeof node.props.act === 'function' && node.props.item !== undefined)
  let rendered = (keepComp.type as View)(keepComp.props)
  while (typeof rendered.type === 'function') {
    const children = rendered.children.length === 1 ? rendered.children[0] : rendered.children
    rendered = (rendered.type as View)({ ...rendered.props, children })
  }
  return rendered
}

test('double-clicking Keep or Kept in Results sends one hold request per ref, disables only that row while in flight, and keeps the confirmation notice', async t => {
  const items = [
    { ref: 7, tool: 'bash', label: 'npm test', state: 'shortened', onSurface: true, originalChars: 2000, shownChars: 200 },
    { ref: 8, tool: 'read', label: 'index.tsx', state: 'shortened', onSurface: true, originalChars: 3000, shownChars: 300 },
  ]
  const pending = new Map<number, ReturnType<typeof Promise.withResolvers<Response>>>()
  const { actions, render } = await dock(t, request => {
    assert.equal(request.endpoint, 'hold')
    const ref = Number(request.payload.ref)
    const op = String(request.payload.op)
    const item = items.find(entry => entry.ref === ref)!
    if (op === 'keep' && item.state === 'kept') return Response.json({ ok: false, error: `reference ${ref} is already kept in full` })
    if (op === 'unkeep' && item.state === 'shortened') return Response.json({ ok: false, error: `reference ${ref} is already shortened` })
    const deferred = Promise.withResolvers<Response>()
    pending.set(ref, deferred)
    return deferred.promise
  }, items)
  requireNode(render(), withId('tameru-launch-results')).props.onClick()
  render()

  const rowButton = (ref: number) => {
    const row = requireNode(render(), node => typeof node.type === 'function' && typeof node.props.open === 'function' && node.props.item?.ref === ref)
    return keepButtonIn((row.type as View)(row.props))
  }

  // Double-click Keep on ref 7 before state refreshes
  const btn7 = rowButton(7)
  assert.equal(Boolean(btn7.props.disabled), false)
  btn7.props.onClick()
  btn7.props.onClick()
  assert.equal(actions.length, 1)
  assert.deepEqual(actions[0], { endpoint: 'hold', payload: { sessionId: 'chat', op: 'keep', ref: 7 } })
  assert.equal(rowButton(7).props.disabled, true)

  // Ref 8 remains enabled and can be acted on independently while ref 7 is in flight
  const btn8 = rowButton(8)
  assert.equal(Boolean(btn8.props.disabled), false)
  btn8.props.onClick()
  assert.equal(actions.length, 2)
  assert.equal(rowButton(8).props.disabled, true)

  // Resolve ref 7's keep request
  items[0]!.state = 'kept'
  pending.get(7)!.resolve(Response.json({ ok: true }))
  await setImmediate()
  const treeAfterKeep = render()
  assert.equal(find(treeAfterKeep, withClass('tameru-star problem')), undefined)
  assert.ok(find(treeAfterKeep, node => node.props.role === 'status'))
  assert.equal(Boolean(rowButton(7).props.disabled), false)
  assert.ok(rowButton(7).children.includes('Kept'))

  // Double-click Kept on ref 7 before state refreshes
  const keptBtn7 = rowButton(7)
  keptBtn7.props.onClick()
  keptBtn7.props.onClick()
  assert.equal(actions.length, 3)
  assert.deepEqual(actions[2], { endpoint: 'hold', payload: { sessionId: 'chat', op: 'unkeep', ref: 7 } })
  assert.equal(rowButton(7).props.disabled, true)

  // Resolve ref 7's unkeep and ref 8's keep
  items[0]!.state = 'shortened'
  pending.get(7)!.resolve(Response.json({ ok: true }))
  items[1]!.state = 'kept'
  pending.get(8)!.resolve(Response.json({ ok: true }))
  await setImmediate()
  const finalTree = render()
  assert.equal(find(finalTree, withClass('tameru-star problem')), undefined)
  assert.equal(Boolean(rowButton(7).props.disabled), false)
  assert.equal(Boolean(rowButton(8).props.disabled), false)
})

test('double-clicking Keep inside Viewer sends one hold request, disables the button while in flight, and re-enables after failure', async t => {
  let holdCall = 0
  let deferred = Promise.withResolvers<Response>()
  const { actions, render, mountView } = await dock(t, request => {
    if (request.endpoint === 'view') return page('short extract', 13)
    assert.equal(request.endpoint, 'hold')
    holdCall++
    return deferred.promise
  })
  requireNode(render(), withId('tameru-launch-results')).props.onClick()
  render()
  const row = requireNode(render(), node => typeof node.type === 'function' && typeof node.props.open === 'function')
  requireNode((row.type as View)(row.props), withClass('tameru-rowmain')).props.onClick()
  render()

  const viewerKeep = () => {
    const card = requireNode(render(), withId('tameru-card'))
    const viewer = requireNode(card, node => typeof node.props.onBack === 'function')
    const renderViewer = mountView(viewer)
    return keepButtonIn(renderViewer())
  }

  // Double-click Keep inside Viewer
  const btn = viewerKeep()
  assert.equal(Boolean(btn.props.disabled), false)
  btn.props.onClick()
  btn.props.onClick()
  const holdActions = () => actions.filter(a => a.endpoint === 'hold')
  assert.equal(holdCall, 1)
  assert.equal(holdActions().length, 1)
  assert.equal(viewerKeep().props.disabled, true)

  // Fail the first request and confirm the button re-enables for retry
  deferred.resolve(Response.json({ ok: false, error: 'engine busy' }))
  await setImmediate()
  assert.ok(find(render(), withClass('tameru-star problem')))
  assert.equal(Boolean(viewerKeep().props.disabled), false)

  // Retry succeeds and clears the problem
  deferred = Promise.withResolvers<Response>()
  viewerKeep().props.onClick()
  assert.equal(holdCall, 2)
  assert.equal(viewerKeep().props.disabled, true)
  deferred.resolve(Response.json({ ok: true }))
  await setImmediate()
  assert.equal(find(render(), withClass('tameru-star problem')), undefined)
  assert.equal(Boolean(viewerKeep().props.disabled), false)
})
