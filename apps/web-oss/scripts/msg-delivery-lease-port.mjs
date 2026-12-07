// Test-only preload shim for msg-delivery-check.mjs. The real self-hosted CLI
// host lease binds 127.0.0.1:17789, which the operator's running desktop Lody
// OSS already owns. This check must never touch that port, so every listen and
// every connect aimed at 17789 is remapped to LODY_MSG_DELIVERY_LEASE_PORT.
// Loaded with `node --import`; production code is untouched.
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';

const leasePort = Number(process.env.LODY_MSG_DELIVERY_LEASE_PORT);
const hostLeasePort = 17789;
if (!Number.isInteger(leasePort) || leasePort < 1024 || leasePort > 65535 || leasePort === hostLeasePort) {
  throw new Error('msg-delivery lease shim needs LODY_MSG_DELIVERY_LEASE_PORT');
}

const remap = (options, rest) => {
  if (Number(options?.port) === hostLeasePort) {
    return [{ ...options, host: '127.0.0.1', port: leasePort }, ...rest];
  }
  if (options === hostLeasePort || options === String(hostLeasePort)) {
    const tail = typeof rest[0] === 'string' ? rest.slice(1) : rest;
    return [leasePort, '127.0.0.1', ...tail];
  }
  return [options, ...rest];
};

const originalListen = net.Server.prototype.listen;
net.Server.prototype.listen = function (options, ...rest) {
  return originalListen.apply(this, remap(options, rest));
};

const originalConnect = net.createConnection;
const patchedConnect = function (options, ...rest) {
  return originalConnect.apply(this, remap(options, rest));
};
net.createConnection = patchedConnect;
net.connect = patchedConnect;
const originalSocketConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (options, ...rest) {
  return originalSocketConnect.apply(this, remap(options, rest));
};
syncBuiltinESMExports();
