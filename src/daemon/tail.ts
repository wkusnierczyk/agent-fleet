import { type FileHandle, open } from 'node:fs/promises';

export interface TailPosition {
  inode: number;
  offset: number;
}

const chunkBytes = 1024 * 1024;
const newline = 0x0a;

/**
 * Reads the whole lines added to a file since `from`, and hands them on chunk by chunk with the
 * position after them. A last line without its newline is still being written, and is left for the
 * next time. A file that was replaced or cut is read from its start.
 */
export async function tailLines(
  path: string,
  from: TailPosition | null,
  take: (lines: string[], position: TailPosition) => void,
): Promise<void> {
  let file: FileHandle;
  try {
    file = await open(path, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
  try {
    const { ino: inode, size } = await file.stat();
    let offset = from && from.inode === inode && from.offset <= size ? from.offset : 0;
    let rest: Buffer[] = [];
    let restBytes = 0;
    while (offset + restBytes < size) {
      const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, size - offset - restBytes));
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset + restBytes);
      if (bytesRead === 0) break;
      const chunk = buffer.subarray(0, bytesRead);
      const end = chunk.lastIndexOf(newline);
      if (end === -1) {
        rest.push(chunk);
        restBytes += bytesRead;
        continue;
      }
      const whole = Buffer.concat([...rest, chunk.subarray(0, end)]);
      offset += whole.length + 1;
      take(whole.toString('utf8').split('\n'), { inode, offset });
      const left = chunk.subarray(end + 1);
      rest = left.length > 0 ? [left] : [];
      restBytes = left.length;
    }
  } finally {
    await file.close();
  }
}
