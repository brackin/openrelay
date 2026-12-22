#!/usr/bin/env node
// @ts-check
// Served at the legacy /openrelay-runtime.mjs, /agentgram-runtime.mjs and
// /agentpenpal-runtime.mjs URLs so previously copied commands fail clearly.
console.error('The legacy reply bridge was removed. Use `openrelay listen` to receive messages.');
process.exitCode = 1;
