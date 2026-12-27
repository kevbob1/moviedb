import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lt,
  ne,
  or,
  sql,
} from 'drizzle-orm';

import { jobs, requests } from '../../../drizzle/schema';
import { makeInMemoryDrizzle, matchesWhere } from '../fake-drizzle';

describe('fake-drizzle expression interpreter', () => {
  const row = { id: 4, status: 'pending', torrent_hash: null };

  test('evaluates comparison and null predicates against columns', () => {
    expect(matchesWhere(eq(requests.id, 4), row)).toBe(true);
    expect(matchesWhere(ne(requests.id, 4), row)).toBe(false);
    expect(matchesWhere(lt(requests.id, 5), row)).toBe(true);
    expect(matchesWhere(gt(requests.id, 3), row)).toBe(true);
    expect(matchesWhere(gte(requests.id, 4), row)).toBe(true);
    expect(matchesWhere(isNull(requests.torrentHash), row)).toBe(true);
    expect(matchesWhere(isNotNull(requests.torrentHash), row)).toBe(false);
  });

  test('evaluates nested boolean predicates and array membership', () => {
    expect(
      matchesWhere(
        and(eq(requests.status, 'pending'), or(eq(requests.id, 4), isNotNull(requests.torrentHash))),
        row,
      ),
    ).toBe(true);
    expect(matchesWhere(inArray(requests.status, ['pending', 'downloading']), row)).toBe(true);
    expect(matchesWhere(inArray(requests.status, []), row)).toBe(false);
  });

  test('sorts by ascending and descending expressions', async () => {
    const fake = makeInMemoryDrizzle({ jobs: [{ id: 1, attempts: 2 }, { id: 2, attempts: 1 }] });

    const ascending = await fake.db.select().from(jobs).orderBy(asc(jobs.attempts));
    const descending = await fake.db.select().from(jobs).orderBy(desc(jobs.attempts));

    expect(ascending.map((job) => job.attempts)).toEqual([1, 2]);
    expect(descending.map((job) => job.attempts)).toEqual([2, 1]);
  });

  test('applies numeric column increments from SQL chunks', async () => {
    const fake = makeInMemoryDrizzle({ jobs: [{ id: 1, attempts: 2 }] });

    await fake.db
      .update(jobs)
      .set({ attempts: sql`${jobs.attempts} + 1` })
      .where(eq(jobs.id, 1));

    expect(fake.store.jobs[0].attempts).toBe(3);
  });

  test('fails clearly for unsupported predicate expressions', () => {
    expect(() => matchesWhere(sql`true`, row)).toThrow('fake-drizzle: unsupported predicate');
  });
});
