#!/usr/bin/env node
// SPDX-License-Identifier: MIT
// Copyright (c) 2026 QoT Solutions (Pty) Ltd
// hydra-results: send test result files from any CI to HYDRA.
//
// One file, Node 20 or later, no dependencies. Uploads JUnit XML, xUnit v2, NUnit 3, TRX, Robot Framework
// output.xml, TestNG testng-results.xml, Playwright JSON, Cucumber JSON and CTRF files (gzip too) to
// POST /api/ingest/test-results with the project's CI token. Run `hydra-results --help` for the options.
//
// The token comes from the environment only (HYDRA_CI_TOKEN; HYDRA_TOKEN for pipelines set up for the
// older shell uploader) and is never printed. The Azure Pipelines template embeds this file: keep it free
// of a dollar sign followed by two opening braces, an opening parenthesis or an opening bracket (Azure
// would expand those; the tests check).
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');

const VERSION = '1.0.0';
const UPLOAD_PATH = '/api/ingest/test-results';
const FORMATS = ['auto', 'junit', 'xunit', 'nunit', 'trx', 'playwright', 'cucumber', 'ctrf', 'robot', 'testng'];
/** Longest wait for one answer from HYDRA before the attempt counts as failed. */
const REQUEST_TIMEOUT_MS = 120000;
/** Files per request, as HYDRA allows (hydra.ci-ingest.max-files); more files are sent in several uploads. */
const MAX_FILES_PER_UPLOAD = 20;
/**
 * The XML formats HYDRA read before the wider formats: a --format naming one of them over a file of another
 * of them is read as what the file is, with a warning. The other format words are strict.
 */
const LEGACY_XML = new Set(['junit', 'xunit', 'nunit', 'trx']);
/** Largest file the CLI reads for detection (HYDRA's upload limit is 50 MB after decompression). */
const MAX_DETECT_BYTES = 64 * 1024 * 1024;

const EXIT = Object.freeze({
  OK: 0,
  USAGE: 2,          // a bad option, or the URL or token missing
  NO_FILES: 3,       // nothing matched the files or globs
  REFUSED: 4,        // HYDRA refused the upload (bad token, malformed file, wrong format...), or --dry-run found a file HYDRA would refuse
  UNREACHABLE: 5,    // network errors, 429 or 5xx after every retry
  PROCESSING_FAILED: 6, // --wait: HYDRA accepted the files but could not read them
  WAIT_TIMEOUT: 7,   // --wait: still processing when the wait ended
});

const HELP = `hydra-results ${VERSION}: send test result files to HYDRA

Usage: hydra-results [options] <file or glob>...

  Files and globs (quote globs: "**/TEST-*.xml"). Formats, detected per file:
  JUnit XML, xUnit v2, NUnit 3, TRX, Robot Framework output.xml, TestNG
  testng-results.xml, Playwright JSON, Cucumber JSON, CTRF. Gzip (.gz) too.

Options:
  --url <address>          HYDRA address (or HYDRA_URL), e.g. https://hydra.example.com
  --format <name>          ${FORMATS.join(' | ')} (or HYDRA_FORMAT; default auto)
  --run-name <name>        name of the run (default: pipeline and build number)
  --environment <name>     environment the tests ran against (flaky statistics compare per environment)
  --timezone <zone>        IANA zone of timestamps without offset in the files (default UTC)
  --build-id, --build-number, --branch, --commit, --pipeline, --build-url, --provider <value>
                           override what is detected on GitHub Actions, Azure Pipelines, GitLab CI and Jenkins
  --idempotency-key <key>  optional; one key per run attempt. The same key with the same files is ignored
                           as a repeat; with other files HYDRA refuses it (409). More than 20 files are
                           sent as <key>-b1, <key>-b2, ... Without a key, repeats are still ignored.
  --wait                   wait until HYDRA has processed the results and print the totals
  --wait-timeout <s>       seconds to wait (default 120)
  --max-attempts <n>       attempts on network errors, 429 and 5xx (default 4), with exponential backoff
  --soft                   report a failure as a warning and exit 0 (a HYDRA problem never fails the build)
  --dry-run                list the files and their detected formats; send nothing (no token needed)
  -h, --help               this text
  -v, --version            the version

Environment: HYDRA_CI_TOKEN (required to upload; HYDRA_TOKEN also read), HYDRA_URL, HYDRA_FILES,
  HYDRA_FORMAT, HYDRA_RUN_NAME, HYDRA_ENVIRONMENT, HYDRA_TIMEZONE, HYDRA_WAIT, HYDRA_WAIT_TIMEOUT,
  HYDRA_MAX_ATTEMPTS, HYDRA_FAIL_ON_ERROR (false = --soft), HYDRA_IDEMPOTENCY_KEY, HYDRA_BUILD_ID,
  HYDRA_BUILD_NUMBER, HYDRA_BRANCH, HYDRA_COMMIT_SHA, HYDRA_PIPELINE, HYDRA_BUILD_URL, HYDRA_PROVIDER.

  --format: junit, xunit, nunit and trx are read leniently (a file of another of these four is read as
  what it is, with a warning); the other words are strict (a file of another format is left out).

Exit codes: 0 done, 2 usage, 3 no files, 4 refused by HYDRA (or a file it would refuse, with
  --dry-run), 5 HYDRA not reachable after retries, 6 processing failed (--wait), 7 wait timed out.
`;

