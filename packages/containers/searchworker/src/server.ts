import * as Sentry from '@sentry/node';
import { Worker } from 'bullmq';
import * as moleculePkg from '@chemistry/molecule';

// @chemistry/molecule 3.6 is ESM-only and dropped these members from its types.
interface SearchMolecule {
  load(data: unknown): void;
  getAtomsStatistic(): unknown;
  sortAtomsByCODStatistics(): void;
  destroy(): void;
}
interface MoleculeMatcher {
  canMatchByElements(fragment: JMol): boolean;
  getFirstMatch(molecule: SearchMolecule): unknown;
}
const { Matcher, Molecule } = moleculePkg as unknown as {
  Matcher: new (molecule: SearchMolecule) => MoleculeMatcher;
  Molecule: {
    new (): SearchMolecule;
    filterTargetBasedOnQuery(fragment: JMol, stats: unknown): JMol;
  };
};
import type { Db, Document, Filter, WithId } from 'mongodb';

interface JMol {
  atoms: Array<
    [number, number, number, string] | [number, number, number, string, boolean, string]
  >;
  bonds: Array<[number, number, number]>;
  id: string;
  title: string;
}
import { getLogger } from './common/logger.js';
import { getMongoConnection } from './common/mongo.js';
import type { JobInputModel, JobOutputModel } from './models/index.js';

const redisConnection = {
  host: process.env.REDIS_HOST || 'redis',
  port: Number(process.env.REDIS_PORT) || 6379,
  password: process.env.REDIS_PASSWORD || undefined,
};

export async function startWorker() {
  try {
    const { db } = await getMongoConnection();
    const logger = await getLogger();

    const worker = new Worker(
      'substructure-search',
      async (job) => {
        const data = job.data as JobInputModel;
        const searchId = data.searchId;
        const chunkId = data.index;

        try {
          return await processQ(db, data);
        } catch (err: unknown) {
          Sentry.captureException(err);
          logger.error(
            `"searchworker: job failed", ${JSON.stringify({ searchId, chunkId, err: String(err) })}`
          );

          return {
            index: chunkId,
            searchId,
            time: 0,
            results: [],
          } as JobOutputModel;
        }
      },
      {
        connection: redisConnection,
        removeOnComplete: { count: 0 },
        removeOnFail: { count: 0 },
      }
    );

    // Reports fork progress to the cluster primary, which serves it as /health facts.
    worker.on('completed', () => {
      process.send?.({ type: 'job-processed', at: Date.now() });
    });

    const closeConnections = async () => {
      console.log('closing connection');
      await worker.close();
    };
    process.on('SIGINT', closeConnections);
    process.on('SIGTERM', closeConnections);

    logger.trace(
      `${new Date().toLocaleString()} searchworker:fork started with pid ${process.pid}`
    );
  } catch (e: unknown) {
    Sentry.captureException(e);
    console.error(e);
    process.exit(-1);
  }
}

async function processQ(db: Db, data: JobInputModel): Promise<JobOutputModel> {
  const timeStart = process.hrtime();

  const searchId = data.searchId;
  const chunkId = data.index;
  const searchQuery = data.searchQuery;
  const toCheck = data.toCheck;

  const molecule = new Molecule();
  molecule.load(searchQuery as unknown as Record<string, unknown>);
  const qStat = molecule.getAtomsStatistic();
  molecule.sortAtomsByCODStatistics();
  const moleculeMatcher = new Matcher(molecule);

  const fragments = db.collection('fragments');
  const cursor = fragments.find({
    _id: { $in: toCheck } as unknown as Filter<Document>,
  });
  const foundIds: number[] = [];

  nextfrag: while (await cursor.hasNext()) {
    const doc = (await cursor.next()) as WithId<Document> & {
      _id: number;
      fragments: JMol[];
    };

    for (const fragment of doc.fragments) {
      if (!moleculeMatcher.canMatchByElements(fragment)) {
        continue;
      }

      const newFragment = Molecule.filterTargetBasedOnQuery(fragment, qStat);

      if (!moleculeMatcher.canMatchByElements(newFragment)) {
        continue;
      }

      const mol = new Molecule();
      mol.load(newFragment);

      const matches = moleculeMatcher.getFirstMatch(mol);

      if (matches) {
        foundIds.push(doc._id);
        mol.destroy();
        continue nextfrag;
      }
      mol.destroy();
    }
  }

  const timeTotal = process.hrtime(timeStart)[1] / 1000000;

  return {
    index: chunkId,
    searchId,
    time: timeTotal,
    results: foundIds.sort((a, b) => a - b),
  };
}
