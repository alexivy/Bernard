export function shouldRecoverReaderFocus({ readerOpen, libraryOpen, activeElement, body }) {
  if (!readerOpen) return false;
  if (!activeElement || activeElement === body || activeElement.isConnected === false) return true;
  return typeof activeElement.getClientRects !== 'function' || activeElement.getClientRects().length === 0;
}
