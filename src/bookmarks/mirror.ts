// Two-way mirror between a space and a Chrome bookmark folder:
//
//   <folder>                       = the space (e.g. "Bookmarks bar", or a folder in "TabNest")
//   <folder> / <sub folder>        = a collection
//   <folder> / <sub folder> / <bookmark> = a card
//   <folder> / <bookmark>          = a card in the "Loose bookmarks" collection
//
// A device-only "link" remembers which bookmark belongs to which collection or card
// (bookmark ids differ on every PC, so it is never synced or shared).
// push = make the bookmarks match the space; pull = take edits made in Chrome into the space.
// Both are idempotent: running one right after the other changes nothing.

import type { Card, Collection, Space } from '../types';
import { newId, nowIso } from '../lib/util';

export interface BmNode {
  id: string;
  parentId?: string;
  index?: number;
  title: string;
  url?: string;
  children?: BmNode[];
}

/** The part of chrome.bookmarks used here (a fake one in tests). */
export interface BookmarkApi {
  getTree(): Promise<BmNode[]>;
  get(id: string): Promise<BmNode[]>;
  getChildren(id: string): Promise<BmNode[]>;
  getSubTree(id: string): Promise<BmNode[]>;
  create(b: { parentId: string; index?: number; title: string; url?: string }): Promise<BmNode>;
  update(id: string, changes: { title?: string; url?: string }): Promise<BmNode>;
  move(id: string, dest: { parentId: string; index?: number }): Promise<BmNode>;
  remove(id: string): Promise<void>;
  removeTree(id: string): Promise<void>;
}

export interface BookmarkLink {
  /** The space's folder ('' until the background worker has made one in "TabNest"). */
  folderId: string;
  /** collection id -> folder id */
  cols: Record<string, string>;
  /** card id -> bookmark id */
  cards: Record<string, string>;
  /** The collection holding the bookmarks that sit straight in the space's folder (not in a sub folder). */
  loose?: string;
  /** "all": the space holds every bookmark, each Chrome folder a collection (mirrorAll.ts); folderId is then '0'. */
  mode?: 'all';
  /** "all" mode: folder id -> the folder it was in at the last push/pull (a folder moved in Chrome is placed anew). */
  parents?: Record<string, string>;
  /** TabNest made the folder (so it may offer to delete it); false for the user's own folders. */
  made?: boolean;
  /** Shape of the space at the last push/pull: tells whether TabNest has changes not yet in bookmarks.
   *  Missing on a new link: the worker then pairs up what's already there and takes it in. */
  hash?: string;
}

export const ROOT_TITLE = 'TabNest';
/** Name of the collection for bookmarks that aren't in a sub folder. */
export const LOOSE_TITLE = 'Loose bookmarks';
export const linkKey = (spaceId: string) => `bmlink:${spaceId}`;
export const ROOT_KEY = 'bmroot';

/** Chrome's own top folders (Bookmarks bar, Other bookmarks, Mobile bookmarks) can't be renamed or deleted. */
export const isTopFolder = (n: BmNode) => !n.parentId || n.parentId === '0';

