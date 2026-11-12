"use strict";

// SSH 终端 AI 助手的命令权限：把 shell 命令按风险分级，再按用户选择的权限模式决定
// 「直接执行 / 询问用户 / 拒绝」。模式对应 Claude Code 的权限体系：
//   ask      每次询问：所有命令都要用户确认
//   auto     自动：只读命令直接执行，修改类命令询问（默认）
//   readonly 只读：只读命令直接执行，读取机密询问，修改与高危命令一律拒绝
//   full     全部权限：只读与修改都直接执行，高危命令仍需确认
// 分级是保守的启发式：不认识的命令一律按「修改」处理，宁可多问一次。

const MODES = Object.freeze(["ask", "auto", "readonly", "full"]);
const DEFAULT_MODE = "auto";
const LEVEL_RANK = { read: 0, write: 1, danger: 2 };

const MODE_LABELS = Object.freeze({
  ask: "每次询问：所有命令都需要用户确认",
  auto: "自动：只读命令直接执行，修改类命令需要用户确认",
  readonly: "只读：只能执行只读命令，修改类命令会被拒绝",
  full: "全部权限：只读与修改命令直接执行，高危命令仍需确认",
});

// 包装命令：真正执行的是其后的命令。
const WRAPPERS = new Set(["nice", "nohup", "time", "command", "builtin", "exec", "stdbuf", "ionice", "chronic", "unbuffer"]);

// 无副作用的只读命令（参数另行检查的命令不在此列）。
const READ_COMMANDS = new Set([
  "ls", "ll", "la", "dir", "vdir", "cat", "tac", "nl", "head", "tail", "grep", "egrep", "fgrep", "rg", "ag", "ack",
  "zcat", "zgrep", "bzcat", "xzcat", "zstdcat", "stat", "file", "wc", "du", "df", "free", "uptime", "uname", "whoami",
  "id", "groups", "w", "who", "users", "last", "lastb", "lastlog", "cal", "pwd", "echo", "printf", "true", "false",
  "test", "[", "which", "type", "whereis", "printenv", "ps", "pgrep", "pidof", "pstree", "lsof", "ss", "netstat",
  "route", "ping", "ping6", "traceroute", "tracepath", "mtr", "dig", "nslookup", "host", "whois", "getent", "lsblk",
  "blkid", "findmnt", "lscpu", "lsmem", "lspci", "lsusb", "lsmod", "lsns", "lslocks", "lsipc", "modinfo", "md5sum",
  "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "b2sum", "cksum", "sum", "base64", "base32", "xxd",
  "hexdump", "od", "strings", "sort", "uniq", "cut", "tr", "column", "diff", "cmp", "comm", "join", "paste", "fold",
  "fmt", "expand", "unexpand", "rev", "jq", "yq", "realpath", "readlink", "basename", "dirname", "sleep", "seq", "nproc",
  "getconf", "locale", "vmstat", "iostat", "mpstat", "pidstat", "sar", "tree", "exa", "eza", "bat", "batcat", "env",
  "arch", "tty", "stty", "logname", "hostid", "uptime", "tload", "slabtop", "numastat", "ldd", "nm", "objdump",
  "readelf", "size", "getfacl", "lsattr", "namei", "dmidecode", "hwinfo", "inxi", "sensors", "chage", "fuser",
  "ulimit", "umask", "expr", "bc", "dc", "factor", "yes", "date", "hostname", "ip", "ifconfig", "iwconfig",
  "nvidia-smi", "conntrack", "ethtool", "lshw", "smartctl", "mount", "uniq", "less", "more", "most", "man", "info",
  "top", "htop", "atop", "btop", "glances", "iotop", "iftop", "nload", "watch", "awk", "gawk", "mawk", "nawk", "sed",
  "find", "xargs", "tee", "curl", "wget", "systemctl", "service", "journalctl", "dmesg", "docker", "podman",
  "kubectl", "git", "apt", "apt-cache", "dpkg", "dpkg-query", "rpm", "yum", "dnf", "zypper", "apk", "pacman", "snap",
  "pip", "pip3", "npm", "pnpm", "yarn", "node", "python", "python3", "java", "go", "php", "ruby", "perl", "nginx",
  "apachectl", "apache2ctl", "httpd", "sysctl", "crontab", "tar", "unzip", "zipinfo", "openssl", "ssh-keygen",
  "timedatectl", "hostnamectl", "localectl", "loginctl", "networkctl", "resolvectl", "firewall-cmd", "ufw", "iptables",
  "ip6tables", "nft", "fdisk", "sfdisk", "parted", "gdisk", "history", "alias", "set", "declare", "export", "nc", "ncat",
  "telnet", "mysql", "psql", "redis-cli", "mongo", "mongosh", "sqlite3", "ssh", "kill", "pkill", "killall",
  "cd", "pushd", "popd", "dirs", "clear", "hash", "jobs", "wait",
]);

