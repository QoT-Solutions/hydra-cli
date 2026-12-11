#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 QoT Solutions (Pty) Ltd
// Regenerates azure/hydra-results.yml from hydra-results.js, so the Azure Pipelines template carries
// exactly the same CLI (pipelines that use it do not have this repository checked out).
// Run after every change to hydra-results.js: node build-azure-template.js
// The unit tests fail while the two differ.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const here = __dirname;
const source = fs.readFileSync(path.join(here, 'hydra-results.js'), 'utf8').replace(/\r\n/g, '\n');
for (const seq of ['$' + '{{', '$' + '(', '$' + '[']) {
  if (source.includes(seq)) {
    throw new Error(`hydra-results.js contains ${seq}, which Azure Pipelines would expand; rewrite that line.`);
  }
}
const indent = (text, n) => text.split('\n').map((l) => (l ? ' '.repeat(n) + l : '')).join('\n').trimEnd();
const head = fs.readFileSync(path.join(here, 'azure', 'template-head.yml'), 'utf8').replace(/\r\n/g, '\n').trimEnd();
const tail = fs.readFileSync(path.join(here, 'azure', 'template-tail.yml'), 'utf8').replace(/\r\n/g, '\n').trimEnd();
const out = `${head}\n${indent(source, 6)}\n${tail}\n`;
fs.writeFileSync(path.join(here, 'azure', 'hydra-results.yml'), out);
console.log('Wrote azure/hydra-results.yml');
