/**
 * Runs the verifier CLI on this process's loopback. A separate process
 * cannot always reach a Node listener, so the pair test uses this thread
 * when a process probe cannot.
 */
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';

process.argv = ['node', 'pending-cli-worker', ...workerData.args];
for (const [key, value] of Object.entries(workerData.env || {})) {
  process.env[key] = String(value);
}
await import(pathToFileURL(workerData.preload).href);
const lines = [];
console.log = (...args) => {
  lines.push(args.map((item) => String(item)).join(' '));
};
const { runCli } = await import(pathToFileURL(workerData.cli).href);
const code = await runCli();
parentPort.postMessage({ code, stdout: lines.join('\n') });
