// "All bookmarks" mirror: one space holds every Chrome bookmark, each folder a collection.
//
//   Bookmarks bar                    -> collection "Bookmarks bar" (the bookmarks right on the bar, if any)
//   Bookmarks bar / Game             -> collection "Game"
//   Bookmarks bar / Game / Old games -> collection "Game / Old games" (folders inside folders too, named by their path)
//   Other bookmarks / …              -> the same
//
// A collection's cards are the bookmarks directly in its folder. Folders that only hold other folders aren't shown. TabNest has no folder tree, so:
//  - collections of folders that sit side by side in Chrome keep Chrome's order among themselves;
//  - a new collection made in TabNest becomes a folder in "Other bookmarks";
//  - deleting a collection deletes its folder, but folders inside it move up a level (they are collections too).
// Both directions are idempotent, like mirror.ts.

import type { Card, Collection, Space } from '../types';
import { newId, nowIso } from '../lib/util';
import { isBookmarkable, sameUrl, shapeOf, type BmNode, type BookmarkApi, type BookmarkLink } from './mirror';

export const ALL_FOLDER = '0';
export const ALL_SPACE_NAME = 'Chrome bookmarks';

const invert = (m: Record<string, string>) => Object.fromEntries(Object.entries(m).map(([k, v]) => [v, k]));

interface Entry {
  node: BmNode;
  parentId: string;
  top: boolean;
}

/** Every folder in Chrome's order (a folder before the folders inside it), leaving out `skip` and what's inside them. */
function folders(tree: BmNode, skip: Set<string>): Entry[] {
  const out: Entry[] = [];
  const visit = (n: BmNode, parentId: string, top: boolean) => {
    if (skip.has(n.id)) return;
    out.push({ node: n, parentId, top });
    for (const c of n.children ?? []) if (!c.url) visit(c, n.id, false);
  };
  for (const r of tree.children ?? []) if (!r.url) visit(r, tree.id, true);
  return out;
}

/** Shown between folder names in a collection's name: "Game / GenshinImpact". */
export const PATH_SEP = ' / ';

/** A folder's path below Chrome's top folder: "Game / GenshinImpact" ('' for a top folder). */
function pathFinder(get: (id: string) => BmNode | undefined, isTop: (id: string) => boolean) {
  const pathOf = (id: string): string => {
    const n = get(id);
    if (!n || isTop(id)) return '';
    const up = n.parentId ? pathOf(n.parentId) : '';
    return up ? up + PATH_SEP + n.title : n.title;
  };
  return pathOf;
}

/** Re-fill the spots that `members` take in `list` with `members` in the wanted order; everything else stays put. */
function refill<T>(list: T[], isMember: (x: T) => boolean, wanted: T[]): T[] {
  const queue = [...wanted];
  const out = list.map((x) => (isMember(x) && queue.length ? queue.shift()! : x));
  return [...out, ...queue];
}

/** First link of an existing space: pair collections with folders of the same name and cards with bookmarks of the same link. */
export async function pairAll(api: BookmarkApi, space: Space, skip: Set<string> = new Set()): Promise<BookmarkLink> {
  const link: BookmarkLink = { folderId: ALL_FOLDER, mode: 'all', cols: {}, cards: {} };
  const entries = folders((await api.getTree())[0], skip);
  const byId = new Map(entries.map((e) => [e.node.id, { ...e.node, parentId: e.parentId }]));
  const pathOf = pathFinder((id) => byId.get(id), (id) => !!entries.find((e) => e.node.id === id)?.top);
  const used = new Set<string>();
  for (const col of space.collections) {
    const named = (x: Entry) => !used.has(x.node.id) && (x.top ? x.node.title : pathOf(x.node.id)) === col.name;
    const e = entries.find(named) ?? entries.find((x) => x.node.title === col.name && !used.has(x.node.id));
    if (!e) continue;
    used.add(e.node.id);
    link.cols[col.id] = e.node.id;
    const taken = new Set<string>();
    for (const card of col.cards) {
      const b = (e.node.children ?? []).find((x) => x.url && !taken.has(x.id) && sameUrl(x.url, card.url));
      if (b) {
        taken.add(b.id);
        link.cards[card.id] = b.id;
      }
    }
  }
  return link;
}

