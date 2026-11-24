// Minimal test: does createSyncAccessHandle() work in this worker context?
console.log('[test-opfs] starting...');

async function test() {
  console.log('[test-opfs] getting OPFS root...');
  const root = await navigator.storage.getDirectory();
  console.log('[test-opfs] got root:', root.kind, root.name);

  console.log('[test-opfs] creating file handle...');
  const fh = await root.getFileHandle('_test_opfs', { create: true });
  console.log('[test-opfs] got file handle');

  console.log('[test-opfs] calling createSyncAccessHandle()...');
  const ah = await fh.createSyncAccessHandle();
  console.log('[test-opfs] createSyncAccessHandle OK!');

  ah.close();
  await root.removeEntry('_test_opfs');
  console.log('[test-opfs] OPFS fully functional!');
}

test().then(() => {
  console.log('[test-opfs] SUCCESS');
  self.postMessage({ type: 'test-result', success: true });
}).catch(e => {
  console.error('[test-opfs] FAIL:', e.message);
  self.postMessage({ type: 'test-result', success: false, error: e.message });
});
