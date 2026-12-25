import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const dataDir = path.resolve(process.env.DATA_DIR || path.join(process.cwd(), 'data'));
const uploadsDir = path.join(dataDir, 'uploads');
const tmpDir = path.join(dataDir, 'tmp');

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SIG = Buffer.from([0xff, 0xd8, 0xff]);
const PDF_SIG = Buffer.from('%PDF-', 'latin1');

class UploadError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
    this.code = code;
  }
}

const errors = {
  noFile: () => new UploadError(400, 'NO_FILE', 'No file uploaded'),
  emptyFile: () => new UploadError(400, 'EMPTY_FILE', 'Uploaded file is empty'),
  invalidMultipart: () => new UploadError(400, 'INVALID_MULTIPART', 'Malformed multipart upload'),
  unsupportedType: () => new UploadError(415, 'UNSUPPORTED_TYPE', 'Unsupported file type'),
  tooLarge: () => new UploadError(413, 'FILE_TOO_LARGE', 'File exceeds 2MB limit'),
  singleFileOnly: () => new UploadError(400, 'SINGLE_FILE_ONLY', 'Only one file is allowed'),
  internal: () => new UploadError(500, 'INTERNAL_ERROR', 'Internal server error'),
};

function sniffType(head: Buffer): string | null {
  if (head.length >= PNG_SIG.length && head.subarray(0, PNG_SIG.length).equals(PNG_SIG)) return 'image/png';
  if (head.length >= JPEG_SIG.length && head.subarray(0, JPEG_SIG.length).equals(JPEG_SIG)) return 'image/jpeg';
  if (head.length >= PDF_SIG.length && head.subarray(0, PDF_SIG.length).equals(PDF_SIG)) return 'application/pdf';
  return null;
}

function boundaryFromContentType(header: string | undefined): string | null {
  if (!header || !/^multipart\/form-data\b/i.test(header.trim())) return null;
  const match = /(?:^|;)\s*boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(header);
  const boundary = match?.[1] ?? match?.[2];
  if (!boundary || boundary.length > 200) return null;
  return boundary;
}

function ensureDataDirs(): void {
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(tmpDir, { recursive: true });
}

function parseDisposition(value: string): { name: string | null; filename: string | null } {
  const name = /(?:^|;)\s*name="([^"]*)"/i.exec(value)?.[1] ?? /(?:^|;)\s*name=([^;\s]+)/i.exec(value)?.[1] ?? null;
  const filename = /(?:^|;)\s*filename="([^"]*)"/i.exec(value)?.[1]
    ?? /(?:^|;)\s*filename=([^;\s]+)/i.exec(value)?.[1]
    ?? null;
  return { name, filename };
}

interface StagedFile {
  sha256: string;
  size: number;
  contentType: string;
  tempPath: string;
}

type ParserState = 'init' | 'after-delimiter' | 'headers' | 'content' | 'done';

class MultipartUploadParser {
  private readonly firstDelimiter: Buffer;
  private readonly crlfDelimiter: Buffer;
  private state: ParserState = 'init';
  private buffer: Buffer = Buffer.alloc(0);
  private fileCount = 0;
  private currentIsFile = false;
  private currentFd: number | null = null;
  private currentTempPath: string | null = null;
  private currentHead: Buffer = Buffer.alloc(0);
  private currentSize = 0;
  private currentHash = crypto.createHash('sha256');
  private staged: StagedFile | null = null;
  private aborted = false;

  constructor(boundary: string) {
    this.firstDelimiter = Buffer.from('--' + boundary, 'latin1');
    this.crlfDelimiter = Buffer.from('\r\n--' + boundary, 'latin1');
  }

  feed(chunk: Buffer): void {
    if (this.aborted) return;
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.process();
  }

