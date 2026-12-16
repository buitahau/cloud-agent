// Rules of the job page. Only type imports: test/cancelJob.test.js loads this file in Node.
import type { JobStatus } from '../api/types';

const CANCELLABLE: readonly JobStatus[] = ['queued', 'pulling', 'running'];

/** The job page offers Cancel only while the job has not finished. */
export const isCancellable = (status: JobStatus): boolean => CANCELLABLE.includes(status);

/** The message of a refused cancel (409: the job finished under us). */
export const cancelErrorText = (status: number | undefined, fallback: string): string =>
  status === 409 ? 'job already finished' : fallback;