/** Cards without a real link (e.g. note cards) can't be bookmarks; they stay in TabNest only. */
export function isBookmarkable(url: string): boolean {
  if (!url.trim()) return false;
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

/** Chrome tidies links (e.g. adds a final "/"), so compare them the way it does. */
export function sameUrl(a: string, b: string): boolean {
  if (a === b) return true;
  try {
    return new URL(a).href === new URL(b).href;
  } catch {
    return false;
  }
}

/** What the bookmarks reflect of a space: names, order, titles, links. */
export function shapeOf(space: Space): string {
  return JSON.stringify([space.name, space.collections.map((c) => [c.id, c.name, c.cards.filter((k) => isBookmarkable(k.url)).map((k) => [k.id, k.title, k.url])])]);
}

async function subtree(api: BookmarkApi, id: string): Promise<BmNode | undefined> {
  if (!id) return undefined;
  try {
    return (await api.getSubTree(id))[0];
  } catch {
    return undefined; // deleted in Chrome
  }
}

/** The "TabNest" folder on the bookmarks bar (found or made). */
export async function ensureRoot(api: BookmarkApi, savedId?: string): Promise<string> {
  if (savedId) {
    try {
      const [n] = await api.get(savedId);
      if (n && !n.url) return savedId;
    } catch {
      /* deleted: find or make it again */
    }
  }
  const bar = (await api.getTree())[0].children![0];
  const found = (await api.getChildren(bar.id)).find((n) => !n.url && n.title === ROOT_TITLE);
  return found ? found.id : (await api.create({ parentId: bar.id, title: ROOT_TITLE })).id;
}

/**
 * Link a space to a folder that already exists: pairs collections with sub folders of the same
 * name and cards with bookmarks of the same link, so nothing is doubled. The next pull takes in the rest.
 */
export async function pairFolder(api: BookmarkApi, space: Space, folderId: string): Promise<BookmarkLink> {
  const link: BookmarkLink = { folderId, cols: {}, cards: {} };
  const tree = await subtree(api, folderId);
  const folders = (tree?.children ?? []).filter((n) => !n.url);
  const usedFolders = new Set<string>();
  for (const col of space.collections) {
    const f = folders.find((x) => x.title === col.name && !usedFolders.has(x.id));
    if (!f) continue;
    usedFolders.add(f.id);
    link.cols[col.id] = f.id;
    const used = new Set<string>();
    for (const card of col.cards) {
      const b = (f.children ?? []).find((x) => x.url && !used.has(x.id) && sameUrl(x.url, card.url));
      if (b) {
        used.add(b.id);
        link.cards[card.id] = b.id;
      }
    }
  }
  return link;
}

/**
 * First link for a space shown in "TabNest". Reuses a folder of the same name there (e.g. made on
 * another PC and brought here by Chrome's bookmark sync), else makes one.
 */
export async function startLink(api: BookmarkApi, space: Space, rootId: string, taken: Set<string>): Promise<BookmarkLink> {
  const existing = (await api.getChildren(rootId)).find((n) => !n.url && n.title === space.name && !taken.has(n.id));
  if (!existing) return { folderId: (await api.create({ parentId: rootId, title: space.name })).id, cols: {}, cards: {}, made: true };
  return { ...(await pairFolder(api, space, existing.id)), made: true };
}

const invert = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [v, k]));

export interface PullResult {
  space: Space;
  link: BookmarkLink;
  changed: boolean;
  /** The space's folder was deleted in Chrome: the link should end (the space stays). */
  gone?: boolean;
}

/**
 * Take what was changed in Chrome's bookmarks into the space.
 * `skip`: folders that aren't collections here (the "TabNest" folder, folders linked to other spaces).
 */
