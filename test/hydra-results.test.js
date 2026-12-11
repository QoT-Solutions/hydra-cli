// SPDX-License-Identifier: MIT
// Copyright (c) 2026 QoT Solutions (Pty) Ltd
'use strict';
// Unit tests of hydra-results. Run: node --test test/hydra-results.test.js  (Node 20+; no network, fetch is faked)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');

const cli = require('../hydra-results.js');

const FIXTURES = path.resolve(__dirname, 'fixtures');
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name));
// FAKE token for the tests: it has the shape of a HYDRA CI token but was never issued and grants nothing.
const TOKEN = 'hyd_ci_FAKE-test-token-not-a-secret-00000';

function sink() {
  const s = { text: '', write(chunk) { s.text += chunk; return true; } };
  return s;
}

function tempDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-cli-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function response(status, body, headers = {}) {
  return {
    status,
    headers: { get: (k) => headers[k.toLowerCase()] ?? null },
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  };
}

/** A fake fetch answering from a queue; records every call. */
function fakeFetch(answers) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next(url, init);
    return next;
  };
  fn.calls = calls;
  return fn;
}

async function runCli(argv, { env = {}, fetch, cwd } = {}) {
  const stdout = sink();
  const stderr = sink();
  const sleeps = [];
  const code = await cli.run(argv, {
    env: { HYDRA_URL: 'https://hydra.example.test', HYDRA_CI_TOKEN: TOKEN, ...env },
    fetch: fetch || fakeFetch([]),
    sleep: async (ms) => { sleeps.push(ms); },
    stdout, stderr, cwd: cwd || FIXTURES,
  });
  return { code, out: stdout.text, err: stderr.text, sleeps };
}

const accepted = (runId = 41) => response(202, { runId, status: 'QUEUED', duplicate: false, referenceId: 'ref-1' });

// ------------------------------------------------------------------ detection

test('detects every format HYDRA reads from the fixtures', () => {
  const expected = {
    'playwright.json': 'playwright', 'cucumber.json': 'cucumber', 'ctrf.json': 'ctrf', 'robot-output.xml': 'robot',
    'robot7-output.xml': 'robot', 'testng-results.xml': 'testng', 'surefire-flaky.xml': 'junit', 'jest.xml': 'junit',
    'pytest.xml': 'junit', 'xunit.xml': 'xunit', 'nunit3.xml': 'nunit', 'mstest.trx': 'trx',
  };
  for (const [file, format] of Object.entries(expected)) {
    assert.deepEqual(cli.detectFormat(fixture(file)), { format }, file);
  }
});

test('detects gzip, a byte-order mark and an empty Cucumber run; reports what HYDRA would refuse', () => {
  assert.deepEqual(cli.detectFormat(zlib.gzipSync(fixture('ctrf.json'))), { format: 'ctrf' });
  assert.deepEqual(cli.detectFormat(Buffer.from('﻿{"suites":[]}')), { format: 'playwright' });
  assert.deepEqual(cli.detectFormat(Buffer.from(' []\n')), { format: 'cucumber' });
  assert.match(cli.detectFormat(Buffer.from('')).error, /empty/);
  assert.match(cli.detectFormat(Buffer.from('{"suites": [')).error, /not well-formed JSON/);
  assert.match(cli.detectFormat(Buffer.from('{"name":"x"}')).error, /not Playwright, Cucumber or CTRF/);
  assert.match(cli.detectFormat(fixture('xxe.xml')).error, /DOCTYPE/);
  assert.match(cli.detectFormat(Buffer.from('<project/>')).error, /root <project>/);
  assert.match(cli.detectFormat(Buffer.from('<test-results/>')).error, /NUnit 2/);
  assert.match(cli.detectFormat(Buffer.from('plain text')).error, /neither XML nor JSON/);
  assert.match(cli.detectFormat(Buffer.from([0x1f, 0x8b, 1, 2, 3])).error, /gzip/);
});

// ------------------------------------------------------------------ options

