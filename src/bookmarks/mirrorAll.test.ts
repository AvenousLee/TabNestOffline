import { describe, expect, it } from 'vitest';
import type { Space } from '../types';
import { pairAll, pullAll, pushAll } from './mirrorAll';
import { fakeBookmarks } from './fakeBookmarks';

/** Bookmarks like most people's: loose ones on the bar, folders, a folder inside a folder, Other bookmarks. */
async function setup() {
  const fb = fakeBookmarks();
  const { api } = fb;
  const c = (parentId: string, title: string, url?: string) => api.create({ parentId, title, url });
  await c('1', 'Google', 'https://google.com/');
  const game = await c('1', 'Game');
  await c(game.id, 'Steam', 'https://store.steampowered.com/');
  const old = await c(game.id, 'Old games');
  await c(old.id, 'Retro', 'https://retro.example/');
  await c('1', 'Wikipedia', 'https://wikipedia.org/');
  const novels = await c('2', 'To read novel');
  await c(novels.id, 'Book 1', 'https://books.example/1');
  await c(novels.id, 'Book 2', 'https://books.example/2');
  await c('2', 'Shutterstock', 'https://shutterstock.com/');
  const empty: Space = { id: 'all', name: 'Chrome bookmarks', color: '#000', updatedAt: '2026-01-01T00:00:00.000Z', share: { mode: 'snapshot' }, collections: [] };
  const res = await pullAll(api, empty, await pairAll(api, empty));
  return { ...fb, sp: res.space, link: res.link, ids: { game: game.id, old: old.id, novels: novels.id } };
}
const names = (sp: Space) => sp.collections.map((c) => [c.name, c.cards.map((k) => k.title)]);

