import type { Db } from '../../../../drizzle/db';
import { makeInMemoryDrizzle } from '../../../test-support/fake-drizzle';
import {
  createRequestJobSyncWrites,
  createRequestLifecycle,
  InvalidTransitionError,
} from '../lifecycle';

const NOW = new Date('2026-06-15T12:00:00Z');
const fixedNow = () => NOW;

interface Row {
  [key: string]: unknown;
  id: number;
  title: string;
  tmdb_id: number | null;
  season_number: number | null;
  poster_path: string | null;
  overview: string | null;
  release_date: string | null;
  genre_ids: number[];
  requested_at: Date;
  requested_by: string;
  status: string;
  media_type: string | null;
  torrent_hash: string | null;
  torrent_problem: string | null;
  resolved_at: Date | null;
  suggestion_hash: string | null;
  suggestion_score: number | null;
  suggestion_computed_at: Date | null;
}

const makeRow = (status: string): Row => ({
  id: 1,
  title: 'Dune',
  tmdb_id: 1,
  season_number: null,
  poster_path: null,
  overview: null,
  release_date: null,
  genre_ids: [],
  requested_at: new Date('2026-01-01T00:00:00Z'),
  requested_by: 'tester',
  status,
  media_type: 'movie',
  torrent_hash: null,
  torrent_problem: 'stale problem',
  resolved_at: null,
  suggestion_hash: 'old-hash',
  suggestion_score: 0.5,
  suggestion_computed_at: new Date('2026-01-02T00:00:00Z'),
});

function clientFor(row: Row | null) {
  const fake = makeInMemoryDrizzle({ requests: row ? [row] : [] });
  return { ...fake, db: fake.db as Db };
}

function clientThatRaces(
  row: Row,
  beforeUpdate: () => void,
) {
  const fake = clientFor(row);
  const db = {
    ...fake.db,
    update: (table: Parameters<Db['update']>[0]) => ({
      set: (values: Parameters<ReturnType<Db['update']>['set']>[0]) => ({
        where: (predicate: Parameters<ReturnType<ReturnType<Db['update']>['set']>['where']>[0]) => {
          beforeUpdate();
          return fake.db.update(table).set(values).where(predicate);
        },
      }),
    }),
  } as unknown as Db;
  return { ...fake, db };
}

const updates = (store: ReturnType<typeof clientFor>['store']) =>
  store.writes.filter((write) => write.op === 'update');

describe('request-lifecycle/transitions', () => {
  it('applies fulfillment side effects through the named verb', async () => {
    const { store, db } = clientFor(makeRow('downloading'));
    const lifecycle = createRequestLifecycle({ db, now: fixedNow });

    const request = await lifecycle.fulfillRequest(1);

    expect(request.id).toBe(1);
    expect(request.status).toBe('fulfilled');
    expect(request.torrent_problem).toBeUndefined();
    expect(store.requests[0].resolved_at).toBe(NOW);
    expect(store.requests[0].torrent_problem).toBeNull();
    expect(store.requests[0].suggestion_hash).toBeNull();
    expect(store.requests[0].suggestion_score).toBeNull();
    expect(store.requests[0].suggestion_computed_at).toBeNull();
  });

  it('clears stale problem and suggestion data through a named transition', async () => {
    const { store, db } = clientFor(makeRow('pending'));
    const lifecycle = createRequestLifecycle({ db, now: fixedNow });

    await lifecycle.downloadRequest(1);

    expect(store.requests[0].status).toBe('downloading');
    expect(store.requests[0].resolved_at).toBeNull();
    expect(store.requests[0].torrent_problem).toBeNull();
    expect(store.requests[0].suggestion_hash).toBeNull();
    expect(store.requests[0].suggestion_score).toBeNull();
    expect(store.requests[0].suggestion_computed_at).toBeNull();
  });

  it('writes torrent_hash atomically through linkTorrent', async () => {
    const { store, db } = clientFor(makeRow('pending'));
    const lifecycle = createRequestLifecycle({ db, now: fixedNow });

    await lifecycle.linkTorrent(1, 'h1');

    expect(store.requests[0].torrent_hash).toBe('h1');
    expect(store.requests[0].status).toBe('downloading');
    expect(store.requests[0].resolved_at).toBeNull();
    expect(store.transactions).toBe(1);
  });

  it('throws for a missing request without writing', async () => {
    const { store, db } = clientFor(null);
    const lifecycle = createRequestLifecycle({ db, now: fixedNow });

    await expect(lifecycle.fulfillRequest(999)).rejects.toThrow('Request not found');

    expect(updates(store)).toHaveLength(0);
    expect(store.requests).toHaveLength(0);
  });

  it('throws InvalidTransitionError carrying the current status without writing', async () => {
    const { store, db } = clientFor(makeRow('fulfilled'));
    const lifecycle = createRequestLifecycle({ db, now: fixedNow });

    await expect(lifecycle.downloadRequest(1)).rejects.toMatchObject({
      name: 'InvalidTransitionError',
      message: 'Cannot transition from fulfilled to downloading',
    });

    expect(updates(store)).toHaveLength(0);
    expect(store.requests[0].status).toBe('fulfilled');
  });

  it('re-reads after a concurrent status change and rejects the stale transition', async () => {
    const raced = clientThatRaces(makeRow('pending'), () => {
      raced.store.requests[0].status = 'fulfilled';
    });
    const lifecycle = createRequestLifecycle({ db: raced.db, now: fixedNow });

    await expect(lifecycle.downloadRequest(1)).rejects.toBeInstanceOf(InvalidTransitionError);

    expect(updates(raced.store)).toHaveLength(1);
    expect(updates(raced.store)[0].rows).toBe(0);
    expect(raced.store.requests[0].status).toBe('fulfilled');
  });

  it('re-reads after a concurrent deletion and reports not found', async () => {
    const raced = clientThatRaces(makeRow('pending'), () => {
      raced.store.requests.splice(0, 1);
    });
    const lifecycle = createRequestLifecycle({ db: raced.db, now: fixedNow });

    await expect(lifecycle.downloadRequest(1)).rejects.toThrow('Request not found');

    expect(updates(raced.store)).toHaveLength(1);
    expect(updates(raced.store)[0].rows).toBe(0);
    expect(raced.store.requests).toHaveLength(0);
  });

  it('uses the root client for named verbs and the transaction client for batch verbs', async () => {
    const root = clientFor(makeRow('pending'));
    const rootLifecycle = createRequestLifecycle({ db: root.db, now: fixedNow });
    await rootLifecycle.downloadRequest(1);

    const batch = clientFor(makeRow('pending'));
    const sync = createRequestJobSyncWrites({ db: batch.db, now: fixedNow });
    const linked = await sync.autoLinkBatch([{ requestId: 1, torrentHash: 'h2' }]);

    expect(root.store.transactions).toBe(0);
    expect(batch.store.transactions).toBe(1);
    expect(batch.store.requests[0].torrent_hash).toBe('h2');
    expect(linked).toEqual([1]);
  });

  it('counts stale sync transitions as skips without writing', async () => {
    const { store, db } = clientFor(makeRow('fulfilled'));
    const sync = createRequestJobSyncWrites({ db, now: fixedNow });

    const result = await sync.applySyncDecisions([
      { requestId: 1, outcome: 'fulfilled' },
      { requestId: 999, outcome: 'fulfilled' },
    ]);

    expect(result).toEqual({ applied: [], skipped: 2 });
    expect(updates(store)).toHaveLength(0);
  });
});
