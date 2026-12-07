// Page side of the bookmark mirror: link a space to a folder, or stop. The background worker does the rest.

import { loadKey, removeKeys, saveKey } from '../storage/storage';
import { ALL_FOLDER } from './mirrorAll';
import { isTopFolder, linkKey, ROOT_KEY, type BmNode, type BookmarkLink } from './mirror';

/** Only inside the installed extension (not the localhost preview). */
export const canMirrorBookmarks = () => typeof chrome !== 'undefined' && !!chrome.permissions && !!chrome.runtime?.id;

/** Ask for the bookmarks permission. Must run straight from a click; answers yes without asking if already given. */
export function requestBookmarkAccess(): Promise<boolean> {
  if (!canMirrorBookmarks()) return Promise.resolve(false);
  return chrome.permissions.request({ permissions: ['bookmarks'] }).catch(() => false);
}

/** Whether TabNest may already read the bookmarks (no click needed to check). */
export async function hasBookmarkAccess(): Promise<boolean> {
  if (!canMirrorBookmarks()) return false;
  return chrome.permissions.contains({ permissions: ['bookmarks'] }).catch(() => false);
}

export const loadBookmarkLink = (spaceId: string) => loadKey<BookmarkLink>(linkKey(spaceId));

/** Start mirroring. `folderId`: one of the user's folders; '' = a new folder in "TabNest". */
export const linkSpaceToBookmarks = (spaceId: string, folderId = '') => saveKey(linkKey(spaceId), { folderId, cols: {}, cards: {} } satisfies BookmarkLink);

/** Put every Chrome bookmark in this space, each folder a collection (see mirrorAll.ts). */
export const linkAllToSpace = (spaceId: string) => saveKey(linkKey(spaceId), { folderId: ALL_FOLDER, mode: 'all', cols: {}, cards: {} } satisfies BookmarkLink);

/** Stop mirroring; optionally delete the folder (only one TabNest made). */
export async function unlinkSpaceFromBookmarks(spaceId: string, removeFolder: boolean): Promise<void> {
  const link = await loadBookmarkLink(spaceId);
  await removeKeys([linkKey(spaceId)]);
  if (removeFolder && link?.made && link.folderId && chrome.bookmarks) await chrome.bookmarks.removeTree(link.folderId).catch(() => undefined);
}

/** Open Chrome's bookmark manager at the space's folder. */
export function showBookmarkFolder(folderId: string) {
  void chrome.tabs.create({ url: `chrome://bookmarks/?id=${folderId}` });
}

export interface FolderChoice {
  id: string;
  title: string;
  /** 0 = Bookmarks bar / Other bookmarks / Mobile bookmarks. */
  depth: number;
  /** e.g. "Bookmarks bar › Game" */
  path: string;
  folders: number;
  bookmarks: number;
  /** Spaces that already show this folder as part of them (informational: it can still become a space). */
  alsoIn?: string[];
  /** The space already linked to this folder. */
  spaceId?: string;
  /** Why it can't be chosen (already that space). */
  taken?: string;
}

/** Every bookmark folder, in Chrome's order, with which ones can still become a space. */
export async function listBookmarkFolders(exceptSpaceId?: string): Promise<FolderChoice[]> {
  const [tree] = (await chrome.bookmarks.getTree()) as BmNode[];
  const all = await chrome.storage.local.get(null);
  const spaces = new Map<string, string>(); // folder id -> space id
  let allSpace = ''; // a space holding all bookmarks: then every folder is taken
  for (const [k, v] of Object.entries(all)) {
    if (!k.startsWith('bmlink:') || k === linkKey(exceptSpaceId ?? '')) continue;
    const l = v as BookmarkLink;
    if (l.mode === 'all') allSpace = k.slice('bmlink:'.length);
    else if (l.folderId) spaces.set(l.folderId, k.slice('bmlink:'.length));
  }
  if (allSpace) spaces.set(ALL_FOLDER, allSpace);
  const names = new Map<string, string>();
  for (const id of spaces.values()) {
    const sp = all[`space:${id}`] as { name?: string } | undefined;
    names.set(id, sp?.name ?? 'another space');
  }
  const rootId = all[ROOT_KEY] as string | undefined;

  const out: FolderChoice[] = [];
  // A folder can be in several spaces (e.g. all bookmarks in one space, and a folder of them in another):
  // they all follow Chrome. Only the same folder twice, or the "TabNest" folder itself, can't be chosen.
  const walk = (n: BmNode, depth: number, path: string, above: string[]) => {
    const kids = n.children ?? [];
    const here = spaces.get(n.id);
    const item: FolderChoice = { id: n.id, title: n.title || 'Untitled', depth, path, folders: kids.filter((c) => !c.url).length, bookmarks: kids.filter((c) => c.url).length };
    if (here) {
      item.taken = `Already the space “${names.get(here)}”`;
      item.spaceId = here;
    } else if (n.id === rootId) item.taken = 'Holds the spaces TabNest shows in bookmarks';
    if (above.length) item.alsoIn = above;
    out.push(item);
    const under = here ? [...above, names.get(here)!] : above;
    for (const c of kids) if (!c.url) walk(c, depth + 1, `${path} › ${c.title || 'Untitled'}`, under);
  };
  const allName = allSpace ? names.get(allSpace) : undefined;
  for (const top of tree.children ?? []) {
    if (!isTopFolder(top)) continue;
    if (!top.children?.length && top !== tree.children![0]) continue; // e.g. an empty "Mobile bookmarks"
    walk(top, 0, top.title, allName ? [allName] : []);
  }
  return out;
}
