import { runSqlReadJob, type SqlReadJob, type SqlReadReply } from './sql-read.ts';

if (process.send) {
  process.once('message', (job: SqlReadJob) => {
    let reply: SqlReadReply;
    try {
      reply = { result: runSqlReadJob(job) };
    } catch (error) {
      const code = (error as { code?: string })?.code;
      reply = {
        code: code === 'FAILED_PRECONDITION' ? code : 'INVALID_PARAMS',
        error: error instanceof Error ? error.message : String(error),
      };
    }
    process.send!(reply, () => process.disconnect());
  });
}
