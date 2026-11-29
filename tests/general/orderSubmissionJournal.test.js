'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { appendSubmissionEvent } = require('../../helpers/orderSubmissionJournal');

let directory;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), 'order-submission-journal-')); });
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

function writerDirectory(root = directory) {
  const writers = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  expect(writers).toHaveLength(1);
  return path.join(root, writers[0].name);
}

function writeFromChild(id) {
  const script = [
    'const { appendSubmissionEvent } = require(process.argv[1]);',
    "appendSubmissionEvent('xt', '0123456789abcdef', {",
    "  clientOrderId: process.argv[2], pair: 'C98/USDT', side: 'buy', type: 'LIMIT', state: 'uncertain'",
    '});',
  ].join('\n');
  return spawnSync(process.execPath, ['-e', script, require.resolve('../../helpers/orderSubmissionJournal'), id], {
    cwd: directory,
    encoding: 'utf8',
  });
}

test('journal retains normalized uncertain intent and recovered exchange identity across independent reads', () => {
  const intent = { clientOrderId: 'tb_0123456789abcdef01', pair: 'C98/USDT', side: 'buy', type: 'LIMIT',
    quantity: '500.1', price: '0.012' };
  appendSubmissionEvent('xt', '0123456789abcdef', { ...intent, state: 'pending' }, directory);
  appendSubmissionEvent('xt', '0123456789abcdef', { ...intent, state: 'recovered', orderId: '6216559590087220004' }, directory);
  const file = path.join(writerDirectory(), 'xt-0123456789abcdef.jsonl');
  const contents = fs.readFileSync(file, 'utf8');
  expect(contents.match(/\n/g)).toHaveLength(2);
  const rows = contents.trim().split(/\r?\n/).map((line) => JSON.parse(line));
  expect(rows).toEqual([
    expect.objectContaining({ ...intent, exchange: 'xt', state: 'pending', timestamp: expect.any(Number) }),
    expect.objectContaining({ ...intent, exchange: 'xt', state: 'recovered', orderId: '6216559590087220004' }),
  ]);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
});

test('journals for different credential fingerprints are isolated', () => {
  const event = { clientOrderId: 'tb_0123456789abcdef01', pair: 'C98/USDT', side: 'buy', type: 'LIMIT', state: 'uncertain' };
  for (const account of ['0123456789abcdef', 'fedcba9876543210']) appendSubmissionEvent('xt', account, event, directory);
  expect(fs.readdirSync(writerDirectory())).toHaveLength(2);
});

test('default journal follows the working directory rather than the installed package location', () => {
  const child = writeFromChild('test_cwd');
  expect(child.stderr).toBe('');
  expect(child.status).toBe(0);
  const file = path.join(writerDirectory(path.join(directory, 'logs/order-submissions')), 'xt-0123456789abcdef.jsonl');
  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ clientOrderId: 'test_cwd', state: 'uncertain' });
});

test('a writer rollback preserves the record appended by another process', () => {
  const root = path.join(directory, 'logs/order-submissions');
  const event = { clientOrderId: 'parent', pair: 'C98/USDT', side: 'buy', type: 'LIMIT', state: 'pending' };
  const original = fs.fsyncSync;
  let failed = false;
  jest.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
    if (!failed && fs.fstatSync(descriptor).isFile()) {
      failed = true;
      const child = writeFromChild('child');
      expect(child.stderr).toBe('');
      expect(child.status).toBe(0);
      throw new Error('Simulated journal sync failure');
    }
    return original(descriptor);
  });

  expect(() => appendSubmissionEvent('xt', '0123456789abcdef', event, root)).toThrow('Simulated journal sync failure');
  const writers = fs.readdirSync(root);
  expect(writers).toHaveLength(2);
  const records = writers.map((writer) => fs.readFileSync(path.join(root, writer, 'xt-0123456789abcdef.jsonl'), 'utf8'));
  expect(records).toContain('');
  expect(JSON.parse(records.find(Boolean))).toMatchObject({ clientOrderId: 'child' });
});

test('syncs newly created parent directories and the journal directory after the file', () => {
  const root = path.join(directory, 'new-parent', 'journals');
  const event = { clientOrderId: 'test', pair: 'C98/USDT', side: 'buy', type: 'LIMIT', state: 'pending' };
  const descriptors = new Map();
  const synced = [];
  const open = fs.openSync;
  const fsync = fs.fsyncSync;
  jest.spyOn(fs, 'openSync').mockImplementation((file, ...options) => {
    const descriptor = open(file, ...options);
    descriptors.set(descriptor, file);
    return descriptor;
  });
  jest.spyOn(fs, 'fsyncSync').mockImplementation((descriptor) => {
    synced.push(descriptors.get(descriptor));
    return fsync(descriptor);
  });

  appendSubmissionEvent('xt', '0123456789abcdef', event, root);
  const writer = writerDirectory(root);
  expect(synced).toEqual([root, path.dirname(root), directory, path.join(writer, 'xt-0123456789abcdef.jsonl'), writer]);
});

