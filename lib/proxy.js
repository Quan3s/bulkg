import net from 'node:net';
import tls from 'node:tls';
import { SocketReader } from './socket.js';

const SCHEMES = new Set(['http', 'https', 'socks5', 'socks5h', 'socks4', 'socks4a']);

/**
 * Accepts:
 *   host:port
 *   host:port:user:pass
 *   user:pass@host:port
 *   scheme://host:port
 *   scheme://user:pass@host:port
 *   [ipv6]:port
 */
export function parseProxy(line) {
  if (line == null) return null;
  let raw = String(line).trim();
  if (!raw || raw.startsWith('#')) return null;

  let scheme = 'http';
  const schemeMatch = raw.match(/^([a-z0-9+.-]+):\/\/(.*)$/i);
  if (schemeMatch) {
    scheme = schemeMatch[1].toLowerCase();
    raw = schemeMatch[2];
  }
  if (!SCHEMES.has(scheme)) return null;

  let username = null;
  let password = null;
  const atIndex = raw.lastIndexOf('@');
  if (atIndex !== -1) {
    const credentials = raw.slice(0, atIndex);
    raw = raw.slice(atIndex + 1);
    const colon = credentials.indexOf(':');
    if (colon === -1) {
      username = safeDecode(credentials);
    } else {
      username = safeDecode(credentials.slice(0, colon));
      password = safeDecode(credentials.slice(colon + 1));
    }
  }

  let host;
  let port;
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end === -1) return null;
    host = raw.slice(1, end);
    const rest = raw.slice(end + 1);
    if (!rest.startsWith(':')) return null;
    port = Number.parseInt(rest.slice(1), 10);
  } else {
    const parts = raw.split(':');
    if (parts.length < 2) return null;
    host = parts[0];
    port = Number.parseInt(parts[1], 10);
    if (parts.length >= 2 && username == null && parts.length >= 3) {
      username = parts[2] || null;
      password = parts.length >= 4 ? parts.slice(3).join(':') : null;
    }
  }

  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { scheme, host, port, username, password, raw: String(line).trim() };
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function formatProxy(proxy) {
  if (!proxy) return 'direct';
  return `${proxy.scheme}://${proxy.host}:${proxy.port}`;
}

export async function openTunnel(proxy, host, port, timeoutMs) {
  if (!proxy) return connectDirect(host, port, timeoutMs);
  switch (proxy.scheme) {
    case 'http':
    case 'https':
      return httpConnect(proxy, host, port, timeoutMs);
    case 'socks5':
    case 'socks5h':
      return socks5Connect(proxy, host, port, timeoutMs);
    case 'socks4':
    case 'socks4a':
      return socks4Connect(proxy, host, port, timeoutMs);
    default:
      throw new Error(`unsupported proxy scheme "${proxy.scheme}"`);
  }
}

