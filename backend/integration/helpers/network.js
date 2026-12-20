import http from 'node:http';
import net from 'node:net';
import tls from 'node:tls';
import dgram from 'node:dgram';

// Install only inside the isolated integration test worker, after MongoDB setup.
export function isolateTransports(mongoUri) {
    const ports = new Set([Number(new URL(mongoUri).port)]);
    const listen = http.Server.prototype.listen;
    net.Server.prototype.listen = function (...args) {
        this.prependOnceListener('listening', () => {
            const address = this.address();
            if (address && typeof address === 'object') {
                ports.add(address.port);
                this.once('close', () => ports.delete(address.port));
            }
        });
        const result = listen.apply(this, args);
        const address = this.address();
        if (address && typeof address === 'object') ports.add(address.port);
        return result;
    };
    const connect = net.Socket.prototype.connect;
    const tlsConnect = tls.connect;
    const send = dgram.Socket.prototype.send;
    const local = host => ['127.0.0.1', '::1', 'localhost'].includes(host);
    function check(args) {
        if (Array.isArray(args[0])) args = args[0];
        const options = typeof args[0] === 'object' ? args[0] : { port: args[0], host: typeof args[1] === 'string' ? args[1] : 'localhost' };
        if ((!options.port && options.path) || !local(options.host || options.hostname || 'localhost') || !ports.has(Number(options.port))) {
            throw new Error('Integration network isolation blocked outbound transport');
        }
    }
    net.Socket.prototype.connect = function (...args) {
        check(args);
        return connect.apply(this, args);
    };
    tls.connect = function (...args) {
        check(args);
        return tlsConnect.apply(this, args);
    };
    // Application UDP is unnecessary for these HTTP API tests, including IPFS discovery.
    dgram.Socket.prototype.send = function () {
        throw new Error('Integration network isolation blocked UDP transport');
    };
    return () => {
        http.Server.prototype.listen = listen;
        net.Socket.prototype.connect = connect;
        tls.connect = tlsConnect;
        dgram.Socket.prototype.send = send;
    };
}