test('invalid identities cannot write outside the journal directory', () => {
  const event = { clientOrderId: 'test', pair: 'C98/USDT', side: 'buy', type: 'LIMIT', state: 'uncertain' };
  expect(() => appendSubmissionEvent('../outside', '0123456789abcdef', event, directory)).toThrow('identity');
  expect(() => appendSubmissionEvent('xt', '../outside', event, directory)).toThrow('identity');
  expect(fs.readdirSync(directory)).toEqual([]);
});

test('storage errors propagate to the caller instead of claiming durable evidence', () => {
  const file = path.join(directory, 'not-a-directory');
  fs.writeFileSync(file, 'existing file');
  expect(() => appendSubmissionEvent('xt', '0123456789abcdef',
      { clientOrderId: 'test', pair: 'C98/USDT', side: 'buy', type: 'LIMIT', state: 'uncertain' }, file)).toThrow();
});

test('short writes are completed before the record is synced', () => {
  const original = fs.writeSync;
  jest.spyOn(fs, 'writeSync').mockImplementationOnce(
      (descriptor, buffer, offset, length, position) =>
        original(descriptor, buffer, offset, Math.min(length, 7), position),
  );
  appendSubmissionEvent('xt', '0123456789abcdef',
      { clientOrderId: 'short-write', pair: 'C98/USDT', side: 'buy', type: 'LIMIT', state: 'uncertain' },
      directory);

  const rows = fs.readFileSync(path.join(writerDirectory(), 'xt-0123456789abcdef.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  expect(rows).toEqual([expect.objectContaining({ clientOrderId: 'short-write', state: 'uncertain' })]);
});

test('failed short writes roll back the partial record and preserve the next append', () => {
  const account = '0123456789abcdef';
  const event = { pair: 'C98/USDT', side: 'buy', type: 'LIMIT', state: 'uncertain' };
  appendSubmissionEvent('xt', account, { ...event, clientOrderId: 'complete' }, directory);
  const file = path.join(writerDirectory(), `xt-${account}.jsonl`);
  const completeSize = fs.statSync(file).size;
  const original = fs.writeSync;
  jest.spyOn(fs, 'writeSync')
      .mockImplementationOnce(
        (descriptor, buffer, offset, length, position) =>
          original(descriptor, buffer, offset, Math.min(length, 7), position),
      )
      .mockImplementationOnce(() => 0);

  expect(() => appendSubmissionEvent('xt', account, { ...event, clientOrderId: 'partial' }, directory))
      .toThrow('Incomplete order submission journal write');
  expect(fs.statSync(file).size).toBe(completeSize);

  jest.restoreAllMocks();
  appendSubmissionEvent('xt', account, { ...event, clientOrderId: 'next' }, directory);
  const ids = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line).clientOrderId);
  expect(ids).toEqual(['complete', 'next']);
});

test('an existing incomplete tail is discarded before the next journal entry', () => {
  const account = '0123456789abcdef';
  appendSubmissionEvent('xt', account,
      { clientOrderId: 'complete', pair: 'C98/USDT', side: 'buy', type: 'LIMIT', state: 'uncertain' }, directory);
  const file = path.join(writerDirectory(), `xt-${account}.jsonl`);
  fs.writeFileSync(file, '{"clientOrderId":"complete"}\n{"clientOrderId":');

  appendSubmissionEvent('xt', account,
      { clientOrderId: 'next', pair: 'C98/USDT', side: 'buy', type: 'LIMIT', state: 'uncertain' },
      directory);

  const rows = fs.readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  expect(rows.map((row) => row.clientOrderId)).toEqual(['complete', 'next']);
});

test('caller-controlled rotation retains four previous segments and keeps a separate uncertainty stream', () => {
  const intent = { clientOrderId: 'adm-test', pair: 'CHESS/USDT', side: 'buy', type: 'LIMIT', state: 'pending' };
  const account = '0123456789abcdef';
  const uncertain = { ...intent, state: 'uncertain', orderId: '3708000' };
  const maxBytes = 4 * 1024 * 1024;

  appendSubmissionEvent('qutrade', account, uncertain, directory, { stream: 'uncertain' });
  const writer = writerDirectory();
  const file = path.join(writer, `qutrade-${account}.jsonl`);
  const uncertainFile = path.join(writer, `qutrade-${account}-uncertain.jsonl`);
  fs.writeFileSync(file, '');
  fs.truncateSync(file, maxBytes);
  for (let index = 1; index <= 4; index++) fs.writeFileSync(`${file}.${index}`, String(index));

  appendSubmissionEvent('qutrade', account, intent, directory, { rotation: { maxBytes, archives: 4 } });

  expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject(intent);
  expect(JSON.parse(fs.readFileSync(uncertainFile, 'utf8'))).toMatchObject(uncertain);
  expect(fs.statSync(`${file}.1`).size).toBe(maxBytes);
  expect(fs.readFileSync(`${file}.4`, 'utf8')).toBe('3');
  expect(fs.readdirSync(writer)).toHaveLength(6);
});
