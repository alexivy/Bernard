import assert from 'node:assert/strict';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

async function subject(t) {
  const vite = await createServer({ configFile: false,
    root: fileURLToPath(new URL('.', import.meta.url)),
    server: { middlewareMode: true, hmr: false, ws: false, watch: null }, appType: 'custom',
    optimizeDeps: { noDiscovery: true },
  });
  t.after(() => vite.close());
  return vite.ssrLoadModule('/input-attachments.tsx');
}

test('draft attachment keys follow File identity instead of list position or metadata', async (t) => {
  const { draftAttachmentKey } = await subject(t);
  const first = new File(['first'], 'same.png', { type: 'image/png', lastModified: 1 });
  const second = new File(['second'], 'later.png', { type: 'image/png', lastModified: 2 });
  const replacement = new File(['first'], 'same.png', { type: 'image/png', lastModified: 1 });

  const beforeRemoval = [first, second].map(draftAttachmentKey);
  const afterRemoval = [second].map(draftAttachmentKey);

  assert.equal(afterRemoval[0], beforeRemoval[1]);
  assert.equal(draftAttachmentKey(first), beforeRemoval[0]);
  assert.notEqual(draftAttachmentKey(replacement), beforeRemoval[0]);
});

test('an image preview owns one object URL and releases it once', async (t) => {
  const { createDraftPreview } = await subject(t);
  const created = [], revoked = [];
  const urlApi = {
    createObjectURL(file) { created.push(file); return 'blob:stable-preview'; },
    revokeObjectURL(url) { revoked.push(url); },
  };
  const file = new File(['image'], 'photo.jpg', { type: 'image/jpeg' });

  const preview = createDraftPreview(file, urlApi);

  assert.equal(preview.src, 'blob:stable-preview');
  assert.deepEqual(created, [file]);
  preview.release();
  preview.release();
  assert.deepEqual(revoked, ['blob:stable-preview']);
});

test('preview fallback accepts only an error from the active image source', async (t) => {
  const { shouldFallbackDraftPreview } = await subject(t);

  assert.equal(shouldFallbackDraftPreview('blob:active', 'blob:active'), true);
  assert.equal(shouldFallbackDraftPreview('blob:active', 'blob:replaced'), false);
  assert.equal(shouldFallbackDraftPreview('blob:active', ''), false);
});
