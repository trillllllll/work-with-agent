// One-shot worker: reads a single job from stdin, runs the provider once, writes one JSON line, exits.
// Spawned fresh per (case, lane, attempt) by runner.js with an empty env and a throwaway cwd.
import { pathToFileURL } from 'node:url';

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;

let reply;
try {
  const job = JSON.parse(input);
  const provider = await import(pathToFileURL(job.providerPath).href);
  if (typeof provider.label !== 'function') throw new Error('provider has no label()');
  const label = await provider.label(job.task, job.meta, job.config ?? {});
  reply = { ok: true, label };
} catch (err) {
  reply = { ok: false, error: String(err?.message ?? err).slice(0, 500) };
}
process.stdout.write(JSON.stringify(reply));
process.exitCode = 0;