describe('all bookmarks in one space', () => {
  it('hides folders that only hold other folders', async () => {
    const { api, sp, link } = await setup();
    const box = await api.create({ parentId: '2', title: 'Box' });
    const inner = await api.create({ parentId: box.id, title: 'Inner' });
    await api.create({ parentId: inner.id, title: 'X', url: 'https://x.example/' });
    await api.create({ parentId: '2', title: 'Empty' });
    const res = await pullAll(api, sp, link);
    const names = res.space.collections.map((c) => c.name);
    expect(names).toContain('Box / Inner');
    expect(names).toContain('Empty'); // empty, but no sub folders: somewhere to put bookmarks
    expect(names).not.toContain('Box');
    expect((await pushAll(api, res.space, res.link)).link.cols).toEqual(res.link.cols);
  });

  it('makes every folder a collection, in Chrome order', async () => {
    const { sp } = await setup();
    expect(names(sp)).toEqual([
      ['Bookmarks bar', ['Google', 'Wikipedia']],
      ['Game', ['Steam']],
      ['Game / Old games', ['Retro']],
      ['Other bookmarks', ['Shutterstock']],
      ['To read novel', ['Book 1', 'Book 2']],
    ]);
  });

  it('changes nothing in Chrome by reading it, and pull after push is a no-op', async () => {
    const { api, sp, link, dump } = await setup();
    const before = JSON.stringify(dump('0'));
    const res = await pushAll(api, sp, link);
    expect(JSON.stringify(dump('0'))).toBe(before);
    expect((await pullAll(api, sp, res.link)).changed).toBe(false);
  });

  it('organising in TabNest changes Chrome: move a card, reorder, rename, new collection', async () => {
    const { api, sp, link, dump } = await setup();
    const [bar, game, old, other, novels] = sp.collections;
    const edited: Space = {
      ...sp,
      collections: [
        { ...bar, cards: [bar.cards[1]] }, // Google moves to the novels
        old, // Old games before Game: but they aren't side by side in Chrome, so nothing to reorder
        game,
        other,
        { ...novels, name: 'Novels', cards: [novels.cards[1], bar.cards[0], novels.cards[0]] },
        { id: 'n', name: 'Work', cards: [{ id: 'w', title: 'Jira', url: 'https://jira.example/' }] },
      ],
    };
    const res = await pushAll(api, edited, link);
    expect(dump('0')).toEqual({
      '': [
        { 'Bookmarks bar': [{ Game: ['Steam <https://store.steampowered.com/>', { 'Old games': ['Retro <https://retro.example/>'] }] }, 'Wikipedia <https://wikipedia.org/>'] },
        {
          'Other bookmarks': [
            { Novels: ['Book 2 <https://books.example/2>', 'Google <https://google.com/>', 'Book 1 <https://books.example/1>'] },
            'Shutterstock <https://shutterstock.com/>',
            { Work: ['Jira <https://jira.example/>'] },
          ],
        },
      ],
    });
    // And reading it back gives the same space.
    expect((await pullAll(api, edited, res.link)).changed).toBe(false);
  });

  it('reorders side-by-side folders', async () => {
    const { api, sp, link } = await setup();
    const novels2 = await api.create({ parentId: '2', index: 0, title: 'Comics' });
    const res = await pullAll(api, sp, link);
    expect(res.space.collections.map((c) => c.name)).toEqual(['Bookmarks bar', 'Game', 'Game / Old games', 'Other bookmarks', 'Comics', 'To read novel']);
    const [a, b, c, d, comics, novels] = res.space.collections;
    await pushAll(api, { ...res.space, collections: [a, b, c, d, novels, comics] }, res.link);
    expect((await api.getChildren('2')).map((n) => n.title)).toEqual(['To read novel', 'Comics', 'Shutterstock']);
    expect((await api.get(novels2.id))[0].title).toBe('Comics');
  });

  it('takes in edits made in Chrome', async () => {
    const { api, sp, link, ids } = await setup();
    await api.update(ids.game, { title: 'Games' });
    await api.move(ids.old, { parentId: '2' }); // Old games moved to Other bookmarks
    await api.create({ parentId: '1', title: 'YouTube', url: 'https://youtube.com/' });
    const res = await pullAll(api, sp, link);
    expect(names(res.space)).toEqual([
      ['Bookmarks bar', ['Google', 'Wikipedia', 'YouTube']],
      ['Games', ['Steam']],
      ['Other bookmarks', ['Shutterstock']],
      ['To read novel', ['Book 1', 'Book 2']],
      ['Old games', ['Retro']], // moved: now after To read novel, as in Chrome
    ]);
    expect(res.space.collections[4].id).toBe(sp.collections[2].id);
    expect((await pushAll(api, res.space, res.link)).link.cards).toEqual(res.link.cards);
  });

  it('deleting a collection deletes its folder but keeps the folders inside it', async () => {
    const { api, sp, link, dump } = await setup();
    await pushAll(api, { ...sp, collections: sp.collections.filter((c) => c.name !== 'Game') }, link);
    expect((dump('1') as Record<string, unknown[]>)['Bookmarks bar']).toEqual(['Google <https://google.com/>', { 'Old games': ['Retro <https://retro.example/>'] }, 'Wikipedia <https://wikipedia.org/>']);
  });

  it('leaves out folders of other spaces', async () => {
    const { api, sp, link, ids } = await setup();
    const res = await pullAll(api, sp, link, new Set([ids.game]));
    expect(res.space.collections.map((c) => c.name)).toEqual(['Bookmarks bar', 'Other bookmarks', 'To read novel']);
  });

  it('pairs an existing space instead of doubling it', async () => {
    const { api, sp, nodes } = await setup();
    const again = await pairAll(api, sp);
    const before = nodes.size;
    const res = await pullAll(api, sp, again);
    await pushAll(api, res.space, res.link);
    expect(nodes.size).toBe(before);
    expect(res.space.collections.length).toBe(sp.collections.length);
  });
});

