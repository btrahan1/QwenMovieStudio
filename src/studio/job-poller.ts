/**
 * Lightweight client poller for server-side /api/jobs/:id background jobs.
 * The server owns the entire render loop — closing or minimizing the browser tab
 * never pauses or interrupts the job!
 */
export interface RemoteChapterStatus {
  id: string;
  chapterNumber: number;
  title: string;
  state: 'queued' | 'running' | 'done' | 'error' | 'cancelled';
  statusText: string;
  pct: number;
  projectName?: string;
  mp4Url?: string;
  sizeBytes?: number;
  encodeSec?: number;
}

export interface RemoteJobStatus {
  id: string;
  kind: 'episode' | 'book_drop' | 'showrunner';
  title: string;
  state: 'running' | 'done' | 'error' | 'cancelled';
  pct: number;
  statusText: string;
  error?: string;
  startedAt: string;
  finishedAt?: string;
  chapters: RemoteChapterStatus[];
  result?: { mp4Url: string; filePath: string; sizeBytes: number; encodeSec: number };
}

export async function pollStudioJob(
  jobId: string,
  onUpdate: (job: RemoteJobStatus) => void,
  intervalMs = 750
): Promise<RemoteJobStatus> {
  while (true) {
    const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`);
    if (!res.ok) throw new Error(`Job status poll failed (HTTP ${res.status})`);
    const job = (await res.json()) as RemoteJobStatus;
    onUpdate(job);
    if (job.state !== 'running') {
      return job;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
}

export async function cancelStudioJob(jobId: string): Promise<void> {
  await fetch(`/api/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' }).catch(() => undefined);
}
