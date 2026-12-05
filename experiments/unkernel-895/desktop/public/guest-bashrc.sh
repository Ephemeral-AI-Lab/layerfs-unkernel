# Per-PTY shell instrumentation. The actual shell still owns job control,
# history, line editing, signals, stream redirections, and terminal output.
__lft_nonce=$LFS_TERMINAL_NONCE
unset LFS_TERMINAL_NONCE
HISTFILE=/dev/null
HISTCONTROL=ignorespace
HISTSIZE=1000
PS1='\[\e[38;5;42m\]\u@unkernel\[\e[0m\]:\[\e[38;5;81m\]\w\[\e[0m\]\$ '
unset PROMPT_DIRTRIM

__lft_armed=
__lft_running=
__lft_history_entry=
__lft_first_prompt=yes

__lft_preexec() {
    [[ $__lft_armed == yes && $BASH_COMMAND != __lft_prompt ]] || return 0
    __lft_armed=
    local line command
    line=$(HISTTIMEFORMAT= builtin history 1)
    [[ $line && $line != "$__lft_history_entry" ]] || return 0
    __lft_history_entry=$line
    [[ $line =~ ^[[:blank:]]*[0-9]+[[:blank:]][[:blank:]](.*)$ ]] || return 0
    command=${BASH_REMATCH[1]:0:4096}
    command=${command//%/%25}
    command=${command//$'\a'/%07}
    command=${command//$'\n'/%0A}
    command=${command//$'\r'/%0D}
    command=${command//$'\e'/%1B}
    __lft_running=yes
    builtin printf '\e]6973;%s;start;%s\a' "$__lft_nonce" "$command"
}

__lft_prompt() {
    local status=$?
    if [[ $__lft_running == yes ]]; then
        builtin printf '\e]6973;%s;end;%s\a' "$__lft_nonce" "$status"
        __lft_running=
    fi
    if [[ $__lft_first_prompt == yes ]]; then
        builtin printf '\e]6973;%s;ready;\a' "$__lft_nonce"
        __lft_first_prompt=
    fi
    __lft_armed=yes
    return "$status"
}

PROMPT_COMMAND=__lft_prompt
trap '__lft_preexec' DEBUG
