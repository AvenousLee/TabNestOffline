// Two-way mirror between a space and a Chrome bookmark folder:
//
//   Bookmarks bar / TabNest / <space>              = the space
//                             <space> / <folder>   = a collection
//                             <space> / <folder> / <bookmark> = a card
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
  /** The space's folder ('' until the background worker has made or found it). */
  folderId: string;
  /** collection id -> folder id */
  cols: Record<string, string>;
  /** card id -> bookmark id */
  cards: Record<string, string>;
  /** Shape of the space at the last push/pull: tells whether TabNest has changes not yet in bookmarks. */
  hash?: string;
}

export const ROOT_TITLE = 'TabNest';
/** Bookmarks dropped straight into a space folder are moved into this folder (a collection). */
export const UNSORTED_TITLE = 'Unsorted';
export const linkKey = (spaceId: string) => `bmlink:${spaceId}`;
export const ROOT_KEY = 'bmroot';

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
 * First link for a space. Reuses a folder of the same name in the TabNest folder (e.g. made on
 * another PC and brought here by Chrome's bookmark sync) and pairs up what matches, else makes one.
 */
export async function startLink(api: BookmarkApi, space: Space, rootId: string, taken: Set<string>): Promise<BookmarkLink> {
  const existing = (await api.getChildren(rootId)).find((n) => !n.url && n.title === space.name && !taken.has(n.id));
  if (!existing) return { folderId: (await api.create({ parentId: rootId, title: space.name })).id, cols: {}, cards: {} };
  const link: BookmarkLink = { folderId: existing.id, cols: {}, cards: {} };
  const tree = await subtree(api, existing.id);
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

const invert = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [v, k]));

export interface PullResult {
  space: Space;
  link: BookmarkLink;
  changed: boolean;
  /** The space's folder was deleted in Chrome: the link should end (the space stays). */
  gone?: boolean;
}

/** Take what was changed in Chrome's bookmarks into the space. */
export async function pull(api: BookmarkApi, space: Space, link: BookmarkLink): Promise<PullResult> {
  let tree = await subtree(api, link.folderId);
  if (!tree) return { space, link, changed: false, gone: true };

  // Bookmarks dropped straight into the space folder: move them into "Unsorted".
  const loose = (tree.children ?? []).filter((n) => n.url);
  if (loose.length) {
    const unsorted = (tree.children ?? []).find((n) => !n.url && n.title === UNSORTED_TITLE) ?? (await api.create({ parentId: link.folderId, title: UNSORTED_TITLE }));
    for (const b of loose) await api.move(b.id, { parentId: unsorted.id });
    tree = (await subtree(api, link.folderId))!;
  }

  const colByFolder = invert(link.cols);
  const cardByBm = invert(link.cards);
  const oldCols = new Map(space.collections.map((c) => [c.id, c]));
  const oldCards = new Map(space.collections.flatMap((c) => c.cards.map((k) => [k.id, k] as const)));
  const next: BookmarkLink = { folderId: link.folderId, cols: {}, cards: {} };
  const placed = new Set<string>();

  const collections: Collection[] = [];
  for (const f of (tree.children ?? []).filter((n) => !n.url)) {
    const old = colByFolder[f.id] ? oldCols.get(colByFolder[f.id]) : undefined;
    const col: Collection = old ? { ...old, name: f.title || old.name } : { id: newId(), name: f.title || 'Untitled', cards: [] };
    next.cols[col.id] = f.id;
    const cards: Card[] = [];
    for (const b of f.children ?? []) {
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
    collections.push({ ...col, cards });
  }
  // Collections not in the bookmarks yet stay too.
  space.collections.forEach((c, i) => {
    if (!link.cols[c.id] && !next.cols[c.id]) collections.splice(Math.min(i, collections.length), 0, c);
  });

  const pulled: Space = { ...space, name: tree.title || space.name, collections };
  const changed = shapeOf(pulled) !== shapeOf(space);
  const result = changed ? { ...pulled, updatedAt: nowIso() } : space;
  return { space: result, link: { ...next, hash: shapeOf(result) }, changed };
}

export interface PushResult {
  link: BookmarkLink;
  gone?: boolean;
}

/** Make the space's bookmark folder match the space. Only touches what TabNest put there. */
export async function push(api: BookmarkApi, space: Space, link: BookmarkLink): Promise<PushResult> {
  const tree = await subtree(api, link.folderId);
  if (!tree) return { link, gone: true };
  if (tree.title !== space.name) await api.update(link.folderId, { title: space.name });

  // Everything inside the space folder, and each folder's children in order (kept up to date as we go).
  const nodes = new Map<string, BmNode>();
  const kids = new Map<string, string[]>();
  const walk = (n: BmNode) => {
    nodes.set(n.id, n);
    if (!n.url) kids.set(n.id, (n.children ?? []).map((c) => c.id));
    n.children?.forEach(walk);
  };
  walk(tree);
  const place = async (id: string, parentId: string, index: number, current?: string) => {
    const list = kids.get(parentId)!;
    if (list[index] === id) return;
    await api.move(id, { parentId, index });
    if (current) kids.set(current, kids.get(current)!.filter((x) => x !== id));
    const now = kids.get(parentId)!.filter((x) => x !== id);
    now.splice(index, 0, id);
    kids.set(parentId, now);
    nodes.set(id, { ...nodes.get(id)!, parentId });
  };

  const next: BookmarkLink = { folderId: link.folderId, cols: {}, cards: {} };
  let i = 0;
  for (const col of space.collections) {
    let f = link.cols[col.id] ? nodes.get(link.cols[col.id]) : undefined;
    if (f?.url) f = undefined;
    if (!f) {
      f = await api.create({ parentId: link.folderId, index: i, title: col.name });
      nodes.set(f.id, { ...f, children: [] });
      kids.set(f.id, []);
      kids.get(link.folderId)!.splice(i, 0, f.id);
    } else {
      if (f.title !== col.name) await api.update(f.id, { title: col.name });
      await place(f.id, link.folderId, i, f.parentId);
    }
    next.cols[col.id] = f.id;
    i++;

    let j = 0;
    for (const card of col.cards) {
      if (!isBookmarkable(card.url)) continue;
      let b = link.cards[card.id] ? nodes.get(link.cards[card.id]) : undefined;
      if (b && !b.url) b = undefined;
      if (!b) {
        b = await api.create({ parentId: f.id, index: j, title: card.title, url: card.url });
        nodes.set(b.id, b);
        kids.get(f.id)!.splice(j, 0, b.id);
      } else {
        if (b.title !== card.title || !sameUrl(b.url!, card.url)) await api.update(b.id, { title: card.title, url: card.url });
        await place(b.id, f.id, j, b.parentId);
      }
      next.cards[card.id] = b.id;
      j++;
    }
  }

  // Removed in TabNest: remove its bookmark or folder.
  const keptCards = new Set(Object.values(next.cards));
  for (const [cardId, bmId] of Object.entries(link.cards)) {
    if (!next.cards[cardId] && nodes.has(bmId) && !keptCards.has(bmId)) await api.remove(bmId).catch(() => undefined);
  }
  const keptCols = new Set(Object.values(next.cols));
  for (const [colId, folderId] of Object.entries(link.cols)) {
    if (!next.cols[colId] && nodes.has(folderId) && !keptCols.has(folderId)) await api.removeTree(folderId).catch(() => undefined);
  }
  return { link: { ...next, hash: shapeOf(space) } };
}
