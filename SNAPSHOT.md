# Localhost Manager — Session Snapshot

## What was built
A single-file Windows installer (`CLICK HERE TO INSTALL.bat`, ~97 KB) that sets up a full local development platform on any Windows PC.

## What it installs
- Git, GitHub Desktop, Node.js LTS, Vercel CLI, NSSM (all silent)
- Dashboard at `http://localhost:3000` registered as a Windows service (auto-starts on reboot)
- Repos cloned into user-chosen path (default `C:\Github`)

## Dashboard features
- Start / Stop / Restart services via NSSM + sc.exe fallback
- GitHub PAT + Vercel token management (plain JSON, shared via `C:\ProgramData\localhost-manager`)
- Push to GitHub and publish to Vercel per site
- Port registry with + New Site modal (domain auto-fills folder path, taken ports in collapsible dropdown)

## Bugs fixed this session
- CRLF endings, bootstrap extraction, npm stderr crashes, `$label:` parse error, NSSM access-denied, OneDrive shortcut path, DPAPI SYSTEM-account failure, ProgramData credential path, `lm.cmd` self-elevation, single-keypress final prompt

## Current state
Installer runs end-to-end through all 12 steps. Dashboard loads, services panel correct, + New Site button in header. Credentials via `C:\ProgramData` pending live verification.