class CliError extends Error {
  constructor(code, message) {
    super(message);
    this.exitCode = code;
  }
}

// ------------------------------------------------------------------ options

const VALUE_OPTIONS = {
  '--url': 'url', '--format': 'format', '--run-name': 'runName', '--environment': 'environment',
  '--timezone': 'timezone', '--build-id': 'buildId', '--build-number': 'buildNumber', '--branch': 'branch',
  '--commit': 'commitSha', '--commit-sha': 'commitSha', '--pipeline': 'pipeline', '--build-url': 'buildUrl',
  '--provider': 'provider', '--idempotency-key': 'idempotencyKey', '--wait-timeout': 'waitTimeout',
  '--max-attempts': 'maxAttempts',
};
const FLAG_OPTIONS = { '--wait': 'wait', '--soft': 'soft', '--dry-run': 'dryRun' };

const truthy = (v) => /^(1|true|yes|on)$/i.test(String(v ?? '').trim());
const falsy = (v) => /^(0|false|no|off)$/i.test(String(v ?? '').trim());
/** Characters a glob part escapes in a regular expression. */
const REGEX_SPECIAL = /[.+^()|[\]\\$]/g;
const blank = (v) => v === undefined || v === null || String(v).trim() === '';

/** Options from the arguments, then the environment; throws CliError(USAGE) on a bad option. */
function parseArgs(argv, env = process.env) {
  const o = { patterns: [], help: false, version: false };
  for (let i = 0; i < argv.length; i++) {
    let arg = argv[i];
    let inline;
    if (arg.startsWith('--') && arg.includes('=')) {
      inline = arg.slice(arg.indexOf('=') + 1);
      arg = arg.slice(0, arg.indexOf('='));
    }
    if (arg === '-h' || arg === '--help') { o.help = true; continue; }
    if (arg === '-v' || arg === '--version') { o.version = true; continue; }
    if (FLAG_OPTIONS[arg]) { o[FLAG_OPTIONS[arg]] = inline === undefined ? true : truthy(inline); continue; }
    if (VALUE_OPTIONS[arg]) {
      const value = inline !== undefined ? inline : argv[++i];
      if (value === undefined) throw new CliError(EXIT.USAGE, `${arg} needs a value.`);
      o[VALUE_OPTIONS[arg]] = value;
      continue;
    }
    if (arg === '--') { o.patterns.push(...argv.slice(i + 1)); break; }
    if (arg.startsWith('-') && arg.length > 1) throw new CliError(EXIT.USAGE, `Unknown option ${arg}. Run hydra-results --help.`);
    o.patterns.push(arg);
  }
  const fromEnv = (key, name) => { if (blank(o[key]) && !blank(env[name])) o[key] = env[name]; };
  fromEnv('url', 'HYDRA_URL');
  fromEnv('format', 'HYDRA_FORMAT');
  fromEnv('runName', 'HYDRA_RUN_NAME');
  fromEnv('environment', 'HYDRA_ENVIRONMENT');
  fromEnv('timezone', 'HYDRA_TIMEZONE');
  fromEnv('buildId', 'HYDRA_BUILD_ID');
  fromEnv('buildNumber', 'HYDRA_BUILD_NUMBER');
  fromEnv('branch', 'HYDRA_BRANCH');
  fromEnv('commitSha', 'HYDRA_COMMIT_SHA');
  fromEnv('pipeline', 'HYDRA_PIPELINE');
  fromEnv('buildUrl', 'HYDRA_BUILD_URL');
  fromEnv('provider', 'HYDRA_PROVIDER');
  fromEnv('idempotencyKey', 'HYDRA_IDEMPOTENCY_KEY');
  fromEnv('waitTimeout', 'HYDRA_WAIT_TIMEOUT');
  fromEnv('maxAttempts', 'HYDRA_MAX_ATTEMPTS');
  if (o.wait === undefined && truthy(env.HYDRA_WAIT)) o.wait = true;
  if (o.soft === undefined && falsy(env.HYDRA_FAIL_ON_ERROR)) o.soft = true;
  if (!blank(env.HYDRA_FILES)) o.patterns.push(...String(env.HYDRA_FILES).split(/[\s]+/).filter(Boolean));
  o.token = !blank(env.HYDRA_CI_TOKEN) ? String(env.HYDRA_CI_TOKEN).trim() : !blank(env.HYDRA_TOKEN) ? String(env.HYDRA_TOKEN).trim() : '';

  o.format = blank(o.format) ? 'auto' : String(o.format).trim().toLowerCase();
  if (!FORMATS.includes(o.format)) throw new CliError(EXIT.USAGE, `--format must be one of ${FORMATS.join(', ')} (got "${o.format}").`);
  o.waitTimeout = number(o.waitTimeout, 120, '--wait-timeout');
  o.maxAttempts = Math.max(1, number(o.maxAttempts, 4, '--max-attempts'));
  o.wait = Boolean(o.wait);
  o.soft = Boolean(o.soft);
  o.dryRun = Boolean(o.dryRun);
  return o;
}

