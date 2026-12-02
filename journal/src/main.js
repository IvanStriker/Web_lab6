const http = require('node:http');
const { pipeline } = require('node:stream/promises');
const { createPublicKey, verify, timingSafeEqual } = require('node:crypto');
const { RTCPeerConnection } = require('werift');
const { transfers } = require('./transfers');

const backend = (process.env.BACKEND_URL || 'http://backend:8080').replace(/\/$/, '');
const relaySecret = process.env.JOURNAL_RELAY_SECRET || 'lab6-local-only';
const iceServers = JSON.parse(process.env.WEBRTC_ICE_SERVERS || '[]');
const peers = new Set();
const acceptedEvents = new Set();

class HttpError extends Error {
    constructor(status, message, record) {
        super(message);
        this.status = status;
        this.record = record;
    }
}

async function java(path, authorization, options = {}) {
    const timeout = AbortSignal.timeout(options.timeout ?? 8000);
    const response = await fetch(backend + '/api' + path, {
        ...options,
        headers: { Authorization: authorization || '', ...options.headers },
        signal: options.signal
            ? AbortSignal.any([options.signal, timeout])
            : timeout,
    });
    if (!response.ok) {
        if (/^\/journal-support\/(csv|users-csv)\?/.test(path) && response.status < 500) {
            const error = await response.json().catch(() => null);
            const details = Object.values(error?.details || {});
            throw new HttpError(response.status, [error?.error || 'Java API: HTTP ' + response.status, ...details].join(' · '));
        }
        await response.body?.cancel();
        throw new HttpError(response.status, 'Java API: HTTP ' + response.status);
    }
    return response;
}

async function authenticate(req) {
    const authorization = req.headers.authorization || '';
    const match = /^Bearer ([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(authorization);
    if (!match) throw new HttpError(401, 'Требуется access JWT');
    let claims;
    try {
        const [header, payload] = match.slice(1, 3).map(part => JSON.parse(Buffer.from(part, 'base64url')));
        if (header.alg !== 'RS256') throw new Error();
        claims = payload;
    } catch {
        throw new HttpError(401, 'Некорректный JWT');
    }
    const key = await (await java('/journal-support/verification-key')).text();
    const publicKey = createPublicKey({ key: Buffer.from(key, 'base64'), format: 'der', type: 'spki' });
    if (!verify('sha256', Buffer.from(match[1] + '.' + match[2]), publicKey, Buffer.from(match[3], 'base64url')) ||
        claims.type !== 'access' || !Number.isSafeInteger(claims.uid) ||
        !Number.isSafeInteger(claims.exp) || claims.exp * 1000 <= Date.now()) {
        throw new HttpError(401, 'Недействительный access JWT');
    }
    const user = await (await java('/auth/me', authorization)).json();
    return { authorization, owner: claims.uid, expires: claims.exp * 1000, admin: user.role === 'ADMIN' };
}

function requireAdmin(auth) {
    if (!auth.admin) throw new HttpError(403, 'Требуется роль ADMIN');
}

async function readJson(req) {
    const chunks = [];
    let length = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        if ((length += chunk.length) > 65536) throw new HttpError(413, 'Слишком большой запрос');
        chunks.push(chunk);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw new HttpError(400, 'Ожидается JSON');
    }
}

function json(res, body, status = 200) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(body));
}

function broadcast(message, owner) {
    const data = JSON.stringify(message);
    for (const peer of peers) {
        if (owner !== undefined && owner !== peer.owner) continue;
        if (peer.channel?.readyState !== 'open' || peer.expires <= Date.now()) continue;
        try {
            if (peer.channel.bufferedAmount > 256 * 1024) peer.close();
            else peer.channel.send(data);
        } catch {
            peer.close();
        }
    }
}

