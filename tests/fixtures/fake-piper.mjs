// Deterministic stand-in for the Piper CLI used by automated tests (no Python, no model).
// Accepts the same flags the app passes, reads the text from stdin and writes a 16-bit mono
// 22.05 kHz WAV (sine tone) whose length depends on the text and --length-scale.
// Markers in the text trigger failure modes: FAIL_NOW, HANG_NOW, GARBAGE_NOW, EMPTY_NOW.
// A sidecar <out>.args.json records argv and stdin so tests can check argument handling.
import { writeFileSync } from 'node:fs';

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
if (argv.includes('--version')) {
  process.stdout.write('piper 1.8.0\n');
  process.exit(0);
}
const out = flag('--output-file');
const lengthScale = Number(flag('--length-scale') ?? 1);
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const text = Buffer.concat(chunks).toString('utf8');
  if (out) writeFileSync(`${out}.args.json`, JSON.stringify({ argv, stdin: text }));
  if (text.includes('HANG_NOW')) {
    setInterval(() => undefined, 1000);
    return;
  }
  if (text.includes('FAIL_NOW')) {
    process.stderr.write(
      'Traceback (most recent call last):\n  File "C:\\Users\\someone\\secret\\voice.py", line 1\nRuntimeError: model exploded\n',
    );
    process.exit(3);
  }
  if (!out) process.exit(2);
  if (text.includes('GARBAGE_NOW')) {
    writeFileSync(out, Buffer.from('this is not a wav file at all, sorry'));
    process.exit(0);
  }
  const rate = 22050;
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  const seconds = text.includes('EMPTY_NOW') ? 0 : Math.max(0.5, words * 0.3 * lengthScale);
  const samples = Math.round(seconds * rate);
  const data = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 12000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'ascii');
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVE', 8, 'ascii');
  h.write('fmt ', 12, 'ascii');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'ascii');
  h.writeUInt32LE(data.length, 40);
  writeFileSync(out, Buffer.concat([h, data]));
  process.exit(0);
});
