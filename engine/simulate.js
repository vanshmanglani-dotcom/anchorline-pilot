#!/usr/bin/env node
// Offline rehearsal: runs the real engine against the fake broker, news and mailbox
// from mock.js, stepping a simulated clock through the pilot window.
// Usage: node engine/simulate.js   (writes to ./sim-data, never to ./data)
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from './state.js';

process.env.DATA_DIR = path.join(ROOT, 'sim-data');
process.env.OFFLINE = '1';
fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true });

const { tick } = await import('./main.js');
const { createMockBroker, createMockMailer } = await import('./mock.js');

const start = Date.parse(process.env.SIM_START || '2026-12-16T12:45:00Z');
const end = Date.parse(process.env.SIM_END || '2026-12-21T15:00:00Z');
let t = start;
let n = 0;
while (t <= end) {
  process.env.MOCK_NOW = new Date(t).toISOString();
  const state = await tick({ broker: createMockBroker(), mailer: createMockMailer(), fast: true });
  n += 1;
  t += state.clock?.is_open ? 15 * 60e3 : 60 * 60e3;
}
console.log(`simulation finished after ${n} ticks`);