function connectDirect(host, port, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`connect timeout to ${host}:${port}`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

async function connectToProxy(proxy, timeoutMs) {
  if (proxy.scheme !== 'https') return connectDirect(proxy.host, proxy.port, timeoutMs);

  const socket = await connectDirect(proxy.host, proxy.port, timeoutMs);
  return new Promise((resolve, reject) => {
    const secure = tls.connect({
      socket,
      servername: net.isIP(proxy.host) ? undefined : proxy.host,
      rejectUnauthorized: false,
    });
    const timer = setTimeout(() => {
      secure.destroy();
      reject(new Error('proxy TLS handshake timeout'));
    }, timeoutMs);
    secure.once('secureConnect', () => {
      clearTimeout(timer);
      secure.setNoDelay(true);
      resolve(secure);
    });
    secure.once('error', (error) => {
      clearTimeout(timer);
      secure.destroy();
      reject(error);
    });
  });
}

async function httpConnect(proxy, host, port, timeoutMs) {
  const socket = await connectToProxy(proxy, timeoutMs);
  const reader = new SocketReader(socket);
  try {
    const target = `${host}:${port}`;
    let request = `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Connection: Keep-Alive\r\n`;
    if (proxy.username != null) {
      const token = Buffer.from(`${proxy.username}:${proxy.password || ''}`).toString('base64');
      request += `Proxy-Authorization: Basic ${token}\r\n`;
    }
    request += '\r\n';
    socket.write(request);

    const head = (await reader.readUntil('\r\n\r\n', timeoutMs)).toString('latin1');
    const statusLine = head.split('\r\n')[0];
    const status = Number.parseInt(statusLine.split(' ')[1], 10);
    if (status !== 200) {
      throw new Error(`proxy CONNECT rejected: ${statusLine}`);
    }

    const rest = reader.detach();
    if (rest.length) socket.unshift(rest);
    return socket;
  } catch (error) {
    reader.dispose();
    throw error;
  }
}

async function socks5Connect(proxy, host, port, timeoutMs) {
  const socket = await connectToProxy(proxy, timeoutMs);
  const reader = new SocketReader(socket);
  try {
    const methods = proxy.username != null ? [0x00, 0x02] : [0x00];
    socket.write(Buffer.from([0x05, methods.length, ...methods]));

    const greeting = await reader.readExact(2, timeoutMs);
    if (greeting[0] !== 0x05) throw new Error('socks5: bad handshake version');
    const method = greeting[1];
    if (method === 0x02) {
      if (proxy.username == null) throw new Error('socks5: proxy requires authentication');
      const user = Buffer.from(proxy.username, 'utf8');
      const pass = Buffer.from(proxy.password || '', 'utf8');
      if (user.length > 255 || pass.length > 255) throw new Error('socks5: credentials too long');
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]));
      const auth = await reader.readExact(2, timeoutMs);
      if (auth[0] !== 0x01 || auth[1] !== 0x00) throw new Error('socks5: authentication failed');
    } else if (method !== 0x00) {
      throw new Error(`socks5: unsupported auth method ${method}`);
    }

    const hostBuffer = Buffer.from(host, 'utf8');
    if (hostBuffer.length > 255) throw new Error('socks5: hostname too long');
    socket.write(
      Buffer.concat([
        Buffer.from([0x05, 0x01, 0x00, 0x03, hostBuffer.length]),
        hostBuffer,
        Buffer.from([(port >> 8) & 0xff, port & 0xff]),
      ])
    );

    const head = await reader.readExact(4, timeoutMs);
    if (head[0] !== 0x05) throw new Error('socks5: bad reply version');
    if (head[1] !== 0x00) throw new Error(`socks5: connect failed (code ${head[1]})`);

    const addressType = head[3];
    let addressLength;
    if (addressType === 0x01) addressLength = 4;
    else if (addressType === 0x04) addressLength = 16;
    else if (addressType === 0x03) {
      const length = await reader.readExact(1, timeoutMs);
      addressLength = length[0];
    } else {
      throw new Error(`socks5: unknown address type ${addressType}`);
    }
    await reader.readExact(addressLength + 2, timeoutMs);

    const rest = reader.detach();
    if (rest.length) socket.unshift(rest);
    return socket;
  } catch (error) {
    reader.dispose();
    throw error;
  }
}

async function socks4Connect(proxy, host, port, timeoutMs) {
  const socket = await connectToProxy(proxy, timeoutMs);
  const reader = new SocketReader(socket);
  try {
    const user = Buffer.from(proxy.username || '', 'utf8');
    const portBytes = Buffer.from([(port >> 8) & 0xff, port & 0xff]);
    let request;
    if (net.isIPv4(host)) {
      request = Buffer.concat([
        Buffer.from([0x04, 0x01]),
        portBytes,
        Buffer.from(host.split('.').map(Number)),
        user,
        Buffer.from([0x00]),
      ]);
    } else {
      request = Buffer.concat([
        Buffer.from([0x04, 0x01]),
        portBytes,
        Buffer.from([0x00, 0x00, 0x00, 0x01]),
        user,
        Buffer.from([0x00]),
        Buffer.from(host, 'utf8'),
        Buffer.from([0x00]),
      ]);
    }
    socket.write(request);

    const reply = await reader.readExact(8, timeoutMs);
    if (reply[1] !== 0x5a) throw new Error(`socks4: connect failed (code ${reply[1]})`);

    const rest = reader.detach();
    if (rest.length) socket.unshift(rest);
    return socket;
  } catch (error) {
    reader.dispose();
    throw error;
  }
}
