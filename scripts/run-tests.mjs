#!/usr/bin/env node
// `node --run test`: `node --test` on the files or globs given and, at the same time, `node --run test:python`, whose output is
// held back and shown after the node tests' so that the two do not interleave. Fails when either fails.
import { spawn } from 'node:child_process';

const finished = child => new Promise(resolve => child.on('close', (code, signal) => resolve(code === 0 && !signal)));
const held = [];
const python = spawn(process.execPath, ['--run', 'test:python'], { stdio: ['ignore', 'pipe', 'pipe'] });
for (const stream of [python.stdout, python.stderr]) stream.on('data', chunk => held.push(chunk));
const pythonOk = finished(python);
const nodeOk = await finished(spawn(process.execPath, ['--test', ...process.argv.slice(2)], { stdio: 'inherit' }));
const ok = await pythonOk;
process.stdout.write(Buffer.concat(held));
process.exitCode = nodeOk && ok ? 0 : 1;