test('options come from arguments first, then the environment; the token only from the environment', () => {
  const o = cli.parseArgs(['--format', 'Playwright', '--run-name=nightly', '--wait', 'a.json'],
    { HYDRA_URL: 'https://h', HYDRA_FORMAT: 'junit', HYDRA_TOKEN: 'hyd_ci_old', HYDRA_FILES: 'b.xml\nc.xml', HYDRA_ENVIRONMENT: 'qa' });
  assert.equal(o.format, 'playwright');
  assert.equal(o.runName, 'nightly');
  assert.equal(o.environment, 'qa');
  assert.equal(o.wait, true);
  assert.equal(o.token, 'hyd_ci_old', 'HYDRA_TOKEN is read when HYDRA_CI_TOKEN is not set');
  assert.deepEqual(o.patterns, ['a.json', 'b.xml', 'c.xml']);
  assert.equal(cli.parseArgs([], { HYDRA_CI_TOKEN: 'hyd_ci_new', HYDRA_TOKEN: 'hyd_ci_old' }).token, 'hyd_ci_new');
  assert.equal(cli.parseArgs([], { HYDRA_FAIL_ON_ERROR: 'false' }).soft, true);
  assert.equal(cli.parseArgs([], { HYDRA_FAIL_ON_ERROR: 'true' }).soft, false);
  assert.equal(cli.parseArgs([], {}).maxAttempts, 4);
});

test('a bad option, format or number is a usage error (exit 2)', async () => {
  assert.throws(() => cli.parseArgs(['--colour'], {}), (e) => e.exitCode === cli.EXIT.USAGE);
  assert.throws(() => cli.parseArgs(['--format', 'allure'], {}), /must be one of auto, junit/);
  assert.throws(() => cli.parseArgs(['--max-attempts', 'many'], {}), /must be a number/);
  assert.throws(() => cli.parseArgs(['--url'], {}), /needs a value/);
  const r = await runCli(['--format', 'allure', 'x.xml']);
  assert.equal(r.code, cli.EXIT.USAGE);
  assert.match(r.err, /must be one of/);
});

test('the address must be http(s) without credentials; a pasted upload URL is trimmed', () => {
  assert.equal(cli.baseUrl('https://hydra.example.test/'), 'https://hydra.example.test');
  assert.equal(cli.baseUrl('https://hydra.example.test/api/ingest/test-results'), 'https://hydra.example.test');
  assert.throws(() => cli.baseUrl('ftp://h'), /https/);
  assert.throws(() => cli.baseUrl('https://user:pw@h'), /user name or password/);
  assert.throws(() => cli.baseUrl(''), /HYDRA_URL/);
});

test('CI metadata is detected on GitHub Actions and Azure Pipelines; options win', () => {
  const gh = cli.ciMetadata({}, { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '99', GITHUB_RUN_NUMBER: '12', GITHUB_RUN_ATTEMPT: '2',
    GITHUB_REF_NAME: 'main', GITHUB_SHA: 'abcdef1', GITHUB_WORKFLOW: 'tests', GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'o/r' });
  assert.deepEqual(gh, { provider: 'github-actions', buildId: '99', buildNumber: '12.2', branch: 'main', commitSha: 'abcdef1',
    pipeline: 'tests', buildUrl: 'https://github.com/o/r/actions/runs/99' });
  const az = cli.ciMetadata({ branch: 'override' }, { TF_BUILD: 'True', BUILD_BUILDID: '7', BUILD_BUILDNUMBER: '20261207.1',
    BUILD_SOURCEBRANCH: 'refs/heads/dev', BUILD_SOURCEVERSION: 'abc1234', BUILD_DEFINITIONNAME: 'nightly',
    SYSTEM_COLLECTIONURI: 'https://dev.azure.com/org/', SYSTEM_TEAMPROJECT: 'My Project' });
  assert.equal(az.provider, 'azure-pipelines');
  assert.equal(az.branch, 'override');
  assert.equal(az.buildUrl, 'https://dev.azure.com/org/My%20Project/_build/results?buildId=7');
  assert.deepEqual(cli.ciMetadata({}, {}), { provider: 'other' });
});

