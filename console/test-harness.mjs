// Test-only loader: evaluates the shared view with an injected fake React in a vm
// context, so UI tests need neither a DOM nor the bundled React runtime.
import vm from 'node:vm';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';

const read = file => readFile(new URL(file, import.meta.url), 'utf8');
const stripModule = source => source.replace(/^import .*;\n/gm, '').replace(/^export /gm, '');

/** Returns { factory(require) -> { WorldConsole, flattenDictionary } } evaluated in `context`. */
export async function loadConsole(context) {
  const dictionaries = Object.fromEntries(await Promise.all(['en', 'zh'].map(async locale => [locale, JSON.parse(await read(`locale/${locale}.json`))])));
  const source = `(function factory(require) {\nconst React = require('react');\nconst DICTIONARIES = ${JSON.stringify(dictionaries)};\n${stripModule(await read('operator-client.js') + '\n' + await read('runtime-client.js'))}\n${stripModule(await read('view.js'))}\nreturn { WorldConsole, flattenDictionary };\n})`;
  return { factory: vm.runInNewContext(source, context) };
}

// The names of WorldConsole's states and refs, in the order the component asks for them, read from view.js itself:
// every `const [name, setName] = useState(` and `const name = useRef(` in the component's body. A test addresses a
// state or a ref by that name, never by its position, so adding, removing or moving a hook changes no test.
function hookNames() {
  const source = readFileSync(new URL('view.js', import.meta.url), 'utf8');
  const body = source.slice(source.indexOf('export function WorldConsole('), source.indexOf('\nexport function flattenDictionary'));
  const states = [...body.matchAll(/const \[(\w+), set\w+\] = useState\(/g)].map(match => match[1]);
  const refs = [...body.matchAll(/const (\w+) = useRef\(/g)].map(match => match[1]);
  // Any other way of calling a hook would put the names out of step with the calls: refuse rather than guess.
  if (states.length !== (body.match(/useState\(/g) || []).length || refs.length !== (body.match(/useRef\(/g) || []).length) throw new Error('test-harness: every useState/useRef in WorldConsole must be `const [x, setX] = useState(` / `const x = useRef(`');
  return { states, refs };
}

const nodes = tree => !tree || typeof tree !== 'object' ? [] : [tree, ...tree.children.flatMap(nodes)];
const textOf = node => typeof node === 'boolean' || node == null ? '' : typeof node !== 'object' ? String(node) : node.children.map(textOf).join(' ');

/**
 * A fake React for WorldConsole whose states live by name in `state` ({ token, data, tab, ... }). What `state` holds
 * before the first render is the preset; it stays live, so a test reads and writes `state.tab` as the page's own setter
 * would. A key that is not one of WorldConsole's states throws at the next render. `onElement(type, props)` sees every
 * element as it is made. Returns { React, refs, rendered }: `refs.name` is the ref object of that name (an unknown name
 * throws); `rendered(() => component(props))` runs one render pass and checks that every hook was called.
 */
export function fakeReact(state, { onElement } = {}) {
  const names = hookNames(), store = new Map();
  const check = () => { for (const name of Object.keys(state)) if (!names.states.includes(name)) throw new Error(`test-harness: WorldConsole has no state "${name}"`); };
  check();
  let stateCursor = 0, refCursor = 0;
  const React = {
    Fragment: 'fragment',
    useState: initial => {
      const name = names.states[stateCursor++];
      if (!Object.hasOwn(state, name)) state[name] = typeof initial === 'function' ? initial() : initial;
      return [state[name], value => { state[name] = typeof value === 'function' ? value(state[name]) : value; }];
    },
    useRef: initial => { const name = names.refs[refCursor++]; if (!store.has(name)) store.set(name, { current: initial }); return store.get(name); },
    useEffect() {},
    createElement: (type, props, ...children) => { onElement?.(type, props || {}); return { type, props: props || {}, children: children.flat(Infinity) }; },
  };
  const refs = new Proxy({}, {
    get: (_, name) => {
      if (typeof name !== 'string') return undefined;
      if (!names.refs.includes(name)) throw new Error(`test-harness: WorldConsole has no ref "${name}"`);
      if (!store.has(name)) store.set(name, { current: undefined });
      return store.get(name);
    },
  });
  const rendered = pass => {
    check();
    stateCursor = 0; refCursor = 0;
    const tree = pass();
    if (stateCursor !== names.states.length || refCursor !== names.refs.length) throw new Error('test-harness: WorldConsole called its hooks in a different number than view.js declares');
    return tree;
  };
  return { React, refs, rendered };
}

/**
 * Mounts WorldConsole with fakeReact(state) in `context` (the globals the page sees: window, sessionStorage, fetch, ...).
 * Returns render(t = key => key, props = {}), the live `state`, `refs`, nodes(tree), textOf(node), and by visible label
 * (with key => key, the dictionary key): buttons(label, tree?), button(label, tree?), press(label).
 */
export async function mountConsole(context, { state = {}, onElement } = {}) {
  const { React, refs, rendered } = fakeReact(state, { onElement });
  const loaded = await loadConsole(context);
  const { WorldConsole: component, flattenDictionary } = loaded.factory(() => React);
  const render = (t = key => key, props = {}) => rendered(() => component({ t, ...props }));
  const buttons = (label, tree = render()) => nodes(tree).filter(node => node.type === 'button' && node.children.includes(label));
  const button = (label, tree) => buttons(label, tree)[0];
  const press = (label, ...args) => { const found = button(label); if (!found) throw new Error(`test-harness: no button "${label}"`); return found.props.onClick(...args); };
  return { render, state, refs, nodes, textOf, buttons, button, press, flattenDictionary, component };
}