export async function pull(api: BookmarkApi, space: Space, link: BookmarkLink, skip: Set<string> = new Set()): Promise<PullResult> {
  const tree = await subtree(api, link.folderId);
  if (!tree) return { space, link, changed: false, gone: true };

  const colByFolder = invert(link.cols);
  const cardByBm = invert(link.cards);
  const oldCols = new Map(space.collections.map((c) => [c.id, c]));
  const oldCards = new Map(space.collections.flatMap((c) => c.cards.map((k) => [k.id, k] as const)));
  const next: BookmarkLink = { folderId: link.folderId, cols: {}, cards: {}, ...(link.made ? { made: true } : {}) };
  const placed = new Set<string>();

  /** The cards for a list of bookmarks, keeping the cards' ids and what only TabNest has. */
  const cardsFor = (bookmarks: BmNode[], old: Collection | undefined): Card[] => {
    const cards: Card[] = [];
    for (const b of bookmarks) {
      if (!b.url) continue; // deeper folders stay in Chrome only
      const oldCard = cardByBm[b.id] ? oldCards.get(cardByBm[b.id]) : undefined;
      const title = b.title || b.url;
      const card: Card = oldCard ? { ...oldCard, title, url: sameUrl(oldCard.url, b.url) ? oldCard.url : b.url } : { id: newId(), title, url: b.url };
      next.cards[card.id] = b.id;
      placed.add(card.id);
      cards.push(card);
    }
    // Cards that aren't bookmarks (notes, or new ones not copied yet) stay where they were.
    old?.cards.forEach((c, i) => {
      if (!link.cards[c.id] && !placed.has(c.id)) cards.splice(Math.min(i, cards.length), 0, c);
    });
    return cards;
  };

  const children = (tree.children ?? []).filter((n) => n.url || !skip.has(n.id));
  const collections: Collection[] = [];
  for (const f of children.filter((n) => !n.url)) {
    const old = colByFolder[f.id] ? oldCols.get(colByFolder[f.id]) : undefined;
    const col: Collection = old ? { ...old, name: f.title || old.name } : { id: newId(), name: f.title || 'Untitled', cards: [] };
    next.cols[col.id] = f.id;
    collections.push({ ...col, cards: cardsFor(f.children ?? [], old) });
  }

  // Bookmarks straight in the space's folder: the "Loose bookmarks" collection.
  const looseBms = children.filter((n) => n.url);
  const oldLoose = link.loose ? oldCols.get(link.loose) : undefined;
  let looseCol: Collection | undefined;
  if (looseBms.length || oldLoose) {
    const col = oldLoose ?? { id: newId(), name: LOOSE_TITLE, cards: [] };
    looseCol = { ...col, cards: cardsFor(looseBms, oldLoose) };
    next.loose = col.id;
  }

  // Collections not in the bookmarks yet, and the loose one, stay where they were (a new loose one goes first).
  space.collections.forEach((c, i) => {
    const keep = c.id === oldLoose?.id ? looseCol : !link.cols[c.id] && !next.cols[c.id] ? c : undefined;
    if (keep) collections.splice(Math.min(i, collections.length), 0, keep);
  });
  if (looseCol && !oldLoose) collections.unshift(looseCol);

  // Chrome's own top folders keep the space's name from TabNest.
  const name = isTopFolder(tree) ? space.name : tree.title || space.name;
  const pulled: Space = { ...space, name, collections };
  const changed = shapeOf(pulled) !== shapeOf(space);
  const result = changed ? { ...pulled, updatedAt: nowIso() } : space;
  return { space: result, link: { ...next, hash: shapeOf(result) }, changed };
}

export interface PushResult {
  link: BookmarkLink;
  gone?: boolean;
}