// ------------------------------------------------------------------ files

test('globs: ** across folders, braces, node_modules skipped unless named; each file once', () => {
  const dir = tempDir({
    'a/target/surefire-reports/TEST-One.xml': '<testsuite/>', 'b/target/surefire-reports/TEST-Two.xml': '<testsuite/>',
    'results/run.trx': '<TestRun/>', 'node_modules/pkg/TEST-Skip.xml': '<testsuite/>', 'notes.txt': 'x',
  });
  const { files, unmatched } = cli.expandPatterns(['**/TEST-*.xml', 'results/*.{trx,xml}', 'a/target/surefire-reports/TEST-One.xml', 'missing/*.xml'], dir);
  const rel = files.map((f) => path.relative(dir, f).replace(/\\/g, '/'));
  assert.deepEqual(rel, ['a/target/surefire-reports/TEST-One.xml', 'b/target/surefire-reports/TEST-Two.xml', 'results/run.trx']);
  assert.deepEqual(unmatched, ['missing/*.xml']);
  assert.equal(cli.expandPatterns(['node_modules/**/*.xml'], dir).files.length, 1);
  assert.ok(cli.globToRegExp('**/*.json').test('x.json'), '**/ also matches the top folder');
});

test('no file found is exit 3; no pattern at all is a usage error', async () => {
  assert.equal((await runCli(['nothing-here/*.xml'])).code, cli.EXIT.NO_FILES);
  assert.equal((await runCli([])).code, cli.EXIT.USAGE);
});

// ------------------------------------------------------------------ dry run

test('--dry-run lists files with their formats, sends nothing and needs no token', async () => {
  const fetch = fakeFetch([]);
  const r = await runCli(['--dry-run', 'playwright.json', 'robot-output.xml'], { env: { HYDRA_CI_TOKEN: '', HYDRA_URL: '' }, fetch });
  assert.equal(r.code, cli.EXIT.OK);
  assert.match(r.out, /playwright\.json: playwright/);
  assert.match(r.out, /robot-output\.xml: robot/);
  assert.match(r.out, /nothing was sent/);
  assert.equal(fetch.calls.length, 0);
});

test('--dry-run exits 4 for a file HYDRA would refuse, and for a file that is not the --format', async () => {
  assert.equal((await runCli(['--dry-run', 'xxe.xml'])).code, cli.EXIT.REFUSED);
  const r = await runCli(['--dry-run', '--format', 'junit', 'ctrf.json']);
  assert.equal(r.code, cli.EXIT.REFUSED);
  assert.match(r.out, /--format is junit: HYDRA will refuse it/);
});

// ------------------------------------------------------------------ upload

test('uploads every file as a multipart part with the metadata; the token is sent, never printed', async () => {
  const fetch = fakeFetch([accepted()]);
  const r = await runCli(['--environment', 'staging', '--format', 'auto', 'playwright.json', 'testng-results.xml'],
    { env: { GITHUB_ACTIONS: 'true', GITHUB_RUN_ID: '5', GITHUB_SHA: 'abcdef12' }, fetch });
  assert.equal(r.code, cli.EXIT.OK, r.err);
  assert.equal(fetch.calls.length, 1);
  const { url, init } = fetch.calls[0];
  assert.equal(url, 'https://hydra.example.test/api/ingest/test-results');
  assert.equal(init.method, 'POST');
  assert.equal(init.headers.Authorization, `Bearer ${TOKEN}`);
  const parts = [...init.body.entries()];
  const files = parts.filter(([k]) => k === 'file').map(([, v]) => [v.name, v.type]);
  assert.deepEqual(files, [['playwright.json', 'application/json'], ['testng-results.xml', 'application/xml']]);
  const fields = Object.fromEntries(parts.filter(([k]) => k !== 'file'));
  assert.equal(fields.environment, 'staging');
  assert.equal(fields.provider, 'github-actions');
  assert.equal(fields.commitSha, 'abcdef12');
  assert.equal(fields.format, undefined, 'auto is not sent: HYDRA detects per file');
  assert.match(r.out, /run 41 \(QUEUED\)/);
  assert.ok(!r.out.includes(TOKEN) && !r.err.includes(TOKEN), 'the token is never printed');
});