function number(value, fallback, name) {
  if (blank(value)) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new CliError(EXIT.USAGE, `${name} must be a number (got "${value}").`);
  return Math.floor(n);
}

/** Checks the URL (http or https, no user name or password); returns it without a trailing slash. */
function baseUrl(url) {
  if (blank(url)) throw new CliError(EXIT.USAGE, 'The HYDRA address is not set. Pass --url or set HYDRA_URL.');
  let u;
  try { u = new URL(String(url).trim()); } catch { throw new CliError(EXIT.USAGE, `"${url}" is not an address. Use e.g. https://hydra.example.com.`); }
  if (!/^https?:$/.test(u.protocol)) throw new CliError(EXIT.USAGE, 'The HYDRA address must start with https:// (or http:// on a private network).');
  if (u.username || u.password) throw new CliError(EXIT.USAGE, 'The HYDRA address must not contain a user name or password; the token goes in HYDRA_CI_TOKEN.');
  return u.toString().replace(/\/+$/, '').replace(/\/api\/ingest\/test-results$/, '');
}

// ------------------------------------------------------------------ CI metadata

/** Build, branch and commit of the CI system the CLI runs on; explicit options win. */
function ciMetadata(o, env = process.env) {
  const m = {};
  if (env.GITHUB_ACTIONS === 'true') {
    m.provider = 'github-actions';
    m.buildId = env.GITHUB_RUN_ID;
    if (env.GITHUB_RUN_NUMBER) m.buildNumber = env.GITHUB_RUN_NUMBER + (env.GITHUB_RUN_ATTEMPT ? `.${env.GITHUB_RUN_ATTEMPT}` : '');
    m.branch = env.GITHUB_HEAD_REF || env.GITHUB_REF_NAME;
    m.commitSha = env.GITHUB_SHA;
    m.pipeline = env.GITHUB_WORKFLOW;
    if (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID) {
      m.buildUrl = `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`;
    }
  } else if (!blank(env.TF_BUILD)) {
    m.provider = 'azure-pipelines';
    m.buildId = env.BUILD_BUILDID;
    m.buildNumber = env.BUILD_BUILDNUMBER;
    m.branch = String(env.SYSTEM_PULLREQUEST_SOURCEBRANCH || env.BUILD_SOURCEBRANCH || '').replace(/^refs\/heads\//, '') || undefined;
    m.commitSha = env.BUILD_SOURCEVERSION;
    m.pipeline = env.BUILD_DEFINITIONNAME;
    if (env.SYSTEM_COLLECTIONURI && env.SYSTEM_TEAMPROJECT && env.BUILD_BUILDID) {
      m.buildUrl = `${env.SYSTEM_COLLECTIONURI.replace(/\/+$/, '')}/${encodeURIComponent(env.SYSTEM_TEAMPROJECT)}/_build/results?buildId=${env.BUILD_BUILDID}`;
    }
  } else if (env.GITLAB_CI === 'true') {
    m.provider = 'gitlab-ci';
    m.buildId = env.CI_PIPELINE_ID;
    m.buildNumber = env.CI_PIPELINE_IID;
    m.branch = env.CI_MERGE_REQUEST_SOURCE_BRANCH_NAME || env.CI_COMMIT_REF_NAME;
    m.commitSha = env.CI_COMMIT_SHA;
    m.pipeline = env.CI_PROJECT_PATH;
    m.buildUrl = env.CI_PIPELINE_URL;
  } else if (!blank(env.JENKINS_URL)) {
    m.provider = 'jenkins';
    m.buildId = env.BUILD_TAG;
    m.buildNumber = env.BUILD_NUMBER;
    m.branch = env.BRANCH_NAME || env.GIT_BRANCH;
    m.commitSha = env.GIT_COMMIT;
    m.pipeline = env.JOB_NAME;
    m.buildUrl = env.BUILD_URL;
  }
  for (const k of ['provider', 'buildId', 'buildNumber', 'branch', 'commitSha', 'pipeline', 'buildUrl']) {
    if (!blank(o[k])) m[k] = String(o[k]).trim();
    if (blank(m[k])) delete m[k];
  }
  m.provider = m.provider || 'other';
  return m;
}

// ------------------------------------------------------------------ files

/** A glob (*, **, ?, {a,b}) as a regular expression over '/'-separated relative paths. */
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') { i++; re += '(?:.*/)?'; } else { re += '.*'; }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if (c === '{') {
      const end = glob.indexOf('}', i);
      if (end < 0) { re += '\\{'; continue; }
      re += '(?:' + glob.slice(i + 1, end).split(',').map((p) => p.replace(REGEX_SPECIAL, '\\$&').replace(/\*/g, '[^/]*')).join('|') + ')';
      i = end;
    } else {
      re += c.replace(REGEX_SPECIAL, '\\$&');
    }
  }
  return new RegExp('^' + re + '$');
}

