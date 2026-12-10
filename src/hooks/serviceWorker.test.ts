import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it, vi } from 'vitest';

const origin = 'https://juice.example';
const scope = `${origin}/app/`;
const shell = `${scope}index.html`;
const script = `${scope}_next/static/chunks/app-123.js`;
const source = readFileSync(new URL('../../public/sw.js', import.meta.url), 'utf8')
  .replace('const BUILD_ASSETS = [];', "const BUILD_ASSETS = ['./_next/static/chunks/app-123.js'];");

function worker() {
  const handlers = new Map<string, (event: unknown) => void>();
  const entries = new Map<string, Response>();
  const cache = {
    match: vi.fn(async (key: string | Request) => entries.get(typeof key === 'string' ? key : key.url)?.clone()),
    put: vi.fn(async (key: string | Request, response: Response) => {
      entries.set(typeof key === 'string' ? key : key.url, response);
    }),
    addAll: vi.fn<(requests: Request[]) => Promise<void>>(async () => {}),
  };
  const caches = {
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => ['juice-old', 'juice-dev', 'other-app']),
    delete: vi.fn<(name: string) => Promise<boolean>>(async () => true),
  };
  const fetch = vi.fn<(request: string | Request) => Promise<Response>>(async () => new Response('network'));
  const self = {
    location: new URL(`${scope}sw.js`),
    clients: { claim: vi.fn(async () => {}) },
    skipWaiting: vi.fn(),
    addEventListener: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler),
  };
  runInNewContext(source, { self, caches, fetch, URL, Request, Response });

  function dispatch(name: string, request?: { url: string; method: string; mode: string; headers: Headers }) {
    const work: Promise<unknown>[] = [];
    let response: Promise<Response> | undefined;
    handlers.get(name)!({
      request,
      waitUntil: (promise: Promise<unknown>) => work.push(promise),
      respondWith: (promise: Promise<Response>) => { response = promise; },
    });
    return { response, done: () => Promise.all(work) };
  }

  function request(url: string, mode = 'navigate', method = 'GET') {
    return dispatch('fetch', { url, mode, method, headers: new Headers() });
  }
  return { cache, caches, entries, fetch, self, dispatch, request };
}

describe('PWA launch caching', () => {
  it('opens the cached shell without waiting for a stalled network, including query links', async () => {
    const sw = worker();
    sw.entries.set(shell, new Response('cached shell'));
    sw.fetch.mockImplementation(() => new Promise(() => {}));
    for (const url of [scope, `${scope}?newtask=Hello`, `${scope}?code=oauth`, shell]) {
      const event = sw.request(url);
      expect(await (await event.response!).text()).toBe('cached shell');
      await event.done();
    }
    expect(sw.fetch).not.toHaveBeenCalled();
  });

  it('serves precached scripts without redundant network requests', async () => {
    const sw = worker();
    sw.entries.set(script, new Response('cached script'));
    const event = sw.request(script, 'cors');
    expect(await (await event.response!).text()).toBe('cached script');
    expect(sw.fetch).not.toHaveBeenCalled();
  });

  it('recovers evicted assets and waits for the cache write', async () => {
    const sw = worker();
    const event = sw.request(script, 'cors');
    expect(await (await event.response!).text()).toBe('network');
    await event.done();
    expect(sw.cache.put).toHaveBeenCalledOnce();
    expect(await sw.entries.get(script)!.text()).toBe('network');
  });

  it('still loads when storage is full and does not cache HTTP errors', async () => {
    const sw = worker();
    sw.cache.put.mockRejectedValue(new Error('quota exceeded'));
    expect(await (await sw.request(script, 'cors').response!).text()).toBe('network');
    sw.cache.put.mockClear();
    sw.fetch.mockResolvedValue(new Response('missing', { status: 404 }));
    expect((await sw.request(script, 'cors').response!).status).toBe(404);
    expect(sw.cache.put).not.toHaveBeenCalled();
  });

  it('leaves APIs, unrelated routes, and mutations to the browser', () => {
    const sw = worker();
    for (const [url, mode, method] of [
      ['https://api.github.com/gists/1', 'cors', 'GET'],
      [`${origin}.other.example/app/`, 'navigate', 'GET'],
      [`${scope}api/tasks`, 'cors', 'GET'],
      [`${scope}unknown`, 'navigate', 'GET'],
      [scope, 'navigate', 'POST'],
    ]) {
      expect(sw.request(url, mode, method).response).toBeUndefined();
    }
  });

  it('requires the complete precache before installing and lets updates wait', async () => {
    const sw = worker();
    await sw.dispatch('install').done();
    const requests = sw.cache.addAll.mock.calls[0][0];
    expect(requests.some((request) => request.url === shell)).toBe(true);
    expect(requests.some((request) => request.url === script)).toBe(true);
    expect(requests.every((request) => request.cache === 'reload')).toBe(true);
    expect(sw.self.skipWaiting).not.toHaveBeenCalled();
    sw.cache.addAll.mockRejectedValue(new Error('asset missing'));
    await expect(sw.dispatch('install').done()).rejects.toThrow('asset missing');
  });

  it('only removes old Juice caches on activation', async () => {
    const sw = worker();
    await sw.dispatch('activate').done();
    expect(sw.caches.delete.mock.calls).toEqual([['juice-old']]);
    expect(sw.self.clients.claim).toHaveBeenCalledOnce();
  });
});
