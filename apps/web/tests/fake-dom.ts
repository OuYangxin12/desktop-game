/**
 * Minimal DOM shim for headless rendering checks of `public/app.js`.
 *
 * It implements only the surface the frontend uses: element creation, text,
 * class list, event binding and a small query selector. It is not a browser and
 * must never be used outside tests.
 *
 * @module @avalon/web/tests/fake-dom
 */

/** Fake DOM node with the subset of behavior the UI needs. */
export class FakeNode {
  readonly tagName: string
  children: FakeNode[] = []
  parent: FakeNode | null = null
  private ownText = ''
  className = ''
  dataset: Record<string, string> = {}
  style: Record<string, string> = {}
  attrs: Record<string, string> = {}
  handlers: Record<string, Array<(...args: unknown[]) => void>> = {}
  value = ''
  checked = false
  disabled = false
  scrollTop = 0
  scrollHeight = 0
  clientHeight = 0

  constructor(tagName: string) {
    this.tagName = tagName
  }

  get classList() {
    const self = this
    const current = (): Set<string> => new Set(self.className.split(/\s+/).filter((entry) => entry.length > 0))
    return {
      add(token: string): void {
        const tokens = current()
        tokens.add(token)
        self.className = [...tokens].join(' ')
      },
      remove(token: string): void {
        const tokens = current()
        tokens.delete(token)
        self.className = [...tokens].join(' ')
      },
      contains(token: string): boolean {
        return current().has(token)
      },
      toggle(token: string, force?: boolean): boolean {
        const tokens = current()
        const on = force === undefined ? !tokens.has(token) : force
        if (on) tokens.add(token)
        else tokens.delete(token)
        self.className = [...tokens].join(' ')
        return on
      },
    }
  }

  get textContent(): string {
    return this.ownText + this.children.map((child) => child.textContent).join('')
  }

  set textContent(value: string) {
    this.children = []
    this.ownText = value
  }

  append(...nodes: Array<FakeNode | string>): void {
    for (const node of nodes) {
      if (typeof node === 'string') this.appendChild(makeText(node))
      else this.appendChild(node)
    }
  }

  appendChild(node: FakeNode): FakeNode {
    node.parent = this
    this.children.push(node)
    return node
  }

  replaceChildren(...nodes: Array<FakeNode | string>): void {
    this.children = []
    this.ownText = ''
    this.append(...nodes)
  }

  remove(): void {
    if (this.parent === null) return
    const index = this.parent.children.indexOf(this)
    if (index >= 0) this.parent.children.splice(index, 1)
    this.parent = null
  }

  setAttribute(name: string, value: string): void {
    this.attrs[name] = value
    if (name.startsWith('data-')) {
      this.dataset[toCamelCase(name.slice(5))] = value
    }
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null
  }

  addEventListener(type: string, handler: (...args: unknown[]) => void): void {
    ;(this.handlers[type] ??= []).push(handler)
  }

  removeEventListener(): void {
    // No-op for the shim.
  }

  querySelector(selector: string): FakeNode | null {
    return this.querySelectorAll(selector)[0] ?? null
  }

  querySelectorAll(selector: string): FakeNode[] {
    const matches: FakeNode[] = []
    const walk = (node: FakeNode): void => {
      if (node !== this && matchesSelector(node, selector)) matches.push(node)
      for (const child of node.children) walk(child)
    }
    walk(this)
    return matches
  }
}

function makeText(text: string): FakeNode {
  const node = new FakeNode('#text')
  node.textContent = text
  return node
}

function toCamelCase(name: string): string {
  return name.replace(/-([a-z])/g, (_m, ch: string) => ch.toUpperCase())
}

function matchesSelector(node: FakeNode, selector: string): boolean {
  if (selector.includes(' ')) {
    const parts = selector.trim().split(/\s+/)
    const last = parts[parts.length - 1]
    if (!last || !matchesSelector(node, last)) return false
    let ancestor = node.parent
    for (let i = parts.length - 2; i >= 0; i -= 1) {
      const part = parts[i]
      if (!part) continue
      while (ancestor && !matchesSelector(ancestor, part)) ancestor = ancestor.parent
      if (!ancestor) return false
      ancestor = ancestor.parent
    }
    return true
  }
  if (selector.startsWith('#')) {
    return node.attrs.id === selector.slice(1)
  }
  if (/^[a-zA-Z][a-zA-Z0-9-]*$/.test(selector)) return node.tagName === selector.toLowerCase()
  if (selector.startsWith('.') && !selector.includes('[') && !selector.includes(' ')) {
    return node.className.split(/\s+/).includes(selector.slice(1))
  }
  const attribute = /^\[([A-Za-z-]+)(?:="([^"]*)")?\]$/.exec(selector)
  if (attribute !== null) {
    const key = attribute[1] as string
    const expected = attribute[2]
    const dataKey = key.startsWith('data-') ? toCamelCase(key.slice(5)) : undefined
    const value = node.attrs[key] ?? (dataKey !== undefined ? node.dataset[dataKey] : undefined)
    return expected === undefined ? value !== undefined : value === expected
  }
  return false
}

/** Text helper for assertions. */
export function textOf(node: FakeNode): string {
  return node.textContent
}

/** Install the fake DOM on `globalThis` and return the element registry. */
export function installFakeDom(): {
  registry: Map<string, FakeNode>
  document: Record<string, unknown>
  restore: () => void
} {
  const registry = new Map<string, FakeNode>()
  const create = (tag: string): FakeNode => new FakeNode(tag)
  const documentShim = {
    body: create('body'),
    getElementById(id: string): FakeNode {
      const existing = registry.get(id)
      if (existing !== undefined) return existing
      const node = create('div')
      node.setAttribute('id', id)
      registry.set(id, node)
      return node
    },
    createElement: create,
    createTextNode(text: string): FakeNode {
      return makeText(text)
    },
    querySelectorAll(selector: string): FakeNode[] {
      const roots = new Set<FakeNode>([documentShim.body, ...registry.values()])
      const seen = new Set<FakeNode>()
      const out: FakeNode[] = []
      for (const root of roots) {
        if (matchesSelector(root, selector) && !seen.has(root)) {
          seen.add(root)
          out.push(root)
        }
        for (const match of root.querySelectorAll(selector)) {
          if (!seen.has(match)) {
            seen.add(match)
            out.push(match)
          }
        }
      }
      return out
    },
  }

  const storage = new Map<string, string>()
  const previous = {
    document: Reflect.get(globalThis, 'document'),
    Node: Reflect.get(globalThis, 'Node'),
    localStorage: Reflect.get(globalThis, 'localStorage'),
    alert: Reflect.get(globalThis, 'alert'),
    confirm: Reflect.get(globalThis, 'confirm'),
    EventSource: Reflect.get(globalThis, 'EventSource'),
  }

  Reflect.set(globalThis, 'document', documentShim)
  Reflect.set(globalThis, 'Node', FakeNode)
  Reflect.set(globalThis, 'localStorage', {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  })
  Reflect.set(globalThis, 'alert', () => undefined)
  Reflect.set(globalThis, 'confirm', () => true)
  Reflect.set(globalThis, 'EventSource', class {
    addEventListener(): void {}
    close(): void {}
  })

  return {
    registry,
    document: documentShim,
    restore(): void {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) Reflect.deleteProperty(globalThis, key)
        else Reflect.set(globalThis, key, value)
      }
    },
  }
}