test('an explicit --format is sent as the override', async () => {
  const fetch = fakeFetch([accepted()]);
  await runCli(['--format', 'cucumber', 'cucumber.json'], { fetch });
  const fields = Object.fromEntries([...fetch.calls[0].init.body.entries()].filter(([k]) => k !== 'file'));
  assert.equal(fields.format, 'cucumber');
});

test('retries 5xx and network errors with exponential backoff, then succeeds', async () => {
  const fetch = fakeFetch([response(503, { error: 'UNAVAILABLE' }), new TypeError('fetch failed'), accepted()]);
  const r = await runCli(['ctrf.json'], { fetch });
  assert.equal(r.code, cli.EXIT.OK);
  assert.equal(fetch.calls.length, 3);
  assert.deepEqual(r.sleeps, [1000, 2000]);
  assert.match(r.out, /Attempt 1 failed \(HTTP 503 UNAVAILABLE\)/);
});

test('429 waits for Retry-After (at most 60 s)', async () => {
  const fetch = fakeFetch([response(429, { error: 'RATE_LIMITED' }, { 'retry-after': '7' }), response(429, {}, { 'retry-after': '600' }), accepted()]);
  const r = await runCli(['ctrf.json'], { fetch });
  assert.equal(r.code, cli.EXIT.OK);
  assert.deepEqual(r.sleeps, [7000, 60000]);
});

test('every attempt failing is exit 5 naming the last reason', async () => {
  const fetch = fakeFetch([response(502, {}), response(502, {}), response(502, { error: 'BAD_GATEWAY' })]);
  const r = await runCli(['--max-attempts', '3', 'ctrf.json'], { fetch });
  assert.equal(r.code, cli.EXIT.UNREACHABLE);
  assert.match(r.err, /after 3 attempt\(s\): HTTP 502 BAD_GATEWAY/);
});

test('a refusal (malformed file) is exit 4 with code, category, message, action and reference, not retried', async () => {
  const fetch = fakeFetch([response(400, { error: 'MALFORMED_JSON', category: 'File', message: 'File 1 (ctrf.json): The file is not well-formed JSON',
    action: 'Open the file and check that the test run finished writing it.', referenceId: 'ref-9' })]);
  const r = await runCli(['ctrf.json'], { fetch });
  assert.equal(r.code, cli.EXIT.REFUSED);
  assert.equal(fetch.calls.length, 1);
  assert.match(r.err, /HTTP 400 MALFORMED_JSON \(File\): File 1 \(ctrf\.json\)/);
  assert.match(r.err, /What to do: Open the file/);
  assert.match(r.err, /reference ref-9/);
});

test('--soft (or HYDRA_FAIL_ON_ERROR=false) turns a failure into a warning with exit 0; usage errors still fail', async () => {
  const fetch = fakeFetch([response(401, { error: 'TOKEN_REVOKED', message: 'revoked', action: 'Create a new token.' })]);
  const r = await runCli(['ctrf.json'], { env: { HYDRA_FAIL_ON_ERROR: 'false', GITHUB_ACTIONS: 'true' }, fetch });
  assert.equal(r.code, cli.EXIT.OK);
  assert.match(r.out, /::warning title=HYDRA upload::Upload refused: HTTP 401 TOKEN_REVOKED/);
  assert.match(r.out, /exit code 4/);
  assert.equal((await runCli(['--soft', '--max-attempts', 'x', 'ctrf.json'])).code, cli.EXIT.USAGE, 'a bad option still fails');
  // fork and Dependabot builds have no secrets: a missing token or address is a warning under --soft
  const noToken = await runCli(['--soft', 'ctrf.json'], { env: { HYDRA_CI_TOKEN: '' } });
  assert.equal(noToken.code, cli.EXIT.OK);
  assert.match(noToken.err + noToken.out, /HYDRA_CI_TOKEN is not set/);
  assert.equal((await runCli(['--soft', 'ctrf.json'], { env: { HYDRA_URL: '' } })).code, cli.EXIT.OK);
});

