import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { killProcessTree, shellLaunch } from "./shell.ts";
import { errorMessage, randomId } from "./util.ts";

const MAX_JOBS = 40;
const MAX_OUTPUT_CHARS = 400_000;

export interface BackgroundJobInfo {
  id: string;
  command: string;
  cwd: string;
  /** Workspace root the job belongs to. Jobs are only visible there. */
  workspace: string;
  pid: number | null;
  startedAt: number;
  endedAt?: number;
  running: boolean;
  code: number | null;
  signal: string | null;
  error?: string;
  truncated: boolean;
}

export function backgroundState(info: BackgroundJobInfo): string {
  if (info.running) return "running";
  if (info.code !== null) return `exit ${info.code}`;
  if (info.signal) return `signal ${info.signal}`;
  return info.error ? "failed" : "stopped";
}

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

interface BackgroundJob {
  info: BackgroundJobInfo;
  child: ChildProcess;
  output: string;
  /** Number of output characters already handed to the model. */
  cursor: number;
  truncated: boolean;
  dropped: boolean;
  noted: boolean;
  settled: boolean;
  stdout: StringDecoder;
  stderr: StringDecoder;
  waiters: Set<() => void>;
}

const jobs = new Map<string, BackgroundJob>();

function snapshot(job: BackgroundJob): BackgroundJobInfo {
  return { ...job.info, truncated: job.truncated };
}

function pruneJobs(): void {
  if (jobs.size <= MAX_JOBS) return;
  const finished = [...jobs.values()]
    .filter((job) => !job.info.running)
    .sort((a, b) => (a.info.endedAt ?? 0) - (b.info.endedAt ?? 0));
  for (const job of finished) {
    if (jobs.size <= MAX_JOBS) break;
    jobs.delete(job.info.id);
  }
}

export interface StartBackgroundOptions {
  command: string;
  cwd: string;
  workspace: string;
}

/**
 * Start a command that outlives the current turn. Output is buffered in memory
 * and read incrementally with `readBackgroundJob`.
 */
export function startBackgroundShell(options: StartBackgroundOptions): BackgroundJobInfo {
  const launch = shellLaunch(options.command);
  let child: ChildProcess;
  try {
    child = spawn(launch.shell, launch.args, {
      cwd: options.cwd,
      env: launch.env,
      windowsHide: true,
      windowsVerbatimArguments: launch.isWindows,
      detached: !launch.isWindows,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    throw new Error(`Could not start the background command: ${errorMessage(error)}`);
  }

  const job: BackgroundJob = {
    info: {
      id: randomId(8),
      command: options.command,
      cwd: options.cwd,
      workspace: options.workspace,
      pid: child.pid ?? null,
      startedAt: Date.now(),
      running: true,
      code: null,
      signal: null,
      truncated: false,
    },
    child,
    output: "",
    cursor: 0,
    truncated: false,
    dropped: false,
    noted: false,
    settled: false,
    stdout: new StringDecoder("utf8"),
    stderr: new StringDecoder("utf8"),
    waiters: new Set(),
  };
  jobs.set(job.info.id, job);
  pruneJobs();

  const append = (text: string): void => {
    if (!text) return;
    job.output += text;
    if (job.output.length > MAX_OUTPUT_CHARS) {
      const excess = job.output.length - MAX_OUTPUT_CHARS;
      job.output = job.output.slice(excess);
      job.cursor = Math.max(0, job.cursor - excess);
      job.truncated = true;
      job.dropped = true;
    }
  };

  const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (job.settled) return;
    job.settled = true;
    job.info.running = false;
    job.info.code = code;
    job.info.signal = signal;
    job.info.endedAt = Date.now();
    append(job.stdout.end());
    append(job.stderr.end());
    for (const waiter of [...job.waiters]) waiter();
    job.waiters.clear();
  };

  child.stdout?.on("data", (chunk: Buffer) => append(job.stdout.write(chunk)));
  child.stderr?.on("data", (chunk: Buffer) => append(job.stderr.write(chunk)));
  child.once("error", (error) => {
    job.info.error = errorMessage(error);
    finish(null, null);
  });
  child.once("close", (code, signal) => finish(code, signal));

  return snapshot(job);
}

export interface BackgroundJobSnapshot {
  info: BackgroundJobInfo;
  /** Output produced since the previous read. */
  output: string;
}

/** Read new output from a job and mark it as consumed. */
export function readBackgroundJob(
  id: string,
  workspace: string,
): BackgroundJobSnapshot | null {
  const job = jobs.get(id);
  if (!job || job.info.workspace !== workspace) return null;
  const start = Math.min(job.cursor, job.output.length);
  let output = job.output.slice(start);
  job.cursor = job.output.length;
  if (job.dropped && !job.noted && start === 0) {
    output = `… earlier output was dropped (showing the tail)\n${output}`;
    job.noted = true;
  }
  return { info: snapshot(job), output };
}

export function listBackgroundJobs(workspace: string): BackgroundJobInfo[] {
  return [...jobs.values()]
    .filter((job) => job.info.workspace === workspace)
    .sort((a, b) => b.info.startedAt - a.info.startedAt)
    .map(snapshot);
}

/** Wait for a job to finish, for at most `ms` milliseconds. */
export function waitForBackgroundJob(
  id: string,
  workspace: string,
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  const job = jobs.get(id);
  if (!job || job.info.workspace !== workspace || !job.info.running || ms <= 0) {
    return Promise.resolve();
  }
  if (signal?.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let timer: NodeJS.Timeout | undefined;
    const done = (): void => {
      if (timer) clearTimeout(timer);
      job.waiters.delete(done);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    timer = setTimeout(done, Math.min(ms, 120_000));
    job.waiters.add(done);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export type BackgroundStopResult = "stopped" | "finished" | null;

/** Stop a running job and its child processes. */
export function stopBackgroundJob(id: string, workspace: string): BackgroundStopResult {
  const job = jobs.get(id);
  if (!job || job.info.workspace !== workspace) return null;
  if (!job.info.running) return "finished";
  killProcessTree(job.child);
  return "stopped";
}

/** Terminate every running job, used when the server shuts down. */
export function stopAllBackgroundJobs(): void {
  for (const job of jobs.values()) {
    if (job.info.running) {
      killProcessTree(job.child);
      job.info.running = false;
      job.info.endedAt = Date.now();
    }
  }
}
