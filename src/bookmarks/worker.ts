// Runs in the background worker: keeps linked spaces and their bookmark folders the same,
// even when no TabNest tab is open. All work goes through one queue, one step at a time.
//
//   a space changes in TabNest   (storage)  -> push it to its folder
//   a bookmark changes in Chrome (events)   -> pull into the linked spaces
//
// Each step is idempotent, so the events caused by our own changes just lead to a no-op.

import type { Space } from '../types';
import { loadKey, loadSpace, removeKeys, saveKey, saveSpace } from '../storage/storage';
import { followsOthers } from '../sync/engine';
import { pairAll, pullAll, pushAll } from './mirrorAll';
import { ensureRoot, linkKey, pairFolder, pull, push, ROOT_KEY, shapeOf, startLink, type BookmarkApi, type BookmarkLink, type PullResult } from './mirror';

const DELAY_MS = 400;
const api = () => chrome.bookmarks as unknown as BookmarkApi;
const canUse = () => typeof chrome !== 'undefined' && !!chrome.bookmarks;

let queue: Promise<unknown> = Promise.resolve();
function enqueue(job: () => Promise<void>) {
  queue = queue.then(job).catch((e) => console.warn('TabNest bookmarks:', e));
}

async function allLinks(): Promise<Record<string, BookmarkLink>> {
  const all = await chrome.storage.local.get(null);
  const out: Record<string, BookmarkLink> = {};
  for (const [k, v] of Object.entries(all)) if (k.startsWith('bmlink:')) out[k.slice('bmlink:'.length)] = v as BookmarkLink;
  return out;
}

const sameLink = (a: BookmarkLink, b: BookmarkLink) => JSON.stringify(a) === JSON.stringify(b);

/** Bring one space and its folder in line. `fromChrome`: something changed in the bookmarks. */
async function reconcile(spaceId: string, fromChrome: boolean): Promise<void> {
  if (!canUse()) return;
  const saved = await loadKey<BookmarkLink>(linkKey(spaceId));
  if (!saved) return;
  let space: Space | undefined = await loadSpace(spaceId);
  if (!space) {
    // The space was deleted in TabNest: end the link, keep the bookmarks.
    await removeKeys([linkKey(spaceId)]);
    return;
  }
  let link = saved;
  const readOnly = followsOthers(space); // follows someone else: their copy wins, so bookmarks only mirror it

  const others = Object.entries(await allLinks())
    .filter(([id]) => id !== spaceId)
    .map(([, l]) => l.folderId);
  const rootId = await loadKey<string>(ROOT_KEY);
  const all = link.mode === 'all';
  if (all && link.hash === undefined) {
    // Just turned on "all bookmarks": pair up what matches (e.g. the same space linked before), then take in the rest.
    link = await pairAll(api(), space, new Set(rootId ? [rootId] : []));
    fromChrome = true;
  } else if (!link.folderId) {
    // A new folder in "TabNest" (or one with the same name, made on another PC).
    const root = await ensureRoot(api(), rootId);
    await saveKey(ROOT_KEY, root);
    link = await startLink(api(), space, root, new Set(others));
    fromChrome = true; // take in what was already in a reused folder
  } else if (link.hash === undefined) {
    // Just linked to one of the user's own folders: pair up what matches, then take in the rest.
    link = { ...(await pairFolder(api(), space, link.folderId)), ...(link.made ? { made: true } : {}) };
    fromChrome = true;
  }
  // Left out: the "TabNest" folder (it holds spaces of their own). Folders in other spaces stay in: several spaces
  // may show the same folder, and as each one follows Chrome, a change made in one reaches the others.
  const skip = new Set(rootId ? [rootId] : []);

  // Pull only when TabNest has nothing new for the bookmarks; otherwise TabNest's edit wins.
  const tabnestChanged = link.hash !== undefined && link.hash !== shapeOf(space);
  if (fromChrome && !readOnly && !tabnestChanged) {
    const res: PullResult = all ? await pullAll(api(), space, link, skip) : await pull(api(), space, link, skip);
    if (res.gone) return unlink(spaceId);
    link = res.link;
    if (res.changed) {
      space = res.space;
      await saveSpace(space);
    }
  }
  const res: { link: BookmarkLink; gone?: boolean } = all ? await pushAll(api(), space, link) : await push(api(), space, link);
  if (res.gone) return unlink(spaceId);
  if (!sameLink(res.link, saved)) await saveKey(linkKey(spaceId), res.link);
}

/** The folder was deleted in Chrome: stop mirroring (the space stays in TabNest). */
async function unlink(spaceId: string) {
  await removeKeys([linkKey(spaceId)]);
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
function later(key: string, job: () => void) {
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => {
      timers.delete(key);
      job();
    }, DELAY_MS),
  );
}

function spaceChanged(spaceId: string) {
  later(`push:${spaceId}`, () => enqueue(() => reconcile(spaceId, false)));
}

function bookmarksChanged() {
  later('pull', () =>
    enqueue(async () => {
      for (const id of Object.keys(await allLinks())) await reconcile(id, true);
    }),
  );
}

let listening = false;
function listenToBookmarks() {
  if (listening || !canUse()) return;
  listening = true;
  chrome.bookmarks.onCreated.addListener(bookmarksChanged);
  chrome.bookmarks.onChanged.addListener(bookmarksChanged);
  chrome.bookmarks.onRemoved.addListener(bookmarksChanged);
  chrome.bookmarks.onMoved.addListener(bookmarksChanged);
  chrome.bookmarks.onChildrenReordered.addListener(bookmarksChanged);
}

/** Call once at the top of the background worker. */
export function startBookmarkMirror() {
  listenToBookmarks();
  // The bookmarks permission is optional: start listening as soon as it's given.
  chrome.permissions.onAdded.addListener(() => {
    listenToBookmarks();
    bookmarksChanged();
  });
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local') return;
    for (const key of Object.keys(changes)) {
      if (key.startsWith('space:')) spaceChanged(key.slice('space:'.length));
      // A new link (no hash yet): set it up.
      else if (key.startsWith('bmlink:') && changes[key].newValue && (changes[key].newValue as BookmarkLink).hash === undefined) spaceChanged(key.slice('bmlink:'.length));
    }
  });
}

/** Check every linked space (on browser start, or after an update). */
export function checkAllBookmarks() {
  if (canUse()) bookmarksChanged();
}