// 需要检查子命令 / 参数的命令。返回 "read" | "write" | "danger"。
const ARGUMENT_CHECKS = {
  find: (args) => (args.some((arg) => /^-(delete|exec|execdir|ok|okdir|fprint0?|fprintf|fls)$/.test(arg)) ? "write" : "read"),
  sed: (args) => (args.some((arg) => /^-[a-zA-Z]*i/.test(arg) || arg.startsWith("--in-place")) ? "write" : "read"),
  awk: awkLevel, gawk: awkLevel, mawk: awkLevel, nawk: awkLevel,
  tee: (args) => (args.filter((arg) => !arg.startsWith("-")).every((arg) => /^\/dev\/(null|stdout|stderr)$/.test(arg)) ? "read" : "write"),
  date: (args) => (args.some((arg) => arg === "-s" || arg.startsWith("--set")) ? "write" : "read"),
  hostname: (args) => (args.filter((arg) => !arg.startsWith("-")).length ? "write" : "read"),
  ip: ipLevel,
  ifconfig: (args) => (args.some((arg) => /^(up|down|add|del|netmask|mtu|hw|promisc|-promisc|arp|-arp)$/.test(arg)) || args.length > 1 ? "write" : "read"),
  route: (args) => (args.some((arg) => /^(add|del|delete|flush|change)$/.test(arg)) ? "write" : "read"),
  mount: (args) => (args.filter((arg) => !/^-(l|v|t|-list)$/.test(arg)).length ? "write" : "read"),
  stty: (args) => (args.length && !args.every((arg) => arg === "-a" || arg === "size" || arg === "--all") ? "write" : "read"),
  sysctl: (args) => (args.some((arg) => arg === "-w" || arg === "-p" || arg === "--system" || arg === "--load" || arg.includes("=")) ? "write" : "read"),
  ulimit: (args) => (args.some((arg) => /^\d+$|^unlimited$/.test(arg)) ? "write" : "read"),
  umask: (args) => (args.some((arg) => /^[0-7]{3,4}$|=/.test(arg)) ? "write" : "read"),
  crontab: (args) => (args.includes("-r") ? "danger" : args.includes("-l") ? "read" : "write"),
  tar: (args) => (/^-?[a-zA-Z]*t/.test(args[0] || "") || args.includes("--list") ? "read" : "write"),
  unzip: (args) => (args.some((arg) => /^-[a-zA-Z]*[lvtZ]/.test(arg)) ? "read" : "write"),
  zipinfo: () => "read",
  dmesg: (args) => (args.some((arg) => /^-[a-zA-Z]*[cCD]|^--(clear|read-clear|console-off|console-level)/.test(arg)) ? "write" : "read"),
  journalctl: (args) => (args.some((arg) => /^--(vacuum|rotate|flush|relinquish|sync|setup-keys|update-catalog)/.test(arg)) ? "write" : "read"),
  systemctl: systemctlLevel,
  service: (args) => serviceLevel(args[0] || "", args[1] || ""),
  docker: containerLevel, podman: containerLevel,
  kubectl: kubectlLevel,
  git: gitLevel,
  apt: (args) => (/^(list|show|search|policy|depends|rdepends|changelog)$/.test(firstWord(args)) ? "read" : "write"),
  "apt-cache": () => "read",
  dpkg: (args) => (args.some((arg) => /^-([lLsSp]|-list|-listfiles|-status|-search|-print-avail|-get-selections|-audit|-compare-versions)$/.test(arg)) ? "read" : "write"),
  "dpkg-query": () => "read",
  rpm: (args) => (args.some((arg) => /^-[a-zA-Z]*q|^--(query|verify)/.test(arg) || /^-[a-zA-Z]*V/.test(arg)) && !args.some((arg) => /^-[a-zA-Z]*[iUeF]|^--(install|upgrade|erase|freshen)/.test(arg)) ? "read" : "write"),
  yum: packageQuery, dnf: packageQuery, zypper: packageQuery,
  apk: (args) => (/^(info|list|search|policy|dot|stats|version)$/.test(firstWord(args)) ? "read" : "write"),
  pacman: (args) => (args.some((arg) => /^-(Q|Ss|Si|Sl|Sg|F)/.test(arg)) ? "read" : "write"),
  snap: (args) => (/^(list|info|find|services|changes|version|connections)$/.test(firstWord(args)) ? "read" : "write"),
  pip: pipLevel, pip3: pipLevel,
  npm: nodePackageLevel, pnpm: nodePackageLevel, yarn: nodePackageLevel,
  node: versionOnly, python: versionOnly, python3: versionOnly, java: versionOnly, go: (args) => (/^(version|env|list)$/.test(firstWord(args)) ? "read" : "write"),
  php: versionOnly, ruby: versionOnly, perl: versionOnly,
  nginx: (args) => (args.length && args.every((arg) => /^-(t|T|v|V|q|c|p|g)$/.test(arg) || !arg.startsWith("-")) && args.some((arg) => /^-(t|T|v|V)$/.test(arg)) ? "read" : "write"),
  apachectl: apacheLevel, apache2ctl: apacheLevel, httpd: (args) => (args.some((arg) => /^-(t|v|V|S|M|l|L)$/.test(arg)) ? "read" : "write"),
  openssl: (args) => (/^(x509|s_client|version|verify|crl|req|rsa|ec|pkey|asn1parse|ciphers|list|dgst|speed|errstr|sess_id)$/.test(firstWord(args)) && !args.some((arg) => arg === "-out" || arg === "-new" || arg === "-newkey") ? "read" : "write"),
  "ssh-keygen": (args) => (args.some((arg) => /^-[a-zA-Z]*[lFBy]$/.test(arg)) && !args.some((arg) => /^-[a-zA-Z]*R$/.test(arg)) ? "read" : "write"),
  timedatectl: ctlStatus, hostnamectl: ctlStatus, localectl: ctlStatus, networkctl: ctlStatus, resolvectl: ctlStatus,
  loginctl: (args) => (!args.length || /^(list-|show|session-status|user-status|seat-status)/.test(firstWord(args)) ? "read" : "write"),
  "firewall-cmd": (args) => (args.length && args.every((arg) => /^--(list|get|query|state|info)/.test(arg) || /^--zone=/.test(arg) || arg === "--permanent") ? "read" : "write"),
  ufw: (args) => (/^(status|show|app)$/.test(firstWord(args)) ? "read" : /^(enable|reset|default)$/.test(firstWord(args)) ? "danger" : "write"),
  iptables: firewallLevel, ip6tables: firewallLevel,
  nft: (args) => (/^(list)$/.test(firstWord(args)) || (args[0] === "-a" && args[1] === "list") ? "read" : args.join(" ").includes("flush ruleset") ? "danger" : "write"),
  fdisk: diskTool, sfdisk: diskTool, parted: diskTool, gdisk: diskTool,
  history: (args) => (args.some((arg) => /^-[cdawrn]/.test(arg)) ? "write" : "read"),
  alias: (args) => (args.some((arg) => arg.includes("=")) ? "write" : "read"),
  set: (args) => (args.length ? "write" : "read"),
  declare: (args) => (args.some((arg) => arg.includes("=")) ? "write" : "read"),
  export: (args) => (args.length && !(args.length === 1 && args[0] === "-p") ? "write" : "read"),
  env: (args) => (args.length ? "write" : "read"),
  curl: curlLevel,
  wget: (args) => (args.some((arg) => arg === "--spider" || /^-[a-zA-Z]*O-$/.test(arg) || arg === "--output-document=-") || hasPair(args, "-O", "-") || hasPair(args, "--output-document", "-") ? "read" : "write"),
  nc: netcatLevel, ncat: netcatLevel,
  telnet: () => "read",
  mysql: (args) => sqlClientLevel(args, ["-e", "--execute"]),
  psql: (args) => sqlClientLevel(args, ["-c", "--command"]),
  "redis-cli": redisLevel,
  sqlite3: (args) => (args.length >= 2 && /^\s*(select|pragma|\.schema|\.tables|explain)\b/i.test(args[args.length - 1]) ? "read" : "write"),
  mongo: () => "write", mongosh: () => "write",
  ssh: () => "write",
  kill: killLevel, pkill: killLevel, killall: killLevel,
  smartctl: (args) => (args.some((arg) => /^-(t|s|o|S|X)$|^--(test|smart|offlineauto|saveauto|abort)/.test(arg)) ? "write" : "read"),
  dmidecode: () => "read",
  xargs: () => "read", // xargs 本身无副作用：实际命令在 classifySegment 中单独展开
  watch: () => "read", // 同上
};

