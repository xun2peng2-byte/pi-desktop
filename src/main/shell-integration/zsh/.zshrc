# pi-desktop 终端集成：恢复用户的 ZDOTDIR 后照常加载用户的 .zshrc，最后挂上提示符标记。
__pi_desktop_zdotdir=$ZDOTDIR
if [[ -n ${PI_ZSH_USER_ZDOTDIR-} ]]; then export ZDOTDIR=$PI_ZSH_USER_ZDOTDIR; else builtin unset ZDOTDIR; fi
builtin unset PI_ZSH_USER_ZDOTDIR
# /etc/zshrc 按当时的 ZDOTDIR（本目录）设了 HISTFILE，改回用户目录，历史才不会写到这里。
if [[ ${HISTFILE-} == "$__pi_desktop_zdotdir/.zsh_history" ]]; then HISTFILE=${ZDOTDIR:-$HOME}/.zsh_history; fi
if [[ -f ${ZDOTDIR:-$HOME}/.zshrc ]]; then builtin source "${ZDOTDIR:-$HOME}/.zshrc"; fi
builtin source "$__pi_desktop_zdotdir/integration.zsh"
builtin unset __pi_desktop_zdotdir