const hasMagic = (p) => /[*?{]/.test(p);
const SKIPPED_DIRS = new Set(['.git', 'node_modules']);

/** Files for the patterns (paths or globs), each once, sorted per pattern; missing patterns reported. */
function expandPatterns(patterns, cwd = process.cwd()) {
  const files = [];
  const seen = new Set();
  const unmatched = [];
  for (const raw of patterns) {
    const pattern = raw.replace(/\\/g, '/');
    const found = [];
    if (!hasMagic(pattern)) {
      const full = path.resolve(cwd, pattern);
      if (isFile(full)) found.push(full);
    } else {
      const parts = pattern.split('/');
      const staticParts = [];
      for (const part of parts) { if (hasMagic(part)) break; staticParts.push(part); }
      const base = path.resolve(cwd, staticParts.join('/') || '.');
      const rest = parts.slice(staticParts.length).join('/');
      const re = globToRegExp(rest);
      const wantsSkipped = [...SKIPPED_DIRS].some((d) => rest.includes(d));
      walk(base, '', (rel, full) => { if (re.test(rel)) found.push(full); }, wantsSkipped);
      found.sort();
    }
    if (found.length === 0) unmatched.push(raw);
    for (const f of found) {
      if (!seen.has(f)) { seen.add(f); files.push(f); }
    }
  }
  return { files, unmatched };
}

function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function walk(dir, rel, onFile, includeSkipped, depth = 0) {
  if (depth > 40) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const childRel = rel ? `${rel}/${e.name}` : e.name;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!includeSkipped && SKIPPED_DIRS.has(e.name)) continue;
      walk(full, childRel, onFile, includeSkipped, depth + 1);
    } else if (e.isFile()) {
      onFile(childRel, full);
    }
  }
}

// ------------------------------------------------------------------ format detection

const XML_ROOTS = {
  testsuites: 'junit', testsuite: 'junit', assemblies: 'xunit', assembly: 'xunit', 'test-run': 'nunit',
  TestRun: 'trx', robot: 'robot', 'testng-results': 'testng',
};

/**
 * The format of a result file as HYDRA will detect it: { format } or { error } (what HYDRA would refuse).
 * Gzip is decompressed first. HYDRA reads the file again and has the last word.
 */
