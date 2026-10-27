# pi-desktop 终端集成。zsh 从 $ZDOTDIR 读启动文件，这里先换回用户自己的 ZDOTDIR 照常加载 .zshenv；
# 用户在 .zshenv 里改了 ZDOTDIR（如 ~/.config/zsh 布局）也一并记下，留给 .zshrc 使用。
__pi_desktop_zdotdir=$ZDOTDIR
if [[ -n ${PI_ZSH_USER_ZDOTDIR-} ]]; then ZDOTDIR=$PI_ZSH_USER_ZDOTDIR; else builtin unset ZDOTDIR; fi
if [[ -f ${ZDOTDIR:-$HOME}/.zshenv && ${ZDOTDIR:-$HOME} != "$__pi_desktop_zdotdir" ]]; then
  builtin source "${ZDOTDIR:-$HOME}/.zshenv"
fi
PI_ZSH_USER_ZDOTDIR=${ZDOTDIR-}
ZDOTDIR=$__pi_desktop_zdotdir
builtin unset __pi_desktop_zdotdir
