import { requestService } from '@/lib/request-lifecycle/service';
import { InMemoryTransmissionAdapter } from '@/lib/transmission/adapter';
import { createTransmissionSync, TransmissionSyncDependencies } from '@/lib/sync-pass';

jest.mock('../../../../drizzle/db', () => ({ db: {} }));
jest.mock('@/lib/request-lifecycle/service', () => ({
  requestService: {
    downloadingRequestsWithHashes: jest.fn(),
    applySyncDecisions: jest.fn(),
    pendingRequestsForNeedsMatch: jest.fn(),
    recordSuggestionBatch: jest.fn(),
    claimedTorrentHashes: jest.fn(),
    autoLinkBatch: jest.fn(),
  },
}));

const downloadingRequestsWithHashesMock = jest.mocked(requestService.downloadingRequestsWithHashes);
const applySyncDecisionsMock = jest.mocked(requestService.applySyncDecisions);
const pendingRequestsMock = jest.mocked(requestService.pendingRequestsForNeedsMatch);
const recordSuggestionBatchMock = jest.mocked(requestService.recordSuggestionBatch);
const claimedTorrentHashesMock = jest.mocked(requestService.claimedTorrentHashes);
const autoLinkBatchMock = jest.mocked(requestService.autoLinkBatch);

describe('transmission sync integration', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    downloadingRequestsWithHashesMock.mockResolvedValue([]);
    applySyncDecisionsMock.mockResolvedValue({ applied: [], skipped: 0 });
    recordSuggestionBatchMock.mockResolvedValue(undefined);
    claimedTorrentHashesMock.mockResolvedValue([]);
    autoLinkBatchMock.mockImplementation(async (entries) => entries.map((entry) => entry.requestId));
    pendingRequestsMock.mockResolvedValue([
      {
        id: 7,
        title: 'A Movie',
        media_type: 'movie',
        release_date: '2026',
        season_number: null,
        requested_by: 'integration-test',
        requested_at: '2026-01-01T00:00:00.000Z',
        status: 'pending',
      },
    ]);
  });

  it('runs one pass: real matcher path, auto-linked request, merged SyncPassReport', async () => {
    const adapter = new InMemoryTransmissionAdapter({
      torrents: [
        { hash: 'aaa', name: 'A Movie 2026 1080p', percentDone: 1, status: 6 },
        { hash: 'bad', name: '1080p', percentDone: 1, status: 6 },
      ],
    });
    const logger = { debug: jest.fn(), info: jest.fn(), error: jest.fn() };
    const dependencies: TransmissionSyncDependencies = {
      requestService,
      logger,
      adapter,
    };

    const report = await createTransmissionSync(dependencies).run();

    expect(pendingRequestsMock).toHaveBeenCalledWith({ applySuggestionAgeGate: true });
    expect(autoLinkBatchMock).toHaveBeenCalledWith([
      { requestId: 7, torrentHash: 'aaa' },
    ]);
    expect(recordSuggestionBatchMock).not.toHaveBeenCalled();
    expect(report).toEqual({
      downloading: 0,
      fulfilled: 0,
      problems: 0,
      skipped: 0,
      pending: 1,
      suggestions: 0,
      autoLinked: 1,
      medianScore: expect.any(Number),
      parserFailures: 1,
    });
    expect(logger.info).toHaveBeenCalledWith(
      { requestId: 7, torrentHash: 'aaa', score: 1 },
      'auto-linked pending request to torrent',
    );
    expect(logger.info).toHaveBeenCalledWith(
      {
        downloading: 0,
        fulfilled: 0,
        problems: 0,
        skipped: 0,
        pending: 1,
        suggestions: 0,
        autoLinked: 1,
        medianScore: expect.any(Number),
        parserFailures: 1,
      },
      'transmission_sync completed',
    );
  });
});
