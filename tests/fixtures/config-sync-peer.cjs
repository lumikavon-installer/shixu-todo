// Synthetic manager-side request: the command cannot finish before its callback.
const { createHash } = require('node:crypto');
const input = require('node:readline').createInterface({ input: process.stdin });
let command;
const send = value => process.stdout.write(`${JSON.stringify(value)}\n`);
input.on('line', line => {
  const value = JSON.parse(line);
  if (value.kind === 'command') {
    command = value;
    send({ kind: 'adapter', id: 1, config_id: value.config_id, action: 'read' });
  } else if (value.id === 1) {
    const current = value.value;
    const canonical = Object.fromEntries(Object.keys(current).sort().map(key => [key, current[key]]));
    const expected = createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
    const incoming = command.config_id === 'ai' ? { ...current, model: 'remote-model' } : { ...current, silentStart: true };
    send({ kind: 'adapter', id: 2, config_id: command.config_id, action: 'apply', value: incoming, expected });
  } else {
    send({ kind: 'result', id: command.id, error: value.error, value: { registered: true, enabled: true, auto_sync: true } });
  }
});
