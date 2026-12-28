import type { Memento } from 'vscode';

/**
 * In-memory stand-in for the global-state Memento that PinStore and RecencyStore persist to.
 * As in VS Code, any write replaces every stored value with a parsed copy, so a value keeps
 * its identity only until something else is written.
 */
export function fakeMemento(): Memento {
  let store = new Map<string, unknown>();
  return {
    keys: () => [...store.keys()],
    get: <T>(key: string, defaultValue?: T) =>
      store.has(key) ? (store.get(key) as T) : defaultValue,
    update: (key: string, value: unknown) => {
      store = structuredClone(store).set(key, structuredClone(value));
      return Promise.resolve();
    },
  };
}
