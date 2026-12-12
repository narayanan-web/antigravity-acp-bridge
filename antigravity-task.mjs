import { readFile, stat } from 'node:fs/promises';
import { parseArgs, stripVTControlCharacters } from 'node:util';
import { runAgent } from './acp.mjs';

const usage = 'Usage: node antigravity-task.mjs --check | --task "Task to delegate" [--context meeting.md]';

try {
  const { values: { task, context, check, help } } = parseArgs({
    options: { check: { type: 'boolean' }, task: { type: 'string' }, context: { type: 'string' }, help: { type: 'boolean' } },
  });
  if (help) {
    console.log(usage);
  } else {
    if (check ? task !== undefined || context !== undefined : !task?.trim()) throw new Error(usage);
    let reference;
    if (context !== undefined) {
      const file = await stat(context);
      if (!file.isFile() || file.size > 256 * 1024) throw new Error('Context must be a file of 256 KiB or less.');
      reference = new TextDecoder('utf-8', { fatal: true }).decode(await readFile(context));
    }
    const controller = new AbortController();
    const interrupt = () => controller.abort(new Error('Antigravity task interrupted.'));
    process.on('SIGINT', interrupt);
    process.on('SIGTERM', interrupt);
    try {
      const result = await runAgent({
        task, context: reference,
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(check ? 10_000 : 180_000)]),
        onText: (text) => process.stdout.write(text),
      });
      if (check) console.log(`ACP v${result.protocolVersion} handshake successful (${result.agent?.version ?? 'version unknown'}).`);
      else process.stdout.write('\n');
    } finally {
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }
} catch (error) {
  console.error(stripVTControlCharacters(error.message));
  process.exitCode = 1;
}
