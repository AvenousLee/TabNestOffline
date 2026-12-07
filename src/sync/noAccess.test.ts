import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Remote, Space } from '../types';
import { isNoAccessError, syncOrigin, syncSpace } from './engine';

const forgejo: Remote = {
  id: 'r1',
  kind: 'forgejo',
  label: 'Team',
  baseUrl: 'https://git.company.example',
  owner: 'Team',
  repo: 'Spaces',
  branch: 'main',
  token: 't',
};

const space: Space = {
  id: 's1',
  name: 'Work',
  color: '#d64c78',
  updatedAt: '2026-01-01T00:00:00.000Z',
  share: { mode: 'snapshot' },
  collections: [],
  sync: { target: { type: 'repo', remoteId: 'r1', path: 'spaces/work.json' }, policy: 'auto', autoPush: true },
};

function stubChrome(allowed: boolean) {
  vi.stubGlobal('chrome', { permissions: { contains: async () => allowed } });
  vi.stubGlobal('fetch', async () => {
    throw new TypeError('Failed to fetch');
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('sync without Chrome access to the server', () => {
  it('knows which server a space syncs with', () => {
    expect(syncOrigin(space, [forgejo])).toBe('https://git.company.example');
    expect(syncOrigin({ ...space, sync: { ...space.sync!, target: { type: 'url', url: 'https://raw.example.org/a/b.json' } } }, [])).toBe('https://raw.example.org');
    expect(syncOrigin(space, [])).toBeUndefined();
  });

  it('says access is missing instead of "could not reach"', async () => {
    stubChrome(false);
    const res = await syncSpace(space, [forgejo], { manual: false });
    expect(isNoAccessError(res.space.sync?.lastError)).toBe(true);
    expect(res.space.sync?.lastError).toContain('git.company.example');
  });

  it('keeps the network error when access is there', async () => {
    stubChrome(true);
    const res = await syncSpace(space, [forgejo], { manual: false });
    expect(isNoAccessError(res.space.sync?.lastError)).toBe(false);
    expect(res.space.sync?.lastError).toMatch(/could not reach/i);
  });
});
