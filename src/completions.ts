export const COMPLETION_SHELLS = ["bash", "zsh", "fish", "powershell"] as const;

export type CompletionShell = (typeof COMPLETION_SHELLS)[number];

const BASH = String.raw`# bash completion for windclaw
_windclaw() {
  local cur prev command i
  if declare -F _init_completion >/dev/null 2>&1; then
    _init_completion -n "=:" || return
  else
    cur="\${COMP_WORDS[COMP_CWORD]}"
    prev="\${COMP_WORDS[COMP_CWORD-1]}"
  fi

  local commands="serve models providers config completions help"
  local global_opts="-h --help -v --version -w --workspace --port --host --open --read-only --plain --path"
  local serve_opts="--port --host --workspace --open --read-only -h --help"

  case "\$prev" in
    -w|--workspace)
      COMPREPLY=( \$(compgen -d -- "\$cur") )
      return
      ;;
    --port|--host)
      return
      ;;
  esac

  command=""
  for ((i = 1; i < COMP_CWORD; i++)); do
    case "\${COMP_WORDS[i]}" in
      serve|models|providers|config|completions|help)
        command="\${COMP_WORDS[i]}"
        break
        ;;
    esac
  done

  if [[ -z "\$command" ]]; then
    if [[ "\$cur" == -* ]]; then
      COMPREPLY=( \$(compgen -W "\$global_opts" -- "\$cur") )
    else
      COMPREPLY=( \$(compgen -W "\$commands" -- "\$cur") )
    fi
    return
  fi

  case "\$command" in
    serve)
      COMPREPLY=( \$(compgen -W "\$serve_opts" -- "\$cur") )
      ;;
    models|providers)
      local providers
      providers="\$(windclaw providers --plain 2>/dev/null)"
      COMPREPLY=( \$(compgen -W "\$providers" -- "\$cur") )
      ;;
    completions)
      COMPREPLY=( \$(compgen -W "bash zsh fish powershell" -- "\$cur") )
      ;;
    config)
      COMPREPLY=( \$(compgen -W "--path" -- "\$cur") )
      ;;
    help)
      COMPREPLY=( \$(compgen -W "\$commands" -- "\$cur") )
      ;;
  esac
}

complete -F _windclaw windclaw
`;

const ZSH = String.raw`#compdef windclaw
_windclaw() {
  local -a commands shells providers
  commands=(
    'serve:Start the local web chat server'
    'models:Fetch and list models from configured providers'
    'providers:List configured provider ids'
    'config:Show the config location and summary'
    'completions:Print a shell completion script'
    'help:Show help'
  )

  _arguments -C \
    '(-h --help)'{-h,--help}'[Show help]' \
    '(-v --version)'{-v,--version}'[Show version]' \
    '(-w --workspace)'{-w,--workspace}'[Workspace directory]:directory:_files -/' \
    '--port[Web server port]:port:' \
    '--host[Host to bind]:host:' \
    '--open[Open the browser after the server starts]' \
    '--read-only[Disable file write and edit tools]' \
    '--plain[Plain output]' \
    '--path[Print the config path]' \
    '1:command:->command' \
    '*::argument:->args'

  case \$state in
    command)
      _describe 'command' commands
      ;;
    args)
      case \$words[2] in
        completions)
          _values 'shell' bash zsh fish powershell
          ;;
        models|providers)
          providers=(\${(f)"\$(windclaw providers --plain 2>/dev/null)"})
          _describe 'provider' providers
          ;;
        config)
          _arguments '--path[Print the config path]'
          ;;
        serve)
          _arguments \
            '--port[Web server port]:port:' \
            '--host[Host to bind]:host:' \
            '(-w --workspace)'{-w,--workspace}'[Workspace directory]:directory:_files -/' \
            '--open[Open the browser after the server starts]' \
            '--read-only[Disable file write and edit tools]'
          ;;
      esac
      ;;
  esac
}

_windclaw "\$@"
`;

const FISH = String.raw`# fish completion for windclaw
complete -c windclaw -f

complete -c windclaw -n "__fish_use_subcommand" -a serve -d "Start the local web chat server"
complete -c windclaw -n "__fish_use_subcommand" -a models -d "Fetch and list models from configured providers"
complete -c windclaw -n "__fish_use_subcommand" -a providers -d "List configured provider ids"
complete -c windclaw -n "__fish_use_subcommand" -a config -d "Show the config location and summary"
complete -c windclaw -n "__fish_use_subcommand" -a completions -d "Print a shell completion script"
complete -c windclaw -n "__fish_use_subcommand" -a help -d "Show help"

complete -c windclaw -s h -l help -d "Show help"
complete -c windclaw -s v -l version -d "Show version"
complete -c windclaw -s w -l workspace -r -a "(__fish_complete_directories)" -d "Workspace directory"
complete -c windclaw -l port -r -d "Web server port"
complete -c windclaw -l host -r -d "Host to bind"
complete -c windclaw -l open -d "Open the browser after the server starts"
complete -c windclaw -l read-only -d "Disable file write and edit tools"
complete -c windclaw -l plain -d "Plain output"
complete -c windclaw -l path -d "Print the config path"

complete -c windclaw -n "__fish_seen_subcommand_from completions" -a "bash zsh fish powershell"
complete -c windclaw -n "__fish_seen_subcommand_from models providers" -a "(windclaw providers --plain 2>/dev/null)"
complete -c windclaw -n "__fish_seen_subcommand_from config" -l path -d "Print the config path"
`;

const POWERSHELL = String.raw`# PowerShell completion for windclaw
Register-ArgumentCompleter -Native -CommandName windclaw -ScriptBlock {
    param($wordToComplete, $commandAst, $cursorPosition)

    $commands = @('serve', 'models', 'providers', 'config', 'completions', 'help')
    $serveOptions = @('--port', '--host', '--workspace', '--open', '--read-only', '--help')
    $globalOptions = @('--help', '--version', '--workspace', '--port', '--host', '--open', '--read-only')

    $elements = @($commandAst.CommandElements | Select-Object -Skip 1 | ForEach-Object { $_.ToString() })
    $command = if ($elements.Count -gt 0) { $elements[0] } else { '' }
    $candidates = @()

    if (-not $command -or $command -like '-*') {
        $candidates = $commands + $globalOptions
    }
    else {
        switch -Exact ($command) {
            'serve' { $candidates = $serveOptions }
            'models' {
                $candidates = @(windclaw providers --plain 2>$null)
                if ($candidates.Count -eq 0) { $candidates = @() }
            }
            'providers' {
                $candidates = @(windclaw providers --plain 2>$null)
                if ($candidates.Count -eq 0) { $candidates = @('--plain') }
            }
            'config' { $candidates = @('--path') }
            'completions' { $candidates = @('bash', 'zsh', 'fish', 'powershell') }
            'help' { $candidates = $commands }
            default { $candidates = $globalOptions }
        }
    }

    $candidates | Where-Object { $_ -like "$wordToComplete*" } | ForEach-Object {
        [System.Management.Automation.CompletionResult]::new($_, $_, 'ParameterValue', $_)
    }
}
`;

function unescapeDollar(script: string): string {
  // In String.raw templates, \$ keeps a literal backslash. Strip it so the
  // emitted shell script performs real variable expansion.
  return script.replace(/\\\$/g, "$");
}

export function completionScript(shell: CompletionShell): string {
  switch (shell) {
    case "bash":
      return unescapeDollar(BASH);
    case "zsh":
      return unescapeDollar(ZSH);
    case "fish":
      return FISH;
    case "powershell":
      return POWERSHELL;
  }
}
