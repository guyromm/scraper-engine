// Browser shim for bittorrent-protocol/mse.js (Node-only crypto module).
// MSE (Message Stream Encryption) uses Node's crypto module which isn't
// available in browsers. WebTorrent in browser mode doesn't use MSE.
export const nativeRC4 = false;
export class MessageStreamEncryptor {
  constructor() { throw new Error('MSE not available in browser'); }
}
