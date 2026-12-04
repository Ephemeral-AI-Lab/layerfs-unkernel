# Same boot: 3 rounds of 20x `git --version`, ASLR on, then off. ms per round.
r() { local t0=$(date +%s%N); for i in $(seq 20); do "$@" >/dev/null; done; echo $(( ($(date +%s%N)-t0)/1000000 )); }
for mode in 2 0; do echo $mode > /proc/sys/kernel/randomize_va_space
  echo "randomize_va_space=$mode git:$(r git --version) $(r git --version) $(r git --version) python3:$(r python3 -c pass 2>/dev/null || echo na)"
done
file -L $(command -v git) | grep -o 'pie executable\|executable'
