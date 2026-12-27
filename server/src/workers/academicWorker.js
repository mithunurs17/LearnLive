import 'dotenv/config';
import mongoose from 'mongoose';
import { Queue, Worker } from 'bullmq';
import Redis from 'ioredis';
import { AcademicPlan, Institution } from '../campusModels.js';
import { reconcile } from '../academics.js';

if (process.env.INSTITUTIONS_ENABLED !== 'true' || !process.env.MONGODB_URI)
  throw Error('Enable institutions and set MONGODB_URI');
await mongoose.connect(process.env.MONGODB_URI);
const connection = new Redis(process.env.REDIS_URL || 'redis://127.0.0.1:6379', {
  maxRetriesPerRequest: null,
});
const queue = new Queue('learnlive-academic', { connection });
const worker = new Worker(
  queue.name,
  async (job) => {
    if (job.name === 'scan') {
      const ids = await AcademicPlan.distinct('institution');
      for (const id of ids)
        await queue.add(
          'reconcile',
          { id: String(id) },
          {
            jobId: 'school-' + id,
            attempts: 3,
            backoff: { type: 'exponential', delay: 3000 },
            removeOnComplete: true,
            removeOnFail: true,
          },
        );
    } else if (await Institution.exists({ _id: job.data.id, suspended: { $ne: true } }))
      await reconcile(job.data.id);
  },
  { connection, concurrency: 2 },
);
worker.on('failed', (job, error) =>
  console.error('Schedule reconciliation failed', job?.id, error.message),
);
await queue.upsertJobScheduler(
  'scan-schools',
  { every: 900000 },
  { name: 'scan', data: {}, opts: { removeOnComplete: 10, removeOnFail: 10 } },
);
await queue.add('scan', {}, { removeOnComplete: true, removeOnFail: true });
console.info('LearnLive academic worker ready');
async function close() {
  await worker.close();
  await queue.close();
  await connection.quit();
  await mongoose.disconnect();
}
process.once('SIGINT', close);
process.once('SIGTERM', close);