// 需要用户交互、会让 AI 一直等到超时的程序：拒绝并提示改用非交互写法。
const INTERACTIVE_HINTS = {
  vi: "用 cat / sed -n 查看，用 sed -i 或 tee 修改文件",
  vim: "用 cat / sed -n 查看，用 sed -i 或 tee 修改文件",
  nvim: "用 cat / sed -n 查看，用 sed -i 或 tee 修改文件",
  nano: "用 cat / sed -n 查看，用 sed -i 或 tee 修改文件",
  emacs: "用 cat / sed -n 查看，用 sed -i 或 tee 修改文件",
  less: "改用 cat、head 或 tail",
  more: "改用 cat、head 或 tail",
  most: "改用 cat、head 或 tail",
  man: "改用 `man <命令> | col -b | head -n 200` 或 `<命令> --help`",
  info: "改用 `<命令> --help`",
  htop: "改用 `top -b -n 1 | head -n 40` 或 `ps aux --sort=-%cpu | head`",
  atop: "改用 `top -b -n 1 | head -n 40`",
  btop: "改用 `top -b -n 1 | head -n 40`",
  glances: "改用 `top -b -n 1 | head -n 40`",
  iftop: "改用 `ss -tunap` 或 `ip -s link`",
  nload: "改用 `ip -s link`",
  mc: "改用 ls / cp / mv",
  tmux: "不要在 AI 命令里打开终端复用器",
  screen: "不要在 AI 命令里打开终端复用器",
  ssh: "不要在终端里再嵌套 SSH 会话",
  su: "不要在 AI 命令里切换用户；需要 root 权限时直接用 sudo <命令>",
  mongo: "改用 `mongosh --quiet --eval '<脚本>'`",
};

const SENSITIVE_PATTERNS = [
  /(^|\/)\/?etc\/(g?shadow-?|sudoers(\.d\/.*)?|security\/opasswd)$/,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(_sk)?$/,
  /(^|\/)\.ssh\/(?!.*\.pub$)(?!known_hosts)(?!config$)(?!authorized_keys)[^/]+$/,
  /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|gpg|asc)$/i,
  /(^|\/)\.env(\.[\w.-]+)?$/,
  /(^|\/)\.(netrc|pgpass|my\.cnf|git-credentials|npmrc|pypirc|dockercfg|s3cfg|boto|htpasswd)$/,
  /(^|\/)\.aws\/credentials$/,
  /(^|\/)\.kube\/config$/,
  /(^|\/)\.docker\/config\.json$/,
  /(^|\/)\.config\/gcloud\//,
  /(^|\/)\.(bash|zsh|mysql|psql|python|node_repl|lesshst|redis)_?history$/,
  /^\/proc\/[^/]+\/environ$/,
  /(^|\/)(credentials|secrets?)(\.(json|ya?ml|toml|ini|txt|conf))?$/i,
  /(^|\/)wp-config\.php$/,
  /(^|\/)master\.key$/,
];

// 关键系统目录：rm -rf / chmod -R / mv 作用于它们视为高危。
const CRITICAL_PATHS = /^(\/|\/\*|~|~\/|~\/\*|\$HOME\/?|\$\{HOME\}\/?|\.|\.\/|\.\/\*|\*|\.\.\/?|\/(etc|usr|var|boot|bin|sbin|lib|lib32|lib64|home|root|opt|srv|sys|proc|dev|run|snap|mnt|media|data)\/?\*?)$/;

function awkLevel(args) {
  const program = args.find((arg) => !arg.startsWith("-")) || "";
  return /system\s*\(|\|\s*"|print[^;}]*>\s*"|printf[^;}]*>\s*"|getline\s*</.test(program) ? "write" : "read";
}

function firstWord(args) {
  return args.find((arg) => !arg.startsWith("-")) || "";
}

function hasPair(args, flag, value) {
  const index = args.indexOf(flag);
  return index >= 0 && args[index + 1] === value;
}

function ipLevel(args) {
  const words = args.filter((arg) => !arg.startsWith("-"));
  if (words.length <= 1) return "read";
  return words.some((word) => /^(add|del|delete|change|replace|set|flush|append|prepend|link-netns|up|down|exec)$/.test(word)) ? "write" : "read";
}

function systemctlLevel(args) {
  const verb = firstWord(args);
  if (!verb || /^(status|show|cat|list-units|list-unit-files|list-sockets|list-timers|list-jobs|list-dependencies|list-machines|is-active|is-enabled|is-failed|is-system-running|get-default|show-environment|help)$/.test(verb)) return "read";
  if (/^(reboot|poweroff|halt|kexec|emergency|rescue|suspend|hibernate|hybrid-sleep|soft-reboot|isolate|default)$/.test(verb)) return "danger";
  const units = args.filter((arg) => !arg.startsWith("-")).slice(1);
  if (/^(stop|disable|mask|kill)$/.test(verb) && units.some((unit) => /^(ssh|sshd|openssh-server|systemd-networkd|network|networking|NetworkManager)(\.service|\.socket)?$/.test(unit))) return "danger";
  return "write";
}

function serviceLevel(name, verb) {
  if (!name || name === "--status-all" || /^(status)$/.test(verb)) return "read";
  if (/^(ssh|sshd|network|networking)$/.test(name) && /^(stop)$/.test(verb)) return "danger";
  return "write";
}

function containerLevel(args) {
  const words = args.filter((arg) => !arg.startsWith("-"));
  const [verb = "", sub = ""] = words;
  if (/^(ps|images|logs|inspect|stats|version|info|top|port|diff|history|events|search)$/.test(verb)) return "read";
  if (/^(container|image|network|volume|node|service|stack|secret|config|context|plugin|buildx)$/.test(verb) && /^(ls|list|inspect|ps|logs|history|top|port|diff|stats)$/.test(sub)) return "read";
  if (verb === "compose" && /^(ps|logs|config|top|images|ls|version|port|events)$/.test(sub)) return "read";
  if (verb === "system" && /^(df|info|events)$/.test(sub)) return "read";
  if (verb === "system" && sub === "prune" && args.some((arg) => arg === "-a" || arg === "--all" || arg === "--volumes")) return "danger";
  if (verb === "volume" && sub === "prune") return "danger";
  return "write";
}