describe('a folder in two spaces', () => {
  it('a change in one space reaches the other through Chrome', async () => {
    const { api, sp: all, link: allLink, ids } = await setup();
    // Space B shows just the "To read novel" folder.
    const b0: Space = { id: 'b', name: 'Novels', color: '#000', updatedAt: '2026-01-01T00:00:00.000Z', share: { mode: 'snapshot' }, collections: [] };
    const { pairFolder, pull, push } = await import('./mirror');
    let b = await pull(api, b0, await pairFolder(api, b0, ids.novels));
    expect(b.space.collections.map((c) => [c.name, c.cards.map((k) => k.title)])).toEqual([['Loose bookmarks', ['Book 1', 'Book 2']]]);

    // Organise in B: Book 2 first, Book 1 renamed.
    const loose = b.space.collections[0];
    const bEdited: Space = { ...b.space, collections: [{ ...loose, cards: [loose.cards[1], { ...loose.cards[0], title: 'Book one' }] }] };
    const bPushed = await push(api, bEdited, b.link);
    // The "all" space picks it up from Chrome.
    let a = await pullAll(api, all, allLink);
    expect(a.space.collections.find((c) => c.name === 'To read novel')!.cards.map((k) => k.title)).toEqual(['Book 2', 'Book one']);

    // Organise in the "all" space: move Steam into the novels folder.
    const game = a.space.collections.find((c) => c.name === 'Game')!;
    const novels = a.space.collections.find((c) => c.name === 'To read novel')!;
    const aEdited: Space = {
      ...a.space,
      collections: a.space.collections.map((c) => (c === game ? { ...c, cards: [] } : c === novels ? { ...c, cards: [...c.cards, game.cards[0]] } : c)),
    };
    const aPushed = await pushAll(api, aEdited, a.link);
    b = await pull(api, bEdited, bPushed.link);
    expect(b.space.collections[0].cards.map((k) => k.title)).toEqual(['Book 2', 'Book one', 'Steam']);

    // Settled: neither has anything more to do.
    // Game now only holds a folder, so it is no longer shown; after that nothing changes.
    a = await pullAll(api, aEdited, aPushed.link);
    expect(a.space.collections.some((c) => c.name === 'Game')).toBe(false);
    expect((await pullAll(api, a.space, a.link)).changed).toBe(false);
    expect((await pull(api, b.space, b.link)).changed).toBe(false);
  });
});

describe('folders inside folders are named by their path', () => {
  it('renaming "Game / Old games" in TabNest renames just that folder', async () => {
    const { api, sp, link, ids } = await setup();
    const res = await pushAll(api, { ...sp, collections: sp.collections.map((c) => (c.name === 'Game / Old games' ? { ...c, name: 'Game / Retro games' } : c)) }, link);
    expect((await api.get(ids.old))[0].title).toBe('Retro games');
    expect((await api.get(ids.game))[0].title).toBe('Game');
    // Typing just a name works too.
    const back = await pullAll(api, sp, res.link);
    await pushAll(api, { ...back.space, collections: back.space.collections.map((c) => (c.name === 'Game / Retro games' ? { ...c, name: 'Classics' } : c)) }, back.link);
    expect((await api.get(ids.old))[0].title).toBe('Classics');
  });

  it('renaming a parent folder in Chrome renames the paths below it', async () => {
    const { api, sp, link, ids } = await setup();
    await api.update(ids.game, { title: 'Games' });
    const res = await pullAll(api, sp, link);
    expect(res.space.collections.map((c) => c.name).slice(1, 3)).toEqual(['Games', 'Games / Old games']);
  });

  it('a folder whose own name has " / " in it stays as it is', async () => {
    const { api, sp, link, ids } = await setup();
    await api.update(ids.old, { title: 'NES / SNES' });
    const res = await pullAll(api, sp, link);
    expect(res.space.collections[2].name).toBe('Game / NES / SNES');
    await pushAll(api, res.space, res.link);
    expect((await api.get(ids.old))[0].title).toBe('NES / SNES');
  });
});