function detectFormat(buffer) {
  let bytes = buffer;
  if (bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b) {
    try { bytes = zlib.gunzipSync(bytes, { maxOutputLength: MAX_DETECT_BYTES }); } catch (e) { return { error: `gzip that cannot be decompressed (${e.message})` }; }
  }
  let text = decode(bytes);
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const trimmed = text.replace(/^[\s\0]+/, '');
  if (trimmed === '') return { error: 'empty file' };
  const first = trimmed[0];
  if (first === '{' || first === '[') {
    let json;
    try { json = JSON.parse(trimmed); } catch (e) { return { error: `not well-formed JSON (${e.message})` }; }
    return detectJson(json);
  }
  if (first !== '<') return { error: 'neither XML nor JSON' };
  const head = trimmed.slice(0, 64 * 1024).replace(/<\?[\s\S]*?\?>/g, '').replace(/<!--[\s\S]*?-->/g, '');
  if (/<!DOCTYPE/i.test(head)) return { error: 'declares a DOCTYPE, which HYDRA refuses' };
  const m = /<([A-Za-z_][\w.:-]*)[\s>/]/.exec(head);
  if (!m) return { error: 'no XML root element' };
  const root = m[1].includes(':') ? m[1].slice(m[1].indexOf(':') + 1) : m[1];
  if (root === 'test-results') return { error: 'NUnit 2 (root <test-results>); use NUnit 3' };
  return XML_ROOTS[root] ? { format: XML_ROOTS[root] } : { error: `XML of another kind (root <${root}>)` };
}

/** Text of a file: UTF-16 (with a byte-order mark, or XML/JSON starting with a NUL byte) or UTF-8, as HYDRA reads it. */
function decode(bytes) {
  const le = (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes.length >= 2 && bytes[1] === 0 && bytes[0] !== 0);
  const be = (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) || (bytes.length >= 2 && bytes[0] === 0 && bytes[1] !== 0);
  if (le) return bytes.toString('utf16le');
  if (be) {
    const swapped = Buffer.from(bytes.subarray(0, bytes.length - (bytes.length % 2)));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return bytes.toString('utf8');
}

/** Whether HYDRA refuses a file of format {@code detected} sent with --format {@code declared}. */
function formatRefused(declared, detected) {
  if (declared === 'auto' || !detected || declared === detected) return false;
  return !(LEGACY_XML.has(declared) && LEGACY_XML.has(detected));
}

function detectJson(json) {
  if (Array.isArray(json)) {
    if (json.length === 0) return { format: 'cucumber' };
    const f = json[0];
    if (f && typeof f === 'object' && ('elements' in f || 'keyword' in f || 'uri' in f)) return { format: 'cucumber' };
    return { error: 'a JSON list that is not Cucumber features' };
  }
  if (json && typeof json === 'object') {
    const results = json.results;
    if ((typeof json.reportFormat === 'string' && json.reportFormat.toUpperCase() === 'CTRF')
      || (results && typeof results === 'object' && !Array.isArray(results) && 'tests' in results)) {
      return { format: 'ctrf' };
    }
    if (Array.isArray(json.suites)) return { format: 'playwright' };
  }
  return { error: 'JSON that is not Playwright, Cucumber or CTRF' };
}

function contentType(buffer, format) {
  if (buffer.length >= 2 && buffer[0] === 0x1f && buffer[1] === 0x8b) return 'application/gzip';
  return ['playwright', 'cucumber', 'ctrf'].includes(format) ? 'application/json' : 'application/xml';
}

// ------------------------------------------------------------------ HTTP

const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));

/** A refusal body {code (and error), category, message, action, referenceId, params} as one line. */
function describeRefusal(status, body) {
  if (!body || typeof body !== 'object') return `HTTP ${status}`;
  const parts = [`HTTP ${status} ${body.code || body.error || 'error'}`];
  if (body.category) parts.push(`(${body.category})`);
  if (body.message) parts.push(`: ${body.message}`);
  let line = parts.join(' ').replace(' :', ':');
  if (body.action) line += ` What to do: ${body.action}`;
  if (body.referenceId) line += ` (reference ${body.referenceId})`;
  return line;
}

async function readJson(res) {
  const text = await res.text();
  try { return JSON.parse(text); } catch { return { message: text.slice(0, 300) }; }
}

/**
 * Sends one request with retries: network errors, 429 (honouring Retry-After) and 5xx are retried with
 * exponential backoff (1 s, 2 s, 4 s, ... at most 60 s) up to maxAttempts; other answers are returned.
 */
