# Security policy

Please report vulnerabilities privately, through GitHub's **"Report a vulnerability"** button on this repository's
Security tab. Do not open a public issue for a security problem.

Useful to include: what an attacker can do, the steps to reproduce, and the commit you tested.

Areas of particular interest:

- anything that lets a peer outside your trust group read captured data or join a data room;
- code from a peer being applied without the consent rules (unsigned or unrelated history accepted silently);
- a way for page content to reach the database bridge or the extension's privileged APIs;
- secrets (trust-group secrets, remote logins) leaking into logs, exports, zips or the P2P channel.
