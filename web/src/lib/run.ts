// Rules of the repo page's Run modal. Only type imports: test/runPrompt.test.js loads this file in Node.
import type { OpenRequest, RunRepoRequest } from '../api/types';

/** Prompt limit of POST /admin/api/repos/:id/run, in UTF-8 bytes (src/admin.js). */
export const MAX_PROMPT_BYTES = 8 * 1024;

export const promptBytes = (prompt: string) => new TextEncoder().encode(prompt).length;

export const canSubmit = (prompt: string) => prompt.trim() !== '' && promptBytes(prompt) <= MAX_PROMPT_BYTES;

/** What the modal says about the project's open request, if it has one. */
export function requestNotice(request: Pick<OpenRequest, 'code' | 'blocking'> | undefined): string | null {
  if (!request) return null;
  return request.blocking
    ? `Project waits for an answer to ${request.code}`
    : `Project has an open request ${request.code} (advisory); it will be abandoned when this run starts`;
}

/** `forcedId` is the request whose "Force" box is ticked: a tick never carries over to a newer request. */
export function runBody(prompt: string, request: Pick<OpenRequest, 'id' | 'blocking'> | undefined, forcedId: number | null, long = false): RunRepoRequest {
  const body: RunRepoRequest = request?.blocking && request.id === forcedId ? { prompt, force: true } : { prompt };
  return long ? { ...body, long: true } : body;
}
