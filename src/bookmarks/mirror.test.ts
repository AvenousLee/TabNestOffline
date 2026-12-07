import { describe, expect, it } from 'vitest';
import type { Space } from '../types';
import { ensureRoot, LOOSE_TITLE, pairFolder, pull, push, shapeOf, startLink, type BmNode, type BookmarkApi, type BookmarkLink } from './mirror';

/** An in-memory bookmark tree that behaves like chrome.bookmarks (move index = position before removal). */
function fakeBookmarks() {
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

const space = (): Space => ({
  id: 's1',
  name: 'Work',
  color: '#d64c78',
  updatedAt: '2026-01-01T00:00:00.000Z',
  share: { mode: 'snapshot' },
  collections: [
    {
      id: 'c1',
      name: 'Tools',
      cards: [
        { id: 'k1', title: 'GitHub', url: 'https://github.com/' },
        { id: 'k2', title: 'Just a note', url: '' },
        { id: 'k3', title: 'MDN', url: 'https://developer.mozilla.org/' },
      ],
    },
    { id: 'c2', name: 'Docs', cards: [{ id: 'k4', title: 'Forgejo', url: 'https://forgejo.org/' }] },
  ],
});

async function linked() {
  const fb = fakeBookmarks();
  const root = await ensureRoot(fb.api);
  const sp = space();
  let link: BookmarkLink = await startLink(fb.api, sp, root, new Set());
  link = (await push(fb.api, sp, link)).link;
  return { ...fb, root, sp, link };
}

describe('bookmark mirror', () => {
  it('makes TabNest / space / collection folders with the cards as bookmarks (notes left out)', async () => {
    const { dump, root } = await linked();
    expect(dump(root)).toEqual({
      TabNest: [{ Work: [{ Tools: ['GitHub <https://github.com/>', 'MDN <https://developer.mozilla.org/>'] }, { Docs: ['Forgejo <https://forgejo.org/>'] }] }],
    });
  });

  it('push then pull changes nothing', async () => {
    const { api, sp, link } = await linked();
    const res = await pull(api, sp, link);
    expect(res.changed).toBe(false);
    expect((await push(api, sp, res.link)).link.cards).toEqual(link.cards);
  });

  it('pulls edits made in Chrome: rename, new bookmark, move, delete', async () => {
    const { api, sp, link } = await linked();
    await api.update(link.cards.k1, { title: 'GitHub home' });
    await api.create({ parentId: link.cols.c2, title: 'Vite', url: 'https://vite.dev/' });
    await api.move(link.cards.k3, { parentId: link.cols.c2, index: 0 });
    await api.remove(link.cards.k4);
    await api.update(link.cols.c1, { title: 'My tools' });
    const res = await pull(api, sp, link);
    expect(res.changed).toBe(true);
    const [tools, docs] = res.space.collections;
    expect(tools.name).toBe('My tools');
    // The note card stays; GitHub is renamed and keeps its id.
    expect(tools.cards.map((c) => [c.id, c.title])).toEqual([
      ['k1', 'GitHub home'],
      ['k2', 'Just a note'],
    ]);
    expect(docs.cards.map((c) => c.title)).toEqual(['MDN', 'Vite']);
    expect(docs.cards[0].id).toBe('k3');
  });

  it('a new folder in Chrome becomes a collection; loose bookmarks go to Loose bookmarks', async () => {
    const { api, sp, link } = await linked();
    const f = await api.create({ parentId: link.folderId, title: 'Reading' });
    await api.create({ parentId: f.id, title: 'Blog', url: 'https://example.com/blog' });
    await api.create({ parentId: link.folderId, title: 'Loose', url: 'https://example.com/loose' });
    const res = await pull(api, sp, link);
    expect(res.space.collections.map((c) => c.name)).toEqual([LOOSE_TITLE, 'Tools', 'Docs', 'Reading']);
    expect(res.space.collections[0].cards.map((c) => c.title)).toEqual(['Loose']);
    // The bookmark stays where it is in Chrome.
    const again = await push(api, res.space, res.link);
    expect((await api.getChildren(link.folderId)).map((n) => n.title)).toEqual(['Tools', 'Docs', 'Reading', 'Loose']);
    expect(again.link.loose).toBe(res.space.collections[0].id);
  });

  it('pushes edits made in TabNest: rename, reorder, move between collections, delete', async () => {
    const { api, sp, link, dump, root } = await linked();
    const edited: Space = {
      ...sp,
      name: 'Work stuff',
      collections: [
        { id: 'c2', name: 'Docs', cards: [{ id: 'k3', title: 'MDN docs', url: 'https://developer.mozilla.org/' }, ...sp.collections[1].cards] },
        { id: 'c1', name: 'Tools', cards: [sp.collections[0].cards[0]] },
      ],
    };
    const res = await push(api, edited, link);
    expect(dump(root)).toEqual({
      TabNest: [{ 'Work stuff': [{ Docs: ['MDN docs <https://developer.mozilla.org/>', 'Forgejo <https://forgejo.org/>'] }, { Tools: ['GitHub <https://github.com/>'] }] }],
    });
    expect(res.link.cards.k3).toBe(link.cards.k3); // moved, not re-created
    // A deleted collection removes its folder.
    await push(api, { ...edited, collections: [edited.collections[0]] }, res.link);
    expect(dump(root)).toEqual({ TabNest: [{ 'Work stuff': [{ Docs: ['MDN docs <https://developer.mozilla.org/>', 'Forgejo <https://forgejo.org/>'] }] }] });
  });

  it('leaves bookmarks it did not make alone when pushing', async () => {
    const { api, sp, link } = await linked();
    const deeper = await api.create({ parentId: link.cols.c1, title: 'Sub folder' });
    await push(api, sp, link);
    expect((await api.get(deeper.id))[0].title).toBe('Sub folder');
  });

  it('reports a space folder deleted in Chrome', async () => {
    const { api, sp, link } = await linked();
    await api.removeTree(link.folderId);
    expect((await pull(api, sp, link)).gone).toBe(true);
    expect((await push(api, sp, link)).gone).toBe(true);
  });

  it('reuses a same-named folder (e.g. from another PC via Chrome sync) and pairs matching items', async () => {
    const { api, root, sp, link, nodes } = await linked();
    const again = await startLink(api, sp, root, new Set());
    expect(again).toEqual({ folderId: link.folderId, cols: link.cols, cards: link.cards, made: true });
    const before = nodes.size;
    await push(api, sp, again);
    expect(nodes.size).toBe(before); // nothing duplicated
  });

  it('records the shape of the space it synced', async () => {
    const { api, sp, link } = await linked();
    expect(link.hash).toBe(shapeOf(sp));
    expect((await pull(api, sp, link)).link.hash).toBe(shapeOf(sp));
  });

  describe('linked to the Bookmarks bar', () => {
    /** A bar with a mix of folders and loose bookmarks, like most people's. */
    async function bar() {
      const fb = fakeBookmarks();
      const { api } = fb;
      await api.create({ parentId: '1', title: 'Google', url: 'https://google.com/' });
      const game = await api.create({ parentId: '1', title: 'Game' });
      await api.create({ parentId: game.id, title: 'Steam', url: 'https://store.steampowered.com/' });
      const deeper = await api.create({ parentId: game.id, title: 'Old games' });
      await api.create({ parentId: deeper.id, title: 'Retro', url: 'https://retro.example/' });
      await api.create({ parentId: '1', title: 'Wikipedia', url: 'https://wikipedia.org/' });
      const novels = await api.create({ parentId: '1', title: 'Novels' });
      await api.create({ parentId: novels.id, title: 'Book 1', url: 'https://books.example/1' });
      const sp: Space = { id: 'b', name: 'Bookmarks bar', color: '#000', updatedAt: '2026-01-01T00:00:00.000Z', share: { mode: 'snapshot' }, collections: [] };
      const res = await pull(api, sp, await pairFolder(api, sp, '1'));
      return { ...fb, game, novels, sp: res.space, link: res.link };
    }

    it('reads the bar: folders become collections, loose bookmarks one collection, deeper folders left out', async () => {
      const { sp } = await bar();
      expect(sp.collections.map((c) => [c.name, c.cards.map((k) => k.title)])).toEqual([
        [LOOSE_TITLE, ['Google', 'Wikipedia']],
        ['Game', ['Steam']],
        ['Novels', ['Book 1']],
      ]);
    });

    it('changes nothing in Chrome by just reading it', async () => {
      const { api, sp, link, dump } = await bar();
      const before = JSON.stringify(dump('1'));
      const res = await push(api, sp, link);
      expect(JSON.stringify(dump('1'))).toBe(before);
      expect((await pull(api, sp, res.link)).changed).toBe(false);
    });

    it('organising in TabNest changes the bar, keeping the mix of folders and bookmarks', async () => {
      const { api, sp, link, dump } = await bar();
      const [loose, game, novels] = sp.collections;
      const edited: Space = {
        ...sp,
        name: 'My bar', // Chrome's own folders can't be renamed: stays "Bookmarks bar"
        collections: [
          { ...loose, cards: [loose.cards[1]] }, // Google moved into Novels
          { ...novels, name: 'To read', cards: [loose.cards[0], ...novels.cards] },
          game, // Game and Novels swapped
        ],
      };
      await push(api, edited, link);
      expect(dump('1')).toEqual({
        'Bookmarks bar': [
          { 'To read': ['Google <https://google.com/>', 'Book 1 <https://books.example/1>'] },
          'Wikipedia <https://wikipedia.org/>',
          { Game: ['Steam <https://store.steampowered.com/>', { 'Old games': ['Retro <https://retro.example/>'] }] },
        ],
      });
    });

    it('leaves the TabNest folder (other spaces) out', async () => {
      const { api, sp, link } = await bar();
      const root = await ensureRoot(api);
      const res = await pull(api, sp, link, new Set([root]));
      expect(res.changed).toBe(false);
      await push(api, res.space, res.link);
      expect((await api.get(root))[0].title).toBe('TabNest');
    });

    it('a deleted loose card removes the bookmark; a new collection becomes a folder at the end', async () => {
      const { api, sp, link, dump } = await bar();
      const [loose, ...rest] = sp.collections;
      await push(api, { ...sp, collections: [{ ...loose, cards: [loose.cards[0]] }, ...rest, { id: 'n', name: 'New', cards: [{ id: 'x', title: 'X', url: 'https://x.example/' }] }] }, link);
      const top = (dump('1') as Record<string, unknown[]>)['Bookmarks bar'];
      expect(top.map((x) => (typeof x === 'string' ? x : Object.keys(x as object)[0]))).toEqual(['Google <https://google.com/>', 'Game', 'Novels', 'New']);
    });
  });
});