test('a malformed token is refused without echoing it; network errors never quote the request; unreadable files are left out', async () => {
  const bad = await runCli(['ctrf.json'], { env: { HYDRA_CI_TOKEN: 'hyd_ci_abc\ndef' } });
  assert.equal(bad.code, cli.EXIT.USAGE);
  assert.doesNotMatch(bad.err + bad.out, /hyd_ci_abc/);
  const unexpanded = await runCli(['ctrf.json'], { env: { HYDRA_CI_TOKEN: '$' + '(HYDRA_CI_TOKEN)' } });
  assert.match(unexpanded.err, /unexpanded pipeline variable/);

  const throwing = async () => { throw new TypeError('Headers.append: "Bearer hyd_ci_secret" is an invalid header value.'); };
  throwing.calls = [];
  const net = await runCli(['--max-attempts', '1', 'ctrf.json'], { fetch: throwing });
  assert.equal(net.code, cli.EXIT.UNREACHABLE);
  assert.doesNotMatch(net.err + net.out, /hyd_ci_/);

  const dir = tempDir({ 'r/results.json': JSON.stringify({ results: { tests: [] } }), 'r/package.json': '{"name":"x"}' });
  const fetch = fakeFetch([accepted(9)]);
  const mixed = await runCli(['r/*.json'], { fetch, cwd: dir });
  assert.equal(mixed.code, cli.EXIT.OK);
  assert.match(mixed.err + mixed.out, /Left out 1 file\(s\) HYDRA would refuse: r\/package.json/);
  assert.equal(fetch.calls.length, 1);
});

