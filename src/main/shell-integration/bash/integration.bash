# pi-desktop 终端集成（bash）：作为 --init-file 加载，先照常读用户的 ~/.bashrc，
# 再用 OSC 133 标出提示符与命令边界，上报当前目录、PATH 和历史文件。兼容 macOS 自带的 bash 3.2。
if [ -r ~/.bashrc ]; then . ~/.bashrc; fi
if [ -n "${__pi_si_loaded-}" ]; then return 0; fi
__pi_si_loaded=1
__pi_si_status=0
__pi_si_path=
__pi_si_histfile=

__pi_si_prompt_start() {
  __pi_si_status=$?
  return $__pi_si_status
}

# 排在用户 PROMPT_COMMAND 之后：主题在里面重建 PS1 时标记会丢，这里重新包上。
__pi_si_prompt_end() {
  case "$PWD" in *[[:cntrl:]]*) ;; *) builtin printf '\033]6973;Cwd;%s\007' "$PWD" ;; esac
  if [[ $PATH != "$__pi_si_path" && $PATH != *[[:cntrl:]]* ]]; then
    __pi_si_path=$PATH
    builtin printf '\033]6973;Path;%s\007' "$PATH"
  fi
  if [[ ${HISTFILE-} != "$__pi_si_histfile" && ${HISTFILE-} != *[[:cntrl:]]* ]]; then
    __pi_si_histfile=${HISTFILE-}
    builtin printf '\033]6973;Histfile;%s\007' "$__pi_si_histfile"
  fi
  case "$PS1" in *'133;B'*) ;; *) PS1='\[\033]133;A\007\]'"$PS1"'\[\033]133;B\007\]' ;; esac
  # bash 4.4 起才有 PS0（命令开始执行前输出）；老版本由终端在用户按回车时自行判断。
  if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )); then
    case "${PS0-}" in *'133;C'*) ;; *) PS0=${PS0-}'\033]133;C\007' ;; esac
  fi
  return $__pi_si_status
}

if [[ "$(declare -p PROMPT_COMMAND 2>/dev/null)" == "declare -a"* ]]; then
  PROMPT_COMMAND=(__pi_si_prompt_start "${PROMPT_COMMAND[@]}" __pi_si_prompt_end)
else
  __pi_si_command=${PROMPT_COMMAND-}
  while [[ $__pi_si_command == [\;[:space:]]* ]]; do __pi_si_command=${__pi_si_command#?}; done
  while [[ $__pi_si_command == *[\;[:space:]] ]]; do __pi_si_command=${__pi_si_command%?}; done
  PROMPT_COMMAND="__pi_si_prompt_start${__pi_si_command:+; $__pi_si_command}; __pi_si_prompt_end"
  unset __pi_si_command
fi
