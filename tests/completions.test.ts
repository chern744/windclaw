import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { COMPLETION_SHELLS, completionScript, type CompletionShell } from "../src/completions.ts";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));
const cli = path.join(projectRoot, "src", "cli.ts");

function runCli(args: string[]): { stdout: string; status: number } {
  try {
    const stdout = execFileSync(process.execPath, [cli, ...args], {
      cwd: projectRoot,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    return { stdout, status: 0 };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; status?: number };
    return { stdout: `${failure.stdout ?? ""}${failure.stderr ?? ""}`, status: failure.status ?? 1 };
  }
}

test("every shell completion mentions the commands and writes real shell variables", () => {
  for (const shell of COMPLETION_SHELLS) {
    const script = completionScript(shell);
    assert.ok(script.length > 200, `${shell} script is too short`);
    for (const command of ["serve", "models", "providers", "config", "completions", "help"]) {
      assert.ok(script.includes(command), `${shell} script is missing ${command}`);
    }
    assert.ok(
      script.includes("--open") || script.includes("-l open"),
      `${shell} script is missing --open`,
    );
    assert.doesNotMatch(script, /\\\$/, `${shell} script contains an escaped dollar sign`);
    assert.ok(script.startsWith("#"), `${shell} script should start with a comment`);
  }
});

test("bash and zsh completions contain expanded variable references", () => {
  assert.match(completionScript("bash"), /\$\{COMP_WORDS\[COMP_CWORD\]\}/);
  assert.match(completionScript("bash"), /complete -F _windclaw windclaw/);
  assert.match(completionScript("zsh"), /#compdef windclaw/);
  assert.match(completionScript("zsh"), /\$state/);
  assert.match(completionScript("fish"), /__fish_use_subcommand/);
  assert.match(completionScript("powershell"), /Register-ArgumentCompleter/);
});

test("completionScript covers every advertised shell", () => {
  const shells: CompletionShell[] = [...COMPLETION_SHELLS];
  assert.deepEqual(shells, ["bash", "zsh", "fish", "powershell"]);
  const unique = new Set(shells.map((shell) => completionScript(shell)));
  assert.equal(unique.size, shells.length);
});

test("CLI prints completions and version", () => {
  const bash = runCli(["completions", "bash"]);
  assert.equal(bash.status, 0);
  assert.match(bash.stdout, /# bash completion for windclaw/);

  const powershell = runCli(["completions", "powershell"]);
  assert.equal(powershell.status, 0);
  assert.match(powershell.stdout, /Register-ArgumentCompleter/);

  const version = runCli(["--version"]);
  assert.equal(version.status, 0);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);
});

test("CLI rejects unsupported shells", () => {
  const result = runCli(["completions", "tcsh"]);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /Unsupported shell: tcsh/);
});