/** Make the space's bookmark folder match the space. Only touches what belongs to the space's collections and cards. */
export async function push(api: BookmarkApi, space: Space, link: BookmarkLink): Promise<PushResult> {
  const tree = await subtree(api, link.folderId);
  if (!tree) return { link, gone: true };
  const top = link.folderId;
  if (!isTopFolder(tree) && tree.title !== space.name) await api.update(top, { title: space.name });

  // Everything inside the space folder, and each folder's children in order (kept up to date as we go).
  const nodes = new Map<string, BmNode>();
  const kids = new Map<string, string[]>();
  const walk = (n: BmNode) => {
    nodes.set(n.id, n);
    if (!n.url) kids.set(n.id, (n.children ?? []).map((c) => c.id));
    n.children?.forEach(walk);
  };
  walk(tree);
  /** Move a bookmark or folder to `index` in `parentId` (only ever upwards, or from another folder). */
  const place = async (id: string, parentId: string, index: number) => {
    const list = kids.get(parentId)!;
    if (list[index] === id) return;
    const from = nodes.get(id)!.parentId;
    await api.move(id, { parentId, index });
    if (from && kids.has(from)) kids.set(from, kids.get(from)!.filter((x) => x !== id));
    const now = kids.get(parentId)!.filter((x) => x !== id);
    now.splice(index, 0, id);
    kids.set(parentId, now);
    nodes.set(id, { ...nodes.get(id)!, parentId });
  };
  /** Make (or update and move) the bookmarks for a collection's cards. `at`: where in `parentId` each card goes;
   *  null = only bring it into `parentId` (at the end) if it is somewhere else. */
  const cardsInto = async (col: Collection, parentId: string, at: ((j: number) => number) | null) => {
    const ids: string[] = [];
    for (const card of col.cards) {
      if (!isBookmarkable(card.url)) continue;
      let b = link.cards[card.id] ? nodes.get(link.cards[card.id]) : undefined;
      if (b && !b.url) b = undefined;
      const j = at ? at(ids.length) : kids.get(parentId)!.length;
      if (!b) {
        b = await api.create({ parentId, index: j, title: card.title, url: card.url });
        nodes.set(b.id, { ...b, parentId });
        kids.get(parentId)!.splice(j, 0, b.id);
      } else {
        if (b.title !== card.title || !sameUrl(b.url!, card.url)) await api.update(b.id, { title: card.title, url: card.url });
        if (at || nodes.get(b.id)!.parentId !== parentId) await place(b.id, parentId, j);
      }
      next.cards[card.id] = b.id;
      ids.push(b.id);
    }
    return ids;
  };

  const next: BookmarkLink = { folderId: top, cols: {}, cards: {}, ...(link.made ? { made: true } : {}) };
  const folderIds: string[] = [];
  let looseIds: string[] = [];
  for (const col of space.collections) {
    if (col.id === link.loose) {
      next.loose = col.id;
      // Loose bookmarks are put at the end for now; the order of the top level is settled below.
      looseIds = await cardsInto(col, top, null);
      continue;
    }
    let f = link.cols[col.id] ? nodes.get(link.cols[col.id]) : undefined;
    if (f?.url || f?.id === top) f = undefined;
    if (!f) {
      f = await api.create({ parentId: top, title: col.name });
      nodes.set(f.id, { ...f, parentId: top, children: [] });
      kids.set(f.id, []);
      kids.get(top)!.push(f.id);
    } else {
      if (f.title !== col.name) await api.update(f.id, { title: col.name });
      if (f.parentId !== top) await place(f.id, top, kids.get(top)!.length);
    }
    next.cols[col.id] = f.id;
    folderIds.push(f.id);
    await cardsInto(col, f.id, (j) => j);
  }

  // Order the top level. Sub folders and loose bookmarks keep the spots they have (so your own mix of
  // folders and bookmarks on the bar stays), filled in TabNest's order; anything else stays put.
  const oldFolders = new Set([...folderIds, ...Object.values(link.cols)]);
  const oldLoose = new Set([...looseIds, ...(link.loose ? Object.values(link.cards) : [])]);
  const wantF = [...folderIds];
  const wantB = [...looseIds];
  const wanted = new Set([...wantF, ...wantB]);
  const order: string[] = [];
  for (const id of kids.get(top)!) {
    const node = nodes.get(id)!;
    const queue = !node.url && oldFolders.has(id) ? wantF : node.url && oldLoose.has(id) ? wantB : undefined;
    if (queue?.length) order.push(queue.shift()!);
    else if (!wanted.has(id)) order.push(id);
  }
  order.push(...wantF, ...wantB);
  for (let k = 0; k < order.length; k++) await place(order[k], top, k);

  // Removed in TabNest: remove its bookmark or folder.
  const keptCards = new Set(Object.values(next.cards));
  for (const [cardId, bmId] of Object.entries(link.cards)) {
    if (!next.cards[cardId] && nodes.has(bmId) && !keptCards.has(bmId)) await api.remove(bmId).catch(() => undefined);
  }
  const keptCols = new Set(Object.values(next.cols));
  for (const [colId, folderId] of Object.entries(link.cols)) {
    if (!next.cols[colId] && folderId !== top && nodes.has(folderId) && !keptCols.has(folderId)) await api.removeTree(folderId).catch(() => undefined);
  }
  return { link: { ...next, hash: shapeOf(space) } };
}