async function sendWithRetry(makeRequest, { maxAttempts, fetchImpl, sleep, log, complete = () => true }) {
  let delay = 1;
  for (let attempt = 1; ; attempt++) {
    let reason;
    let waitS = delay;
    try {
      const res = await fetchImpl(...makeRequest());
      if (res.status !== 429 && res.status < 500) {
        const ok = await readJson(res);
        // a 2xx that is not HYDRA's answer (a proxy's or captive portal's page) is a failed attempt
        if (res.status >= 300 || complete(ok)) return { res, body: ok };
        throw Object.assign(new Error('incomplete'), { code: `HTTP ${res.status} without HYDRA's answer` });
      }
      const body = await readJson(res);
      reason = describeRefusal(res.status, body);
      if (res.status === 429 || res.status === 503) {
        const ra = Number(res.headers.get('retry-after'));
        if (Number.isFinite(ra) && ra > 0) waitS = ra;
      }
    } catch (e) {
      // Never e.message: a request-construction error quotes the Authorization header, i.e. the token.
      reason = `network error (${e.cause?.code || e.code || (e.name === 'TimeoutError' ? 'timed out' : 'no answer')})`;
    }
    if (attempt >= maxAttempts) throw new CliError(EXIT.UNREACHABLE, `HYDRA could not be reached after ${attempt} attempt(s): ${reason}`);
    waitS = Math.min(waitS, 60);
    log(`Attempt ${attempt} failed (${reason}); retrying in ${waitS}s.`);
    await sleep(waitS * 1000);
    delay *= 2;
  }
}

// ------------------------------------------------------------------ output for CI systems

