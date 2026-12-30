# Security

app-as-agent-peer writes into Claude Code sessions that run as your user, and those sessions may be allowed to run commands. Read the Safety section of the [README](README.md) before you connect it to anything that takes text from outside.

It opens no network port. It listens on a local socket and writes files only in Claude Code's `sessions` folder and, on Linux and macOS, the socket folder. To check that a process is the one that wrote its file, it asks the system: `/proc` and `/etc/machine-id` on Linux, `ps` on macOS, PowerShell on Windows.

If you find a way in which it can be misused beyond what a program of the same user can already do, please report it privately: "Report a vulnerability" on the Security tab of this repository.
