# pi-desktop 终端集成：用 OSC 133 标出提示符与命令边界，并上报当前目录、PATH、历史文件和已装的补全插件，
# 终端据此找到用户正在输入的命令。只往终端写不可见的控制序列，不改变 shell 的行为。
[[ -o interactive ]] || builtin return 0
(( ${+__pi_si_loaded} )) && builtin return 0
typeset -g __pi_si_loaded=1 __pi_si_running=0 __pi_si_reported=0 __pi_si_path= __pi_si_histfile=

__pi_si_precmd() {
  local code=$?
  if (( __pi_si_running )); then
    builtin printf '\033]133;D;%s\007' "$code"
    __pi_si_running=0
  fi
  if (( ! __pi_si_reported )); then
    __pi_si_reported=1
    local -a plugins
    (( ${+functions[_zsh_autosuggest_start]} )) && plugins+=(zsh-autosuggestions)
    (( ${+functions[fzf-tab-complete]} )) && plugins+=(fzf-tab)
    builtin printf '\033]6973;Plugins;%s\007' "${(j:,:)plugins}"
  fi
  [[ $PWD == *[[:cntrl:]]* ]] || builtin printf '\033]6973;Cwd;%s\007' "$PWD"
  # 补全的生成器（列 git 分支等）要用 shell 里的 PATH；conda activate 之类会改它，变了才重报。
  if [[ $PATH != "$__pi_si_path" && $PATH != *[[:cntrl:]]* ]]; then
    __pi_si_path=$PATH
    builtin printf '\033]6973;Path;%s\007' "$PATH"
  fi
  # 历史补全直接读 shell 自己的历史文件，不另存命令记录。
  if [[ ${HISTFILE-} != "$__pi_si_histfile" && ${HISTFILE-} != *[[:cntrl:]]* ]]; then
    __pi_si_histfile=${HISTFILE-}
    builtin printf '\033]6973;Histfile;%s\007' "$__pi_si_histfile"
  fi
  # 主题常在 precmd 里重建 PS1；本钩子排在用户配置之后，标记丢了就重新包上。
  [[ $PS1 == *$'\e]133;B\a'* ]] || PS1=$'%{\e]133;A\a%}'"$PS1"$'%{\e]133;B\a%}'
  builtin return $code
}

__pi_si_preexec() {
  __pi_si_running=1
  builtin printf '\033]133;C\007'
}

builtin autoload -Uz add-zsh-hook
add-zsh-hook precmd __pi_si_precmd
add-zsh-hook preexec __pi_si_preexec
