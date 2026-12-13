/**
 * Command risk analysis.
 *
 * This is intentionally conservative: anything unknown is at least medium risk,
 * and only commands that are provably read-only can be auto-approved when the
 * user enables that setting. The risk score is advisory for the UI; the approval
 * gate is enforced by the engine regardless of score.
 */

const LEVEL_SCORE = { low: 10, medium: 40, high: 70, critical: 95 };

const PATTERNS = [
  // Critical: disk, boot, firmware, mass destruction.
  { level: 'critical', tag: 'disk', re: /\bdiskpart(?:\.exe)?\b/i, reason: 'Launches the disk partition tool' },
  { level: 'critical', tag: 'disk', re: /\bformat(?:\.com)?\s+[a-z]:/i, reason: 'Formats a volume' },
  { level: 'critical', tag: 'disk', re: /\bformat-volume\b/i, reason: 'Formats a volume' },
  { level: 'critical', tag: 'disk', re: /\b(?:clear|initialize|clean)-disk\b/i, reason: 'Initializes or wipes a disk' },
  { level: 'critical', tag: 'disk', re: /\b(?:new|remove|resize)-partition\b/i, reason: 'Changes disk partitions' },
  { level: 'critical', tag: 'disk', re: /\bcipher(?:\.exe)?\s+\/w\b/i, reason: 'Wipes free space' },
  { level: 'critical', tag: 'system', re: /\b(?:bcdedit|bootrec|bcdboot)\b/i, reason: 'Changes boot configuration' },
  { level: 'critical', tag: 'system', re: /\bvssadmin\s+delete\b/i, reason: 'Deletes shadow copies' },
  { level: 'critical', tag: 'system', re: /\bwbadmin\s+delete\b/i, reason: 'Deletes Windows backups' },
  { level: 'critical', tag: 'system', re: /\b(?:shutdown|stop-computer|restart-computer)\b/i, reason: 'Shuts down or restarts the PC' },
  { level: 'critical', tag: 'system', re: /\bremove-item\b[^\n]*(?:c:\\windows|%windir%|system32|program files)/i, reason: 'Deletes Windows system files' },
  { level: 'critical', tag: 'system', re: /\b(?:del|erase|rd|rmdir)(?:\.exe)?\b[^\n]*(?:c:\\windows(?:\\|$)|%windir%|system32|program files)/i, reason: 'Targets Windows system files or directories for deletion' },
  { level: 'critical', tag: 'system', re: /\breg(?:\.exe)?\s+delete\s+[^\n]*hklm/i, reason: 'Deletes machine-wide registry keys' },
  { level: 'critical', tag: 'security', re: /\b(?:set-mppreference|add-mppreference|remove-mppreference)\b/i, reason: 'Changes Microsoft Defender settings' },
  { level: 'critical', tag: 'security', re: /\bnetsh\s+(?:advfirewall|firewall)\b/i, reason: 'Changes the Windows firewall' },
  { level: 'critical', tag: 'security', re: /\b(?:iex|invoke-expression)\b/i, reason: 'Executes dynamically generated code' },
  { level: 'critical', tag: 'download', re: /\b(?:downloadstring|downloadfile|invoke-webrequest|iwr|curl|wget)\b[^\n|]*\|\s*(?:iex|invoke-expression|bash|sh|powershell)/i, reason: 'Downloads and executes remote code' },
  { level: 'critical', tag: 'system', re: /\b(?:takeown|icacls)\b[^\n]*(?:c:\\windows|%windir%|system32)/i, reason: 'Changes ownership or ACLs on system files' },
  { level: 'critical', tag: 'disk', re: /\b(?:chkdsk|defrag)\b[^\n]*\/[fr]/i, reason: 'Modifies a disk' },
  // PowerShell accepts unambiguous prefixes of -EncodedCommand, even when the
  // payload is malformed or too short to execute successfully.
  { level: 'critical', tag: 'security', re: /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*?\s-{1,2}(?:e|ec|en|enc|enco|encodedcommand)\b/i, reason: 'Attempts to run a base64-encoded command' },
  { level: 'critical', tag: 'security', re: /\s-{1,2}(?:en|enc|enco|encodedcommand)\b/i, reason: 'Attempts to run a base64-encoded command' },
  { level: 'critical', tag: 'security', re: /\bfrombase64string\b|\bbase64\s*-d\b/i, reason: 'Decodes hidden code' },
  { level: 'critical', tag: 'security', re: /\b(?:mimikatz|sekurlsa|lsass(?:\.exe)?|procdump[^\n]*lsass|ntds\.dit|reg\s+save[^\n]*hklm\\(?:sam|system|security))\b/i, reason: 'Attempts to access credentials' },
  { level: 'critical', tag: 'security', re: /\b(?:wevtutil\s+cl|clear-eventlog|clear-event-log)\b/i, reason: 'Clears Windows event logs' },
  { level: 'critical', tag: 'security', re: /\b(?:vssadmin|wbadmin)\b[^\n]*(?:delete|resize)\b/i, reason: 'Deletes backups or shadow copies' },
  { level: 'critical', tag: 'security', re: /\b(?:disable|set)-(?:windowsoptionalfeature|windowsfeature)\b/i, reason: 'Disables Windows features' },
  { level: 'critical', tag: 'security', re: /\b(?:slmgr(?:\.vbs)?|reagentc)\b/i, reason: 'Changes Windows activation or recovery' },
  { level: 'critical', tag: 'delete', re: /\b(?:remove-item|rm|del|erase|rd|rmdir)\b[^\n]*(?:-recurse[^\n]*-force|-rf|-fr|\/s)\b[^\n]*(?:[a-z]:\\\s*$|[a-z]:\\(\*|\.)|\$env:(?:systemroot|windir|programfiles))/i, reason: 'Mass-deletes a drive or system folder' },
  { level: 'critical', tag: 'delete', re: /^(?:rm\s+-rf\s+\/(?:\s|$)|\s*:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:)/i, reason: 'Destructive shell command' },
  { level: 'critical', tag: 'system', re: /\b(?:fsutil)\b[^\n]*(?:deletejournal|setzerodata|usn)\b/i, reason: 'Modifies filesystem internals' },
  { level: 'critical', tag: 'privilege', re: /\b(?:psexec|paexec)\b/i, reason: 'Runs code on another machine or session' },

  // Critical (POSIX): disks, boot, firmware, and whole-system destruction.
  { level: 'critical', tag: 'disk', re: /\bmkfs(?:\.\w+)?\b|\bwipefs\b/i, reason: 'Creates a filesystem or wipes signatures on a device' },
  { level: 'critical', tag: 'disk', re: /\b(?:fdisk|sfdisk|cfdisk|gdisk|sgdisk|parted)\b(?![^\n]*\s-l\b)/i, reason: 'Edits disk partitions' },
  { level: 'critical', tag: 'disk', re: /\bdd\b[^\n]*\bof=\/dev\//i, reason: 'Writes raw data to a device' },
  { level: 'critical', tag: 'disk', re: />\s*\/dev\/(?:sd|hd|vd|xvd|nvme|mmcblk|disk)/i, reason: 'Writes raw data to a disk device' },
  { level: 'critical', tag: 'disk', re: /\bshred\b[^\n]*\/dev\//i, reason: 'Destroys data on a device' },
  { level: 'critical', tag: 'delete', re: /--no-preserve-root\b/i, reason: 'Disables the safeguard against deleting the filesystem root' },
  {
    level: 'critical',
    tag: 'delete',
    re: new RegExp(
      '(?:^|[\\s;&|(])rm\\s+(?:[^\\n;&|]*\\s)?(?:-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)\\s+(?:[^\\n;&|]*\\s)?' +
        '(?:\\/\\*?|~\\/?\\*?|\\$\\{?HOME\\}?\\/?\\*?|"\\$HOME"\\/?\\*?|\\/(?:etc|usr|var|boot|bin|sbin|lib|lib32|lib64|opt|home|root|dev|sys|proc|srv)\\/?\\*?)' +
        '(?=[\\s"\';&|)]|$)',
    ),
    reason: 'Recursively deletes the filesystem root, a home folder, or a system directory',
  },
  { level: 'critical', tag: 'system', re: /\b(?:chmod|chown|chgrp)\s+(?:[^\n;&|]*\s)?-[a-zA-Z]*R[a-zA-Z]*\s+(?:[^\n;&|]*\s)?\/(?=\s|$|\*)/, reason: 'Recursively changes ownership or permissions from the filesystem root' },
  { level: 'critical', tag: 'delete', re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;?\s*:/, reason: 'Fork bomb' },
  { level: 'critical', tag: 'system', re: /(?:^|[;&|(]\s*|\bsudo\s+(?:-\S+\s+)*)(?:reboot|poweroff|halt)\b|\b(?:init|telinit)\s+[06]\b|\bsystemctl\s+(?:poweroff|reboot|halt|kexec)\b/i, reason: 'Shuts down or restarts the machine' },
  { level: 'critical', tag: 'security', re: /\b(?:iptables|ip6tables|nft)\b[^\n]*(?:\s-F\b|--flush\b|\bflush\s+ruleset\b)|\bufw\s+(?:disable|reset)\b/i, reason: 'Flushes or disables the firewall' },
  {
    level: 'critical',
    tag: 'download',
    re: /\b(?:curl|wget|fetch)\b[^\n|]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:ba|z|da|k|fi)?sh\b|\b(?:curl|wget|fetch)\b[^\n|]*\|\s*(?:sudo\s+(?:-\S+\s+)*)?(?:python[0-9.]*|perl|ruby|node|php)\b/i,
    reason: 'Downloads and executes remote code',
  },
  { level: 'critical', tag: 'download', re: /\b(?:ba|z|da|k)?sh\s+-c\s+["']?(?:\$\(|`)\s*(?:curl|wget)\b|\b(?:(?:ba|z|da|k)?sh|source|\.)\s+<\(\s*(?:curl|wget)\b/i, reason: 'Downloads and executes remote code' },
  { level: 'critical', tag: 'security', re: /(?:>|\btee\b)[^\n]*\/etc\/(?:passwd|shadow|sudoers|ssh\/sshd_config)\b/i, reason: 'Overwrites a core account or SSH configuration file' },

  // High: destructive, privileged, or persistent changes.
  { level: 'high', tag: 'delete', re: /\bremove-item\b/i, reason: 'Removes files or folders' },
  { level: 'high', tag: 'delete', re: /\b(?:rm|del|erase|rmdir|rd)(?:\.exe)?\b\s+(?:[^\n]*\s)?(?:\/[a-z]*[fsq]|-r|-f|--recursive|--force)/i, reason: 'Force-deletes files or folders' },
  { level: 'high', tag: 'delete', re: /\b(?:rm|rmdir|rd)(?:\.exe)?\s+-[a-z]*r[a-z]*/i, reason: 'Recursively deletes files or folders' },
  { level: 'high', tag: 'delete', re: /\bgit\s+(?:reset\s+--hard|clean\s+-[a-z]*f)/i, reason: 'Discards uncommitted work' },
  { level: 'high', tag: 'delete', re: /\bfind\b[^\n]*\s-(?:exec|execdir|ok|okdir|delete)\b/i, reason: 'Runs commands or deletes files through find' },
  { level: 'high', tag: 'registry', re: /\breg(?:\.exe)?\s+(?:add|delete|import|load)\b/i, reason: 'Changes the registry' },
  { level: 'high', tag: 'service', re: /\bsc(?:\.exe)?\s+(?:create|config|delete|stop|start|pause|continue)\b/i, reason: 'Changes a Windows service' },
  { level: 'high', tag: 'service', re: /\b(?:schtasks|at)(?:\.exe)?\s+\/(?:create|delete|change|run)\b/i, reason: 'Changes scheduled tasks' },
  { level: 'high', tag: 'process', re: /\b(?:taskkill|stop-process|kill)(?:\.exe)?\b/i, reason: 'Terminates processes' },
  { level: 'high', tag: 'process', re: /\bstart-process\b[^\n]*-verb\s+runas/i, reason: 'Runs a process elevated' },
  { level: 'high', tag: 'privilege', re: /\b(?:runas|sudo)\b/i, reason: 'Runs with elevated privileges' },
  { level: 'high', tag: 'security', re: /\bset-executionpolicy\b/i, reason: 'Changes the PowerShell execution policy' },
  { level: 'high', tag: 'system', re: /\b(?:net\s+user|net\s+localgroup|net\s+share)\b/i, reason: 'Changes users, groups, or shares' },
  { level: 'high', tag: 'system', re: /\b(?:wmic|get-wmiobject|get-ciminstance)\b[^\n]*(?:delete|create|set)\b/i, reason: 'Changes WMI/CIM state' },
  { level: 'high', tag: 'package', re: /\b(?:npm|pnpm|yarn)\s+(?:publish|unpublish)\b/i, reason: 'Publishes packages' },
  { level: 'high', tag: 'package', re: /\b(?:pip|pip3)\s+uninstall\b/i, reason: 'Uninstalls Python packages' },
  { level: 'high', tag: 'package', re: /\b(?:winget|choco|scoop)\s+(?:uninstall|remove)\b/i, reason: 'Uninstalls software' },
  { level: 'high', tag: 'persistence', re: /\breg(?:\.exe)?\s+add\b[^\n]*\\(?:run|runonce|winlogon|services)\b/i, reason: 'Adds a startup or service registry entry' },
  { level: 'high', tag: 'persistence', re: /\b(?:new-itemproperty|set-itemproperty)\b[^\n]*(?:hklm:|hkey_local_machine)[^\n]*(?:run|services|winlogon)/i, reason: 'Changes machine-wide startup settings' },
  { level: 'high', tag: 'persistence', re: /\b(?:set-content|add-content|out-file)\b[^\n]*(?:\$profile|startup|shell:startup)/i, reason: 'Writes a shell profile or startup file' },
  { level: 'high', tag: 'security', re: /\b(?:new-localuser|add-localgroupmember|net\s+localgroup)\b/i, reason: 'Creates users or changes group membership' },
  { level: 'high', tag: 'security', re: /\b(?:set-executionpolicy|enable-psremoting|winrm\s+(?:set|create)|set-item[^\n]*wsman)/i, reason: 'Changes execution or remote management policy' },
  { level: 'high', tag: 'security', re: /\b(?:new-netfirewallrule|set-netfirewallrule|remove-netfirewallrule|enable-netfirewallrule|disable-netfirewallrule)\b/i, reason: 'Changes firewall rules' },
  { level: 'high', tag: 'system', re: /\b(?:set-dnsclientserveraddress|netsh\s+interface\s+portproxy|route\s+(?:add|delete)|arp\s+-[ds])\b/i, reason: 'Changes network configuration' },
  { level: 'high', tag: 'system', re: /\b(?:powercfg|bcdedit|reagentc|dism)\b/i, reason: 'Changes system configuration' },
  { level: 'high', tag: 'process', re: /\b(?:wmic|get-ciminstance|invoke-cimmethod)\b[^\n]*(?:terminate|delete|create|set|call)\b/i, reason: 'Changes WMI/CIM state' },
  { level: 'high', tag: 'privilege', re: /\b(?:psexec|invoke-command\s+-computername|enter-pssession)\b/i, reason: 'Runs code remotely' },
  { level: 'high', tag: 'security', re: /\b(?:takeown|icacls)\b/i, reason: 'Changes file ownership or permissions' },
  { level: 'high', tag: 'security', re: /\b(?:attrib)\b[^\n]*[+]s\b[^\n]*[+]h\b/i, reason: 'Hides files from normal view' },
  { level: 'high', tag: 'package', re: /\b(?:install-module|install-script)\b/i, reason: 'Installs PowerShell code from a repository' },
  { level: 'high', tag: 'network', re: /\b(?:netsh\s+wlan|netsh\s+interface|new-netipaddress|set-netipaddress)\b/i, reason: 'Changes wireless or IP configuration' },

  // High (POSIX): services, accounts, packages, scheduling, and credentials.
  { level: 'high', tag: 'service', re: /\bsystemctl\s+(?:stop|disable|mask|restart|reload|enable|start|isolate|daemon-reload)\b|(?:^|[;&|(]\s*|\bsudo\s+)service\s+\S+\s+(?:stop|restart|start|reload)\b/i, reason: 'Changes a system service' },
  { level: 'high', tag: 'security', re: /(?:^|[;&|(]\s*|\bsudo\s+)(?:useradd|userdel|usermod|groupadd|groupdel|groupmod|adduser|deluser|chpasswd|passwd|visudo|chsh)\b/i, reason: 'Changes user accounts or credentials' },
  { level: 'high', tag: 'package', re: /\b(?:apt|apt-get|aptitude|dnf|yum|zypper|apk|snap|flatpak)\s+(?:[^\n;&|]*\s)?(?:remove|purge|erase|autoremove|uninstall|del)\b|\bpacman\s+-[a-zA-Z]*R|\bbrew\s+(?:uninstall|remove|rm)\b/i, reason: 'Removes system packages' },
  { level: 'high', tag: 'process', re: /\b(?:pkill|killall)\b/i, reason: 'Terminates processes' },
  { level: 'high', tag: 'service', re: /\bcrontab\s+(?:-[a-z]*\s+)*(?:-r|-e|[^\s-][^\n]*)|\b(?:at|batch)\s+(?:-[a-z]\s+\S+\s+)*(?:now|noon|midnight|teatime|tomorrow|\d)/i, reason: 'Changes scheduled jobs' },
  { level: 'high', tag: 'system', re: /\bmount\s+[^\s|;&]|\b(?:umount|swapoff|swapon|sysctl\s+-w|modprobe|insmod|rmmod|setenforce|chattr|setfacl|losetup|cryptsetup|lvremove|vgremove|pvremove)\b/i, reason: 'Changes kernel, mount, or device state' },
  { level: 'high', tag: 'system', re: /\b(?:chmod|chown|chgrp)\s+(?:[^\n;&|]*\s)?-[a-zA-Z]*R\b/, reason: 'Recursively changes ownership or permissions' },
  { level: 'high', tag: 'network', re: /\b(?:iptables|ip6tables|nft|ufw|firewall-cmd)\b|\bip\s+(?:-\S+\s+)*(?:link|addr|address|route|rule|neigh)\s+(?:add|del|delete|set|flush|replace|change)\b/i, reason: 'Changes firewall or network configuration' },
  { level: 'high', tag: 'code', re: /(?:^|[;&|(]\s*)eval\b/i, reason: 'Executes dynamically generated code' },
  { level: 'high', tag: 'secret', re: /(?:\.ssh\/(?:id_[a-z0-9]+|identity)|\.aws\/credentials|\.gnupg\b|\/etc\/shadow\b|\.netrc\b|\.git-credentials\b|\.docker\/config\.json|\.kube\/config|\.npmrc\b|\.pypirc\b)/i, reason: 'Touches private keys or stored credentials' },
  { level: 'medium', tag: 'secret', re: /(?:^|[\s/\\"'])\.env(?:\.[\w-]+)?(?=[\s"';&|]|$)/i, reason: 'Touches a file that commonly holds secrets' },

  // High: inline code execution escapes; these can never be auto-approved.
  { level: 'high', tag: 'code', re: /\bnode(?:\.exe)?\s+(?:-e|--eval|-p|--print)\b/i, reason: 'Runs inline Node.js code' },
  { level: 'high', tag: 'code', re: /\b(?:python|python3|py)(?:\.exe)?\s+-c\b/i, reason: 'Runs inline Python code' },
  { level: 'high', tag: 'code', re: /\b(?:powershell|pwsh)(?:\.exe)?\b[^\n]*\s-(?:c|command)\b/i, reason: 'Runs an inline PowerShell command string' },
  { level: 'high', tag: 'code', re: /\b(?:cmd(?:\.exe)?\s+\/(?:c|k)|(?:bash|sh|dash|zsh)(?:\.exe)?\s+-c)\b/i, reason: 'Runs a command through a nested shell' },

  // Medium: writes, network access, installs, process creation.
  { level: 'medium', tag: 'write', re: /\b(?:set-content|add-content|clear-content|clear-item|clear-itemproperty|clear-recyclebin|out-file|set-item|set-itemproperty|new-itemproperty|remove-itemproperty)\b/i, reason: 'Writes or modifies data' },
  { level: 'medium', tag: 'write', re: /\b(?:new-item|copy-item|move-item|rename-item|mkdir|touch|tee-object|tee)\b/i, reason: 'Creates or moves files' },
  // `md` is the Windows mkdir alias, but a bare \bmd\b also matches `.md`
  // file names, which would make every markdown read look like a write.
  { level: 'medium', tag: 'write', re: /(?:^|[;&|]\s*)md(?:\s|$)/i, reason: 'Creates or moves files' },
  { level: 'medium', tag: 'write', re: /(?:^|[^>])>{1,2}(?!>)/i, reason: 'Redirects output to a file' },
  { level: 'medium', tag: 'package', re: /\b(?:npm|pnpm|yarn)\s+(?:install|add|remove|uninstall|update|upgrade|ci)\b/i, reason: 'Changes Node.js packages' },
  { level: 'medium', tag: 'package', re: /\b(?:pip|pip3)\s+(?:install|download|wheel)\b/i, reason: 'Changes Python packages' },
  { level: 'medium', tag: 'package', re: /\b(?:winget|choco|scoop)\s+(?:install|upgrade|update)\b/i, reason: 'Installs or updates software' },
  { level: 'medium', tag: 'network', re: /\b(?:invoke-webrequest|invoke-restmethod|iwr|irm|start-bitstransfer|curl|wget)\b/i, reason: 'Uses the network' },
  { level: 'medium', tag: 'network', re: /\bgit\s+(?:clone|pull|push|fetch|submodule)\b/i, reason: 'Uses the network or remote Git' },
  { level: 'medium', tag: 'write', re: /\bgit\s+branch\s+(?:-[dDmMcCf]\b|--(?:delete|move|copy|force|set-upstream-to|edit-description))/i, reason: 'Changes Git branches' },
  { level: 'medium', tag: 'write', re: /\bgit\s+remote\s+(?:add|remove|rm|rename|set-url|set-head|prune)\b/i, reason: 'Changes Git remotes' },
  { level: 'medium', tag: 'code', re: /\[[a-z_][\w.]*\]\s*::/i, reason: 'Calls .NET APIs directly' },
  { level: 'medium', tag: 'network', re: /\b(?:ssh|scp|sftp|ftp|telnet)\b/i, reason: 'Opens a remote connection' },
  { level: 'medium', tag: 'process', re: /\b(?:start-process|start-job|start-threadjob|start-jobs)\b/i, reason: 'Starts a new process or job' },
  { level: 'medium', tag: 'process', re: /\b(?:stop-job|remove-job|suspend-job)\b/i, reason: 'Changes running jobs' },
  { level: 'medium', tag: 'write', re: /\b(?:set-location|push-location|pop-location)\b/i, reason: 'Changes the working location' },
  { level: 'medium', tag: 'write', re: /\b(?:new-service|set-service|start-service|stop-service|restart-service)\b/i, reason: 'Changes service state' },
  { level: 'medium', tag: 'write', re: /\b(?:enable|disable)-(?:windowsoptionalfeature|psremoting|scheduledtask|netfirewallrule)\b/i, reason: 'Changes Windows features or rules' },
  { level: 'medium', tag: 'write', re: /\b(?:set-clipboard|add-type|new-object\s+system\.net\.webclient)\b/i, reason: 'Changes clipboard state or loads .NET code' },
  { level: 'medium', tag: 'process', re: /\b(?:wsl|docker|podman|vagrant)\b/i, reason: 'Runs a container or subsystem command' },
  { level: 'medium', tag: 'network', re: /\b(?:npx|uvx|bunx)\b/i, reason: 'Downloads and runs a package' },
];

const SECRET_PATTERNS = [
  /\b(?:password|passwd|pwd|secret|token|api[_-]?key|apikey|access[_-]?key|private[_-]?key|client[_-]?secret)\b\s*[:=]\s*['"]?[^\s'"]{6,}/i,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
];

export function containsSecrets(command) {
  const text = String(command ?? '');
  return SECRET_PATTERNS.some((re) => re.test(text));
}

const READ_ONLY_POWERSHELL = /^(?:get|test|measure|select|where|foreach|sort|group|compare|resolve|convertto|convertfrom|format|out-string|write-output|write-host|write-verbose|write-debug|write-information|start-sleep|wait-process|show|find|search|read|split|join-prefix)\b/i;

const READ_ONLY_NATIVE = [
  /^(?:dir|ls|pwd|cd|chdir|where|where\.exe|which|type|cat|head|tail|more|findstr|find|echo|hostname|whoami|systeminfo|ipconfig|ping|nslookup|tracert|pathping|tasklist|netstat|getmac|ver|vol|set|cls)\b/i,
  // POSIX inspection tools. Anything that can write is either excluded or
  // guarded by hasWriteFlags() below.
  /^(?:grep|egrep|fgrep|wc|stat|file|du|df|tree|cut|uniq|comm|diff|cmp|realpath|readlink|basename|dirname|seq|uname|id|groups|ps|free|uptime|lsblk|lsof|ss|dig|host|getent|jq|sha1sum|sha256sum|sha512sum|md5sum|shasum|base64|od|strings|column|cal|date)\b/i,
  /^git\s+(?:status|diff|log|show|blame|rev-parse|describe|ls-files|ls-tree)\b/i,
  /^git\s+branch(?:\s+(?:-a|--all|-r|--remotes|-v{1,2}|--verbose|--list))*\s*$/i,
  /^git\s+remote(?:\s+(?:-v|--verbose|show\s+\S+))?\s*$/i,
  /^git\s+config\s+--get\b/i,
  /^node\s+(?:--version|-v)$/i,
  /^npm\s+(?:--version|-v|list|ls|view|info|outdated)\b/i,
  /^(?:python|python3|py)\s+(?:--version|-v)$/i,
  /^(?:pip|pip3)\s+(?:list|show|freeze|--version|-v)\b/i,
  /^dotnet\s+(?:--info|--version|--list-sdks|--list-runtimes)\b/i,
  /^winget\s+(?:list|search|show|--version)\b/i,
  /^(?:code|code-insiders)\s+--version$/i,
  /^arp\s+-a$/i,
  /^route\s+print$/i,
  /^date\s+\/t$/i,
  /^time\s+\/t$/i,
];

function splitSegments(command) {
  return command
    .split(/(?:;|&&|\|\||\||\r?\n)/)
    .map((part) => part.trim())
    .filter(Boolean);
}

function stripAssignment(segment) {
  return segment.replace(/^(?:\[[^\]]+\]\s*)?\$[A-Za-z_][A-Za-z0-9_]*\s*=\s*/, '').trim();
}

function firstToken(segment) {
  const match = stripAssignment(segment).match(/^[^\s|;&]+/);
  return match ? match[0] : '';
}

function hasWriteFlags(segment) {
  // A handful of otherwise read-only tools can be told to write. Read mode
  // fails closed: the flag costs a denial, never a silent write.
  if (/(?:^|\s)--output(?:=|\s)/i.test(segment)) return true;
  const first = (segment.match(/^\S+/) || [''])[0];
  const name = first.replace(/^.*[\\/]/, '').toLowerCase();
  const has = (re) => re.test(segment);
  if (name === 'find') {
    return has(/(?:^|\s)-(?:delete|exec|execdir|ok|okdir|fprint|fprintf|fls)(?=\s|$)/i);
  }
  if (name === 'sort' || name === 'tree') {
    return has(/(?:^|\s)-o(?=\s|$)/i);
  }
  if (name === 'date') {
    return has(/(?:^|\s)(?:-s|--set)(?=\s|=|$)/i);
  }
  if (name === 'hostname') {
    // `hostname -b/-F/--file` sets the name; `-f`/`-s` only display it.
    return has(/(?:^|\s)(?:-b|-F|--file)(?=\s|=|$)/i);
  }
  if (name === 'uniq') {
    // `uniq INPUT OUTPUT` writes OUTPUT. Fail closed on two or more operands.
    const operands = segment.trim().split(/\s+/).slice(1).filter((token) => !token.startsWith('-'));
    return operands.length >= 2;
  }
  if (name === 'git') {
    // External diff drivers and pagers are arbitrary programs from git config.
    return has(/(?:^|\s)(?:--ext-diff|--open-files-in-pager|-O)(?=\s|=|$)/);
  }
  if (name === 'file') {
    // `file -C` compiles and writes a magic database.
    return has(/(?:^|\s)-[a-zA-Z]*C[a-zA-Z]*(?=\s|$)|(?:^|\s)--compile(?=\s|$)/);
  }
  return false;
}

// Anything that expands into a nested command runs that command, so a segment
// that contains one can never be proven read-only from its first word alone.
const EXPANDS_COMMAND = /\$\(|`|<\(|>\(/;

function isReadOnlySegment(segment) {
  const cleaned = stripAssignment(segment);
  if (!cleaned) return true;
  if (/>/.test(cleaned)) return false;
  if (EXPANDS_COMMAND.test(cleaned)) return false;
  if (/^&\s*/.test(cleaned)) return false;
  if (/\[[A-Za-z_][\w.]*\]\s*::/.test(cleaned)) return false;
  if (/(?:^|\s)&\s*\S/.test(cleaned)) return false;
  if (hasWriteFlags(cleaned)) return false;
  const token = firstToken(cleaned);
  if (!token) return false;
  if (READ_ONLY_POWERSHELL.test(token)) return true;
  if (READ_ONLY_NATIVE.some((re) => re.test(cleaned))) return true;
  return false;
}

export function analyzeCommand(command, runtime = 'powershell') {
  const text = String(command ?? '').trim();
  const reasons = [];
  const tags = new Set();
  let level = 'low';

  const add = (nextLevel, tag, reason) => {
    if (LEVEL_SCORE[nextLevel] > LEVEL_SCORE[level]) level = nextLevel;
    if (tag) tags.add(tag);
    if (reason && !reasons.includes(reason)) reasons.push(reason);
  };

  if (!text) {
    return {
      level: 'low',
      score: 0,
      readOnly: true,
      reasons: ['Empty command'],
      tags: [],
      runtime,
    };
  }

  if (runtime === 'node' || runtime === 'python') {
    return {
      level: 'high',
      score: 80,
      readOnly: false,
      reasons: [`Runs arbitrary ${runtime === 'node' ? 'Node.js' : 'Python'} code`],
      tags: ['code'],
      runtime,
    };
  }

  for (const rule of PATTERNS) {
    if (rule.re.test(text)) add(rule.level, rule.tag, rule.reason);
  }

  if (containsSecrets(text)) {
    add('medium', 'secret', 'Command may contain a credential or API key; it is redacted from logs');
  }

  const segments = splitSegments(text);
  const allReadOnly = segments.length > 0 && segments.every(isReadOnlySegment);
  if (allReadOnly && tags.size === 0) {
    add('low', 'read', 'Known read-only command');
  } else if (tags.size === 0) {
    add('medium', 'unknown', 'Command is not a known read-only pattern');
  }

  if (runtime === 'cmd') {
    // cmd is harder to reason about; never treat it as auto-approvable read-only.
    if (level === 'low') add('medium', 'cmd', 'Batch commands are not auto-approved');
    return {
      level,
      score: Math.min(100, LEVEL_SCORE[level] + Math.min(15, reasons.length * 3)),
      readOnly: false,
      reasons: reasons.slice(0, 6),
      tags: [...tags],
      runtime,
    };
  }

  const readOnly = allReadOnly && tags.size === 1 && tags.has('read') && level === 'low';
  if (!readOnly && tags.has('read') && tags.size === 1) tags.delete('read');

  return {
    level,
    score: Math.min(100, LEVEL_SCORE[level] + Math.min(15, Math.max(0, reasons.length - 1) * 3)),
    readOnly,
    reasons: reasons.slice(0, 6),
    tags: [...tags],
    runtime,
  };
}

export function riskBadge(level) {
  return ['low', 'medium', 'high', 'critical'].includes(level) ? level : 'medium';
}