async function connect(req, res, auth) {
    if (peers.size >= 24) throw new HttpError(503, 'Лимит соединений');
    const offer = await readJson(req);
    if (offer?.type !== 'offer' || typeof offer.sdp !== 'string' ||
        !/^m=application /m.test(offer.sdp) || /^m=(audio|video) /m.test(offer.sdp)) {
        throw new HttpError(400, 'Ожидается SDP offer для DataChannel');
    }
    const pc = new RTCPeerConnection({
        iceServers,
        icePortRange: [42000, 42049],
        iceAdditionalHostAddresses: (process.env.WEBRTC_PUBLIC_HOST || '127.0.0.1').split(','),
        iceUseIpv6: false,
    });
    const peer = { ...auth, close };
    const negotiationTimeout = setTimeout(close, 25000);
    const expiry = setTimeout(close, Math.min(2147483647, Math.max(0, auth.expires - Date.now())));
    const heartbeat = setInterval(() => {
        if (peer.channel?.readyState !== 'open') return;
        try {
            if (peer.channel.bufferedAmount > 256 * 1024) close();
            else peer.channel.send(JSON.stringify({ type: 'heartbeat' }));
        } catch {
            close();
        }
    }, 5000);
    const recheck = setInterval(async () => {
        try {
            const user = await (await java('/auth/me', auth.authorization)).json();
            if (user.role !== 'ADMIN') close();
        } catch {
            close();
        }
    }, 30000);
    function close() {
        if (!peers.delete(peer)) return;
        clearTimeout(expiry);
        clearTimeout(negotiationTimeout);
        clearInterval(recheck);
        clearInterval(heartbeat);
        pc.close().catch(() => {});
    }
    peers.add(peer);
    pc.onconnectionstatechange = () => {
        if (['closed', 'failed', 'disconnected'].includes(pc.connectionState)) close();
    };
    pc.ondatachannel = ({ channel }) => {
        if (channel.label !== 'students' || peer.channel) {
            channel.close();
            return;
        }
        peer.channel = channel;
        channel.onclose = close;
        channel.onopen = () => {
            clearTimeout(negotiationTimeout);
            channel.send(JSON.stringify({ type: 'ready' }));
        };
    };
    try {
        await pc.setRemoteDescription(offer);
        await pc.setLocalDescription(await pc.createAnswer());
        if (!peers.has(peer)) throw new HttpError(504, 'Истекло время согласования WebRTC');
        json(res, pc.localDescription);
    } catch (error) {
        close();
        throw error;
    }
}

const transferRoute = transfers({ java, broadcast, json, HttpError, relaySecret });

async function forwardUserRequest(req, res, url) {
    const headers = {};
    for (const name of ['authorization', 'content-type', 'accept']) {
        if (typeof req.headers[name] === 'string') headers[name] = req.headers[name];
    }
    const disconnect = new AbortController();
    const abort = () => disconnect.abort();
    res.on('close', abort);
    try {
        const options = {
            method: req.method,
            headers,
            redirect: 'manual',
            signal: AbortSignal.any([disconnect.signal, AbortSignal.timeout(15000)]),
        };
        if (req.headers['transfer-encoding'] || Number(req.headers['content-length']) > 0) {
            options.body = req;
            options.duplex = 'half';
        }
        const upstream = await fetch(backend + url.pathname + url.search, options);
        const responseHeaders = { 'Cache-Control': 'no-store' };
        for (const name of ['content-type', 'location', 'www-authenticate', 'allow']) {
            if (upstream.headers.has(name)) responseHeaders[name] = upstream.headers.get(name);
        }
        res.writeHead(upstream.status, responseHeaders);
        if (upstream.body) await pipeline(upstream.body, res);
        else res.end();
    } finally {
        res.off('close', abort);
    }
}

async function route(req, res) {
    const url = new URL(req.url, 'http://journal');
    const path = url.pathname;
    if (/^\/api\/(users(?:\/\d+)?|auth\/(register|me(?:\/notifications)?))\/?$/.test(path)) {
        await forwardUserRequest(req, res, url);
        return;
    }
    if (path === '/private/student-changes' && req.method === 'POST') {
        const supplied = Buffer.from(req.headers.authorization || '');
        const expected = Buffer.from('Bearer ' + relaySecret);
        if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
            throw new HttpError(403, 'Служебное подключение');
        }
        const event = await readJson(req);
        if (!event?.eventId || !['created', 'updated', 'deleted', 'imported'].includes(event.action)) {
            throw new HttpError(400, 'Некорректное событие');
        }
        if (!acceptedEvents.has(event.eventId)) {
            acceptedEvents.add(event.eventId);
            if (acceptedEvents.size > 2000) acceptedEvents.delete(acceptedEvents.values().next().value);
            if (Date.now() - Date.parse(event.at) < 60000) broadcast({ type: 'audit', event });
        }
        res.writeHead(204).end();
        return;
    }
    const auth = await authenticate(req);
    if (path === '/live/connections' && req.method === 'POST') {
        requireAdmin(auth);
        await connect(req, res, auth);
    } else if (path === '/live/ice' && req.method === 'GET') {
        requireAdmin(auth);
        json(res, iceServers);
    } else if (path === '/live/history/page' && req.method === 'GET') {
        json(res, await (await java('/journal-support/history/page' + url.search, auth.authorization)).json());
    } else if (path === '/live/history' && req.method === 'GET') {
        const query = new URLSearchParams();
        if (url.searchParams.has('before')) query.set('before', url.searchParams.get('before'));
        json(res, await (await java('/journal-support/history?' + query, auth.authorization)).json());
    } else if (!await transferRoute(req, res, path, auth)) {
        throw new HttpError(404, 'Маршрут не найден');
    }
}

http.createServer((req, res) => {
    route(req, res).catch(error => {
        if (res.destroyed) return;
        if (res.headersSent) return res.destroy();
        if (!error.status) console.error(error.name, 'request failed');
        json(res, { message: error.status ? error.message : 'Не удалось обработать запрос' }, error.status || 502);
    });
}).listen(8000, '0.0.0.0');