function kubectlLevel(args) {
  const words = args.filter((arg) => !arg.startsWith("-"));
  const [verb = "", sub = ""] = words;
  if (/^(get|describe|logs|top|explain|version|cluster-info|api-resources|api-versions|events|diff)$/.test(verb)) return "read";
  if (verb === "config" && /^(view|get-contexts|current-context|get-clusters|get-users)$/.test(sub)) return "read";
  if (verb === "auth" && sub === "can-i") return "read";
  if (verb === "rollout" && /^(status|history)$/.test(sub)) return "read";
  if (verb === "delete" && (/^(ns|namespace|namespaces|node|nodes|pv|persistentvolume|persistentvolumes|crd|customresourcedefinition)$/.test(sub) || args.includes("--all") || args.includes("-A") || args.includes("--all-namespaces"))) return "danger";
  return "write";
}

function gitLevel(args) {
  const words = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "-C" || arg === "-c" || arg === "--git-dir" || arg === "--work-tree") { index += 1; continue; }
    if (!arg.startsWith("-")) words.push(arg);
  }
  const verb = words[0] || "";
  const rest = args.slice(args.indexOf(verb) + 1);
  if (!verb || /^(status|log|diff|show|rev-parse|describe|ls-files|ls-tree|ls-remote|blame|shortlog|reflog|grep|cat-file|show-ref|for-each-ref|name-rev|whatchanged|count-objects|fsck|version|help|var|check-ignore|merge-base|cherry)$/.test(verb)) return "read";
  if (verb === "branch" && rest.every((arg) => /^(-a|-r|-v|-vv|--all|--remotes|--list|-l|--show-current|--merged|--no-merged|--contains|--sort=.*|--format=.*)$/.test(arg))) return "read";
  if (verb === "tag" && rest.every((arg) => /^(-l|--list|-n\d*|--contains|--sort=.*|--points-at)$/.test(arg) || !arg.startsWith("-")) && (rest.length === 0 || rest.some((arg) => arg === "-l" || arg === "--list"))) return "read";
  if (verb === "remote" && rest.every((arg) => /^(-v|--verbose|show|get-url)$/.test(arg) || !arg.startsWith("-")) && (rest.length === 0 || /^(-v|--verbose|show|get-url)$/.test(rest[0]))) return "read";
  if (verb === "stash" && /^(list|show)$/.test(rest[0] || "")) return "read";
  if (verb === "config" && rest.some((arg) => /^(--get|--get-all|--get-regexp|--list|-l)$/.test(arg))) return "read";
  if (verb === "push" && rest.some((arg) => /^(-f|--force|--force-with-lease|--mirror|--delete)$/.test(arg) || arg.startsWith("+") || arg.startsWith(":"))) return "danger";
  return "write";
}

function packageQuery(args) {
  return /^(list|info|search|provides|whatprovides|repolist|deplist|check-update|history|repoquery|se|if|lr|pa|packages|patterns|patches)$/.test(firstWord(args)) ? "read" : "write";
}

function pipLevel(args) {
  return /^(list|show|freeze|check|search|index|debug|config|inspect|help|--version|-V)$/.test(args[0] || "") || args[0] === "--version" ? "read" : "write";
}

function nodePackageLevel(args) {
  return /^(ls|list|ll|la|view|info|show|outdated|why|explain|config|help|bin|prefix|root|search|doctor|audit|--version|-v)$/.test(args[0] || "") && !(args[0] === "audit" && args.includes("fix")) && !(args[0] === "config" && /^(set|delete|edit)$/.test(args[1] || "")) ? "read" : "write";
}

function versionOnly(args) {
  return args.length && args.every((arg) => /^(-v|-V|--version|-version|version)$/.test(arg)) ? "read" : "write";
}

function apacheLevel(args) {
  return args.some((arg) => /^(-t|-S|-M|-v|-V|configtest|status|fullstatus|-l|-L)$/.test(arg)) ? "read" : "write";
}

function ctlStatus(args) {
  return !args.length || /^(status|show|list|list-timezones|list-locales|list-keymaps|query|dns|domain|statistics|lldp)$/.test(firstWord(args)) ? "read" : "write";
}

function firewallLevel(args) {
  if (args.some((arg) => /^-[a-zA-Z]*F$|^--flush$/.test(arg))) return "danger";
  const policy = args.findIndex((arg) => arg === "-P" || arg === "--policy");
  if (policy >= 0 && /^(DROP|REJECT)$/i.test(args[policy + 2] || "")) return "danger";
  if (args.some((arg) => /^-[a-zA-Z]*[ACDIRNXZEP]$|^--(append|check|delete|insert|replace|new-chain|delete-chain|zero|rename-chain|policy)$/.test(arg))) return "write";
  return "read";
}

function diskTool(args) {
  return args.some((arg) => arg === "-l" || arg === "--list" || arg === "-s" || arg === "--show") || (args.includes("print")) ? "read" : "danger";
}

function curlLevel(args) {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (/^(-o|--output|-O|--remote-name|--remote-name-all|-T|--upload-file|-c|--cookie-jar|-D|--dump-header|--create-dirs)$/.test(arg) || /^-[a-zA-Z]*[oOT]/.test(arg) && !arg.startsWith("--")) {
      if ((arg === "-o" || arg === "--output") && args[index + 1] === "/dev/null") { index += 1; continue; }
      if (arg === "-D" && args[index + 1] === "-") { index += 1; continue; }
      return "write";
    }
    if (/^(-X|--request)$/.test(arg) && !/^(GET|HEAD|OPTIONS)$/i.test(args[index + 1] || "")) return "write";
    if (/^-X(?!GET|HEAD|OPTIONS)/i.test(arg) && arg.length > 2) return "write";
    if (/^(-d|--data|--data-raw|--data-binary|--data-urlencode|--json|-F|--form|--form-string)$/.test(arg) || /^--data/.test(arg)) return "write";
  }
  return "read";
}

function netcatLevel(args) {
  return args.some((arg) => /^-[a-zA-Z]*z/.test(arg)) && !args.some((arg) => /^-[a-zA-Z]*[le]/.test(arg)) ? "read" : "write";
}

