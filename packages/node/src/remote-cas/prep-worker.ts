import { parentPort, workerData } from 'node:worker_threads';
import { LocalCasBlobStore } from '../blob-store.ts';
import { prepareSnapshot, type PrepCommand, type PrepReply, type PrepStoreOptions } from './prepare.ts';

if (parentPort) {
  const port = parentPort;
  // Retain the bounded per-store Git base bundle cache between jobs.
  const cas = new LocalCasBlobStore(workerData as PrepStoreOptions);
  let active: { id: number; controller: AbortController } | undefined;
  port.on('message', async (command: PrepCommand) => {
    const { id } = command;
    if ('cancel' in command) {
      if (active?.id === id) active.controller.abort();
      return;
    }
    const controller = new AbortController();
    active = { id, controller };
    let reply: PrepReply;
    try {
      const store = { cas, excluded: command.excluded };
      reply = { id, result: await prepareSnapshot(store, command.request, controller.signal, true) };
    } catch (error) {
      reply = { id, error: error instanceof Error ? error.message : String(error) };
    }
    active = undefined;
    port.postMessage(reply);
  });
}