test('file names cannot inject CI log commands', async () => {
  const dir = tempDir({ 'r/x##vso[task.setvariable variable=A]1.json': '{"nope":1}' });
  const r = await runCli(['--dry-run', 'r/*.json'], { cwd: dir, env: { TF_BUILD: 'True' } });
  assert.doesNotMatch(r.out, /x##vso\[task\.setvariable/);
});

test('a missing token is a usage error naming where to create one', async () => {
  const r = await runCli(['ctrf.json'], { env: { HYDRA_CI_TOKEN: '' } });
  assert.equal(r.code, cli.EXIT.USAGE);
  assert.match(r.err, /HYDRA_CI_TOKEN is not set/);
});

test('more files than HYDRA takes in one upload are sent in several uploads', async () => {
  const files = {};
  for (let i = 0; i < cli.MAX_FILES_PER_UPLOAD + 3; i++) files[`r/TEST-${String(i).padStart(2, '0')}.xml`] = '<testsuite name="s"/>';
  const dir = tempDir(files);
  const fetch = fakeFetch([accepted(1), accepted(2)]);
  const r = await runCli(['--idempotency-key', 'job-1', 'r/*.xml'], { fetch, cwd: dir });
  assert.equal(r.code, cli.EXIT.OK);
  assert.equal(fetch.calls.length, 2);
  assert.equal([...fetch.calls[0].init.body.entries()].filter(([k]) => k === 'file').length, cli.MAX_FILES_PER_UPLOAD);
  assert.equal(fetch.calls[1].init.headers['Idempotency-Key'], 'job-1-b2');
});

test('GitHub output and Azure variables carry the run id and status', async () => {
  const dir = tempDir({});
  const outFile = path.join(dir, 'gh-output');
  fs.writeFileSync(outFile, '');
  await runCli(['ctrf.json'], { env: { GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: outFile }, fetch: fakeFetch([accepted(77)]) });
  assert.match(fs.readFileSync(outFile, 'utf8'), /run-id=77\nstatus=QUEUED/);
  const az = await runCli(['ctrf.json'], { env: { TF_BUILD: 'True' }, fetch: fakeFetch([accepted(78)]) });
  assert.match(az.out, /##vso\[task\.setvariable variable=HYDRA_RUN_ID\]78/);
});

// ------------------------------------------------------------------ wait

test('--wait polls the status until COMPLETED and prints the totals and warnings', async () => {
  const fetch = fakeFetch([accepted(5), response(200, { status: 'PROCESSING' }),
    response(200, { status: 'COMPLETED', totals: { total: 23, passed: 15, failed: 4, errors: 1, skipped: 3, retried: 6, flaky: 4 }, warnings: ['A key was not found.'] })]);
  const r = await runCli(['--wait', 'ctrf.json'], { fetch });
  assert.equal(r.code, cli.EXIT.OK);
  assert.equal(fetch.calls[1].url, 'https://hydra.example.test/api/ingest/test-results/5');
  assert.match(r.out, /23 tests, 15 passed, 4 failed, 1 errors, 3 skipped, 6 retried, 4 flaky/);
  assert.match(r.err, /A key was not found/);
});

test('--wait: FAILED processing is exit 6 with the reason; still processing at the end is exit 7', async () => {
  const failed = await runCli(['--wait', 'ctrf.json'], { fetch: fakeFetch([accepted(5),
    response(200, { status: 'FAILED', error: { error: 'PAYLOAD_GONE', message: 'gone', action: 'Upload again.' } })]) });
  assert.equal(failed.code, cli.EXIT.PROCESSING_FAILED);
  assert.match(failed.err, /PAYLOAD_GONE/);
  const answers = [accepted(5)];
  for (let i = 0; i < 10; i++) answers.push(response(200, { status: 'PROCESSING' }));
  const slow = await runCli(['--wait', '--wait-timeout', '6', 'ctrf.json'], { fetch: fakeFetch(answers) });
  assert.equal(slow.code, cli.EXIT.WAIT_TIMEOUT);
});

// ------------------------------------------------------------------ packaging

test('help and version', async () => {
  const help = await runCli(['--help']);
  assert.equal(help.code, 0);
  for (const f of cli.FORMATS) assert.ok(help.out.includes(f), f);
  assert.match(help.out, /Exit codes/);
  assert.equal((await runCli(['--version'])).out.trim(), cli.VERSION);
});

test('the script has no sequences Azure Pipelines would expand when the template embeds it', () => {
  const source = fs.readFileSync(path.join(__dirname, '..', 'hydra-results.js'), 'utf8');
  for (const seq of ['$' + '{{', '$' + '(', '$' + '[']) {
    assert.ok(!source.includes(seq), `hydra-results.js contains ${seq}`);
  }
});

test('the Azure template embeds the current script (run node build-azure-template.js after a change)', () => {
  const template = fs.readFileSync(path.join(__dirname, '..', 'azure', 'hydra-results.yml'), 'utf8');
  const source = fs.readFileSync(path.join(__dirname, '..', 'hydra-results.js'), 'utf8');
  const indented = source.split('\n').map((l) => (l ? '      ' + l : '')).join('\n');
  assert.ok(template.includes(indented.trimEnd()), 'azure/hydra-results.yml is out of date');
});

test('package.json declares no runtime dependencies and Node 20', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.equal(pkg.dependencies, undefined);
  assert.match(pkg.engines.node, />=20/);
  assert.equal(pkg.bin['hydra-results'], 'hydra-results.js');
});

// ------------------------------------------------------------------ format words, answers, encodings, token

test('legacy XML words are lenient over each other; the new words stay strict', async () => {
  assert.equal(cli.formatRefused('junit', 'xunit'), false);
  assert.equal(cli.formatRefused('nunit', 'trx'), false);
  assert.equal(cli.formatRefused('junit', 'robot'), true);
  assert.equal(cli.formatRefused('junit', 'playwright'), true);
  assert.equal(cli.formatRefused('ctrf', 'playwright'), true);
  assert.equal(cli.formatRefused('auto', 'robot'), false);
  const fetch = fakeFetch([accepted()]);
  const r = await runCli(['--format', 'junit', 'xunit.xml', 'robot-output.xml'], { fetch });
  assert.equal(r.code, 0);
  assert.match(r.out, /xunit\.xml: xunit \(--format is junit: HYDRA reads it as xunit, with a warning\)/);
  assert.match(r.err, /Left out 1 file\(s\) HYDRA would refuse: robot-output\.xml/);
  assert.equal(fetch.calls.length, 1);
});

test('a 2xx without a run id (a proxy page) is a failed attempt, not success', async () => {
  const page = () => response(200, '<html>Sign in to the proxy</html>');
  const r = await runCli(['--max-attempts', '2', 'xunit.xml'], { fetch: fakeFetch([page(), page()]) });
  assert.equal(r.code, cli.EXIT.UNREACHABLE);
  assert.doesNotMatch(r.out, /run undefined/);
  const ok = await runCli(['--max-attempts', '2', 'xunit.xml'], { fetch: fakeFetch([page(), accepted(9)]) });
  assert.equal(ok.code, 0);
  assert.match(ok.out, /run 9/);
});

test('UTF-16 files (with or without a byte-order mark) are read as HYDRA reads them', () => {
  const xml = '<?xml version="1.0" encoding="UTF-16"?><testsuite name="a"/>';
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(xml, 'utf16le')]);
  const be = Buffer.from(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(xml, 'utf16le').swap16()]));
  assert.deepEqual(cli.detectFormat(le), { format: 'junit' });
  assert.deepEqual(cli.detectFormat(be), { format: 'junit' });
  assert.deepEqual(cli.detectFormat(Buffer.from('{"suites":[]}', 'utf16le')), { format: 'playwright' });
});

