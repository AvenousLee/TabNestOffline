// Test helper: an in-memory bookmark tree that behaves like chrome.bookmarks.
import type { BmNode, BookmarkApi } from './mirror';

/** An in-memory bookmark tree that behaves like chrome.bookmarks (move index = position before removal). */
export function fakeBookmarks() {
  let n = 10;
  const nodes = new Map<string, { id: string; parentId?: string; title: string; url?: string; children?: string[] }>();
  nodes.set('0', { id: '0', title: '', children: ['1', '2'] });
  nodes.set('1', { id: '1', parentId: '0', title: 'Bookmarks bar', children: [] });
  nodes.set('2', { id: '2', parentId: '0', title: 'Other bookmarks', children: [] });
  const must = (id: string) => {
    const x = nodes.get(id);
    if (!x) throw new Error(`Can't find bookmark for id ${id}`);
    return x;
  };
  const view = (id: string, deep: boolean): BmNode => {
    const x = must(id);
    const kids = x.children?.map((c) => view(c, deep));
    return { id: x.id, parentId: x.parentId, title: x.title, url: x.url, index: x.parentId ? must(x.parentId).children!.indexOf(id) : undefined, ...(x.url ? {} : { children: deep ? kids : undefined }) };
  };
  const detach = (id: string) => {
    const x = must(id);
    if (x.parentId) must(x.parentId).children = must(x.parentId).children!.filter((c) => c !== id);
  };
  const drop = (id: string) => {
    must(id).children?.forEach(drop);
    nodes.delete(id);
  };
  const api: BookmarkApi = {
    getTree: async () => [view('0', true)],
    get: async (id) => [view(id, false)],
    getChildren: async (id) => must(id).children!.map((c) => view(c, false)),
    getSubTree: async (id) => [view(id, true)],
    create: async ({ parentId, index, title, url }) => {
      const id = String(n++);
      nodes.set(id, { id, parentId, title, url, ...(url ? {} : { children: [] }) });
      const list = must(parentId).children!;
      list.splice(index ?? list.length, 0, id);
      return view(id, false);
    },
    update: async (id, ch) => {
      if (must(id).parentId === '0') throw new Error("Can't modify the root bookmark folders.");
      Object.assign(must(id), ch);
      return view(id, false);
    },
    move: async (id, { parentId, index }) => {
      const x = must(id);
      const list = must(parentId).children!;
      let at = index ?? list.length;
      if (x.parentId === parentId && list.indexOf(id) < at) at--; // Chrome counts the old position
      detach(id);
      x.parentId = parentId;
      must(parentId).children!.splice(at, 0, id);
      return view(id, false);
    },
    remove: async (id) => {
      detach(id);
      drop(id);
    },
    removeTree: async (id) => {
      detach(id);
      drop(id);
    },
  };
  /** Folder tree as plain text, for easy checks. */
  const dump = (id: string): unknown => {
    const x = must(id);
    return x.url ? `${x.title} <${x.url}>` : { [x.title]: x.children!.map(dump) };
  };
  return { api, nodes, dump };
}
