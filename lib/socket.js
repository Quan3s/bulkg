/**
 * Minimal buffered reader for net.Socket. Proxy handshakes and SMTP both need
 * strict request/response framing on the same socket, so reads are serialized.
 */
export class SocketReader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.pending = null;
    this.closed = false;
    this.error = null;

    this.onData = (chunk) => {
      this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
      this.pump();
    };
    this.onEnd = () => {
      this.closed = true;
      this.pump();
    };
    this.onError = (error) => {
      this.error = error;
      this.closed = true;
      this.pump();
    };

    socket.on('data', this.onData);
    socket.on('end', this.onEnd);
    socket.on('close', this.onEnd);
    socket.on('error', this.onError);
    socket.resume();
  }

  pump() {
    const pending = this.pending;
    if (!pending) return;

    if (pending.kind === 'until') {
      const index = this.buffer.indexOf(pending.delimiter);
      if (index !== -1) {
        const end = index + pending.delimiter.length;
        const value = this.buffer.subarray(0, end);
        this.buffer = this.buffer.subarray(end);
        this.finish(pending, null, value);
        return;
      }
    } else if (this.buffer.length >= pending.size) {
      const value = this.buffer.subarray(0, pending.size);
      this.buffer = this.buffer.subarray(pending.size);
      this.finish(pending, null, value);
      return;
    }

    if (this.closed) {
      this.finish(pending, this.error || new Error('socket closed'));
    }
  }

  finish(pending, error, value) {
    if (this.pending !== pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    if (error) pending.reject(error);
    else pending.resolve(value);
  }

  request(kind, { delimiter, size }, timeoutMs) {
    if (this.pending) return Promise.reject(new Error('concurrent socket read'));
    if (this.closed) return Promise.reject(this.error || new Error('socket closed'));

    return new Promise((resolve, reject) => {
      const pending = { kind, delimiter, size, resolve, reject, timer: null };
      pending.timer = setTimeout(() => {
        this.finish(pending, new Error('socket read timeout'));
      }, Math.max(1, timeoutMs));
      this.pending = pending;
      this.pump();
    });
  }

  readUntil(delimiter, timeoutMs) {
    return this.request('until', { delimiter: Buffer.isBuffer(delimiter) ? delimiter : Buffer.from(delimiter) }, timeoutMs);
  }

  readExact(size, timeoutMs) {
    return this.request('exact', { size }, timeoutMs);
  }

  /** Detach listeners, pause the socket and hand back bytes read past the last frame. */
  detach() {
    this.socket.off('data', this.onData);
    this.socket.off('end', this.onEnd);
    this.socket.off('close', this.onEnd);
    this.socket.off('error', this.onError);
    this.socket.pause();
    const rest = this.buffer;
    this.buffer = Buffer.alloc(0);
    return rest;
  }

  dispose() {
    this.detach();
    this.socket.destroy();
  }
}
