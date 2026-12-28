import { embedded } from './embed';

const memory = new Map<string, string>();

/** What the editor remembers between visits. Inside another application, nothing outlives the page. */
export const browserStore: Pick<Storage, 'getItem' | 'setItem'> = {
  getItem: (key) => (embedded ? memory.get(key) ?? null : localStorage.getItem(key)),
  setItem: (key, value) => {
    if (embedded) memory.set(key, value);
    else localStorage.setItem(key, value);
  },
};
