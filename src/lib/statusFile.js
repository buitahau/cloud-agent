// src/lib/statusFile.js
// Confined, size-capped access to a project's status file. The file lives in a folder that agents write to, so it
// is treated as untrusted: it must resolve to a regular file inside the project workspace.

import fs from 'node:fs';
import path from 'node:path';
import { clipBytes } from './clip.js';
import { isSameOrInside } from './repoValidate.js';

const MAX_STATUS_BYTES = 4096;

/**
 * Real path of the status file. Throws when it is missing or resolves outside the workspace.
 * @param {string} workspaceDir
 * @param {string} statusFile  path relative to the workspace
 * @returns {string}
 */
export function resolveStatusFile(workspaceDir, statusFile) {
  const real = fs.realpathSync(path.join(workspaceDir, statusFile));
  if (!isSameOrInside(real, fs.realpathSync(workspaceDir))) throw new Error('outside the workspace');
  return real;
}

/**
 * The first 4 kB of the project's status file, or null (with one log line) when it cannot be read safely.
 * @param {{ id: string, workspace_dir: string, status_file: string }} repo
 * @param {{ error: Function }} [logger]
 * @returns {{ text: string, truncated: boolean }|null}
 */
export function readStatusFile(repo, logger = console) {
  let fd;
  try {
    // O_NOFOLLOW: the resolved path must not have become a symlink since. O_NONBLOCK: a FIFO must not hang the server.
    const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
    fd = fs.openSync(resolveStatusFile(repo.workspace_dir, repo.status_file), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    if (!fs.fstatSync(fd).isFile()) throw new Error('not a file');
    const buf = Buffer.alloc(MAX_STATUS_BYTES + 1); // one extra byte tells whether anything was cut
    let length = 0;
    let n;
    do {
      n = fs.readSync(fd, buf, length, buf.length - length, null);
      length += n;
    } while (n > 0 && length < buf.length);
    const truncated = length > MAX_STATUS_BYTES;
    const text = truncated ? clipBytes(buf, MAX_STATUS_BYTES) : buf.toString('utf8', 0, length);
    return { text, truncated };
  } catch (err) {
    // The error code only: fs messages carry absolute paths.
    logger.error(`[digest] status file of "${repo.id}" not read: ${err.code ?? err.message}`);
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}
