// Gobble Diff v2 — entry driver.
//
// Reads every case from cases.json in the input directory, answers each one
// with run() from solve.js, and writes the answers in order to answers.json
// in the output directory. The harness sets MAKEFUN_INPUT_DIR and
// MAKEFUN_OUTPUT_DIR; without them the paths default to /input and /output.
// Nothing here is timed but the work itself, so the garbage collector is
// kept out of the way the same way the rules allow: incremental marking off.

import { setFlagsFromString as tuneV8 } from 'node:v8';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { run } from './solve.js';

tuneV8('--no-incremental-marking');

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const raw = fs.readFileSync(path.join(inputDir, 'cases.json'), 'utf8');
const cases = JSON.parse(raw);

const answers = [];
for (const entry of cases) answers.push(run(entry.input));

fs.mkdirSync(outputDir, { recursive: true });
const outPath = path.join(outputDir, 'answers.json');
fs.writeFileSync(outPath, JSON.stringify(answers));
