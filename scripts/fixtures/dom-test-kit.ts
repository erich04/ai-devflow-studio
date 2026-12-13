// A minimal render fixture for Node tests. No selectors, layout, bubbling,
// implicit form actions or HTML parsing. Use a browser for those contracts.
class TestElement extends EventTarget {
  children: TestElement[] = []
  dataset: Record<string, string> = {}
  value = ''
  hidden = false
  checked = false
  className = ''
  #text = ''
  #attributes = new Map<string, string>()

  readonly tagName: string
  constructor(name: string) {
    super()
    this.tagName = name.toUpperCase()
  }

  get textContent(): string {
    return this.#text + this.children.map((child) => child.textContent).join('')
  }
  set textContent(value: string) {
    this.children.length = 0
    this.#text = value == null ? '' : String(value)
  }
  append(...nodes: TestElement[]) {
    for (const node of nodes) {
      if (!(node instanceof TestElement)) throw new Error('Only element children are supported')
      this.children.push(node)
    }
  }
  classList = {
    add: (value: string) => {
      this.className = [...new Set([...this.className.split(/\s+/), value])].filter(Boolean).join(' ')
    },
    contains: (value: string) => this.className.split(/\s+/).includes(value),
  }
  setAttribute(name: string, value: string) {
    this.#attributes.set(name, String(value))
  }
  getAttribute(name: string) {
    return this.#attributes.get(name) ?? null
  }
}

export function createTestDocument() {
  return {
    createElement(name: string) {
      return new TestElement(name)
    },
  }
}