function sqlClientLevel(args, flags) {
  const index = args.findIndex((arg) => flags.includes(arg) || flags.some((flag) => flag.startsWith("--") && arg.startsWith(`${flag}=`)));
  if (index < 0) return "write";
  const statement = args[index].includes("=") ? args[index].slice(args[index].indexOf("=") + 1) : args[index + 1] || "";
  if (/\b(drop\s+(database|schema|table)|truncate\s+table)\b/i.test(statement)) return "danger";
  return /^\s*(select|show|describe|desc|explain|\\d|\\l|\\dt|\\du|\\conninfo|with\s+\w+\s+as\s*\(\s*select)\b/i.test(statement) && !/;\s*\S/.test(statement.replace(/;\s*$/, "")) ? "read" : "write";
}

function redisLevel(args) {
  const words = [];
  for (let index = 0; index < args.length; index += 1) {
    if (/^-(h|p|a|n|u|-user|-pass|-tls|-cacert)$/.test(args[index])) { index += 1; continue; }
    if (!args[index].startsWith("-")) words.push(args[index]);
  }
  const verb = (words[0] || "").toLowerCase();
  if (!verb) return "write";
  if (/^(flushall|flushdb|shutdown|debug)$/.test(verb)) return "danger";
  return /^(get|mget|keys|scan|info|ping|ttl|pttl|type|exists|strlen|llen|lrange|smembers|scard|sismember|hget|hgetall|hkeys|hvals|hlen|zrange|zcard|zscore|dbsize|memory|slowlog|client|config|time|lastsave|monitor|xlen|xrange|xinfo)$/.test(verb) && !(verb === "config" && /^set$/i.test(words[1] || "")) && !(verb === "client" && /^kill$/i.test(words[1] || "")) ? "read" : "write";
}

function killLevel(args) {
  // kill -9 -1：向所有进程发信号；kill 1 / pkill sshd：杀掉 init 或 SSH 服务会让连接中断。
  if (args.length >= 2 && args[args.length - 1] === "-1") return "danger";
  const targets = args.filter((arg) => !arg.startsWith("-"));
  if (targets.some((target) => target === "1" || /^(sshd|systemd|init)$/.test(target))) return "danger";
  return "write";
}

// ---------------------------------------------------------------------------
// 词法：拆出简单命令，同时记录重定向、命令替换与子 shell。
// ---------------------------------------------------------------------------

const OPERATORS = ["&&", "||", ";;", "|&", ";", "|", "&", "\n", "(", ")"];

/**
 * 把命令行切成 token：{ type: "word", value } / { type: "op", value } / { type: "redirect", op, target }。
 * 命令替换 $(...) / `...` / <(...) 的内容收集到 substitutions，单独递归分级。
 */
function tokenize(input) {
  const tokens = [];
  const substitutions = [];
  const text = String(input || "");
  let index = 0;
  let word = "";
  let inWord = false;
  const pushWord = () => {
    if (inWord) tokens.push({ type: "word", value: word });
    word = "";
    inWord = false;
  };
  const readBalanced = (start, open, close) => {
    let depth = 1;
    let cursor = start;
    while (cursor < text.length && depth > 0) {
      const char = text[cursor];
      if (char === "\\") { cursor += 2; continue; }
      if (char === "'") { const end = text.indexOf("'", cursor + 1); cursor = end < 0 ? text.length : end + 1; continue; }
      if (char === open) depth += 1;
      else if (char === close) depth -= 1;
      cursor += 1;
    }
    return { inner: text.slice(start, Math.max(start, cursor - 1)), end: cursor };
  };
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      if (text[index + 1] === "\n") { index += 2; continue; }
      word += text[index + 1] || "";
      inWord = true;
      index += 2;
      continue;
    }
    if (char === "'") {
      const end = text.indexOf("'", index + 1);
      word += text.slice(index + 1, end < 0 ? text.length : end);
      inWord = true;
      index = end < 0 ? text.length : end + 1;
      continue;
    }
    if (char === "$" && text[index + 1] === "'") {
      let cursor = index + 2;
      while (cursor < text.length && text[cursor] !== "'") cursor += text[cursor] === "\\" ? 2 : 1;
      word += text.slice(index + 2, cursor);
      inWord = true;
      index = cursor + 1;
      continue;
    }
    if (char === "\"") {
      let cursor = index + 1;
      while (cursor < text.length && text[cursor] !== "\"") {
        if (text[cursor] === "\\") { word += text[cursor + 1] || ""; cursor += 2; continue; }
        if (text[cursor] === "$" && text[cursor + 1] === "(" && text[cursor + 2] !== "(") {
          const { inner, end } = readBalanced(cursor + 2, "(", ")");
          substitutions.push(inner);
          word += "$(…)";
          cursor = end;
          continue;
        }
        if (text[cursor] === "`") {
          const end = text.indexOf("`", cursor + 1);
          substitutions.push(text.slice(cursor + 1, end < 0 ? text.length : end));
          word += "`…`";
          cursor = end < 0 ? text.length : end + 1;
          continue;
        }
        word += text[cursor];
        cursor += 1;
      }
      inWord = true;
      index = cursor + 1;
      continue;
    }
    if (char === "$" && text[index + 1] === "(" && text[index + 2] !== "(") {
      const { inner, end } = readBalanced(index + 2, "(", ")");
      substitutions.push(inner);
      word += "$(…)";
      inWord = true;
      index = end;
      continue;
    }
    if ((char === "<" || char === ">") && text[index + 1] === "(") {
      const { inner, end } = readBalanced(index + 2, "(", ")");
      substitutions.push(inner);
      word += "<(…)";
      inWord = true;
      index = end;
      continue;
    }
    if (char === "`") {
      const end = text.indexOf("`", index + 1);
      substitutions.push(text.slice(index + 1, end < 0 ? text.length : end));
      word += "`…`";
      inWord = true;
      index = end < 0 ? text.length : end + 1;
      continue;
    }
    if (char === "#" && !inWord) {
      const end = text.indexOf("\n", index);
      index = end < 0 ? text.length : end;
      continue;
    }
    // 重定向：[n]>file、>>、&>、>|、<、<<EOF、<<<word、n>&m（当前词全是数字时它就是文件描述符）
    if (char === "<" || char === ">" || (char === "&" && text[index + 1] === ">")) {
      const redirect = /^(&?)(>>|>\||>&|>|<<<|<<-?|<&|<>|<)/.exec(text.slice(index));
      let fd = redirect[1];
      if (inWord && /^\d+$/.test(word)) {
        fd = word;
        word = "";
        inWord = false;
      } else {
        pushWord();
      }
      index += redirect[0].length;
      while (text[index] === " " || text[index] === "\t") index += 1;
      let target = "";
      while (index < text.length && !/[\s;&|()<>]/.test(text[index])) {
        if (text[index] === "'" || text[index] === "\"") {
          const quote = text[index];
          const end = text.indexOf(quote, index + 1);
          target += text.slice(index + 1, end < 0 ? text.length : end);
          index = end < 0 ? text.length : end + 1;
          continue;
        }
        target += text[index];
        index += 1;
      }
      const op = redirect[2];
      if ((op === "<<" || op === "<<-") && target) {
        // here-doc：正文到结束标记为止；标记所在行剩余部分仍按命令继续扫描
        const marker = target;
        const lineEnd = text.indexOf("\n", index);
        const bodyStart = lineEnd < 0 ? text.length : lineEnd + 1;
        let cursor = bodyStart;
        let body = "";
        while (cursor < text.length) {
          const next = text.indexOf("\n", cursor);
          const line = text.slice(cursor, next < 0 ? text.length : next);
          cursor = next < 0 ? text.length : next + 1;
          if ((op === "<<-" ? line.replace(/^\t+/, "") : line) === marker) break;
          body += `${line}\n`;
        }
        tokens.push({ type: "redirect", fd, op, target: marker, heredoc: body });
        const rest = tokenize(text.slice(index, lineEnd < 0 ? text.length : lineEnd));
        tokens.push(...rest.tokens);
        substitutions.push(...rest.substitutions);
        tokens.push({ type: "op", value: "\n" });
        index = cursor;
        continue;
      }
      tokens.push({ type: "redirect", fd, op, target });
      continue;
    }
    const operator = OPERATORS.find((candidate) => text.startsWith(candidate, index));
    if (operator) {
      pushWord();
      tokens.push({ type: "op", value: operator });
      index += operator.length;
      continue;
    }
    if (char === "{" || char === "}") {
      if (!inWord && (text[index + 1] === undefined || /\s/.test(text[index + 1]) || char === "}")) {
        index += 1;
        continue;
      }
    }
    if (/\s/.test(char)) {
      pushWord();
      index += 1;
      continue;
    }
    word += char;
    inWord = true;
    index += 1;
  }
  pushWord();
  return { tokens, substitutions };
}