  finish(): { sha256: string; size: number; contentType: string } {
    if (this.aborted) throw errors.invalidMultipart();
    if (this.state !== 'done') throw errors.invalidMultipart();
    if (this.fileCount === 0) throw errors.noFile();
    const staged = this.staged;
    if (!staged) throw errors.noFile();
    this.commit(staged);
    this.staged = null;
    return { sha256: staged.sha256, size: staged.size, contentType: staged.contentType };
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.closeCurrent();
    if (this.currentTempPath) {
      try { fs.unlinkSync(this.currentTempPath); } catch { /* already gone */ }
      this.currentTempPath = null;
    }
    if (this.staged) {
      try { fs.unlinkSync(this.staged.tempPath); } catch { /* already gone */ }
      this.staged = null;
    }
  }

  private process(): void {
    for (;;) {
      if (this.state === 'init') {
        if (this.buffer.length < this.firstDelimiter.length) return;
        if (!this.buffer.subarray(0, this.firstDelimiter.length).equals(this.firstDelimiter)) throw errors.invalidMultipart();
        this.buffer = this.buffer.subarray(this.firstDelimiter.length);
        this.state = 'after-delimiter';
        continue;
      }
      if (this.state === 'after-delimiter') {
        if (this.buffer.length < 2) return;
        const two = this.buffer.toString('latin1', 0, 2);
        if (two === '--') {
          this.buffer = this.buffer.subarray(2);
          if (this.fileCount === 0) throw errors.noFile();
          this.state = 'done';
          return;
        }
        if (two === '\r\n') {
          this.buffer = this.buffer.subarray(2);
          this.state = 'headers';
          continue;
        }
        throw errors.invalidMultipart();
      }
      if (this.state === 'headers') {
        const index = this.buffer.indexOf('\r\n\r\n');
        if (index === -1) {
          if (this.buffer.length > 64 * 1024) throw errors.invalidMultipart();
          return;
        }
        const headerText = this.buffer.toString('utf8', 0, index);
        this.buffer = this.buffer.subarray(index + 4);
        this.beginPart(headerText);
        this.state = 'content';
        continue;
      }
      if (this.state === 'content') {
        const index = this.buffer.indexOf(this.crlfDelimiter);
        if (index !== -1) {
          if (index > 0) this.emitContent(this.buffer.subarray(0, index));
          this.buffer = this.buffer.subarray(index + this.crlfDelimiter.length);
          this.endPart();
          this.state = 'after-delimiter';
          continue;
        }
        const keep = this.crlfDelimiter.length - 1;
        if (this.buffer.length > keep) {
          const emitLength = this.buffer.length - keep;
          this.emitContent(this.buffer.subarray(0, emitLength));
          this.buffer = this.buffer.subarray(emitLength);
        }
        return;
      }
      return;
    }
  }

  private beginPart(headerText: string): void {
    let disposition = '';
    for (const line of headerText.split('\r\n')) {
      const colon = line.indexOf(':');
      if (colon === -1) continue;
      const name = line.slice(0, colon).trim().toLowerCase();
      if (name === 'content-disposition') disposition = line.slice(colon + 1).trim();
    }
    const parsed = parseDisposition(disposition);
    const isFile = parsed.filename !== null || parsed.name === 'file';
    this.currentIsFile = isFile;
    if (!isFile) return;
    this.fileCount += 1;
    if (this.fileCount > 1) throw errors.singleFileOnly();
    this.currentHead = Buffer.alloc(0);
    this.currentSize = 0;
    this.currentHash = crypto.createHash('sha256');
  }

  private emitContent(chunk: Buffer): void {
    if (!this.currentIsFile || chunk.length === 0) return;
    if (this.currentSize + chunk.length > MAX_FILE_BYTES) throw errors.tooLarge();
    this.currentSize += chunk.length;
    if (this.currentHead.length < 8) {
      const take = Math.min(8 - this.currentHead.length, chunk.length);
      this.currentHead = Buffer.concat([this.currentHead, chunk.subarray(0, take)]);
    }
    if (this.currentFd === null) this.openCurrent();
    this.currentHash.update(chunk);
    let offset = 0;
    while (offset < chunk.length) {
      offset += fs.writeSync(this.currentFd as number, chunk, offset, chunk.length - offset);
    }
  }

