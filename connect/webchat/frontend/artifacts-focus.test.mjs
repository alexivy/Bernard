import assert from 'node:assert/strict';
import test from 'node:test';

async function subject() {
  return import('./artifacts-focus.mjs').catch(() => ({}));
}

const visible = { isConnected: true, getClientRects: () => [1] };
const hidden = { isConnected: true, getClientRects: () => [] };
const removed = { isConnected: false, getClientRects: () => [] };
const body = { isConnected: true, getClientRects: () => [1] };

test('reader focus recovery detects asynchronously removed or hidden focus targets', async () => {
  const { shouldRecoverReaderFocus } = await subject();
  assert.equal(typeof shouldRecoverReaderFocus, 'function');
  assert.equal(shouldRecoverReaderFocus({ readerOpen: true, libraryOpen: false, activeElement: removed, body }), true);
  assert.equal(shouldRecoverReaderFocus({ readerOpen: true, libraryOpen: false, activeElement: hidden, body }), true);
  assert.equal(shouldRecoverReaderFocus({ readerOpen: true, libraryOpen: false, activeElement: body, body }), true);
});

test('reader focus recovery preserves visible focus and ignores a closed reader', async () => {
  const { shouldRecoverReaderFocus } = await subject();
  assert.equal(typeof shouldRecoverReaderFocus, 'function');
  assert.equal(shouldRecoverReaderFocus({ readerOpen: true, libraryOpen: false, activeElement: visible, body }), false);
  assert.equal(shouldRecoverReaderFocus({ readerOpen: true, libraryOpen: true, activeElement: visible, body }), false);
  assert.equal(shouldRecoverReaderFocus({ readerOpen: false, libraryOpen: false, activeElement: hidden, body }), false);
});

test('reader focus recovery repairs a directory item removed asynchronously', async () => {
  const { shouldRecoverReaderFocus } = await subject();
  assert.equal(typeof shouldRecoverReaderFocus, 'function');
  assert.equal(shouldRecoverReaderFocus({ readerOpen: true, libraryOpen: true, activeElement: removed, body }), true);
  assert.equal(shouldRecoverReaderFocus({ readerOpen: true, libraryOpen: true, activeElement: hidden, body }), true);
});