test('the token never reaches the output, even when the server echoes it', async () => {
  const echo = response(400, { code: 'MALFORMED_XML', error: 'MALFORMED_XML', message: `bad token ${TOKEN} here`, action: TOKEN });
  const r = await runCli(['xunit.xml'], { fetch: fakeFetch([echo]) });
  assert.equal(r.code, cli.EXIT.REFUSED);
  assert.ok(!r.out.includes(TOKEN) && !r.err.includes(TOKEN), 'token printed');
  assert.match(r.err, /\*\*\*/);
});

test('--wait status reads have a request timeout; 503 BUSY honours Retry-After', async () => {
  const fetch = fakeFetch([accepted(3), response(200, { runId: 3, status: 'COMPLETED', totals: { total: 1, passed: 1 } })]);
  const r = await runCli(['--wait', 'xunit.xml'], { fetch });
  assert.equal(r.code, 0);
  assert.ok(fetch.calls[1].init.signal, 'status read has a signal');
  const busy = response(503, { code: 'BUSY', error: 'BUSY', params: { retryAfterSeconds: 30 } }, { 'retry-after': '30' });
  const b = await runCli(['--max-attempts', '2', 'xunit.xml'], { fetch: fakeFetch([busy, accepted()]) });
  assert.equal(b.code, 0);
  assert.deepEqual(b.sleeps, [30000]);
});

test('contract v0.5: a refusal is shown by its code; IDEMPOTENCY_CONFLICT is exit 4', async () => {
  const conflict = response(409, { code: 'IDEMPOTENCY_CONFLICT', error: 'IDEMPOTENCY_CONFLICT', category: 'Request', message: 'used', params: {} });
  const r = await runCli(['--idempotency-key', 'k1', 'xunit.xml'], { fetch: fakeFetch([conflict]) });
  assert.equal(r.code, cli.EXIT.REFUSED);
  assert.match(r.err, /HTTP 409 IDEMPOTENCY_CONFLICT/);
});