  private openCurrent(): void {
    fs.mkdirSync(tmpDir, { recursive: true });
    const tempPath = path.join(tmpDir, `upload-${process.pid}-${Date.now()}-${crypto.randomUUID()}.part`);
    this.currentFd = fs.openSync(tempPath, 'wx', 0o600);
    this.currentTempPath = tempPath;
  }

  private closeCurrent(): void {
    if (this.currentFd === null) return;
    const fd = this.currentFd;
    this.currentFd = null;
    try { fs.closeSync(fd); } catch { /* already closed */ }
  }

  private endPart(): void {
    if (!this.currentIsFile) return;
    if (this.currentSize === 0) throw errors.emptyFile();
    const contentType = sniffType(this.currentHead);
    if (!contentType) throw errors.unsupportedType();
    this.closeCurrent();
    const sha256 = this.currentHash.digest('hex');
    const tempPath = this.currentTempPath;
    this.currentTempPath = null;
    if (!tempPath) throw errors.emptyFile();
    this.staged = { sha256, size: this.currentSize, contentType, tempPath };
    this.currentIsFile = false;
  }

  private commit(staged: StagedFile): void {
    const target = path.join(uploadsDir, staged.sha256);
    try {
      let existing: fs.Stats | null = null;
      try {
        existing = fs.statSync(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      }
      if (existing) {
        if (!existing.isFile()) throw new Error('upload target is not a regular file');
        fs.unlinkSync(staged.tempPath);
      } else {
        fs.renameSync(staged.tempPath, target);
      }
    } catch (err) {
      try { fs.unlinkSync(staged.tempPath); } catch { /* already gone */ }
      throw err;
    }
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(body));
}

function handleUpload(req: http.IncomingMessage, res: http.ServerResponse): void {
  const boundary = boundaryFromContentType(req.headers['content-type']);
  if (!boundary) {
    sendJson(res, 400, { code: 'INVALID_MULTIPART', message: 'Malformed multipart upload' });
    return;
  }
  try {
    ensureDataDirs();
  } catch {
    sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' });
    return;
  }

  const parser = new MultipartUploadParser(boundary);
  let responded = false;

  const fail = (err: unknown): void => {
    if (responded) return;
    responded = true;
    parser.abort();
    if (err instanceof UploadError) {
      const extra: Record<string, string> = req.complete ? {} : { connection: 'close' };
      sendJson(res, err.status, { code: err.code, message: err.message }, extra);
    } else {
      sendJson(res, 500, { code: 'INTERNAL_ERROR', message: 'Internal server error' }, req.complete ? {} : { connection: 'close' });
    }
    if (!req.complete) {
      req.pause();
      res.once('finish', () => {
        if (!req.destroyed) req.destroy();
      });
    }
  };

  req.on('data', (chunk: Buffer) => {
    if (responded) return;
    try {
      parser.feed(chunk);
    } catch (err) {
      fail(err);
    }
  });

  req.on('end', () => {
    if (responded) return;
    try {
      const result = parser.finish();
      responded = true;
      sendJson(res, 201, result);
    } catch (err) {
      fail(err);
    }
  });

  req.on('aborted', () => {
    if (!responded) parser.abort();
  });
  req.on('error', () => {
    if (!responded) parser.abort();
  });
  res.on('close', () => {
    if (!responded) parser.abort();
  });
}

try {
  ensureDataDirs();
} catch (err) {
  console.error('failed to prepare data directories', err);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/healthz') {
    sendJson(res, 200, { status: 'ok' });
    return;
  }
  if (req.method === 'POST' && url.pathname === '/api/attachments') {
    handleUpload(req, res);
    return;
  }
  sendJson(res, 404, { code: 'NOT_FOUND', message: 'Not found' });
});

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';
server.listen(port, host, () => {
  console.log(`listening on http://${host}:${port}`);
});
