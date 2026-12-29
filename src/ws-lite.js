// Hardened zero-dependency RFC 6455 WebSocket server for Node.js (v2 — Codex Audited).
// Supports masked client frames, fragmentation/continuation frames, payload limits (1 MiB),
// ping/pong, clean close, deferred head parsing, and safe socket error handling.

import crypto from "node:crypto";
import { EventEmitter } from "node:events";

const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_PAYLOAD_BYTES = 1024 * 1024; // 1 MiB safety limit

export class LiteWebSocket extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.readyState = 1; // OPEN
    this._buffer = Buffer.alloc(0);
    this._fragments = [];
    this._fragmentSize = 0;

    socket.on("data", (chunk) => this._onData(chunk));
    socket.on("close", () => {
      if (this.readyState !== 3) {
        this.readyState = 3;
        this.emit("close");
      }
    });
    socket.on("error", (err) => {
      if (this.listenerCount("error") > 0) {
        this.emit("error", err);
      }
      this.close(1006);
    });
  }

  send(data) {
    if (this.readyState !== 1) return;
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(String(data), "utf8");
    try {
      this.socket.write(encodeFrame(0x1, payload));
    } catch {
      this.close(1006);
    }
  }

  close(code = 1000) {
    if (this.readyState === 3) return;
    this.readyState = 2;
    const buf = Buffer.alloc(2);
    buf.writeUInt16BE(code, 0);
    try {
      if (!this.socket.destroyed) {
        this.socket.write(encodeFrame(0x8, buf));
        this.socket.end();
      }
    } catch {
      // ignore close write errors
    }
    this.readyState = 3;
    this.emit("close");
  }

  _onData(chunk) {
    this._buffer = Buffer.concat([this._buffer, chunk]);
    while (this._buffer.length >= 2) {
      const b0 = this._buffer[0];
      const b1 = this._buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;

      // RFC 6455 §5.1: client-to-server frames MUST be masked
      if (!masked) {
        this.close(1002);
        return;
      }

      if (payloadLen === 126) {
        if (this._buffer.length < offset + 2) return;
        payloadLen = this._buffer.readUInt16BE(offset);
        offset += 2;
      } else if (payloadLen === 127) {
        if (this._buffer.length < offset + 8) return;
        payloadLen = Number(this._buffer.readBigUInt64BE(offset));
        offset += 8;
      }

      if (payloadLen > MAX_PAYLOAD_BYTES) {
        this.close(1009); // Message Too Big
        return;
      }

      if (this._buffer.length < offset + 4 + payloadLen) return;

      const maskKey = this._buffer.subarray(offset, offset + 4);
      offset += 4;
      const payload = Buffer.from(this._buffer.subarray(offset, offset + payloadLen));
      this._buffer = this._buffer.subarray(offset + payloadLen);

      for (let i = 0; i < payload.length; i += 1) {
        payload[i] ^= maskKey[i & 3];
      }

      if (opcode === 0x8) {
        this.close(1000);
        return;
      }
      if (opcode === 0x9) {
        if (this.readyState === 1) this.socket.write(encodeFrame(0xa, payload));
        continue;
      }
      if (opcode === 0xa) {
        continue; // Pong
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          this.emit("message", payload);
        } else {
          this._fragments = [payload];
          this._fragmentSize = payload.length;
        }
      } else if (opcode === 0x0) {
        this._fragmentSize += payload.length;
        if (this._fragmentSize > MAX_PAYLOAD_BYTES) {
          this.close(1009);
          return;
        }
        this._fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(this._fragments);
          this._fragments = [];
          this._fragmentSize = 0;
          this.emit("message", full);
        }
      }
    }
  }
}

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

export class LiteWebSocketServer extends EventEmitter {
  handleUpgrade(req, socket, head, cb) {
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash("sha1")
      .update(key + WS_GUID)
      .digest("base64");

    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );

    const ws = new LiteWebSocket(socket);
    if (typeof cb === "function") cb(ws);
    else this.emit("connection", ws, req);

    // Defer head processing until connection listeners have attached
    if (head && head.length > 0) {
      setImmediate(() => ws._onData(head));
    }
  }
}