function splitSegments(tokens) {
  const segments = [];
  let current = { words: [], redirects: [], piped: false };
  for (const token of tokens) {
    if (token.type === "op") {
      if (current.words.length || current.redirects.length) segments.push(current);
      current = { words: [], redirects: [], piped: token.value === "|" || token.value === "|&" };
      continue;
    }
    if (token.type === "redirect") current.redirects.push(token);
    else current.words.push(token.value);
  }
  if (current.words.length || current.redirects.length) segments.push(current);
  return segments;
}

const SHELL_KEYWORDS = new Set(["if", "then", "else", "elif", "fi", "do", "done", "while", "until", "for", "in", "case", "esac", "function", "select", "!", "{", "}", "[[", "]]"]);

function baseName(command) {
  return String(command || "").replace(/^.*\//, "");
}

function isSensitivePath(value) {
  const target = String(value || "").replace(/^["']|["']$/g, "");
  if (!target || target.length > 1024) return false;
  return SENSITIVE_PATTERNS.some((pattern) => pattern.test(target));
}

function redirectTargetLevel(redirect) {
  const { op, target } = redirect;
  if (op === "<" || op === "<<" || op === "<<-" || op === "<<<" || op === "<&") return "read";
  if (op === ">&" && /^(\d+-?|-)$/.test(target)) return "read"; // 2>&1：复制文件描述符
  if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(target)) return "read";
  if (/^\/dev\/(sd|hd|vd|xvd|nvme|mmcblk|md|dm-|disk|mapper|sr|loop)/.test(target)) return "danger";
  if (/^\/(etc\/(passwd|shadow|group|sudoers|fstab|hosts)|boot\/)/.test(target) && op !== ">>") return "danger";
  return "write";
}

function maxLevel(a, b) {
  return LEVEL_RANK[b] > LEVEL_RANK[a] ? b : a;
}

function rmLevel(args) {
  const flags = args.filter((arg) => arg.startsWith("-") && arg !== "--");
  const recursive = flags.some((flag) => /^-[a-zA-Z]*[rR]/.test(flag) || flag === "--recursive");
  const targets = args.filter((arg) => !arg.startsWith("-"));
  if (flags.includes("--no-preserve-root")) return "danger";
  if (recursive && targets.some((target) => CRITICAL_PATHS.test(target))) return "danger";
  return "write";
}

function permissionLevel(args) {
  const recursive = args.some((arg) => /^-[a-zA-Z]*R/.test(arg) || arg === "--recursive");
  const targets = args.filter((arg) => !arg.startsWith("-")).slice(1);
  if (recursive && targets.some((target) => CRITICAL_PATHS.test(target))) return "danger";
  return "write";
}

/** 逐个简单命令分级。返回 { level, sensitive, interactive, key, reasons }。 */
function classifySegment(segment, depth) {
  const result = { level: "read", sensitive: false, interactive: "", key: "", reasons: [] };
  let words = segment.words.slice();
  // for x in …; select x in …; case x in …：这一段只是变量与取值列表，不执行命令
  if (/^(for|select|case)$/.test(words[0] || "")) return result;
  const raise = (level, reason) => {
    result.level = maxLevel(result.level, level);
    if (reason) result.reasons.push(reason);
  };
  // 前导关键字与环境变量赋值
  while (words.length && (SHELL_KEYWORDS.has(words[0]) || /^[A-Za-z_][A-Za-z0-9_]*(\[[^\]]*\])?\+?=/.test(words[0]))) {
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]) && words.length === 1) raise("write", "设置 shell 变量");
    words.shift();
  }
  let elevated = false;
  // 包装命令：sudo / env / timeout / nice …
  for (let guard = 0; guard < 8 && words.length; guard += 1) {
    const name = baseName(words[0]);
    if (name === "sudo" || name === "doas" || name === "su" && words.includes("-c")) {
      elevated = true;
      if (name === "su") {
        const index = words.indexOf("-c");
        return mergeInner(result, classifyCommand(words[index + 1] || "", depth + 1), "以其他用户身份执行");
      }
      words.shift();
      while (words.length && words[0].startsWith("-")) {
        const flag = words.shift();
        if (/^-(u|g|C|D|h|p|r|t|U|T)$/.test(flag)) words.shift();
      }
      continue;
    }
    if (name === "env") {
      const rest = words.slice(1);
      if (!rest.length) break;
      words.shift();
      while (words.length && (words[0].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]))) {
        const flag = words.shift();
        if (/^-(u|C|S)$/.test(flag)) words.shift();
      }
      continue;
    }
    if (name === "timeout") {
      words.shift();
      while (words.length && words[0].startsWith("-")) {
        const flag = words.shift();
        if (/^-(s|k)$/.test(flag)) words.shift();
      }
      words.shift(); // 时长
      continue;
    }
    if (WRAPPERS.has(name)) {
      words.shift();
      while (words.length && words[0].startsWith("-")) {
        const flag = words.shift();
        if (/^-(n|c|p|o|e|i)$/.test(flag) && words.length && !words[0].startsWith("-")) words.shift();
      }
      if (name === "command" && segment.words.includes("-v")) return result;
      continue;
    }
    break;
  }
  for (const redirect of segment.redirects) {
    const level = redirectTargetLevel(redirect);
    if (level !== "read") raise(level, `重定向写入 ${redirect.target}`);
    if (level === "read" && redirect.op === "<" && isSensitivePath(redirect.target)) result.sensitive = true;
  }
  if (!words.length) {
    if (elevated) {
      raise("write", "sudo 提权执行");
      result.interactive = "不要打开 root shell，直接用 sudo <命令>";
    }
    return result;
  }
  const name = baseName(words[0]);
  const args = words.slice(1);
  // sudo 后的只读命令（sudo journalctl、sudo tail 日志）仍算只读；规则键带上 sudo 前缀，单独授权。
  if (elevated) result.reasons.push("sudo 提权执行");
  result.key = commandKey(name, args);
  if (elevated && result.key) result.key = `sudo ${result.key}`;
  for (const arg of args) {
    if (isSensitivePath(arg) || isSensitivePath(arg.replace(/^[^=]*=/, ""))) result.sensitive = true;
  }
  if (name === "printenv" || name === "env" && !args.length || name === "set" && !args.length || name === "declare" && args.includes("-p") || name === "export" && args[0] === "-p") {
    result.sensitive = true;
  }
  if (name === "history" && !args.some((arg) => /^-[cdawrn]/.test(arg))) result.sensitive = true;

  // 交互式程序
  if (INTERACTIVE_HINTS[name]) result.interactive = INTERACTIVE_HINTS[name];
  if (name === "top" && !args.some((arg) => /^-[a-zA-Z]*b/.test(arg))) result.interactive = "改用 `top -b -n 1 | head -n 40`";
  if (name === "iotop" && !args.some((arg) => /^-[a-zA-Z]*b/.test(arg))) result.interactive = "改用 `iotop -b -n 1` 或 `iostat -x 1 2`";
  if ((name === "tail" && args.some((arg) => /^-[a-zA-Z0-9]*[fF]|^--follow/.test(arg))) || (name === "journalctl" && args.some((arg) => /^-[a-zA-Z]*f[a-zA-Z]*$|^--follow$/.test(arg)))) {
    result.interactive = "持续跟随输出不会结束，改用 `tail -n 200` 或 `journalctl -n 200 --no-pager`";
  }
  if (name === "watch") result.interactive = "watch 不会结束，直接执行一次被观察的命令即可";
  if ((name === "ping" || name === "ping6") && !args.some((arg) => /^-[a-zA-Z]*c/.test(arg) || /^-[a-zA-Z]*w/.test(arg))) result.interactive = "ping 需要加 `-c 4` 限制次数";
  if ((name === "mysql" && !args.some((arg) => arg === "-e" || arg.startsWith("--execute"))) ||
      (name === "psql" && !args.some((arg) => arg === "-c" || arg.startsWith("--command") || arg === "-f" || arg === "-l")) ||
      (name === "redis-cli" && classifyRedisInteractive(args)) ||
      (name === "sqlite3" && args.length < 2) ||
      (/^(python3?|node|irb|php|bash|sh|zsh|fish|lua|R)$/.test(name) && !args.length && !segment.redirects.some((redirect) => redirect.op.startsWith("<")) && !segment.piped)) {
    result.interactive = "交互式解释器 / 客户端会一直等待输入，改用一次性执行参数（如 `mysql -e`、`psql -c`、`python3 -c`）";
  }

  // 嵌套 shell：bash -c "…"
  if (/^(bash|sh|zsh|dash|ksh|ash|fish)$/.test(name)) {
    const index = args.indexOf("-c");
    if (index >= 0) return mergeInner(result, classifyCommand(args[index + 1] || "", depth + 1), "");
    if (args.length) raise("write", `执行脚本 ${args.find((arg) => !arg.startsWith("-")) || ""}`.trim());
    return result;
  }
  if (name === "xargs" || name === "watch" || name === "parallel") {
    let index = 0;
    while (index < args.length && args[index].startsWith("-")) {
      if (/^-(n|L|P|I|i|d|E|s|a|n)$/.test(args[index]) || (name === "watch" && /^-(n|d|g)$/.test(args[index]))) index += 1;
      index += 1;
    }
    const inner = args.slice(index);
    if (!inner.length) return result;
    return mergeInner(result, classifySegment({ words: inner, redirects: [], piped: false }, depth + 1), "");
  }
  if (name === "eval" || name === "source" || name === ".") {
    raise("write", `${name} 执行动态内容`);
    return result;
  }

  // 高危模式
  if (name === "rm") raise(rmLevel(args), "删除文件");
  else if (name === "chmod" || name === "chown" || name === "chgrp" || name === "setfacl") raise(permissionLevel(args), "修改权限 / 属主");
  else if (/^mkfs(\..+)?$|^(mke2fs|mkswap|wipefs|mkdosfs|mkntfs|blkdiscard|shred|badblocks)$/.test(name)) raise("danger", "格式化 / 擦除磁盘");
  else if (name === "dd") raise(args.some((arg) => /^of=\/dev\//.test(arg)) ? "danger" : args.some((arg) => arg.startsWith("of=")) ? "write" : "read", "dd 写设备");
  else if (/^(shutdown|reboot|halt|poweroff)$/.test(name)) raise("danger", "关机 / 重启");
  else if ((name === "init" || name === "telinit") && /^[016sS]$/.test(args[0] || "")) raise("danger", "切换运行级别");
  else if (name === "mv" && args.filter((arg) => !arg.startsWith("-")).slice(0, -1).some((target) => CRITICAL_PATHS.test(target))) raise("danger", "移动系统目录");
  else if (/^(userdel|groupdel|deluser|delgroup)$/.test(name)) raise("write", "删除用户 / 组");
  else if (name === "exit" || name === "logout") raise("write", "退出终端会话");
  else if (name === "passwd" && args.some((arg) => /^-[dlS]$|^--(delete|lock)$/.test(arg)) && args.includes("root")) raise("danger", "修改 root 账户");
  else if (name === "truncate" && args.some((arg) => /^-s0?$|^--size=0$/.test(arg))) raise("write", "清空文件");
  else if (ARGUMENT_CHECKS[name]) {
    const level = ARGUMENT_CHECKS[name](args, segment);
    raise(level, level === "read" ? "" : level === "danger" ? `高危操作：${name}` : `${name} 会修改系统状态`);
  } else if (!READ_COMMANDS.has(name)) {
    raise("write", `未识别为只读命令：${name}`);
  }
  if (result.level === "read" && segment.piped && /^(sh|bash|zsh|python3?|perl|ruby|node|php)$/.test(name)) raise("danger", "执行管道传入的脚本");
  return result;
}

function classifyRedisInteractive(args) {
  const positional = [];
  for (let index = 0; index < args.length; index += 1) {
    if (/^-(h|p|a|n|u)$/.test(args[index])) { index += 1; continue; }
    if (!args[index].startsWith("-")) positional.push(args[index]);
  }
  return positional.length === 0;
}

function mergeInner(outer, inner, reason) {
  const merged = { ...outer };
  merged.level = maxLevel(outer.level, inner.level);
  merged.sensitive = outer.sensitive || inner.sensitive;
  merged.interactive = outer.interactive || inner.interactive;
  merged.key = outer.key || inner.key || "";
  merged.reasons = [...outer.reasons, ...(reason ? [reason] : []), ...inner.reasons];
  merged.keys = [...(outer.keys || []), ...(inner.keys || (inner.key ? [inner.key] : []))];
  return merged;
}

// 「始终允许」规则的粒度：多级工具取前两段（systemctl restart、docker compose），其余取命令名。
const SUBCOMMAND_TOOLS = new Set(["systemctl", "service", "docker", "podman", "kubectl", "git", "apt", "apt-get", "yum", "dnf", "zypper", "apk", "snap", "pip", "pip3", "npm", "pnpm", "yarn", "pm2", "supervisorctl", "helm", "brew", "firewall-cmd", "ufw", "nginx", "redis-cli", "composer", "cargo", "go", "make", "ip"]);

// 子命令之前可能出现的「带值选项」：取子命令时连同其值一起跳过。
const VALUE_FLAGS = /^(-C|-c|--git-dir|--work-tree|-n|--namespace|--context|--kubeconfig|-H|--host|-f|--file|-p|--project-name|--env-file|-u|--user)$/;

function commandKey(name, args) {
  if (!name) return "";
  if (!SUBCOMMAND_TOOLS.has(name)) return name;
  let sub = "";
  for (let index = 0; index < args.length; index += 1) {
    if (VALUE_FLAGS.test(args[index])) { index += 1; continue; }
    if (!args[index].startsWith("-")) { sub = args[index]; break; }
  }
  if (!sub) return name;
  if ((name === "docker" || name === "podman") && sub === "compose") {
    const next = args.slice(args.indexOf(sub) + 1).find((arg) => !arg.startsWith("-"));
    return next ? `${name} compose ${next}` : `${name} compose`;
  }
  return `${name} ${sub}`;
}

/**
 * 命令分级。返回：
 *   level       "read" | "write" | "danger"
 *   sensitive   是否读取机密（私钥、shadow、.env、环境变量…）
 *   interactive 非空时为改写建议：命令需要交互或不会自行结束
 *   keys        各简单命令的规则键（用于「始终允许」）
 *   reasons     判定依据（中文，去重）
 */
function classifyCommand(command, depth = 0) {
  const text = String(command || "");
  const result = { level: "read", sensitive: false, interactive: "", keys: [], reasons: [] };
  if (!text.trim()) return result;
  if (depth > 4) return { ...result, level: "write", reasons: ["嵌套层级过深"] };
  if (/:\s*\(\s*\)\s*\{[^}]*:\s*\|\s*:\s*&/.test(text) || /\b(\w+)\s*\(\s*\)\s*\{\s*\1\s*\|\s*\1\s*&/.test(text)) {
    return { ...result, level: "danger", reasons: ["fork 炸弹"] };
  }
  if (/\b(curl|wget|fetch)\b[^|;&]*\|\s*(sudo\s+)?(ba|z|da|k)?sh\b/.test(text) || /\b(curl|wget)\b[^|;&]*\|\s*(sudo\s+)?(python3?|perl|ruby|node)\b/.test(text)) {
    result.level = "danger";
    result.reasons.push("执行从网络下载的脚本");
  }
  const { tokens, substitutions } = tokenize(text);
  const segments = splitSegments(tokens);
  for (const segment of segments) {
    const part = classifySegment(segment, depth);
    result.level = maxLevel(result.level, part.level);
    result.sensitive = result.sensitive || part.sensitive;
    result.interactive = result.interactive || part.interactive;
    if (part.keys) result.keys.push(...part.keys);
    else if (part.key && part.level !== "read") result.keys.push(part.key);
    result.reasons.push(...part.reasons);
    for (const redirect of segment.redirects) {
      if (redirect.heredoc && /^(sh|bash|zsh|python3?|perl|ruby|node|mysql|psql)$/.test(baseName(segment.words[0] || ""))) {
        const inner = classifyCommand(redirect.heredoc, depth + 1);
        result.level = maxLevel(result.level, baseName(segment.words[0]) === "mysql" || baseName(segment.words[0]) === "psql" ? maxLevel("write", inner.level) : inner.level);
      }
    }
  }
  for (const inner of substitutions) {
    const part = classifyCommand(inner, depth + 1);
    result.level = maxLevel(result.level, part.level);
    result.sensitive = result.sensitive || part.sensitive;
    result.keys.push(...part.keys);
    result.reasons.push(...part.reasons);
  }
  result.keys = [...new Set(result.keys.filter(Boolean))];
  result.reasons = [...new Set(result.reasons.filter(Boolean))];
  return result;
}

function normalizeMode(mode) {
  return MODES.includes(mode) ? mode : DEFAULT_MODE;
}

/**
 * 按模式与会话规则决定：{ action: "allow" | "ask" | "deny", reason }。
 * rules：用户点过「始终允许」的规则键集合（只放行 write 级，高危永远询问）。
 */
function decide(mode, classification, rules = new Set()) {
  const current = normalizeMode(mode);
  const { level, sensitive } = classification;
  const ruleCovered = level === "write" && classification.keys.length > 0 && classification.keys.every((key) => rules.has(key));
  if (current === "readonly") {
    if (level !== "read") return { action: "deny", reason: "当前为只读模式，修改类命令已被拒绝" };
    return sensitive ? { action: "ask", reason: "读取机密信息需要确认" } : { action: "allow", reason: "只读命令" };
  }
  if (level === "danger") return { action: "ask", reason: "高危命令需要确认" };
  if (current === "ask") return { action: "ask", reason: "每次询问模式" };
  if (sensitive) return { action: "ask", reason: "读取机密信息需要确认" };
  if (level === "read") return { action: "allow", reason: "只读命令" };
  if (current === "full") return { action: "allow", reason: "全部权限模式" };
  if (ruleCovered) return { action: "allow", reason: "已设为始终允许" };
  return { action: "ask", reason: "修改类命令需要确认" };
}

module.exports = {
  DEFAULT_MODE,
  MODES,
  MODE_LABELS,
  classifyCommand,
  commandKey,
  decide,
  isSensitivePath,
  normalizeMode,
  tokenize,
};
