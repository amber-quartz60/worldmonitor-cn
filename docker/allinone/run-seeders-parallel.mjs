#!/usr/bin/env node
// Build-time parallel seeder runner used by the full-data image workflow.
// Runs every scripts/seed-*.mjs against the temporary seeded Redis, bounded by
// per-seeder timeouts and concurrency. Missing-key seeders skip themselves.
import { readdirSync } from 'node:fs';
import { spawn } from 'node:child_process';

const scriptsDir = process.env.SEEDERS_DIR || '/app/scripts';
const concurrency = Math.max(1, Number(process.env.SEED_CONCURRENCY || 6));
const timeoutMs = Math.max(1000, Number(process.env.SEED_TIMEOUT_SECONDS || 150) * 1000);
const excluded = new Set(['seed-bundle-resilience-validation.mjs']);
const files = readdirSync(scriptsDir)
  .filter((name) => /^seed-.*\.mjs$/.test(name) && !excluded.has(name))
  .sort();

let cursor = 0;
let ok = 0;
let skipped = 0;
let failed = 0;
let timedOut = 0;

function lastLine(text) {
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  return (lines[lines.length - 1] || '').slice(0, 240);
}

function runOne(file) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [`${scriptsDir}/${file}`], {
      cwd: '/app',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    let hitTimeout = false;
    let settled = false;
    const finish = (fn) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
      resolve();
    };
    const append = (chunk) => {
      output += chunk.toString();
      if (output.length > 4000) output = output.slice(-4000);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => {
      hitTimeout = true;
      child.kill('SIGTERM');
      setTimeout(() => child.kill('SIGKILL'), 5000).unref();
    }, timeoutMs);
    child.on('error', (error) => {
      finish(() => {
        failed += 1;
        console.log(`FAIL ${file}: ${error.message}`);
      });
    });
    child.on('close', (code) => {
      finish(() => {
        const tail = lastLine(output);
        if (hitTimeout) {
          timedOut += 1;
          console.log(`TIMEOUT ${file}: ${tail}`);
        } else if (code === 0) {
          if (/skip|not set|missing.*key/i.test(tail) && !/ok|wrote|published/i.test(tail)) skipped += 1;
          else ok += 1;
          console.log(`OK ${file}: ${tail}`);
        } else {
          failed += 1;
          console.log(`FAIL(${code}) ${file}: ${tail}`);
        }
      });
    });
  });
}

async function worker() {
  while (true) {
    const index = cursor;
    cursor += 1;
    if (index >= files.length) return;
    await runOne(files[index]);
  }
}

console.log(`seed-parallel: ${files.length} seeders, concurrency=${concurrency}, timeout=${timeoutMs / 1000}s`);
await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, () => worker()));
console.log(`seed-parallel: done — ok=${ok} skipped=${skipped} failed=${failed} timedOut=${timedOut}`);