/** One line, without CI log commands (`##vso[`, a leading `::`) smuggled in through file names or answers. */
function safe(m) {
  return String(m).replace(/[\r\n]+/g, ' ').replace(/##vso\[/gi, '#\u200bvso[').replace(/^::/, ': :');
}

function makeReporter(env, out, err) {
  const secrets = [];
  const scrub = (m) => secrets.reduce((acc, s) => acc.split(s).join('***'), safe(m));
  return {
    /** Never print this value (the token): replaced by *** in every line, whatever its source. */
    secret: (value) => { if (value && value.length >= 4) secrets.push(value); },
    log: (m) => out.write(`[HYDRA] ${scrub(m)}\n`),
    warn: (raw) => {
      const m = scrub(raw);
      if (env.GITHUB_ACTIONS === 'true') out.write(`::warning title=HYDRA upload::${m}\n`);
      else if (!blank(env.TF_BUILD)) out.write(`##vso[task.logissue type=warning]${m}\n`);
      else err.write(`[HYDRA] WARNING: ${m}\n`);
    },
    error: (raw) => {
      const m = scrub(raw);
      if (env.GITHUB_ACTIONS === 'true') out.write(`::error title=HYDRA upload::${m}\n`);
      else if (!blank(env.TF_BUILD)) out.write(`##vso[task.logissue type=error]${m}\n`);
      err.write(`[HYDRA] ERROR: ${m}\n`);
    },
    output: (name, raw) => {
      const value = scrub(raw);
      if (!blank(env.GITHUB_OUTPUT)) {
        try { fs.appendFileSync(env.GITHUB_OUTPUT, `${name}=${value}\n`); } catch { /* not fatal */ }
      }
      if (!blank(env.TF_BUILD)) out.write(`##vso[task.setvariable variable=HYDRA_${name.toUpperCase().replace(/-/g, '_')}]${value}\n`);
    },
  };
}

// ------------------------------------------------------------------ main

/**
 * Runs the CLI. Returns the exit code (never calls process.exit), so tests can drive it with a fake fetch.
 * deps: { env, cwd, fetch, sleep, stdout, stderr, readFile }
 */
async function run(argv, deps = {}) {
  const env = deps.env || process.env;
  const out = deps.stdout || process.stdout;
  const errStream = deps.stderr || process.stderr;
  const fetchImpl = deps.fetch || globalThis.fetch;
  const sleep = deps.sleep || sleepMs;
  const readFile = deps.readFile || ((p) => fs.readFileSync(p));
  const r = makeReporter(env, out, errStream);
  let o;
  for (const name of ['HYDRA_CI_TOKEN', 'HYDRA_TOKEN']) if (!blank(env[name])) r.secret(String(env[name]).trim());
  try {
    o = parseArgs(argv, env);
  } catch (e) {
    r.error(e.message);
    return e.exitCode || EXIT.USAGE;
  }
  if (o.help) { out.write(HELP); return EXIT.OK; }
  if (o.version) { out.write(`${VERSION}\n`); return EXIT.OK; }
  try {
    return await upload(o, { env, cwd: deps.cwd || process.cwd(), fetchImpl, sleep, readFile, r });
  } catch (e) {
    const code = e instanceof CliError ? e.exitCode : EXIT.UNREACHABLE;
    const message = e instanceof CliError ? e.message : `Unexpected failure: ${e.message}`;
    // --soft: a missing token or address (fork and Dependabot builds have no secrets) is a warning too
    if (o.soft && (code !== EXIT.USAGE || e.missingSetting)) {
      r.warn(`${message} (exit code ${code}; the build continues because of --soft)`);
      return EXIT.OK;
    }
    r.error(message);
    return code;
  }
}

async function upload(o, { env, cwd, fetchImpl, sleep, readFile, r }) {
  if (o.patterns.length === 0) throw new CliError(EXIT.USAGE, 'Name the result files, e.g. hydra-results "reports/**/*.xml". Run hydra-results --help.');
  const { files, unmatched } = expandPatterns(o.patterns, cwd);
  for (const u of unmatched) r.log(`No file matches "${u}".`);
  if (files.length === 0) throw new CliError(EXIT.NO_FILES, `No result files found for: ${o.patterns.join(' ')}. Check that the test step wrote its report before this step.`);

  const items = files.map((f) => {
    const bytes = readFile(f);
    const detected = bytes.length > MAX_DETECT_BYTES ? { error: 'larger than HYDRA accepts' } : detectFormat(bytes);
    return { path: f, name: path.relative(cwd, f).replace(/\\/g, '/') || path.basename(f), bytes, ...detected };
  });
  for (const it of items) {
    const refused = it.format && formatRefused(o.format, it.format);
    const lenient = it.format && !refused && o.format !== 'auto' && it.format !== o.format;
    r.log(`${it.name}: ${it.format ? it.format : `not readable by HYDRA: ${it.error}`}${refused ? ` (but --format is ${o.format}: HYDRA will refuse it)` : ''}${lenient ? ` (--format is ${o.format}: HYDRA reads it as ${it.format}, with a warning)` : ''}`);
  }
  const bad = items.filter((it) => it.error || formatRefused(o.format, it.format));
  if (o.dryRun) {
    r.log(`Dry run: ${items.length} file(s) found, ${items.length - bad.length} readable; nothing was sent.`);
    if (bad.length) throw new CliError(EXIT.REFUSED, `${bad.length} file(s) would be refused: ${bad.map((b) => b.name).join(', ')}.`);
    return EXIT.OK;
  }
  // HYDRA refuses a whole upload for one unreadable file: leave out what it would refuse, send the rest.
  if (bad.length === items.length) throw new CliError(EXIT.REFUSED, `None of the files is one HYDRA reads (${bad.map((b) => b.name).join(', ')}); nothing was sent.`);
  if (bad.length) r.warn(`Left out ${bad.length} file(s) HYDRA would refuse: ${bad.map((b) => b.name).join(', ')}.`);
  const sendable = items.filter((it) => !bad.includes(it));

  const missing = (message) => Object.assign(new CliError(EXIT.USAGE, message), { missingSetting: true });
  if (blank(o.url)) throw missing('HYDRA_URL is not set: give HYDRA\'s address with --url or HYDRA_URL.');
  const url = baseUrl(o.url);
  if (!o.token) throw missing('HYDRA_CI_TOKEN is not set. Create a CI token in HYDRA (project > Settings > CI integration) and store it as a secret.');
  if (o.token.startsWith('$' + '(')) throw missing('The token is an unexpanded pipeline variable: the secret variable does not exist. Add it, or set the template\'s tokenVariable.');
  if (!/^[\x21-\x7e]+$/.test(o.token)) throw new CliError(EXIT.USAGE, 'The token holds spaces, line breaks or other characters a token never has. Copy it again from HYDRA (it is not shown here).');
  if (/^http:/i.test(url) && !/^http:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/i.test(url)) r.warn(`${url} is not https: the token travels unencrypted.`);
  const meta = ciMetadata(o, env);
  const fields = { ...meta };
  for (const k of ['runName', 'environment', 'timezone']) if (!blank(o[k])) fields[k] = String(o[k]).trim();
  if (o.format !== 'auto') fields.format = o.format;

  const batches = [];
  for (let i = 0; i < sendable.length; i += MAX_FILES_PER_UPLOAD) batches.push(sendable.slice(i, i + MAX_FILES_PER_UPLOAD));
  r.log(`Uploading ${sendable.length} file(s) to ${url}${batches.length > 1 ? ` in ${batches.length} uploads` : ''} (provider ${meta.provider}${meta.branch ? `, branch ${meta.branch}` : ''}${meta.buildNumber ? `, build ${meta.buildNumber}` : ''}).`);

  const runIds = [];
  for (let b = 0; b < batches.length; b++) {
    const batch = batches[b];
    const headers = { Authorization: `Bearer ${o.token}`, Accept: 'application/json', 'User-Agent': `hydra-results/${VERSION}` };
    if (!blank(o.idempotencyKey)) headers['Idempotency-Key'] = batches.length > 1 ? `${o.idempotencyKey}-b${b + 1}` : o.idempotencyKey;
    const makeRequest = () => {
      const form = new FormData();
      for (const it of batch) form.append('file', new Blob([it.bytes], { type: contentType(it.bytes, it.format) }), path.basename(it.path));
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      return [`${url}${UPLOAD_PATH}`, { method: 'POST', headers, body: form, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }];
    };
    const { res, body } = await sendWithRetry(makeRequest, { maxAttempts: o.maxAttempts, fetchImpl, sleep, log: r.log,
      complete: (b) => b && b.runId !== undefined && b.runId !== null });
    if (res.status !== 200 && res.status !== 202) throw new CliError(EXIT.REFUSED, `Upload refused: ${describeRefusal(res.status, body)}`);
    runIds.push(body.runId);
    r.output('run-id', String(body.runId));
    r.output('status', String(body.status));
    r.log(body.duplicate
      ? `HYDRA already had these results (run ${body.runId}); nothing new was stored.`
      : `Results received: run ${body.runId} (${body.status}). In HYDRA: Run > Executions > CI.`);
  }

  if (!o.wait) return EXIT.OK;
  for (const runId of runIds) {
    await waitFor(runId, { url, token: o.token, timeoutS: o.waitTimeout, maxAttempts: o.maxAttempts, fetchImpl, sleep, r });
  }
  return EXIT.OK;
}

async function waitFor(runId, { url, token, timeoutS, maxAttempts, fetchImpl, sleep, r }) {
  const headers = { Authorization: `Bearer ${token}`, Accept: 'application/json', 'User-Agent': `hydra-results/${VERSION}` };
  let waited = 0;
  while (waited <= timeoutS) {
    const { res, body } = await sendWithRetry(
      () => [`${url}${UPLOAD_PATH}/${runId}`, { method: 'GET', headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }],
      { maxAttempts, fetchImpl, sleep, log: r.log, complete: (b) => b && typeof b.status === 'string' });
    if (res.status !== 200) throw new CliError(EXIT.REFUSED, `Status of run ${runId} refused: ${describeRefusal(res.status, body)}`);
    if (body.status === 'COMPLETED') {
      const t = body.totals || {};
      r.output('status', 'COMPLETED');
      r.log(`Run ${runId} processed: ${t.total ?? 0} tests, ${t.passed ?? 0} passed, ${t.failed ?? 0} failed, ${t.errors ?? 0} errors, ${t.skipped ?? 0} skipped, ${t.retried ?? 0} retried, ${t.flaky ?? 0} flaky.`);
      for (const w of body.warnings || []) r.warn(w);
      return;
    }
    if (body.status === 'FAILED') {
      r.output('status', 'FAILED');
      throw new CliError(EXIT.PROCESSING_FAILED, `HYDRA could not read run ${runId}: ${describeRefusal(200, body.error || {})}`);
    }
    await sleep(3000);
    waited += 3;
  }
  throw new CliError(EXIT.WAIT_TIMEOUT, `HYDRA is still processing run ${runId} after ${timeoutS}s; check it in HYDRA.`);
}

module.exports = {
  VERSION, EXIT, FORMATS, MAX_FILES_PER_UPLOAD, HELP, CliError,
  parseArgs, baseUrl, ciMetadata, globToRegExp, expandPatterns, detectFormat, formatRefused, describeRefusal, sendWithRetry, run,
};

if (require.main === module) {
  run(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