/** Take Chrome's bookmarks into the space. `skip`: folders that belong elsewhere (the "TabNest" folder, other linked spaces). */
export async function pullAll(api: BookmarkApi, space: Space, link: BookmarkLink, skip: Set<string> = new Set()) {
  const tree = (await api.getTree())[0];
  const colByFolder = invert(link.cols);
  const cardByBm = invert(link.cards);
  const oldCols = new Map(space.collections.map((c) => [c.id, c]));
  const oldCards = new Map(space.collections.flatMap((c) => c.cards.map((k) => [k.id, k] as const)));
  const next: BookmarkLink = { folderId: ALL_FOLDER, mode: 'all', cols: {}, cards: {} };
  const placed = new Set<string>();

  // The bar is always a collection (somewhere to put bookmarks); other top folders when they hold bookmarks.
  const all = folders(tree, skip);
  const byId = new Map(all.map((e) => [e.node.id, { ...e.node, parentId: e.parentId }]));
  const pathOf = pathFinder((id) => byId.get(id), (id) => !!all.find((e) => e.node.id === id)?.top);
  // A folder that only holds other folders (e.g. "Game" holding "Game / GenshinImpact") isn't shown: it would be an empty
  // collection. Empty folders without sub folders are (somewhere to put bookmarks), and so is any collection with notes.
  const hasNotes = (id: string) => !!oldCols.get(colByFolder[id])?.cards.some((k) => !link.cards[k.id]);
  const entries = all.filter((e) => {
    const kids = e.node.children ?? [];
    if (kids.some((c) => c.url) || hasNotes(e.node.id)) return true;
    return !e.top && !kids.some((c) => !c.url);
  });

  const colFor = new Map<string, Collection>(); // folder id -> collection
  for (const e of entries) {
    const f = e.node;
    const old = colByFolder[f.id] ? oldCols.get(colByFolder[f.id]) : undefined;
    // Chrome's own top folders can't be renamed, so a name given in TabNest stays.
    const name = e.top && old ? old.name : (e.top ? f.title : pathOf(f.id)) || old?.name || 'Untitled';
    const cards: Card[] = [];
    for (const b of f.children ?? []) {
      if (!b.url) continue;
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
    const col: Collection = { ...(old ?? { id: newId() }), name, cards };
    next.cols[col.id] = f.id;
    colFor.set(f.id, col);
  }

  // Keep TabNest's order, except that collections of side-by-side folders take Chrome's order among themselves.
  let order: Collection[] = [];
  const parentOf = new Map(entries.map((e) => [e.node.id, e.parentId]));
  for (const c of space.collections) {
    const fid = link.cols[c.id];
    if (!fid) order.push(c); // only in TabNest (yet)
    // A folder moved elsewhere in Chrome is placed anew below, next to its new neighbours.
    else if (colFor.has(fid) && (!link.parents?.[fid] || link.parents[fid] === parentOf.get(fid))) order.push(colFor.get(fid)!);
  }
  const byParent = new Map<string, string[]>();
  for (const e of entries) byParent.set(e.parentId, [...(byParent.get(e.parentId) ?? []), e.node.id]);
  for (const ids of byParent.values()) {
    const mine = new Set(ids.map((id) => colFor.get(id)!.id));
    const known = ids.filter((id) => order.some((c) => c.id === colFor.get(id)!.id)).map((id) => colFor.get(id)!);
    order = refill(order, (c) => mine.has(c.id), known);
  }
  // New folders: right after the folder before them in Chrome (a first sub folder right after its parent).
  entries.forEach((e, i) => {
    const col = colFor.get(e.node.id)!;
    if (order.some((c) => c.id === col.id)) return;
    let at = 0;
    for (let j = i - 1; j >= 0; j--) {
      const k = order.findIndex((c) => c.id === colFor.get(entries[j].node.id)!.id);
      if (k >= 0) {
        at = k + 1;
        break;
      }
    }
    order.splice(at, 0, col);
  });

  next.parents = Object.fromEntries(Object.values(next.cols).map((id) => [id, parentOf.get(id)!]));
  const pulled: Space = { ...space, collections: order };
  const changed = shapeOf(pulled) !== shapeOf(space);
  const result = changed ? { ...pulled, updatedAt: nowIso() } : space;
  return { space: result, link: { ...next, hash: shapeOf(result) }, changed };
}

/** Make Chrome's bookmarks match the space. */
export async function pushAll(api: BookmarkApi, space: Space, link: BookmarkLink) {
  const tree = (await api.getTree())[0];
  const nodes = new Map<string, BmNode>();
  const kids = new Map<string, string[]>();
  const walk = (n: BmNode) => {
    nodes.set(n.id, n);
    if (!n.url) kids.set(n.id, (n.children ?? []).map((c) => c.id));
    n.children?.forEach(walk);
  };
  walk(tree);
  const tops = (tree.children ?? []).filter((n) => !n.url);
  const isTop = (id: string) => tops.some((t) => t.id === id);
  const newHome = (tops[1] ?? tops[0]).id; // "Other bookmarks"
  const pathOf = pathFinder((id) => nodes.get(id), (id) => id === tree.id || isTop(id));

  /** Move to `index` in `parentId` (only ever upwards, or in from another folder). */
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
  const putInOrder = async (parentId: string, order: string[]) => {
    for (let k = 0; k < order.length; k++) await place(order[k], parentId, k);
  };

  const next: BookmarkLink = { folderId: ALL_FOLDER, mode: 'all', cols: {}, cards: {} };
  const wantCards = new Map<string, string[]>(); // folder id -> its bookmarks in TabNest's order
  for (const col of space.collections) {
    let f = link.cols[col.id] ? nodes.get(link.cols[col.id]) : undefined;
    if (f?.url) f = undefined;
    if (!f) {
      f = await api.create({ parentId: newHome, title: col.name });
      nodes.set(f.id, { ...f, parentId: newHome, children: [] });
      kids.set(f.id, []);
      kids.get(newHome)!.push(f.id);
    } else if (!isTop(f.id) && pathOf(f.id) !== col.name) {
      // Renamed in TabNest: "Game / Genshin" renames just this folder to "Genshin" (the part after its parent's path).
      const up = pathOf(nodes.get(f.id)!.parentId!);
      const title = up && col.name.startsWith(up + PATH_SEP) ? col.name.slice(up.length + PATH_SEP.length) : col.name.split(PATH_SEP).pop()!.trim() || col.name;
      if (title !== f.title) {
        await api.update(f.id, { title });
        nodes.set(f.id, { ...nodes.get(f.id)!, title });
      }
    }
    next.cols[col.id] = f.id;
    const ids: string[] = [];
    for (const card of col.cards) {
      if (!isBookmarkable(card.url)) continue;
      let b = link.cards[card.id] ? nodes.get(link.cards[card.id]) : undefined;
      if (b && !b.url) b = undefined;
      if (!b) {
        b = await api.create({ parentId: f.id, title: card.title, url: card.url });
        nodes.set(b.id, { ...b, parentId: f.id });
        kids.get(f.id)!.push(b.id);
      } else {
        if (b.title !== card.title || !sameUrl(b.url!, card.url)) await api.update(b.id, { title: card.title, url: card.url });
        if (b.parentId !== f.id) await place(b.id, f.id, kids.get(f.id)!.length);
      }
      next.cards[card.id] = b.id;
      ids.push(b.id);
    }
    wantCards.set(f.id, ids);
  }

  // Bookmarks in each folder: TabNest's order, in the spots bookmarks have (sub folders stay where they are).
  const linkedBms = new Set([...Object.values(link.cards), ...Object.values(next.cards)]);
  for (const [folderId, ids] of wantCards) {
    const order = refill(kids.get(folderId)!, (id) => !!nodes.get(id)!.url && linkedBms.has(id), ids);
    await putInOrder(folderId, order.filter((id, i) => order.indexOf(id) === i));
  }
  // Side-by-side folders: TabNest's order among them.
  const linkedFolders = new Set([...Object.values(link.cols), ...Object.values(next.cols)]);
  const byParent = new Map<string, string[]>();
  for (const id of Object.values(next.cols)) {
    if (isTop(id)) continue;
    const p = nodes.get(id)!.parentId!;
    byParent.set(p, [...(byParent.get(p) ?? []), id]);
  }
  for (const [p, ids] of byParent) {
    const order = refill(kids.get(p)!, (id) => !nodes.get(id)!.url && linkedFolders.has(id), ids);
    await putInOrder(p, order.filter((id, i) => order.indexOf(id) === i));
  }

  // Removed in TabNest.
  const keptCards = new Set(Object.values(next.cards));
  for (const [cardId, bmId] of Object.entries(link.cards)) {
    if (!next.cards[cardId] && nodes.has(bmId) && !keptCards.has(bmId)) await api.remove(bmId).catch(() => undefined);
  }
  const keptCols = new Set(Object.values(next.cols));
  for (const [colId, folderId] of Object.entries(link.cols)) {
    if (next.cols[colId] || keptCols.has(folderId) || !nodes.has(folderId) || isTop(folderId)) continue;
    // Folders inside it are collections too: move them up to where it was, then delete it.
    const f = nodes.get(folderId)!;
    const parent = f.parentId!;
    let at = kids.get(parent)!.indexOf(folderId);
    for (const id of [...kids.get(folderId)!]) {
      if (nodes.get(id)!.url) continue;
      await place(id, parent, at++);
    }
    await api.removeTree(folderId).catch(() => undefined);
  }
  next.parents = Object.fromEntries(Object.values(next.cols).map((id) => [id, nodes.get(id)!.parentId!]));
  return { link: { ...next, hash: shapeOf(space) } };
}
