import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { errorMessage } from "./util.ts";

export interface ShellRunOptions {
  cwd: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maxOutput?: number;
  env?: NodeJS.ProcessEnv;
  /** Called with stdout/stderr text as it arrives from the process. */
  onOutput?: (target: "stdout" | "stderr", text: string) => void;
}

export interface ShellRunResult {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  aborted: boolean;
  truncated: boolean;
  error?: string;
  durationMs: number;
}

function emptyResult(started: number, options: Partial<ShellRunResult> = {}): ShellRunResult {
  return {
    stdout: "",
    stderr: "",
    code: null,
    signal: null,
    timedOut: false,
    aborted: false,
    truncated: false,
    durationMs: Date.now() - started,
    ...options,
  };
}

export interface ShellLaunch {
  shell: string;
  args: string[];
  env: NodeJS.ProcessEnv;
  isWindows: boolean;
}

/** The shell, argument wrapper, and environment used for every command. */
export function shellLaunch(command: string, extraEnv?: NodeJS.ProcessEnv): ShellLaunch {
  const isWindows = process.platform === "win32";
  const shell = isWindows
    ? process.env.ComSpec || "cmd.exe"
    : process.env.SHELL || "/bin/sh";
  const args = isWindows
    ? ["/d", "/s", "/c", `"chcp 65001 >nul & ${command}"`]
    : ["-c", command];
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PAGER: process.env.PAGER ?? "cat",
    GIT_PAGER: process.env.GIT_PAGER ?? "cat",
    NO_COLOR: process.env.NO_COLOR ?? "1",
    // Python block-buffers stdout when it is a pipe, so scripts would only show
    // output when they exit. Force unbuffered writes so output streams live.
    PYTHONUNBUFFERED: process.env.PYTHONUNBUFFERED ?? "1",
    ...extraEnv,
  };
  return { shell, args, env, isWindows };
}

/**
 * Kill a command and its children. On Windows this goes through `taskkill /t`
 * because `child.kill()` only reaches the shell process.
 */
export function killProcessTree(child: ChildProcess): boolean {
  if (!child.pid) {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process may already have exited.
    }
    return false;
  }
  if (process.platform === "win32") {
    try {
      const killer = spawn(
        "taskkill",
        ["/pid", String(child.pid), "/t", "/f"],
        { windowsHide: true, stdio: "ignore" },
      );
      killer.on("error", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may already have exited.
        }
      });
      killer.on("close", () => {
        try {
          child.kill("SIGKILL");
        } catch {
          // The process may already have exited.
        }
      });
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // The process may already have exited.
      }
    }
    return true;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Ignore; try the direct process below.
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // The process may already have exited.
  }
  return true;
}

/**
 * Run one non-interactive shell command in a fixed working directory.
 * Output is capped, the process tree is terminated on timeout/abort, and the
 * caller receives the exit code and timing instead of an exception.
 */
export function runShellCommand(
  command: string,
  options: ShellRunOptions,
): Promise<ShellRunResult> {
  const started = Date.now();
  if (options.signal?.aborted) {
    return Promise.resolve(emptyResult(started, { aborted: true }));
  }

  const maxOutput = Math.max(1_000, options.maxOutput ?? 60_000);
  const launch = shellLaunch(command, options.env);

  return new Promise<ShellRunResult>((resolve) => {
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
      resolve(emptyResult(started, { error: errorMessage(error) }));
      return;
    }

    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let timedOut = false;
    let aborted = false;
    let errorText: string | undefined;
    let settled = false;
    let terminated = false;
    let forceTimer: NodeJS.Timeout | undefined;

    const append = (target: "stdout" | "stderr", text: string): void => {
      if (!text) return;
      const used = stdout.length + stderr.length;
      const remaining = maxOutput - used;
      if (remaining <= 0) {
        truncated = true;
        return;
      }
      let value = text;
      if (value.length > remaining) {
        value = value.slice(0, remaining);
        truncated = true;
      }
      if (target === "stdout") stdout += value;
      else stderr += value;
      options.onOutput?.(target, value);
    };

    const terminate = (): void => {
      if (terminated) return;
      terminated = true;
      if (!killProcessTree(child)) {
        finish(null, null);
        return;
      }
      if (!forceTimer) {
        forceTimer = setTimeout(() => finish(null, null), 3_000);
      }
    };

    const finish = (code: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      options.signal?.removeEventListener("abort", onAbort);
      append("stdout", stdoutDecoder.end());
      append("stderr", stderrDecoder.end());
      resolve({
        stdout,
        stderr,
        code,
        signal,
        timedOut,
        aborted,
        truncated,
        ...(errorText ? { error: errorText } : {}),
        durationMs: Date.now() - started,
      });
    };

    const onAbort = (): void => {
      aborted = true;
      terminate();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, Math.max(100, options.timeoutMs));
    options.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout?.on("data", (chunk: Buffer) => {
      append("stdout", stdoutDecoder.write(chunk));
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      append("stderr", stderrDecoder.write(chunk));
    });
    child.once("error", (error) => {
      errorText = errorMessage(error);
      finish(null, null);
    });
    child.once("close", (code, signal) => {
      finish(code, signal);
    });
  });
}
