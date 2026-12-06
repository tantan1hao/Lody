// Test-only preload shim for msg-delivery-check.mjs. The real self-hosted CLI
// host lease binds 127.0.0.1:17789, which the operator's running desktop Lody
// OSS already owns. This check must never touch that port, so every listen and
// every connect aimed at 17789 is remapped to LODY_MSG_DELIVERY_LEASE_PORT.
// Loaded with `node --import`; production code is untouched.
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const leasePort = Number(process.env.LODY_MSG_DELIVERY_LEASE_PORT);
if (!Number.isInteger(leasePort) || leasePort < 1024 || leasePort > 65535) {
  throw new Error('msg-delivery lease shim needs LODY_MSG_DELIVERY_LEASE_PORT');
}

const isHostLeaseTarget = (options) =>
  options !== null &&
  typeof options === 'object' &&
  options.port === 17789 &&
  (options.host === undefined || options.host === null || options.host === '127.0.0.1' || options.host === 'localhost');

const remap = (options) =>
  isHostLeaseTarget(options) ? { ...options, host: '127.0.0.1', port: leasePort } : options;

const originalListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (options, ...rest) {
  if (options === 17789) {
    return originalListen.call(this, leasePort, ...rest);
  }
  return originalListen.call(this, remap(options), ...rest);
};

const originalConnect = net.createConnection;
const patchedConnect = function (options, ...rest) {
  const target = typeof options === 'object' && options !== null ? remap(options) : options;
  return originalConnect.call(this, target, ...rest);
};
net.createConnection = patchedConnect;
net.connect = patchedConnect;
syncBuiltinESMExports();
